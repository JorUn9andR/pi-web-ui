/**
 * 回归：面板底部「自动清理」对**已结束的后台任务**曾经无效。
 *
 * 症状：面板攒到 200 条「已完成 · exit=0」，设置成「闲置 30 分钟」也一条都不掉。
 * 根因：`bgAutoCleanupMin` 只被端口行的 `cleanStale()` 消费（那套已删除），
 * 面板上的已完成行是 `BgTaskRegistry` 的终态 job 行（只有条数上限 `maxRetained` 兜底），
 * 从不参与时间阈值清理。同一个面板、同一个闲置语义，就不该有两套阈值。
 *
 * 这里钉住三件事：
 *   1. 注册表按**结束时间**过期终态记录（运行中的不动、文件一起删、批量只触发一次 onChange）；
 *   2. 视图层只过期**本客户端看得见**的记录（别人的任务不许被我的清理扫掉）；
 *   3. `BackgroundRows.cleanup()` 是自动清理的唯一入口：删到期终态记录，一条 notice 说清。
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BgTaskRegistry, ClientJobs } from "../../server/bg-tasks/index.js";
import { BackgroundRows } from "../../server/bg-servers.js";
import type { ServerMessage } from "../../server/protocol.js";

const dirs: string[] = [];
function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "bg-jobs-clean-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const isWin = process.platform === "win32";
const CMD = { ok: "echo bg-ok", slow: isWin ? "ping -n 30 127.0.0.1 > NUL" : "sleep 30" };

async function waitFor(check: () => boolean, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 30));
	}
	throw new Error(`condition not met within ${timeoutMs}ms`);
}

describe("BgTaskRegistry.pruneTerminalOlderThan", () => {
	it("按结束时间过期终态记录：未到期不动，到期连 metadata 带输出一起删", async () => {
		const dir = tmp();
		const clock = Date.now();
		let changes = 0;
		const registry = new BgTaskRegistry({ dir: () => dir, now: () => clock, onChange: () => changes++ });
		try {
			const job = registry.start({ command: CMD.ok, cwd: dir });
			await waitFor(() => registry.get(job.id)?.status !== "running");
			const snap = registry.get(job.id)!;
			expect(snap.status).toBe("completed");
			expect(changes).toBeGreaterThan(0);

			const threshold = 30 * 60_000;
			// 结束才 1 分钟：留着（终态可回看）。
			expect(registry.pruneTerminalOlderThan(threshold, { now: clock + 60_000 })).toEqual([]);
			expect(registry.get(job.id)).toBeTruthy();

			// 结束超 30 分钟：删掉，文件也不留。
			const before = changes;
			expect(registry.pruneTerminalOlderThan(threshold, { now: clock + threshold + 60_000 })).toEqual([job.id]);
			expect(registry.get(job.id)).toBeUndefined();
			expect(existsSync(snap.metadataPath)).toBe(false);
			expect(existsSync(snap.outputPath)).toBe(false);
			// 批量过期只推一帧（逐条 forget 会刷 N 次面板）。
			expect(changes - before).toBe(1);
		} finally {
			await registry.dispose();
		}
	});

	it("运行中的任务永不过期；阈值非法则什么都不做", async () => {
		const dir = tmp();
		const clock = Date.now();
		const registry = new BgTaskRegistry({ dir: () => dir, now: () => clock });
		try {
			const job = registry.start({ command: CMD.slow, cwd: dir });
			expect(job.status).toBe("running");
			expect(registry.pruneTerminalOlderThan(30 * 60_000, { now: clock + 24 * 3600_000 })).toEqual([]);
			expect(registry.get(job.id)?.status).toBe("running");
			expect(registry.pruneTerminalOlderThan(0, { now: clock + 24 * 3600_000 })).toEqual([]);
			expect(registry.pruneTerminalOlderThan(Number.NaN)).toEqual([]);
			registry.stop(job.id);
		} finally {
			await registry.dispose();
		}
	});
});

describe("ClientJobs.pruneTerminalOlderThan（按客户端收窄）", () => {
	it("只过期自己看得见的终态记录，别人的任务不动", async () => {
		const dir = tmp();
		const clock = Date.now();
		const registry = new BgTaskRegistry({ dir: () => dir, now: () => clock });
		try {
			const viewA = new ClientJobs(registry, "client-a");
			const viewB = new ClientJobs(registry, "client-b");
			const jobA = viewA.start({ command: CMD.ok, cwd: dir });
			const jobB = viewB.start({ command: CMD.ok, cwd: dir });
			await waitFor(() => registry.get(jobA.id)?.status !== "running" && registry.get(jobB.id)?.status !== "running");

			const future = clock + 60 * 60_000;
			expect(viewA.pruneTerminalOlderThan(30 * 60_000, { now: future })).toEqual([jobA.id]);
			expect(viewA.listAll()).toEqual([]);
			expect(viewB.listAll().map((j) => j.id)).toEqual([jobB.id]);
		} finally {
			await registry.dispose();
		}
	});
});

describe("BackgroundRows.cleanup 是自动清理的唯一入口", () => {
	function makeTracker(pruneFinishedJobs?: (thresholdMs: number) => string[]) {
		const frames: ServerMessage[] = [];
		const notices: ServerMessage[] = [];
		const tracker = new BackgroundRows({
			emit: (msg) => (msg.type === "notice" ? notices.push(msg) : frames.push(msg)),
			flushSnapshot: () => {},
			isDisposed: () => false,
			...(pruneFinishedJobs ? { pruneFinishedJobs } : {}),
		});
		return { tracker, frames, notices };
	}

	function infoTexts(notices: ServerMessage[]): string[] {
		return notices.flatMap((m) => (m.type === "notice" && m.level === "info" ? [m.text] : []));
	}

	it("按阈值删已结束的 job 记录：返回 job: 前缀标识，并推一帧", async () => {
		const calls: number[] = [];
		const { tracker, frames, notices } = makeTracker((thresholdMs) => {
			calls.push(thresholdMs);
			return ["job-1", "job-2"];
		});

		expect(await tracker.cleanup(30 * 60_000, { manual: false })).toEqual(["job:job-1", "job:job-2"]);
		expect(calls).toEqual([30 * 60_000]);
		// 有行被删就要推帧，否则面板不会掉行（这正是原来「看起来无效」的一半）。
		expect(frames.some((m) => m.type === "bg_servers")).toBe(true);
		const text = infoTexts(notices).join("|");
		expect(text).toContain("2 条已完成后台任务");
		expect(text).toContain("30 分钟");
	});

	it("手动清理没有可清的东西也要说清楚", async () => {
		const { tracker, notices } = makeTracker(() => []);
		expect(await tracker.cleanup(15 * 60_000, { manual: true })).toEqual([]);
		const text = infoTexts(notices).join("|");
		expect(text).toContain("没有需要清理的后台任务");
		expect(text).toContain("运行中的任务不算");
	});
});
