import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UniversalAgentService } from "../../server/universal/universal-service.js";
import type { UniversalSession } from "../../server/universal/universal-session.js";

/**
 * issue #1112（schedule 半截）：外部引擎（agy / claude / codex）里建的定时任务，
 * 到点要能真的在「那条对话」里起一轮，而不是永远无头执行。
 *
 * 边界也要盯住：
 * - 对话不在内存里就**不接**（返回 undefined），让上层如实转后台执行 —— 不许假装能唤醒；
 * - 对话正在跑一轮时只排队，**绝不 abort** 用户正在等的回复。
 */

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-universal-wake-"));
});

afterEach(() => {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {}
});

function makeService(behaviour?: (prompt: string, sink: any) => Promise<void> | void) {
	const prompts: string[] = [];
	const aborts = 0;
	const driver = {
		id: "agy",
		name: "Mock Agy",
		capabilities: {},
		createSession: async () => "sess-1",
		resumeSession: async () => {},
		getActiveSessionId: () => "sess-1",
		sendPrompt: async (prompt: string, _attachments: unknown, sink: any) => {
			prompts.push(prompt);
			if (behaviour) await behaviour(prompt, sink);
		},
		abort: async () => {},
		dispose: () => {},
	} as any;
	const service = new UniversalAgentService({
		cwd: dir,
		dataDir: dir,
		agentDir: dir,
		engine: "agy",
		driverFactory: () => driver,
	});
	return { service, prompts, aborts };
}

