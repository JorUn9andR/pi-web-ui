import { describe, expect, it, vi } from "vitest";
import {
	createSchedulerExecutor,
	type SchedulerEngineHolder,
	type SchedulerWakeEngine,
} from "../../server/scheduler-executor.js";
import { normalizeSchedulerInput } from "../../server/scheduler-tasks.js";

/**
 * 定时任务执行器的**路由不变量**（防串台）：
 *
 * 1. 先问「现在持有这条对话的引擎」，没人持有才回退 pi；
 * 2. 持有者是通用引擎时，不许让 pi 去按转录认领（那会把不属于 pi 的会话开起来）；
 * 3. 投不进去就转后台执行，**绝不改任务绑定**；
 * 4. 只有「真的投回原对话」的回执才允许补录持久地址（#959）。
 */

const task = (over: Record<string, unknown> = {}) =>
	normalizeSchedulerInput({
		id: "task-1",
		name: "巡检",
		cwd: "/proj",
		kind: "interval",
		spec: String(60_000),
		prompt: "检查构建",
		conversationId: "c-2",
		sessionFile: "/sessions/p/x.jsonl",
		...over,
	});

function engine(over: Partial<SchedulerWakeEngine> = {}): SchedulerWakeEngine {
	return { ...over };
}

function harness(input: { holders: SchedulerEngineHolder[]; pi: SchedulerWakeEngine }) {
	const rebind = vi.fn(async () => true);
	const publish = vi.fn();
	const notice = vi.fn();
	const executor = createSchedulerExecutor({
		dataDir: "/tmp/keel-scheduler-executor-test",
		canvas: { runAll: vi.fn(async () => {}) },
		store: () => ({ rebind }) as never,
		engines: () => input.holders,
		ensurePi: () => input.pi,
		notice,
		publish,
	});
	return { executor, rebind, publish, notice };
}

describe("定时任务执行器路由", () => {
	it("持有者就是 pi：按转录投回原对话", async () => {
		const wake = vi.fn(async () => ({ ok: true, conversationId: "c-2", sessionFile: "/sessions/p/x.jsonl" }));
		const pi = engine({
			getConversation: () => ({ cwd: "/proj" }),
			wakeConversation: wake,
			chatFromScheduler: vi.fn(),
		});
		const h = harness({ holders: [{ engine: "pi", service: pi }], pi });
		const result = await h.executor(task(), {});
		expect(result.ok).toBe(true);
		expect(wake).toHaveBeenCalledWith(
			"c-2",
			expect.any(String),
			expect.objectContaining({
				sessionFile: "/sessions/p/x.jsonl",
			}),
		);
		expect(h.publish).toHaveBeenCalledWith(expect.objectContaining({ sourceKind: "scheduler" }));
	});

	it("持有者是通用引擎：它不接就如实失败转后台，绝不让 pi 按转录去认领", async () => {
		const universalWake = vi.fn(async () => undefined);
		const universal: SchedulerWakeEngine = {
			getConversation: () => ({ cwd: "/proj" }),
			wakeConversation: universalWake,
		};
		const piWake = vi.fn(async () => ({ ok: true, conversationId: "wrong" }));
		const headless = vi.fn(async () => ({ ok: true, conversationId: "sched-1", sessionFile: "/sessions/s/run.jsonl" }));
		const pi = engine({ wakeConversation: piWake, chatFromScheduler: headless });
		const h = harness({ holders: [{ engine: "agy", service: universal }], pi });
		const result = await h.executor(task(), {});
		expect(universalWake).toHaveBeenCalledOnce();
		expect(piWake).not.toHaveBeenCalled();
		expect(headless).toHaveBeenCalledOnce();
		// 失败转后台不改绑：没有成功投递的回执就没有 backfill。
		expect(h.rebind).not.toHaveBeenCalled();
		expect(result.ok).toBe(true);
		expect(result.error).toContain("已转后台执行");
	});

	it("没人持有但任务有转录：回退 pi 按转录恢复", async () => {
		const piWake = vi.fn(async () => ({ ok: true, sessionFile: "/sessions/p/x.jsonl", resumed: true }));
		const pi = engine({ wakeConversation: piWake, chatFromScheduler: vi.fn() });
		const h = harness({ holders: [], pi });
		const result = await h.executor(task(), {});
		expect(piWake).toHaveBeenCalledOnce();
		expect(result.ok).toBe(true);
	});

	it("没人持有也没有转录地址：直接转后台，不让 pi 去猜", async () => {
		const piWake = vi.fn(async () => ({ ok: true }));
		const headless = vi.fn(async () => ({ ok: true, conversationId: "sched-1" }));
		const pi = engine({ wakeConversation: piWake, chatFromScheduler: headless });
		const h = harness({ holders: [], pi });
		const result = await h.executor(task({ sessionFile: "" }), {});
		expect(piWake).not.toHaveBeenCalled();
		expect(headless).toHaveBeenCalledOnce();
		expect(result.ok).toBe(true);
		expect(result.error).toContain("原对话已关闭");
	});

	it("老任务只有运行时 id：成功投回后补录持久地址", async () => {
		const piWake = vi.fn(async () => ({ ok: true, conversationId: "c-9", sessionFile: "/sessions/p/y.jsonl" }));
		const pi = engine({
			getConversation: () => ({ cwd: "/proj" }),
			wakeConversation: piWake,
			chatFromScheduler: vi.fn(),
		});
		const h = harness({ holders: [{ engine: "pi", service: pi }], pi });
		await h.executor(task({ sessionFile: "" }), {});
		expect(h.rebind).toHaveBeenCalledWith("task-1", {
			sessionFile: "/sessions/p/y.jsonl",
			conversationId: "c-9",
		});
	});

	it("画布目标不经过对话投递", async () => {
		const pi = engine({ wakeConversation: vi.fn(), chatFromScheduler: vi.fn() });
		const h = harness({ holders: [], pi });
		const canvasTask = task({ target: "canvas", graphId: "graph-1", prompt: "" });
		const result = await h.executor(canvasTask, {});
		// 画布图不存在 → 真实执行器报错，但对话引擎一次都没被问过。
		expect(result.ok).toBe(false);
		expect(pi.wakeConversation).not.toHaveBeenCalled();
		expect(pi.chatFromScheduler).not.toHaveBeenCalled();
	});
});
