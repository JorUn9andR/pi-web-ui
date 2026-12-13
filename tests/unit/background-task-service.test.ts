import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DispatchSession } from "../../server/engine-service.js";
import type { ServerMessage } from "../../server/protocol.js";

const h = vi.hoisted(() => ({
	starts: [] as any[],
	listed: [] as any[],
	listedAll: undefined as any[] | undefined,
	forgotten: [] as string[],
	snapshot: undefined as any,
	killed: [] as string[],
	killAndWait: [] as string[],
	killAndWaitResult: { ok: true, exited: true, timedOut: false },
	tailText: "",
	killAll: 0,
	disposed: 0,
	views: [] as any[],
	hostHooks: undefined as any,
	hostCalls: 0,
}));

/**
 * 新装配：**一个 dataDir 一份注册表**（`backgroundTaskHost` 单例）+ 按客户端视图（`ClientJobs`）。
 * 替身把记录落在 `ClientJobs` 上（服务直接调的就是它），注册表只做个不落地的空壳。
 */
vi.mock("../../server/bg-tasks/index.js", () => ({
	JOB_TASK_PREFIX: "job:",
	toJobInfo: (task: any) => task,
	backgroundTaskHost: (_dataDir: string, hooks: any) => {
		h.hostCalls++;
		h.hostHooks = hooks;
		return { listAll: () => h.listed, get: () => undefined };
	},
	ClientJobs: class {
		constructor(
			public registry: any,
			public clientId?: string,
		) {
			h.views.push(this);
		}
		start(spec: any) {
			h.starts.push({ ...spec, ...(this.clientId ? { clientId: this.clientId } : {}) });
			return { id: `j${h.starts.length}`, ...spec };
		}
		list() {
			return h.listed;
		}
		listAll() {
			return h.listedAll ?? h.listed;
		}
		forget(id: string) {
			h.forgotten.push(id);
			return true;
		}
		get(id: string) {
			return id === h.snapshot?.id ? h.snapshot : undefined;
		}
		kill(id: string) {
			h.killed.push(id);
			return true;
		}
		killAndWait(id: string) {
			h.killAndWait.push(id);
			return Promise.resolve(h.killAndWaitResult);
		}
		tail() {
			return h.tailText;
		}
		killAll() {
			h.killAll++;
			return ["j1"];
		}
		dispose() {
			h.disposed++;
		}
	},
}));

import {
	BackgroundTaskService,
	backgroundJobRow,
	handleHostBackgroundTaskMessage,
} from "../../server/background-task-service.js";

function fakeSession(cwd: string, conversationId = "conv-1"): DispatchSession {
	return {
		cwd,
		activeConversationId: () => conversationId,
		listBgServers: vi.fn(async () => {}),
		emitNotice: vi.fn(),
		noteStructured: vi.fn(async () => {}),
	} as unknown as DispatchSession;
}

let dir: string;
let session: DispatchSession;
let service: BackgroundTaskService;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-bg-host-"));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { dev: "vite", build: "tsc" } }));
	session = fakeSession(dir);
	service = new BackgroundTaskService({ dataDir: dir, getSession: () => session });
	h.starts.length = 0;
	h.listed.length = 0;
	h.listedAll = undefined;
	h.forgotten.length = 0;
	h.snapshot = undefined;
	h.killed.length = 0;
	h.killAndWait.length = 0;
	h.killAndWaitResult = { ok: true, exited: true, timedOut: false };
	h.tailText = "";
	h.killAll = 0;
	h.disposed = 0;
	h.views.length = 0;
	h.hostCalls = 0;
	h.hostHooks = undefined;
});

afterEach(() => {
	service.disposeAll();
	rmSync(dir, { recursive: true, force: true });
});

