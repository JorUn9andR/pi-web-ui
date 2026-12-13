import { afterEach, describe, expect, it, vi } from "vitest";
import {
	acpSubagentCensusStats,
	censusLiveAcpSubagents,
	noteAcpSubagentTurnEnd,
	type AcpSubagentRuntimeHost,
} from "../../server/universal/acp-subagent-runtime.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

const NOW = 1_000_000;

function conv(id: string, over: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		id,
		title: id,
		createdAt: NOW - 10_000,
		updatedAt: NOW - 1_000,
		messages: [],
		...over,
	};
}

function hostWith(...conversations: UniversalConversation[]): AcpSubagentRuntimeHost {
	return {
		conversations: new Map(conversations.map((c) => [c.id, c])),
	} as unknown as AcpSubagentRuntimeHost;
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("ACP 子代理回合收尾埋点", () => {
	it("只数父回合结束时仍 streaming 的原生后代，并给出深度/年龄/空闲时间", () => {
		const host = hostWith(
			conv("root"),
			conv("child", {
				subagentParentId: "root",
				subagentAcpSessionId: "s1",
				subagentStreaming: true,
				subagentState: "running",
				subagentCancelable: true,
				createdAt: NOW - 5_000,
				updatedAt: NOW - 200,
			}),
			conv("grand", {
				subagentParentId: "child",
				subagentAcpSessionId: "s2",
				subagentStreaming: true,
				createdAt: NOW - 3_000,
				updatedAt: NOW - 50,
			}),
			// 已结束的子行不是「被切断时还活着」。
			conv("done", {
				subagentParentId: "root",
				subagentAcpSessionId: "s3",
				subagentStreaming: false,
				subagentState: "done",
			}),
			// pi 引擎的子代理没有 engine-side session id，寿命归它自己的 driver。
			conv("pi-child", { subagentParentId: "root", subagentStreaming: true }),
			// 不属于这棵树的子行。
			conv("other", {
				subagentParentId: "elsewhere",
				subagentAcpSessionId: "s4",
				subagentStreaming: true,
			}),
		);

		expect(censusLiveAcpSubagents(host, "root", NOW)).toEqual({
			live: 2,
			children: [
				{ depth: 1, ageMs: 5_000, idleMs: 200, state: "running", cancelable: true },
				{ depth: 2, ageMs: 3_000, idleMs: 50, state: "running", cancelable: false },
			],
		});
	});

	it("没有活子行时给出空结果", () => {
		const host = hostWith(conv("root"));
		expect(censusLiveAcpSubagents(host, "root", NOW)).toEqual({ live: 0, children: [] });
	});

	it("累计回合频率；日志只在 KEEL_ACP_SUBAGENT_CENSUS 打开时输出", () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const host = hostWith(
			conv("root"),
			conv("child", {
				subagentParentId: "root",
				subagentAcpSessionId: "s1",
				subagentStreaming: true,
			}),
		);

		noteAcpSubagentTurnEnd(host, "root");
		expect(info).not.toHaveBeenCalled();
		expect(acpSubagentCensusStats(host)).toMatchObject({
			turns: 1,
			turnsWithLive: 1,
			liveTotal: 1,
			maxLive: 1,
		});
		expect(acpSubagentCensusStats(host).last?.live).toBe(1);

		vi.stubEnv("KEEL_ACP_SUBAGENT_CENSUS", "1");
		noteAcpSubagentTurnEnd(host, "root");
		expect(info).toHaveBeenCalledTimes(1);
		const line = String(info.mock.calls[0]?.[0] ?? "");
		const payload = JSON.parse(line.replace(/^\[acp-subagent\] turn-end /, ""));
		expect(payload).toMatchObject({ live: 1, turns: 2, turnsWithLive: 2, liveTotal: 2, maxLive: 1 });

		// 分母也要涨：没有活子行的回合同样计入 turns。
		const child = host.conversations.get("child");
		if (child) child.subagentStreaming = false;
		noteAcpSubagentTurnEnd(host, "root");
		expect(info).toHaveBeenCalledTimes(2);
		expect(acpSubagentCensusStats(host)).toMatchObject({ turns: 3, turnsWithLive: 2, liveTotal: 2 });
	});

	it("统计快照是副本，调用方改不到内部状态", () => {
		const host = hostWith(conv("root"));
		noteAcpSubagentTurnEnd(host, "root");
		const snapshot = acpSubagentCensusStats(host);
		snapshot.turns = 99;
		expect(acpSubagentCensusStats(host).turns).toBe(1);
	});
});
