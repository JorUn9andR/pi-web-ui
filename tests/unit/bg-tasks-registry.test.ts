/**
 * 后台任务模块（`server/bg-tasks/`，改造自 pi-background-tasks 的 shell 任务机件）的单测。
 *
 * 覆盖换芯要守住的三件事：
 *   1. 终态任务**留在列表里**（旧 `JobRegistry` 在 finish 里删记录，面板只能看到运行中）；
 *   2. 元数据**落盘** + 重启对账（不复活、不接管 pid，一律按 failed 收场）；
 *   3. 状态词表 / 兼容壳形状与旧 `JobRegistry` 逐字对齐（`job:` 前缀、`state`、`logPath`、`reason`）。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BgTaskRegistry,
	ClientJobs,
	backgroundTaskHost,
	bgTasksDir,
	currentBackgroundTaskHost,
	resetBackgroundTaskHostForTests,
} from "../../server/bg-tasks/index.js";
import { normalizeStatus, isTerminalStatus } from "../../server/bg-tasks/types.js";
import { readTaskMetadata, taskPaths, listTaskMetadata } from "../../server/bg-tasks/durable.js";

const dirs: string[] = [];
function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "bg-tasks-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** 等条件成立（子进程 close 是异步的，别用固定 sleep 赌时序）。 */
async function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 30));
	}
	throw new Error(`condition not met within ${timeoutMs}ms`);
}

const isWin = process.platform === "win32";
/** 跨平台「立刻成功 / 立刻失败 / 慢慢退出」的三条命令。 */
const CMD = {
	ok: isWin ? "echo bg-ok" : "echo bg-ok",
	fail: isWin ? "exit /b 3" : "exit 3",
	slow: isWin ? "ping -n 30 127.0.0.1 > NUL" : "sleep 30",
};

describe("状态词表", () => {
	it("插件/旧实现的别名都归一", () => {
		expect(normalizeStatus("running")).toBe("running");
		expect(normalizeStatus("COMPLETED")).toBe("completed");
		expect(normalizeStatus("done")).toBe("completed");
		expect(normalizeStatus("error")).toBe("failed");
		expect(normalizeStatus("stopped")).toBe("killed");
		expect(normalizeStatus("whatever")).toBeNull();
		expect(normalizeStatus(undefined)).toBeNull();
	});

	it("running 是唯一非终态", () => {
		expect(isTerminalStatus("running")).toBe(false);
		expect(isTerminalStatus("completed")).toBe(true);
		expect(isTerminalStatus("failed")).toBe(true);
		expect(isTerminalStatus("killed")).toBe(true);
	});
});

