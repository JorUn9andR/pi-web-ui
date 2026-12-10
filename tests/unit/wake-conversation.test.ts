import { describe, expect, it, vi } from "vitest";
import { getConversationInfo, wakeConversation } from "../../packages/keel/src/app/engine-coordination.js";
import { Conversation } from "../../packages/keel/src/kernel/conversation/index.js";

function fakeRuntime(conv: any, note = vi.fn(async () => {})) {
	return {
		registry: { get: (id: string) => (id === conv.id ? conv : undefined), list: () => [conv] },
		noteConversation: note,
	} as any;
}

describe("定时任务唤醒原对话（#1046）", () => {
	const base = { isQuiesced: () => false, attach: async () => ({}) as any, sockets: new Map() };

	it("有活着的持有者（按对话 id）就投回原对话，不新开会话", async () => {
		const note = vi.fn(async () => {});
		const conv = { id: "c-2", meta: { cwd: "/p", sessionFile: undefined } };
		const runtimes = new Map([["client-a", fakeRuntime(conv, note)]]);
		const receipt = await wakeConversation({ ...base, runtimes }, "c-2", "hi", {});
		expect(receipt).toMatchObject({ ok: true, conversationId: "c-2" });
		expect(note).toHaveBeenCalledWith("c-2", "hi");
	});

	it("没有持有者也没有转录：如实回 ok:false，让上层转无头", async () => {
		const receipt = await wakeConversation({ ...base, runtimes: new Map() }, "c-9", "hi", {});
		expect(receipt.ok).toBe(false);
	});

	it("投递被立即拒绝时回 ok:false 与原因", async () => {
		const conv = { id: "c-2", meta: { cwd: "/p" } };
		const runtimes = new Map([
			[
				"client-a",
				fakeRuntime(
					conv,
					vi.fn(async () => Promise.reject(new Error("note rejected"))),
				),
			],
		]);
		const receipt = await wakeConversation({ ...base, runtimes }, "c-2", "hi", {});
		expect(receipt).toEqual({ ok: false, error: "note rejected" });
	});

	it("getConversationInfo 跨运行时查 cwd", () => {
		const conv = { id: "c-2", meta: { cwd: "/p" } };
		expect(getConversationInfo(new Map([["a", fakeRuntime(conv)]]), "c-2")).toEqual({ cwd: "/p" });
		expect(getConversationInfo(new Map(), "c-2")).toBeUndefined();
	});

	it("只有运行时 id、且多个客户端里都有同名 id：拒绝猜测（防串台），不做任何投递", async () => {
		const noteA = vi.fn(async () => {});
		const noteB = vi.fn(async () => {});
		const runtimes = new Map([
			["client-a", fakeRuntime({ id: "c-2", meta: { cwd: "/a" } }, noteA)],
			["client-b", fakeRuntime({ id: "c-2", meta: { cwd: "/b" } }, noteB)],
		]);
		const receipt = await wakeConversation({ ...base, runtimes }, "c-2", "hi", {});
		expect(receipt.ok).toBe(false);
		expect(receipt.error).toContain("防串台");
		expect(noteA).not.toHaveBeenCalled();
		expect(noteB).not.toHaveBeenCalled();
	});

	it("转录文件不属于本引擎时拒绝按它恢复（不把别人的会话开起来）", async () => {
		const attach = vi.fn(async () => ({}) as any);
		const receipt = await wakeConversation(
			{ ...base, runtimes: new Map(), attach, ownsSessionFile: () => false },
			"c-2",
			"hi",
			{ sessionFile: "/elsewhere/events.jsonl" },
		);
		expect(receipt.ok).toBe(false);
		expect(receipt.error).toContain("不属于本引擎");
		expect(attach).not.toHaveBeenCalled();
	});
});

describe("回合计时（#1054）", () => {
	it("beginTurn 写 startedAt，endTurn 补 finishedAt", () => {
		const conv = new Conversation({ id: "c1", clientId: "k", cwd: "/p" } as any);
		expect(conv.turnTiming).toBeNull();
		conv.beginTurn(1000);
		expect(conv.turnTiming).toEqual({ startedAt: 1000 });
		conv.endTurn(4000);
		expect(conv.turnTiming).toEqual({ startedAt: 1000, finishedAt: 4000 });
	});
});
