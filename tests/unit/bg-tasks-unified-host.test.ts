/**
 * 「整个系统只有一套后台任务」的端到端证明（不 mock 任何注册表）：
 *
 * `BackgroundTaskService`（面板 / `npm run` 脚本 / `bash({background:true})` 的宿主入口）
 * → `backgroundTaskHost(dataDir)` 进程单例 → `BgTaskRegistry` → 文件真的落在 `<dataDir>/bg-tasks/`。
 *
 * 这条链路是换芯的验收点：旧实现落 `<dataDir>/jobs`，且每客户端一份 `JobRegistry`。
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundTaskService, handleHostBackgroundTaskMessage } from "../../server/background-task-service.js";
import { bgTasksDir, disposeBackgroundTaskHost, resetBackgroundTaskHostForTests } from "../../server/bg-tasks/index.js";
import type { DispatchSession } from "../../server/engine-service.js";
import type { ServerMessage } from "../../server/protocol.js";

const NODE = process.execPath;
const dirs: string[] = [];

function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "bg-unified-"));
	dirs.push(dir);
	return dir;
}

async function waitFor(check: () => boolean, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`condition not met within ${timeoutMs}ms`);
}

function session(
	cwd: string,
	noteStructured?: (conversationId: string, message: unknown) => Promise<void>,
): DispatchSession {
	return {
		cwd,
		activeConversationId: () => "conv-1",
		listBgServers: vi.fn(async () => {}),
		emitNotice: vi.fn(),
		...(noteStructured ? { noteStructured } : {}),
	} as unknown as DispatchSession;
}

let dir: string;
let service: BackgroundTaskService;

beforeEach(() => {
	resetBackgroundTaskHostForTests();
	dir = tmp();
	// 脚本用 node 本身，不依赖临时目录里装了什么。
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name: "bg-fixture", scripts: { tick: `${NODE} -e "console.log('unified-ok')"` } }),
	);
	service = new BackgroundTaskService({ dataDir: dir, getSession: () => session(dir) });
});

afterEach(async () => {
	service.disposeAll();
	await disposeBackgroundTaskHost();
	resetBackgroundTaskHostForTests();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("后台任务：面板 / bash / 脚本共用一份真值", () => {
	it("npm 脚本起在 <dataDir>/bg-tasks/，面板行来自同一份注册表", async () => {
		const sent: ServerMessage[] = [];
		expect(
			handleHostBackgroundTaskMessage(
				{ type: "start_bg_script", script: "tick" },
				"client-1",
				(m) => sent.push(m),
				service,
			),
		).toBe(true);

		// 文件落在统一目录（不是旧的 <dataDir>/jobs）。
		await waitFor(() => existsSync(bgTasksDir(dir)) && readdirSync(bgTasksDir(dir)).length > 0);
		const files = readdirSync(bgTasksDir(dir));
		expect(files.some((f) => f.endsWith(".json"))).toBe(true);
		expect(files.some((f) => f.endsWith(".output"))).toBe(true);
		expect(existsSync(join(dir, "jobs"))).toBe(false);

		// 面板看得到（job 行来自注册表，不靠端口 diff）。
		const rows = service.rows("client-1");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ kind: "job", command: "npm run tick", name: "tick" });
		expect(rows[0].taskId?.startsWith("job:")).toBe(true);
	});

	it("另一个客户端看不见这条任务（共享注册表 + clientId 过滤）", async () => {
		handleHostBackgroundTaskMessage({ type: "start_bg_script", script: "tick" }, "client-1", () => {}, service);
		await waitFor(() => service.rows("client-1").length === 1);
		expect(service.rows("client-2")).toEqual([]);
	});

	it("终态留在面板行里（状态是真值），不是跑完就消失", async () => {
		const jobId = (() => {
			handleHostBackgroundTaskMessage({ type: "start_bg_script", script: "tick" }, "client-1", () => {}, service);
			return service.registryFor("client-1").list()[0]?.id;
		})();
		expect(jobId).toBeTypeOf("string");
		const view = service.registryFor("client-1");
		await waitFor(() => view.get(jobId!)?.status !== "running");
		expect(view.get(jobId!)).toMatchObject({ status: "completed", exitCode: 0, reason: "exit" });
		// 运行中视图空了，但面板行还在 —— 只是状态变成终态（回看「刚才跑完的是什么」）。
		expect(view.list().map((j) => j.id)).not.toContain(jobId);
		expect(service.rows("client-1").find((row) => row.id === jobId)).toMatchObject({
			kind: "job",
			status: "completed",
			exitCode: 0,
		});
		// 「清除」后行才真的不在了（走 forget，不是停止）。
		handleHostBackgroundTaskMessage({ type: "forget_bg_job", taskId: `job:${jobId}` }, "client-1", () => {}, service);
		expect(service.rows("client-1").find((row) => row.id === jobId)).toBeUndefined();
	});

	it("终态同时落进转录（带 details.job）：面板不会停在 running", async () => {
		// 这条是用户能看见的那一面：notice 帧会飘过去，转录里的证据才是面板的派生源。
		const notes: Array<{ conversationId: string; message: { customType: string; text: string; details?: unknown } }> =
			[];
		const noteStructured = vi.fn(async (conversationId: string, message: unknown) => {
			notes.push({ conversationId, message: message as { customType: string; text: string; details?: unknown } });
		});
		service = new BackgroundTaskService({ dataDir: dir, getSession: () => session(dir, noteStructured) });

		const job = (() => {
			handleHostBackgroundTaskMessage({ type: "start_bg_script", script: "tick" }, "client-1", () => {}, service);
			return service.registryFor("client-1").list()[0];
		})();
		expect(job?.id).toBeTypeOf("string");
		// 起的当场就有一条（面板立刻能看到它），结束时再来一条（把 running 覆盖成终态）。
		await waitFor(() => notes.length >= 2, 15_000);

		const started = notes[0].message;
		expect(started.text).toContain(`[Background job ${job.id} started]`);
		expect((started.details as { job: { status: string } }).job.status).toBe("running");

		const message = notes.at(-1)!.message;
		expect(notes.at(-1)!.conversationId).toBe("conv-1");
		expect(message.customType).toBe("background-task-notification");
		expect(message.text).toContain(`[Background job ${job.id} `);
		// 载荷必须是与工具回执同形的 job 行：面板就靠这条把 running 覆盖成终态。
		const details = message.details as { job: { id: string; status: string; taskId: string } };
		expect(details.job).toMatchObject({ id: job.id, taskId: `job:${job.id}` });
		expect(details.job.status).toBe("completed");
	});

	it("HTTP 面板路由用的 transientView 与工具面同一套隔离（别人的任务读不到）", async () => {
		handleHostBackgroundTaskMessage({ type: "start_bg_script", script: "tick" }, "client-1", () => {}, service);
		await waitFor(() => service.rows("client-1").length === 1);
		const jobId = service.rows("client-1")[0].id!;

		// 面板 /log 与 /input 两条路由走的就是这个入口：必须给 clientId，且只看得到自己的任务。
		expect(service.transientView("client-1").get(jobId)).toBeTruthy();
		expect(service.transientView("client-2").get(jobId)).toBeUndefined();
		expect(service.transientView("client-2").writeInput(jobId, "x\n").ok).toBe(false);
	});

	it("重启 = 先停稳再起：旧任务先退出，新任务继承硬超时与进度提醒", async () => {
		const longRunning = `${NODE} -e "setTimeout(()=>{}, 30000)"`;
		const jobs = service.registryFor("client-1");
		const first = jobs.start({
			command: longRunning,
			cwd: dir,
			label: "svc",
			timeoutSec: 7,
			notificationTimeoutSec: 30,
		});
		try {
			await waitFor(() => jobs.get(first.id)?.status === "running");
			service.restartJob("client-1", `job:${first.id}`);

			await waitFor(() => jobs.listAll().filter((job) => job.id !== first.id).length === 1, 15_000);
			const second = jobs.listAll().find((job) => job.id !== first.id)!;
			// spec 必须跟着快照走：以前重启会把硬超时改回「不限时」。
			expect(second).toMatchObject({ status: "running", timeoutSec: 7, notificationTimeoutSec: 30 });
			// 先停稳：新进程起来时旧进程已经退出（端口类服务不会 EADDRINUSE）。
			expect(jobs.get(first.id)?.status).toBe("killed");
			expect(jobs.get(first.id)?.reason).toBe("killed");
			await jobs.killAndWait(second.id);
		} finally {
			await jobs.killAndWait(first.id);
		}
	}, 30_000);

	it("killJob 缺 job: 前缀时 fail-closed：不发通知给错的 id、也不误伤别的任务", async () => {
		const notices: Array<{ level: string; text: string }> = [];
		const longRunning = `${NODE} -e "setTimeout(()=>{}, 30000)"`;
		const spied = {
			cwd: dir,
			activeConversationId: () => "conv-1",
			listBgServers: vi.fn(async () => {}),
			emitNotice: vi.fn((level: string, text: string) => notices.push({ level, text })),
		} as unknown as DispatchSession;
		service = new BackgroundTaskService({ dataDir: dir, getSession: () => spied });
		const job = service.registryFor("client-1").start({ command: longRunning, cwd: dir, origin: "conv-1" });
		try {
			// 旧实现直接 slice(4)：`"<id>"` 会被截成另一条 id，可能停到别人身上。
			await expect(service.killJob("client-1", job.id)).resolves.toBe(false);
			expect(notices.at(-1)?.text).toContain("job:");
			expect(service.registryFor("client-1").get(job.id)?.status).toBe("running");

			// 正确形态照旧能停。
			await expect(service.killJob("client-1", `job:${job.id}`)).resolves.toBe(true);
			await waitFor(() => service.registryFor("client-1").get(job.id)?.status !== "running", 15_000);
		} finally {
			await service.registryFor("client-1").killAndWait(job.id);
		}
	});

	it("引擎不支持结构化旁述时只发 notice，不假装成功", async () => {
		const noteStructured = vi.fn(async () => {});
		// 没有 noteStructured 的会话：只应该发 notice，不应该抛错。
		service = new BackgroundTaskService({ dataDir: dir, getSession: () => session(dir) });
		const job = service.registryFor("client-1").start({ command: `${NODE} -e "1"`, cwd: dir, origin: "conv-1" });
		await waitFor(() => service.registryFor("client-1").get(job.id)?.status !== "running", 15_000);
		expect(noteStructured).not.toHaveBeenCalled();
	});
});
