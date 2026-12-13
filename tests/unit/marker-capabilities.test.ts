import { describe, expect, it } from "vitest";
import { MarkerService, type MarkerHost } from "../../server/marker-service.js";
import type { ClientStateStore } from "../../server/client-state.js";

/**
 * 能力门：`capabilities().actions === false` 的运行态（pi→keel 路径还没有 `actionSuggestions`
 * 投影）既不往提示词里写 action/suggest 的说明，也不执行它们的标记——教了做不到比不教更糟。
 */
function createService(actions: boolean | undefined) {
	const notices: Array<{ level?: string; text: string }> = [];
	const renamed: string[] = [];
	const host: MarkerHost = {
		clientId: "c1",
		stateStore: {
			getMarkerSettings: () => ({ disabledMarkers: [] }),
			saveMarkerSettings: () => {},
		} as unknown as ClientStateStore,
		emit: (msg) => {
			if ((msg as { type?: string }).type === "notice") {
				notices.push(msg as unknown as { level?: string; text: string });
			}
		},
		isDisposed: () => false,
		getActiveConversationId: () => "conv-1",
		getSessionManager: () => undefined,
		renameConversation: (_id, title) => {
			renamed.push(title);
		},
		refreshMarkers: () => {},
		lang: () => "en",
		...(actions === undefined ? {} : { capabilities: () => ({ actions }) }),
	};
	return { svc: new MarkerService(host), notices, renamed };
}

describe("标记能力门", () => {
	it("actions=false 时说明里不出现 action/suggest，但保留 conv/notify", () => {
		const { svc } = createService(false);
		const guidance = svc.buildGuidance();
		expect(guidance).toContain("conv:rename");
		expect(guidance).toContain("notify");
		expect(guidance).not.toContain("action:suggest");
	});

	it("actions=true 时说明里含 action/suggest", () => {
		const { svc } = createService(true);
		const guidance = svc.buildGuidance();
		expect(guidance).toContain("action:suggest");
	});

	it("未声明能力时沿用旧口径（含 action/suggest）", () => {
		const { svc } = createService(undefined);
		expect(svc.buildGuidance()).toContain("action:suggest");
	});

	it("actions=false 时不执行 action 标记（不留没有渲染层的状态）", async () => {
		const { svc } = createService(false);
		await svc.handleAssistantText("conv-1", "[[action:suggest:继续]]");
		expect(svc.getActionSuggestions("conv-1") ?? null).toBeNull();
	});

	it("actions=true 时 action 标记真的产出建议按钮", async () => {
		const { svc } = createService(true);
		await svc.handleAssistantText("conv-1", "[[action:suggest:继续]][[action:suggest:换个思路,prompt=重新来]]");
		const actions = svc.getActionSuggestions("conv-1");
		expect(actions?.map((a) => a.label)).toEqual(["继续", "换个思路"]);
		expect(actions?.[1].prompt).toBe("重新来");
	});

	it("新一轮回复没写 action 标记时，上一轮的建议按钮会被清掉", async () => {
		const { svc } = createService(true);
		await svc.handleAssistantText("conv-1", "[[action:suggest:继续]]");
		expect(svc.getActionSuggestions("conv-1")?.length).toBe(1);
		// 普通回复（连标记都没有）也要清：按钮属于上一轮，用户已经往下走了。
		await svc.handleAssistantText("conv-1", "这一轮只是解释，没有建议");
		expect(svc.getActionSuggestions("conv-1") ?? null).toBeNull();
	});

	it("actions=false 时 rename / notify 仍然执行", async () => {
		const { svc, renamed, notices } = createService(false);
		await svc.handleAssistantText("conv-1", "改个名[[conv:rename:新的标题]][[notify:info:提示一下]]");
		expect(renamed).toEqual(["新的标题"]);
		expect(notices.some((n) => n.text.includes("提示一下"))).toBe(true);
	});
});

describe("标记参数校验", () => {
	it("只有标点的占位标题不算重命名（模型把注入内容的占位符当真名时要拒掉）", async () => {
		const { svc, renamed } = createService(true);
		await svc.handleAssistantText("conv-1", "[[conv:rename:...]]");
		expect(renamed).toEqual([]);
		await svc.handleAssistantText("conv-1", "[[conv:rename:——]]");
		expect(renamed).toEqual([]);
		// 真标题照常生效（中文 / 英文 / 数字混排都行）。
		await svc.handleAssistantText("conv-1", "[[conv:rename:排障 pi-acp 起手横幅]]");
		expect(renamed).toEqual(["排障 pi-acp 起手横幅"]);
	});
});