describe("BgTaskRegistry", () => {
	it("跑完的任务留在列表里，状态与退出码是真值", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			const started = registry.start({ command: CMD.ok, cwd: dir, name: "hello" });
			expect(started.status).toBe("running");
			expect(started.name).toBe("hello");
			await waitFor(() => registry.get(started.id)?.status === "completed");
			const done = registry.get(started.id);
			expect(done).toMatchObject({ status: "completed", exitCode: 0 });
			expect(done?.endTime).toBeTypeOf("number");
			// 关键差异：终态没有被删掉。
			expect(registry.listAll().map((t) => t.id)).toContain(started.id);
			// 但「运行中」视图里没有了。
			expect(registry.list()).toHaveLength(0);
			expect(registry.size).toBe(0);
		} finally {
			await registry.dispose();
		}
	});

	it("非 0 退出码 → failed，并带 error 说明", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			const started = registry.start({ command: CMD.fail, cwd: dir });
			await waitFor(() => registry.get(started.id)?.status !== "running");
			const done = registry.get(started.id);
			expect(done?.status).toBe("failed");
			expect(done?.error).toContain("exited with code");
		} finally {
			await registry.dispose();
		}
	});

	it("输出落盘可读：尾部 / 增量 / 字节数", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			const started = registry.start({ command: CMD.ok, cwd: dir });
			await waitFor(() => registry.get(started.id)?.status === "completed");
			const { outputPath } = taskPaths(dir, started.id);
			expect(existsSync(outputPath)).toBe(true);
			const content = readFileSync(outputPath, "utf8");
			expect(content).toContain("bg-ok");
			expect(content).toContain("[bg-task] completed");
			expect(registry.tail(started.id)).toContain("bg-ok");
			expect(registry.readNew(started.id)).toBeTruthy();
			expect(registry.readNew(started.id)).toBe("");
			expect(registry.get(started.id)?.bytesWritten).toBeGreaterThan(0);
		} finally {
			await registry.dispose();
		}
	});

	it("停止运行中的任务 → killed，且进程真的没了", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			const started = registry.start({ command: CMD.slow, cwd: dir });
			expect(started.pid).toBeGreaterThan(0);
			const result = await registry.stopAndWait(started.id, 9000);
			expect(result.ok).toBe(true);
			expect(registry.get(started.id)?.status).toBe("killed");
		} finally {
			await registry.dispose();
		}
	});

	it("UTF-8 跨 chunk 的汉字不被切坏（stdout / stderr 各自按字符解码）", async () => {
		// 生因：`child.stdout.on("data", (c) => String(c))` 对每个 chunk 单独 `toString`，
		// 被 pipe 边界切断的多字节序列会变成 U+FFFD ——— 中文日志 / 中文报错是常态，
		// 切坏一次就同时污染日志文件、`tail` 给模型的上下文与终态通知卡片。
		// （注：同一个字符被拆到 stdout / stderr **两根不同的流**上是无法拼回的，这里不构造那种场景。）
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			// 汉字用码点生成（命令行里不出现字面量）；每个字都拆成「1 字节 + 2 字节」两笔写。
			const zhong = "Buffer.from([0xe4,0xb8,0xad])";
			const wen = "Buffer.from([0xe6,0x96,0x87])";
			const node = JSON.stringify(process.execPath);
			const started = registry.start({
				command: `${node} -e "const a=${zhong},b=${wen};process.stdout.write(a.subarray(0,1));process.stderr.write(b.subarray(0,1));setTimeout(()=>{process.stdout.write(a.subarray(1));process.stderr.write(b.subarray(1))},80)"`,
				cwd: dir,
			});
			await waitFor(() => registry.get(started.id)?.status !== "running", 12_000);
			const log = readFileSync(started.outputPath, "utf8");
			// 两笔写的先后可能被调度打乱，但两个字必须都在，且一个替换符都不该出现。
			expect(log).toContain("\u4e2d");
			expect(log).toContain("\u6587");
			expect(log).not.toContain("\ufffd");
			// 面板/工具读到的尾部也是同一份真值。
			const tail = registry.tail(started.id);
			expect(tail).toContain("\u4e2d");
			expect(tail).not.toContain("\ufffd");
		} finally {
			await registry.dispose();
		}
	});

	it("dispose 落真终态：随服务一起停掉的是 killed，不是下次启动对账里的「server restarted」", async () => {
		// 生因：`dispose()` 只杀进程树、从不 `finalize` ——   盘上留一条 `status:running` + pid，
		// 下次启动对账只能判成 failed（"server restarted before the task finished"），
		// 而事实是「随服务一起停掉的」（对应用户眼里就是 killed）。
		const dir = tmp();
		const onTerminal = vi.fn();
		const registry = new BgTaskRegistry({ dir: () => dir, onTerminal });
		const started = registry.start({ command: CMD.slow, cwd: dir });
		await waitFor(() => (registry.get(started.id)?.pid ?? 0) > 0);
		await registry.dispose();
		// 关服中只写盘、不外发：会话/通道正在拆，通知没人接。
		expect(onTerminal).not.toHaveBeenCalled();
		const meta = readTaskMetadata(taskPaths(dir, started.id).metadataPath);
		expect(meta?.status).toBe("killed");
		expect(meta?.reason).toBe("killed");
		expect(meta?.endTime).toBeTypeOf("number");
		// 下一次启动：认得这是终态，不再报「重启失联」。
		const again = new BgTaskRegistry({ dir: () => dir });
		try {
			expect(again.get(started.id)?.status).toBe("killed");
			expect(again.get(started.id)?.error).toBeUndefined();
		} finally {
			await again.dispose();
		}
	});

	it("进程自己退出、孙进程占住 stdout：按真实退出码收场，不永远 running", async (ctx) => {
		// 生因：`close` 要等「进程退出 + 三根 pipe 全关」，`cmd &` 这类命令把 stdout 留给孙进程，
		// `close` 可能永远不来 ⇒ 旧实现「pid 早没了、行还转着、终态通知永远不响」。本仓前台执行早就是
		// 「exit 定真值 + 1s 输出收尾」（docs/architecture-terminal.md），这里对齐同一口径。
		if (isWin) ctx.skip();
		const dir = tmp();
		const onTerminal = vi.fn();
		const registry = new BgTaskRegistry({ dir: () => dir, onTerminal });
		try {
			const started = registry.start({ command: "sleep 30 & echo started", cwd: dir });
			await waitFor(() => registry.get(started.id)?.status !== "running", 12_000);
			const done = registry.get(started.id);
			expect(done?.status).toBe("completed");
			expect(done?.exitCode).toBe(0);
			expect(done?.endTime).toBeTypeOf("number");
			// 收尾行与「停止收集输出」的说明都落在日志里（不静默截断）。
			const log = readFileSync(done!.outputPath, "utf8");
			expect(log).toContain("stopped collecting output");
			expect(log).toContain("completed exit=0");
			expect(onTerminal).toHaveBeenCalledTimes(1);
		} finally {
			await registry.dispose();
		}
	});

	it("signal 进来就已 abort：等待不抛 TDZ，任务按停止收场", async (ctx) => {
		// 生因：`finishWait` 里 `clearTimeout(timer)` 读的是一个还没初始化的 const，
		// 而 `signal.aborted` 为真时 `onAbort()` 会在 `setTimeout` 之前同步跑 ⇒ ReferenceError，
		// 工具调用拿到的是一条「Cannot access 'timer'」而不是「已中止」。
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			const started = registry.start({ command: CMD.slow, cwd: dir, foreground: true });
			const ac = new AbortController();
			ac.abort();
			const result = await registry.awaitCompletionOrTimeout(started.id, 10_000, ac.signal);
			expect(result.completed).toBe(false);
			await waitFor(() => registry.get(started.id)?.status !== "running", 12_000);
			expect(registry.get(started.id)?.status).toBe("killed");
		} finally {
			await registry.dispose();
		}
	});

	it("waitMs 超过 2^31 不被夹成 1ms（等待窗口不能当场消失）", async () => {
		// `setTimeout(>2^31-1)` 会被 Node 夹成 1ms：模型随手给个天文数字 waitMs，就会"秒超时转后台"。
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			const started = registry.start({ command: CMD.slow, cwd: dir, foreground: true });
			const waiting = registry.awaitCompletionOrTimeout(started.id, 2 ** 31 + 60_000);
			const outcome = await Promise.race([
				waiting.then(() => "settled"),
				new Promise((r) => setTimeout(() => r("still-waiting"), 500)),
			]);
			expect(outcome).toBe("still-waiting");
			registry.stop(started.id);
			await waiting;
		} finally {
			await registry.dispose();
		}
	});

	it("增量读按消费者分游标：两个读取方各读各的，不互相偷输出", async (ctx) => {
		if (isWin) ctx.skip();
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			// 先吐一段，然后挂住不退出（保证两次增量读之间没有新输出）。
			const started = registry.start({ command: "echo first; sleep 5; echo second", cwd: dir });
			await waitFor(() => registry.readNew(started.id, { advance: false, consumer: "probe" }).includes("first"));
			const a = registry.readNew(started.id, { consumer: "conv-a" });
			expect(a).toContain("first");
			// 另一个消费者没读过：同一份输出仍然回给它（曾经共用一条游标 → B 永远看不到 A 读过的部分）。
			expect(registry.readNew(started.id, { consumer: "conv-b" })).toContain("first");
			// 同一个消费者再读：只回新输出（此时没有新输出）。
			expect(registry.readNew(started.id, { consumer: "conv-a" })).toBe("");
		} finally {
			await registry.dispose();
		}
	});

	it("awaitFirstOutput 只回抬头之后的内容（没有输出就真的是空）", async (ctx) => {
		if (isWin) ctx.skip();
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			// `timeout=...` + `$ command` 是注册表自己写的抬头，不该被当成「命令已经打印了什么」。
			const quiet = registry.start({ command: "sleep 3", cwd: dir });
			expect(await registry.awaitFirstOutput(quiet.id, 300)).toBe("");
			const loud = registry.start({ command: "sleep 3; echo late", cwd: dir });
			expect(await registry.awaitFirstOutput(loud.id, 300)).toBe("");
		} finally {
			await registry.dispose();
		}
	});

	it("硬超时 → failed（不是用户停止）", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			const started = registry.start({ command: CMD.slow, cwd: dir, timeoutSec: 1 });
			await waitFor(() => registry.get(started.id)?.status !== "running", 12000);
			const done = registry.get(started.id);
			expect(done?.status).toBe("failed");
			expect(done?.error).toContain("timeout after 1s");
		} finally {
			await registry.dispose();
		}
	});

	it("终态只报告一次（onTerminal），带尾部输出", async () => {
		const dir = tmp();
		const onTerminal = vi.fn();
		const registry = new BgTaskRegistry({ dir: () => dir, onTerminal });
		try {
			const started = registry.start({ command: CMD.ok, cwd: dir });
			await waitFor(() => onTerminal.mock.calls.length > 0);
			expect(onTerminal).toHaveBeenCalledTimes(1);
			const [task, tail] = onTerminal.mock.calls[0];
			expect(task.id).toBe(started.id);
			expect(task.status).toBe("completed");
			expect(tail).toContain("bg-ok");
		} finally {
			await registry.dispose();
		}
	});

	it("空命令拒绝启动（不产生半截任务）", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			expect(() => registry.start({ command: "   ", cwd: dir })).toThrow();
			expect(registry.listAll()).toEqual([]);
		} finally {
			await registry.dispose();
		}
	});

	it("metadata 写进 <dir>/<id>.json，且能被重新读出来", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			const started = registry.start({ command: CMD.ok, cwd: dir, origin: "conv-1" });
			await waitFor(() => registry.get(started.id)?.status === "completed");
			const { metadataPath } = taskPaths(dir, started.id);
			// 终态与 metadata 落盘是两步（`finalize` 在 stream 关完后才 `persist`），且 running 阶段就已经写过一次：
			// 所以不能只等文件出现，要等到文件里的状态真变成终态。
			await waitFor(() => {
				try {
					return readTaskMetadata(metadataPath)?.status === "completed";
				} catch {
					return false;
				}
			});
			const raw = JSON.parse(readFileSync(metadataPath, "utf8"));
			expect(raw.version).toBe(1);
			const parsed = readTaskMetadata(metadataPath);
			expect(parsed).toMatchObject({ id: started.id, status: "completed", origin: "conv-1" });
		} finally {
			await registry.dispose();
		}
	});

	it("认不出的 metadata 版本/形状不被当作任务，也不被覆盖", () => {
		const dir = tmp();
		const path = join(dir, "abc123.json");
		writeFileSync(path, JSON.stringify({ version: 99, id: "abc123", status: "running" }));
		expect(readTaskMetadata(path)).toBeNull();
		expect(listTaskMetadata(dir)).toEqual([]);
		// 仍然原样躺在磁盘上（认不出就拒写、不写回）。
		expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(99);
	});
});