describe("通用引擎的定时任务唤醒（#1112）", () => {
	it("持有这条对话就能投进去：真的起一轮，回执 ok", async () => {
		const { service, prompts } = makeService();
		const session = (await service.attach("u1", () => {})) as UniversalSession;
		const convId = session.heldConversations()[0]!.id;

		expect(service.getConversation(convId)?.cwd).toBe(dir);
		const receipt = await service.wakeConversation(convId, "[定时任务 t1] 检查构建");
		expect(receipt?.ok).toBe(true);
		expect(prompts).toContain("[定时任务 t1] 检查构建");
		await service.disposeAll();
	});

	it("定时任务能在通用引擎里跑一轮：新建一条正常对话，结果留在里面", async () => {
		const { service, prompts } = makeService();
		const res = await service.chatFromScheduler({
			id: "job-9",
			name: "日报",
			cwd: dir,
			prompt: "[定时任务 日报] 汇报",
		});
		expect(res.ok, res.error).toBe(true);
		expect(res.conversationId).toBeTruthy();
		expect(prompts).toContain("[定时任务 日报] 汇报");
		// 落点就是这条正常对话（通用引擎的持久地址 = 对话 id）。
		expect(service.getConversation(res.conversationId!)?.cwd).toBe(dir);
		await service.disposeAll();
	});

	it("引擎重启后仍能投回任务自己的对话（按 cwd 载入 store 并恢复驱动会话）", async () => {
		const first = makeService();
		const res = await first.service.chatFromScheduler({
			id: "job-10",
			name: "巡检",
			cwd: dir,
			prompt: "[定时任务 巡检] 检查构建",
		});
		expect(res.ok, res.error).toBe(true);
		await first.service.disposeAll();

		// 「重启」：同一份 dataDir / agentDir 新建一个引擎席位，内存里没有任何会话。
		const restarted = makeService();
		const receipt = await restarted.service.wakeConversation(res.conversationId!, "[定时任务 巡检] 继续", {
			cwd: dir,
			taskId: "job-10",
		});
		expect(receipt?.ok, receipt?.error).toBe(true);
		expect(restarted.prompts).toContain("[定时任务 巡检] 继续");
		await restarted.service.disposeAll();
	});

	it("对话不在内存里就不接：返回 undefined，交给上层如实转后台执行", async () => {
		const { service, prompts } = makeService();
		await service.attach("u1", () => {});
		const receipt = await service.wakeConversation("conv-not-here", "[定时任务 t2] 检查构建");
		expect(receipt).toBeUndefined();
		expect(prompts).toHaveLength(0);
		await service.disposeAll();
	});

	it("回合在跑时只排队：不打断用户正在等的那一轮", async () => {
		let release!: () => void;
		const { service, prompts } = makeService((_prompt, _sink) => new Promise<void>((resolve) => (release = resolve)));
		const session = (await service.attach("u1", () => {})) as UniversalSession;
		const convId = session.heldConversations()[0]!.id;

		const first = session.prompt("用户的问题");
		await vi.waitFor(() => expect(prompts).toHaveLength(1));

		const receipt = await service.wakeConversation(convId, "[定时任务 t3] 该汇报了");
		expect(receipt?.ok).toBe(true);
		expect(prompts).toHaveLength(1);

		release();
		await first;
		await service.disposeAll();
	});

	it("唤醒只等「受理」：整轮还在跑时调度执行器不被挂住（子代理通知仍等整轮）", async () => {
		let release!: () => void;
		const { service, prompts } = makeService((_prompt, _sink) => new Promise<void>((resolve) => (release = resolve)));
		const session = (await service.attach("u1", () => {})) as UniversalSession;
		const convId = session.heldConversations()[0]!.id;

		const winner = await Promise.race([
			service.wakeConversation(convId, "[定时任务 t4] 该汇报了").then((r) => (r?.ok ? "wake" : "rejected")),
			new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 2500)),
		]);
		expect(winner).toBe("wake");
		expect(prompts).toHaveLength(1);
		release();
		await service.disposeAll();
	});

	it("接线守卫：调度执行器按「谁持有这条对话」路由，桥接按「对话开着才投」声明", () => {
		// 路由/回执/通知的接线单源在 `server/scheduler-executor.ts`（引导文件里不再内联一份四层回落）。
		const executorPath = join(__dirname, "../..", "server/scheduler-executor.ts");
		const executor = readFileSync(executorPath, "utf8");
		expect(executor).toContain("deps.engines()");
		expect(executor).toContain("deps.ensureEngine(engineId)");
		expect(executor).toContain("holderSvc.wakeConversation");
		expect(executor).toContain("holder.engine === engineId");
		// 引导文件只做接线：不许再长回一份独立的路由。
		const index = readFileSync(join(__dirname, "../..", "server/index.ts"), "utf8");
		expect(index).toContain("createSchedulerExecutor({");
		expect(index).not.toContain("holderSvc.wakeConversation");
		const bridge = readFileSync(join(__dirname, "../..", "server/tool-bridge-host.ts"), "utf8");
		expect(bridge).toContain("resumable: false");
		expect(bridge).toContain("executionSource: () => ({");
		expect(bridge).not.toContain('delivery: "panel"');
	});

	it("持久地址与对话 id 不一致时拒绝投递（防串台）", async () => {
		const { service, prompts } = makeService();
		const session = (await service.attach("u1", () => {})) as UniversalSession;
		const convId = session.heldConversations()[0]!.id;

		const receipt = await service.wakeConversation(convId, "[定时任务 t5] 该汇报了", {
			sessionFile: "uconv-someone-else",
		});
		expect(receipt?.ok).toBe(false);
		expect(receipt?.error).toContain("防串台");
		expect(prompts).toHaveLength(0);
		await service.disposeAll();
	});
});

describe("通用引擎无头执行的对话落点（契约：一律新建）", () => {
	it("同一任务跑两轮 = 两条对话；「有就复用」只经 wake（引擎重启后那条测试已覆盖）", async () => {
		const { service } = makeService();
		const first = await service.chatFromScheduler({ id: "job-dup", name: "日报", cwd: dir, prompt: "汇报" });
		const second = await service.chatFromScheduler({ id: "job-dup", name: "日报", cwd: dir, prompt: "汇报" });
		expect(first.ok, first.error).toBe(true);
		expect(second.ok, second.error).toBe(true);
		expect(second.conversationId).toBeTruthy();
		expect(second.conversationId).not.toBe(first.conversationId);
		await service.disposeAll();
	});
});
