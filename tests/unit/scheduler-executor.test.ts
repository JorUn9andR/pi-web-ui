import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function harness(input: {
	holders: SchedulerEngineHolder[];
	pi: SchedulerWakeEngine;
	ensureEngine?: (id: string) => SchedulerWakeEngine;
}) {
	const rebind = vi.fn(async () => true);
	const publish = vi.fn();
	const notice = vi.fn();
	const executor = createSchedulerExecutor({
		dataDir: "/tmp/keel-scheduler-executor-test",
		canvas: { runAll: vi.fn(async () => {}), stopAll: vi.fn() },
		store: () => ({ rebind }) as never,
		engines: () => input.holders,
		ensureEngine: (id) => input.ensureEngine?.(id) ?? input.pi,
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
		expect(result.error).toContain("已转任务对话");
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

	it("任务自有对话：没地址时第一次运行就把地址记住（下次「有就用」）", async () => {
		const headless = vi.fn(async () => ({
			ok: true,
			conversationId: "sched-task-1",
			sessionFile: "/sessions/sched/own.jsonl",
		}));
		const pi = engine({ wakeConversation: vi.fn(), chatFromScheduler: headless });
		const h = harness({ holders: [], pi });
		const own = task({ conversationId: "", sessionFile: "", ownConversation: true });
		const result = await h.executor(own, {});
		expect(result.ok).toBe(true);
		expect(h.rebind).toHaveBeenCalledWith("task-1", {
			sessionFile: "/sessions/sched/own.jsonl",
			conversationId: "sched-task-1",
		});
	});

	it("任务自有对话不可达：重建后改绑到新地址（用户的对话则绝不改绑）", async () => {
		const headless = vi.fn(async () => ({
			ok: true,
			conversationId: "sched-task-1-abc",
			sessionFile: "/sessions/sched/own2.jsonl",
		}));
		const pi = engine({
			wakeConversation: vi.fn(async () => ({ ok: false, error: "转录文件不存在" })),
			chatFromScheduler: headless,
		});
		const h = harness({ holders: [], pi });
		const result = await h.executor(task({ ownConversation: true }), {});
		expect(result.ok).toBe(true);
		expect(h.rebind).toHaveBeenCalledWith("task-1", {
			sessionFile: "/sessions/sched/own2.jsonl",
			conversationId: "sched-task-1-abc",
		});
	});

	it("每次新建对话：把开关传给执行器，且不记地址", async () => {
		const headless = vi.fn(async () => ({
			ok: true,
			conversationId: "sched-task-1-xyz",
			sessionFile: "/sessions/sched/run.jsonl",
		}));
		const pi = engine({ wakeConversation: vi.fn(), chatFromScheduler: headless });
		const h = harness({ holders: [], pi });
		const result = await h.executor(task({ newConversationPerRun: true }), {});
		expect(result.ok).toBe(true);
		const calls = headless.mock.calls as unknown as Array<
			[Record<string, unknown>, { signal?: AbortSignal } | undefined]
		>;
		expect(calls[0]![0]).toMatchObject({ newConversation: true });
		expect(h.rebind).not.toHaveBeenCalled();
	});

	it("中止信号透传到无头执行：预算到点 / 停机要真能停", async () => {
		const headless = vi.fn(async () => ({ ok: true, conversationId: "c-1", sessionFile: "/s.jsonl" }));
		const pi = engine({ chatFromScheduler: headless });
		const h = harness({ holders: [], pi });
		const ac = new AbortController();
		await h.executor(task(), { signal: ac.signal });
		const calls = headless.mock.calls as unknown as Array<
			[Record<string, unknown>, { signal?: AbortSignal } | undefined]
		>;
		expect(calls[0]![1]).toMatchObject({ signal: ac.signal });
	});

	it("wake 投进去 = 已投递，不是已完成：结果带 accepted，通知标题不说「已完成」", async () => {
		const pi = engine({
			getConversation: () => ({ cwd: "/proj" }),
			wakeConversation: vi.fn(async () => ({ ok: true, conversationId: "c-1", sessionFile: "/sessions/p/x.jsonl" })),
		});
		const h = harness({ holders: [{ engine: "pi", service: pi }], pi });
		const result = await h.executor(task(), {});
		expect(result.accepted).toBe(true);
		expect(h.publish.mock.calls[0]![0]).toMatchObject({ title: expect.stringContaining("已投递") });
	});

	it("任务可以选择引擎：无头执行走所选引擎，不落到 pi", async () => {
		const claudeHeadless = vi.fn(async () => ({
			ok: true,
			conversationId: "uconv-1",
			sessionFile: "uconv-1",
		}));
		const piHeadless = vi.fn(async () => ({ ok: true, conversationId: "c-9", sessionFile: "/s.jsonl" }));
		const claude: SchedulerWakeEngine = { chatFromScheduler: claudeHeadless };
		const pi = engine({ wakeConversation: vi.fn(), chatFromScheduler: piHeadless });
		const h = harness({
			holders: [{ engine: "claude", service: claude }],
			pi,
			ensureEngine: (id) => (id === "claude" ? claude : pi),
		});
		const result = await h.executor(task({ engine: "claude", conversationId: "", sessionFile: "" }), {});
		expect(result.ok).toBe(true);
		expect(claudeHeadless).toHaveBeenCalledOnce();
		expect(piHeadless).not.toHaveBeenCalled();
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

	it("执行期间 signal 中止后不再回写 rebind 也不发完成通知", async () => {
		const ac = new AbortController();
		const pi = engine({
			getConversation: () => ({ cwd: "/proj" }),
			wakeConversation: vi.fn(async () => {
				ac.abort();
				return { ok: true, conversationId: "c-2", sessionFile: "/sessions/p/new.jsonl" };
			}),
		});
		const h = harness({ holders: [{ engine: "pi", service: pi }], pi });
		const result = await h.executor(task({ ownConversation: true }), { signal: ac.signal });
		expect(result.ok).toBe(false);
		expect(h.rebind).not.toHaveBeenCalled();
		expect(h.publish).not.toHaveBeenCalled();
	});

	it("持有者是所选引擎且 wakeConversation 返回 undefined 时不再重复调用一次", async () => {
		const wake = vi.fn(async () => undefined);
		const headless = vi.fn(async () => ({ ok: true, conversationId: "sched-1" }));
		const pi = engine({
			getConversation: () => ({ cwd: "/proj" }),
			wakeConversation: wake,
			chatFromScheduler: headless,
		});
		const h = harness({ holders: [{ engine: "pi", service: pi }], pi });
		await h.executor(task(), {});
		expect(wake).toHaveBeenCalledOnce();
		expect(headless).toHaveBeenCalledOnce();
	});

	it("材料执行目录按转录寻址：同名运行时 id 的另一条对话不会把材料搬走", async () => {
		// 回归：运行时 id（`c-1` / `c-2`）只在单个 runtime 内唯一，每个客户端都从头数。
		// 按 id 查 cwd 会命中**另一个客户端的另一条对话**，于是材料被复制进别人的项目目录，
		// 而真正的投递（按转录寻址）落在原对话——两边对不上，任务还“成功”了。
		const mine = mkdtempSync(join(tmpdir(), "sched-cwd-mine-"));
		const other = mkdtempSync(join(tmpdir(), "sched-cwd-other-"));
		try {
			writeFileSync(join(mine, "a.txt"), "hello");
			const pi = engine({
				// 按 id 查命中“别人的”那条对话
				getConversation: () => ({ cwd: other }),
				// 按转录查才是这条任务真正汇报的对话
				getConversationBySessionFile: () => ({ cwd: mine, conversationId: "c-1" }),
				wakeConversation: vi.fn(async () => ({ ok: true, conversationId: "c-1", sessionFile: "/sessions/p/x.jsonl" })),
			});
			const h = harness({ holders: [{ engine: "pi", service: pi }], pi });
			const result = await h.executor(task({ cwd: mine, materials: ["a.txt"] }), {});
			expect(result.ok).toBe(true);
			// 执行 cwd 就是任务 cwd（材料不必搬家），别人的项目里一个字也不该多出来。
			expect(existsSync(join(other, ".pi-materials"))).toBe(false);
		} finally {
			rmSync(mine, { recursive: true, force: true });
			rmSync(other, { recursive: true, force: true });
		}
	});
});