describe("重启对账", () => {
	it("上次还在跑的任务按 failed 收场，不接管 pid", () => {
		const dir = tmp();
		const { metadataPath, outputPath } = taskPaths(dir, "oldtask1");
		writeFileSync(outputPath, "[bg-task] started\n");
		writeFileSync(
			metadataPath,
			JSON.stringify({
				version: 1,
				id: "oldtask1",
				name: "old",
				command: "sleep 99",
				status: "running",
				cwd: dir,
				outputPath,
				metadataPath,
				startTime: 1_000,
				pid: process.pid,
				notified: false,
				bytesWritten: 0,
				timeoutSec: 0,
			}),
		);
		const registry = new BgTaskRegistry({ dir: () => dir });
		const recovered = registry.get("oldtask1");
		expect(recovered?.status).toBe("failed");
		expect(recovered?.error).toContain("server restarted");
		// 不接管：列表里没有「运行中」。
		expect(registry.list()).toEqual([]);
	});

	it("终态任务重启后照旧可读（状态原样保留）", () => {
		const dir = tmp();
		const { metadataPath, outputPath } = taskPaths(dir, "done1234");
		writeFileSync(outputPath, "done\n");
		writeFileSync(
			metadataPath,
			JSON.stringify({
				version: 1,
				id: "done1234",
				name: "done task",
				command: "echo done",
				status: "completed",
				cwd: dir,
				outputPath,
				metadataPath,
				startTime: 5_000,
				endTime: 6_000,
				exitCode: 0,
				notified: false,
				bytesWritten: 5,
				timeoutSec: 0,
			}),
		);
		const registry = new BgTaskRegistry({ dir: () => dir });
		const task = registry.get("done1234");
		expect(task).toMatchObject({ status: "completed", exitCode: 0 });
		expect(task?.bytesWritten).toBeGreaterThan(0);
	});
});

