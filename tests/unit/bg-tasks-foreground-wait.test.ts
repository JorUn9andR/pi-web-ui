/**
 * 回归：`bash({ waitMs })`（前台等待、超时才转后台）曾经把**每条命令**都登记成后台任务。
 *
 * 症状：顶栏「后台任务」面板里攒出上百条「已完成 · exit=0」，一条都不像用户起过的任务；
 * 自动清理只在阈值（默认关）后才删，于是面板长期堆着几十上百行。
 *
 * 根因：`runJobWithWait` 走的是同一份 `BgTaskRegistry`，`start()` 一落库就是一条后台任务记录；
 * 等待窗口内跑完的命令照样把终态记录留下面板与磁盘，还进 `maxRetained` 配额——
 * 而 `waitMs` 的语义是「先前台跑，跑不完才转后台」，跑完的那次结果已经随工具调用返回了。
 *
 * 这里钉住四件事：
 *   1. 等待窗口内跑完 → 不留记录、不留文件、不发终态通知（它从不是后台任务）；
 *   2. 等待窗口内**不**出现在面板列表里（只有真超时才 `promote` 成正式任务，退出时照旧通知）；
 *   3. 超时后才 promote 的任务照旧保留（运行中可见、终态可回看）；
 *   4. 上一进程死在前台调用里留下的 foreground 元数据，重启对账直接丢弃。
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BgTaskRegistry, ClientJobs } from "../../server/bg-tasks/index.js";
import { writeTaskMetadata } from "../../server/bg-tasks/durable.js";
import type { BgTaskSnapshot } from "../../server/bg-tasks/types.js";

const dirs: string[] = [];
function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "bg-fg-wait-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const isWin = process.platform === "win32";
const CMD = { ok: "echo fg-ok", slow: isWin ? "ping -n 30 127.0.0.1 > NUL" : "sleep 30" };

async function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`condition not met within ${timeoutMs}ms`);
}

interface Rig {
	registry: BgTaskRegistry;
	jobs: ClientJobs;
	terminal: BgTaskSnapshot[];
	progress: BgTaskSnapshot[];
}

function rig(dir = tmp(), opts: { clientId?: string; now?: () => number } = {}): Rig {
	const terminal: BgTaskSnapshot[] = [];
	const progress: BgTaskSnapshot[] = [];
	const registry = new BgTaskRegistry({
		dir: () => dir,
		...(opts.now ? { now: opts.now } : {}),
		onTerminal: (task) => terminal.push(task),
		onProgress: (task) => progress.push(task),
	});
	const jobs = opts.clientId ? new ClientJobs(registry, opts.clientId) : new ClientJobs(registry);
	return { registry, jobs, terminal, progress };
}

function files(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

describe("runJobWithWait：等完的命令不是后台任务", () => {
	it("窗口内跑完 → 不留记录/文件/终态通知", async () => {
		const dir = tmp();
		const { registry, jobs, terminal } = rig(dir);
		try {
			const res = await jobs.runJobWithWait({ command: CMD.ok, cwd: dir, label: "fg-ok" }, 10_000);
			expect(res.completed).toBe(true);
			expect(res.output).toContain("fg-ok");
			expect(registry.get(res.job.id)).toBeUndefined();
			expect(jobs.listAll()).toEqual([]);
			expect(terminal).toEqual([]);
			// 记录与日志一起删干净：没有 <id>.json / <id>.output 残骸。
			expect(files(dir)).toEqual([]);
		} finally {
			await registry.dispose();
		}
	});

	it("等待中的前台任务不列在面板里，也不发进度提醒", async () => {
		const dir = tmp();
		const { registry, jobs, progress } = rig(dir);
		try {
			const job = jobs.start({
				command: CMD.slow,
				cwd: dir,
				label: "slow",
				foreground: true,
				notificationTimeoutSec: 1,
			});
			// 运行中、但还不是「后台任务」：面板与列表都看不见它。
			expect(jobs.list()).toEqual([]);
			expect(jobs.listAll()).toEqual([]);
			await new Promise((r) => setTimeout(r, 1300));
			expect(progress).toEqual([]);
			await expect(jobs.killAndWait(job.id)).resolves.toMatchObject({ ok: true });
		} finally {
			await registry.dispose();
		}
	});

	it("超时仍在跑 → promote 成正式任务：面板可见，退出时通知一次", async () => {
		const { registry, jobs, terminal } = rig();
		try {
			const res = await jobs.runJobWithWait({ command: CMD.slow, cwd: tmp(), label: "slow" }, 150);
			expect(res.completed).toBe(false);
			// promote 之后它才是后台任务：运行中可见（面板要能停它、看实时日志）。
			const visible = jobs.listAll();
			expect(visible.map((job) => job.id)).toEqual([res.job.id]);
			expect(visible[0].status).toBe("running");

			await expect(jobs.killAndWait(res.job.id)).resolves.toMatchObject({ ok: true });
			await waitFor(() => terminal.length > 0);
			expect(terminal).toHaveLength(1);
			expect(terminal[0].id).toBe(res.job.id);
			// 终态照旧保留（面板可回看“刚才跑完的是什么”）。
			expect(jobs.listAll().map((job) => job.id)).toEqual([res.job.id]);
		} finally {
			await registry.dispose();
		}
	});

	it("promote 撞上「刚退出」也不丢通知（补发一次）", async () => {
		const dir = tmp();
		const { registry, jobs, terminal } = rig(dir);
		try {
			// 前台任务在超时判定后、promote 之前退出：finalize 按前台口径不报终态。
			const job = jobs.start({ command: CMD.ok, cwd: dir, label: "fg", foreground: true });
			await waitFor(() => registry.get(job.id)?.status === "completed");
			expect(terminal).toEqual([]);
			registry.promote(job.id);
			expect(terminal).toHaveLength(1);
			expect(terminal[0].id).toBe(job.id);
			expect(jobs.listAll().map((row) => row.id)).toEqual([job.id]);
			// 幂等：再 promote 一次不会重复通知。
			registry.promote(job.id);
			expect(terminal).toHaveLength(1);
		} finally {
			await registry.dispose();
		}
	});
});

describe("foreground 记录的落盘口径", () => {
	it("不写 metadata（只留输出文件，供等待期读尾）", async () => {
		const dir = tmp();
		const { registry, jobs } = rig(dir);
		try {
			const job = jobs.start({ command: CMD.slow, cwd: dir, label: "fg", foreground: true });
			await waitFor(() => files(dir).includes(`${job.id}.output`));
			await new Promise((r) => setTimeout(r, 100));
			expect(files(dir)).not.toContain(`${job.id}.json`);
			await expect(jobs.killAndWait(job.id)).resolves.toMatchObject({ ok: true });
		} finally {
			await registry.dispose();
		}
	});

	it("等待窗口里中止（ESC）→ aborted，记录与日志都不留，也不报「已转后台」", async () => {
		// 生因：中止分支以前既不 `forget` 也不 `promote` —— 进程被收了、记录留在内存里（面板看不见、
		// 要等 5min 宽限 + 下一次 finalize 才清），而工具回执照旧写「moved to background」。
		const dir = tmp();
		const { registry, jobs, terminal } = rig(dir);
		try {
			const ac = new AbortController();
			const waiting = jobs.runJobWithWait({ command: CMD.slow, cwd: dir, label: "fg-abort" }, 10_000, ac.signal);
			await waitFor(() => files(dir).some((name) => name.endsWith(".output")));
			ac.abort();
			const res = await waiting;
			expect(res.completed).toBe(false);
			expect(res.aborted).toBe(true);
			// 记录与两个文件都没了（`forget` 只收终态：先等进程收完）。
			expect(registry.get(res.job.id)).toBeUndefined();
			expect(files(dir)).toEqual([]);
			expect(jobs.listAll()).toEqual([]);
			expect(terminal).toHaveLength(0);
		} finally {
			await registry.dispose();
		}
	});

	it("重启对账丢弃 foreground 元数据（老版本落下的前台调用残骸）", async () => {
		const dir = tmp();
		// 老版本会把前台任务也落盘：��造一份，确认新内核不把它复活成一条「已完成」。
		const legacy = {
			id: "legacyfg01",
			name: "legacy",
			command: "echo legacy",
			status: "completed" as const,
			cwd: dir,
			outputPath: join(dir, "legacyfg01.output"),
			metadataPath: join(dir, "legacyfg01.json"),
			startTime: 1,
			endTime: 2,
			foreground: true as const,
			notified: false,
			bytesWritten: 0,
			timeoutSec: 0,
		};
		await writeTaskMetadata(legacy);
		expect(existsSync(legacy.metadataPath)).toBe(true);

		const registry = new BgTaskRegistry({ dir: () => dir });
		try {
			expect(registry.listAll()).toEqual([]);
			expect(existsSync(legacy.metadataPath)).toBe(false);
		} finally {
			await registry.dispose();
		}
	});
});