describe("引擎无关的后台任务宿主服务", () => {
	it("切引擎只换会话，不换注册表；job 行仍由同一个服务提供", () => {
		const piRegistry = service.registryFor("client-1");
		session = fakeSession(dir, "conv-codex");
		const codexRegistry = service.registryFor("client-1");
		expect(codexRegistry).toBe(piRegistry);
		h.listed = [
			{
				id: "j1",
				pid: 42,
				command: "npm run dev",
				label: "dev",
				cwd: dir,
				origin: "conv-1",
				since: 1,
				logPath: "/tmp/j1.log",
				state: "running",
				exitCode: null,
			},
		];
		expect(service.rows("client-1")).toEqual([
			expect.objectContaining({ taskId: "job:j1", kind: "job", command: "npm run dev", origin: "conv-1" }),
		]);
	});

	it("project_scripts / start_bg_script 由宿主直接处理，不依赖任何引擎可选方法", () => {
		const sent: ServerMessage[] = [];
		expect(
			handleHostBackgroundTaskMessage({ type: "project_scripts" }, "client-1", (msg) => sent.push(msg), service),
		).toBe(true);
		expect(sent.at(-1)).toEqual({ type: "project_scripts", cwd: dir, scripts: { dev: "vite", build: "tsc" } });

		expect(
			handleHostBackgroundTaskMessage({ type: "start_bg_script", script: "dev" }, "client-1", () => {}, service),
		).toBe(true);
		// 写入口自动盖客户端章（面板按客户端隔离的唯一依据）。
		expect(h.starts.at(-1)).toEqual({
			command: "npm run dev",
			cwd: dir,
			label: "dev",
			origin: "conv-1",
			clientId: "client-1",
		});
	});

	it("job 停止/重启/全部停止都命中共享注册表", async () => {
		h.snapshot = {
			id: "j1",
			pid: 42,
			command: "npm run dev",
			name: "dev",
			cwd: dir,
			origin: "conv-1",
			startTime: 1,
			outputPath: "/tmp/j1.log",
			metadataPath: "/tmp/j1.json",
			status: "running",
			exitCode: null,
			notified: false,
			bytesWritten: 0,
			timeoutSec: 12,
			// 重启要复原同一条 spec：硬超时/进度提醒跟着快照走（以前重起就变「不限时」）。
			notificationTimeoutSec: 30,
		};
		expect(
			handleHostBackgroundTaskMessage(
				{ type: "kill_background_server", taskId: "job:j1" },
				"client-1",
				() => {},
				service,
			),
		).toBe(true);
		await vi.waitFor(() => expect(h.killAndWait).toEqual(["j1"]));

		handleHostBackgroundTaskMessage({ type: "restart_bg_job", taskId: "job:j1" }, "client-1", () => {}, service);
		// 重启 = 先停稳（killAndWait）再起：旧进程没退就起新的，端口类服务会 EADDRINUSE。
		await vi.waitFor(() => expect(h.starts).toHaveLength(1));
		expect(h.killAndWait).toEqual(["j1", "j1"]);
		expect(h.starts.at(-1)).toEqual(
			expect.objectContaining({
				command: "npm run dev",
				cwd: dir,
				label: "dev",
				origin: "conv-1",
				timeoutSec: 12,
				notificationTimeoutSec: 30,
			}),
		);
		expect(service.killAllJobs("client-1")).toEqual(["j1"]);
		expect(h.killAll).toBe(1);
	});

	it("清除已结束的记录走 forget（不是停止）", () => {
		h.snapshot = { id: "j9", state: "exited", command: "npm run dev" };
		h.listed = [h.snapshot];
		expect(
			handleHostBackgroundTaskMessage({ type: "forget_bg_job", taskId: "job:j9" }, "client-1", () => {}, service),
		).toBe(true);
		expect(h.forgotten).toEqual(["j9"]);
		expect(h.killAndWait).toEqual([]);
	});

	it("没有 taskId 的停止请求不归宿主（交给引擎侧）", () => {
		expect(handleHostBackgroundTaskMessage({ type: "kill_background_server" }, "client-1", () => {}, service)).toBe(
			false,
		);
	});

	it("job 行形状只有一份实现", () => {
		expect(
			backgroundJobRow({
				id: "j1",
				name: "dev",
				command: "npm run dev",
				status: "running",
				cwd: dir,
				outputPath: "/tmp/j1.log",
				metadataPath: "/tmp/j1.json",
				pid: 42,
				startTime: 1,
				notified: false,
				bytesWritten: 0,
				timeoutSec: 0,
				exitCode: null,
			}),
		).toEqual({
			kind: "job",
			taskId: "job:j1",
			id: "j1",
			pid: 42,
			since: 1,
			name: "dev",
			command: "npm run dev",
			status: "running",
			logPath: "/tmp/j1.log",
		});
	});

	it("停止不存在的任务时：提示不存在且往当前对话转录补写终态通知", async () => {
		h.killAndWaitResult = { ok: false, exited: true, timedOut: false };
		const ok = await service.killJob("client-1", "job:mx4ko0rn03");
		expect(ok).toBe(false);
		expect(session.emitNotice).toHaveBeenCalledWith(
			"info",
			expect.stringContaining("mx4ko0rn03"),
			expect.stringContaining("mx4ko0rn03"),
		);
		expect(session.noteStructured).toHaveBeenCalledWith(
			"conv-1",
			expect.objectContaining({
				customType: "background-task-notification",
				details: {
					job: expect.objectContaining({
						id: "mx4ko0rn03",
						taskId: "job:mx4ko0rn03",
						status: "killed",
					}),
				},
			}),
		);
	});

	it("停止已在注册表结束但转录未更新的任务时：补写注册表真实终态", async () => {
		h.killAndWaitResult = { ok: false, exited: true, timedOut: false };
		h.snapshot = {
			id: "j-done",
			pid: 0,
			command: "npm run install:global",
			label: "install:global",
			cwd: dir,
			origin: "conv-origin",
			since: 100,
			logPath: "/tmp/j-done.output",
			state: "exited",
			exitCode: 1,
			reason: "exit",
		};
		h.tailText = "install failed";
		const ok = await service.killJob("client-1", "job:j-done");
		expect(ok).toBe(false);
		expect(session.noteStructured).toHaveBeenCalledWith(
			"conv-origin",
			expect.objectContaining({
				customType: "background-task-notification",
				triggerTurn: false,
				details: {
					job: expect.objectContaining({
						id: "j-done",
						status: "failed",
						name: "install:global",
						command: "npm run install:global",
						logPath: "/tmp/j-done.output",
						exitCode: 1,
					}),
				},
			}),
		);
	});

	it("后台任务完成（onTerminal）时带 triggerTurn: true 回调给原对话唤醒 AI", async () => {
		service.registryFor("client-1");
		h.hostHooks.onTerminal(
			{
				id: "mx8h9t8g01",
				pid: 1234,
				command: "sleep 5 && echo done",
				label: "sleep 5 && echo done",
				cwd: dir,
				clientId: "client-1",
				origin: "conv-1",
				since: 100,
				logPath: "/tmp/mx8h9t8g01.output",
				state: "exited",
				exitCode: 0,
				reason: "exit",
			},
			"done",
		);
		expect(session.noteStructured).toHaveBeenCalledWith(
			"conv-1",
			expect.objectContaining({
				customType: "background-task-notification",
				triggerTurn: true,
				details: {
					job: expect.objectContaining({
						id: "mx8h9t8g01",
						status: "completed",
					}),
				},
			}),
		);
	});

	it("孤儿运行时过户（rebindClient）后，旧 clientId 的后台任务完成仍能回调到新会话", () => {
		const newSession = fakeSession(dir, "conv-adopted");
		const svc = new BackgroundTaskService({
			dataDir: dir,
			getSession: (id) => (id === "client-new" ? newSession : undefined),
		});
		svc.registryFor("client-old");
		svc.rebindClient("client-old", "client-new");

		h.hostHooks.onTerminal(
			{
				id: "j-rebound",
				pid: 1234,
				command: "sleep 1 && echo ok",
				label: "sleep 1 && echo ok",
				cwd: dir,
				clientId: "client-old",
				origin: "conv-adopted",
				since: 100,
				logPath: "/tmp/j-rebound.output",
				state: "exited",
				exitCode: 0,
				reason: "exit",
			},
			"ok",
		);

		expect(newSession.emitNotice).toHaveBeenCalled();
		expect(newSession.noteStructured).toHaveBeenCalledWith(
			"conv-adopted",
			expect.objectContaining({
				customType: "background-task-notification",
				triggerTurn: true,
			}),
		);
	});
});