describe("一 dataDir 一份真值，客户端只是过滤视图（ClientJobs）", () => {
	it("两个客户端共用一份注册表，互相看不见对方的任务", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		const a = new ClientJobs(registry, "client-a");
		const b = new ClientJobs(registry, "client-b");
		try {
			const jobA = a.start({ command: CMD.ok, cwd: dir, label: "a 的任务" });
			await waitFor(() => a.get(jobA.id)?.status === "completed");
			expect(a.listAll().map((j) => j.id)).toEqual([jobA.id]);
			// B 看不见 A 的任务（读/停都当作不存在）。
			expect(b.listAll()).toEqual([]);
			expect(b.get(jobA.id)).toBeUndefined();
			expect(b.tail(jobA.id)).toBe("");
			expect(b.kill(jobA.id)).toBe(false);
			// 但真值里只有这一条（不是两份实例各存一份）。
			expect(registry.listAll().map((t) => t.id)).toEqual([jobA.id]);
			// 归属记在任务上，重启后仍然知道是谁起的。
			expect(registry.get(jobA.id)?.clientId).toBe("client-a");
		} finally {
			await registry.dispose();
		}
	});

	it("killAll 只停自己的任务（不跨客户端动手）", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		const a = new ClientJobs(registry, "client-a");
		const b = new ClientJobs(registry, "client-b");
		try {
			const jobA = a.start({ command: CMD.slow, cwd: dir });
			const jobB = b.start({ command: CMD.slow, cwd: dir });
			expect(a.killAll()).toEqual([jobA.id]);
			await waitFor(() => a.get(jobA.id)?.status !== "running", 9000);
			expect(a.get(jobA.id)?.status).toBe("killed");
			expect(b.get(jobB.id)?.status).toBe("running");
		} finally {
			await registry.dispose();
		}
	});

	it("视图按归一身份看得见过户前起的任务（孤儿运行时过户）", async () => {
		// 生因：过户只改了「活着的 clientId」，任务身上的 `clientId` 还是老 id；
		// 视图若只做字符串相等，过户前起的那批任务在面板上凭空消失、停止也当不存在。
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		const rebinds = new Map([["old-id", "new-id"]]);
		const canonicalize = (id: string): string => rebinds.get(id) ?? id;
		const view = new ClientJobs(registry, "new-id", canonicalize);
		const other = new ClientJobs(registry, "other-id", canonicalize);
		try {
			const job = registry.start({ command: CMD.ok, cwd: dir, clientId: "old-id" });
			await waitFor(() => view.get(job.id)?.status === "completed");
			expect(view.listAll().map((j) => j.id)).toEqual([job.id]);
			expect(view.get(job.id)?.id).toBe(job.id);
			// 归一不会把隔离打开：别人的 id 依然看不见。
			expect(other.listAll()).toEqual([]);
			expect(other.get(job.id)).toBeUndefined();
		} finally {
			await registry.dispose();
		}
	});

	it("视图 dispose 是空操作：客户端断线不能把别人的任务连根拔掉", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		const a = new ClientJobs(registry, "client-a");
		const b = new ClientJobs(registry, "client-b");
		try {
			const jobA = a.start({ command: CMD.slow, cwd: dir });
			await a.dispose();
			expect(registry.get(jobA.id)?.status).toBe("running");
			expect(b.listAll()).toEqual([]);
		} finally {
			await registry.dispose();
		}
	});
});

describe("宿主单例（backgroundTaskHost）", () => {
	it("不同 dataDir 各一份（互不做对方的重启对账），同一 dir 才复用", () => {
		const a = tmp();
		const b = tmp();
		resetBackgroundTaskHostForTests();
		try {
			const first = backgroundTaskHost(a);
			expect(backgroundTaskHost(a)).toBe(first);
			expect(currentBackgroundTaskHost(a)).toBe(first);
			const other = backgroundTaskHost(b);
			expect(other).not.toBe(first);
			expect(currentBackgroundTaskHost(b)).toBe(other);
		} finally {
			resetBackgroundTaskHostForTests();
		}
	});

	it("同一 dataDir 只建一份，后给的回调挂上而不覆盖未传的", () => {
		const dir = tmp();
		resetBackgroundTaskHostForTests();
		try {
			const first = backgroundTaskHost(dir);
			const second = backgroundTaskHost(dir, { onChange: () => {} });
			expect(second).toBe(first);
			expect(currentBackgroundTaskHost(dir)).toBe(first);
			// 目录单源：<dataDir>/bg-tasks
			expect(bgTasksDir(dir)).toBe(join(dir, "bg-tasks"));
		} finally {
			resetBackgroundTaskHostForTests();
		}
	});
});
