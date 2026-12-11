/**
 * 落盘层（`server/bg-tasks/durable.ts`）的两条硬口径：
 *
 *  1. **增量读不丢字节**：游标单调、连续、按窗口分页；窗口边界对齐 UTF-8 字符起始。
 *     旧实现把窗口夹到文件尾并把 `next` 设成 `size` —— 中间那段静默消失（300KB 日志丢 45KB）。
 *  2. **无主输出要收掉**：前台等待任务不落 metadata，崩在等待窗口里就留下永远没人认领的 `.output`。
 */
import { appendFileSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	ORPHAN_OUTPUT_GRACE_MS,
	readFromOffset,
	sweepOrphanOutputs,
	taskPaths,
	writeTaskMetadata,
} from "../../server/bg-tasks/durable.js";
import { BgTaskRegistry } from "../../server/bg-tasks/registry.js";

const dirs: string[] = [];
function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "bg-durable-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 反复读到 `pending === 0`（模拟调用方一路追到底），返回拼起来的全文与页数。 */
function drain(path: string, offset = 0, maxBytes?: number): { text: string; pages: number; end: number } {
	let text = "";
	let next = offset;
	let pages = 0;
	for (;;) {
		const page = readFromOffset(path, next, maxBytes);
		text += page.text;
		next = page.next;
		pages++;
		if (page.pending <= 0 || pages > 1000) return { text, pages, end: next };
	}
}

describe("readFromOffset：一窗一窗读，一字节不丢", () => {
	it("大文件分页读完：首尾标记都在，游标停到文件末尾", () => {
		const dir = tmp();
		const path = join(dir, "big.output");
		const body = `HEAD-MARKER\n${"x".repeat(300 * 1024)}\nTAIL-MARKER\n`;
		writeFileSync(path, body);

		const all = drain(path);
		expect(all.text).toContain("HEAD-MARKER");
		expect(all.text).toContain("TAIL-MARKER");
		expect(all.end).toBe(statSync(path).size);
		expect(all.pages).toBeGreaterThan(1);
		// 拼起来必须与原文逐字节一致（窗口边界不能吞也不能重复）。
		expect(all.text).toBe(body);
	});

	it("单次读取只回一窗，并如实报告 pending（不静默跳到文件尾）", () => {
		const dir = tmp();
		const path = join(dir, "big.output");
		const body = `${"a".repeat(300 * 1024)}TAIL`;
		writeFileSync(path, body);

		const first = readFromOffset(path, 0);
		expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(256 * 1024);
		expect(first.next).toBeLessThan(statSync(path).size);
		expect(first.pending).toBe(statSync(path).size - first.next);
		expect(first.text).not.toContain("TAIL");

		const second = readFromOffset(path, first.next);
		expect(second.text).toContain("TAIL");
		expect(second.pending).toBe(0);
	});

	it("窗口边界不切坏 UTF-8：中文按整字返回，不出现替换符", () => {
		const dir = tmp();
		const path = join(dir, "cn.output");
		// 每个汉字 3 字节：窗口 1000 字节必然切在字中间，正是要靠边界对齐来兜。
		const body = "汉".repeat(2000);
		writeFileSync(path, body);

		const all = drain(path, 0, 1000);
		expect(all.pages).toBeGreaterThan(1);
		expect(all.text).toBe(body);
		expect(all.text.includes("\uFFFD")).toBe(false);
	});

	it("文件被截短时游标回落到真实末尾（不当成「有新输出」）", () => {
		const dir = tmp();
		const path = join(dir, "cut.output");
		writeFileSync(path, "short");
		expect(readFromOffset(path, 4096)).toEqual({ text: "", next: 5, pending: 0 });
	});
});

describe("registry.readNew：没读完就明说还剩多少", () => {
	it("两窗追完 300KB：首尾都在，第二窗不再提示 pending", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		const job = registry.start({
			command: `${process.execPath} -e "setTimeout(()=>{}, 30000)"`,
			cwd: dir,
			foreground: true,
		});
		try {
			appendFileSync(job.outputPath, `${"y".repeat(300 * 1024)}TAIL-MARKER\n`);
			const first = registry.readNew(job.id);
			expect(first).toContain("more bytes pending");
			const second = registry.readNew(job.id);
			expect(second).not.toContain("more bytes pending");
			expect(second).toContain("TAIL-MARKER");
		} finally {
			await registry.stopAndWait(job.id);
			await registry.dispose();
		}
	}, 20_000);
});

describe("无主输出清理", () => {
	it("没有 metadata 的旧 output 收掉；有 metadata 的、以及刚建的都留着", async () => {
		const dir = tmp();
		const registry = new BgTaskRegistry({ dir: () => dir });
		const job = registry.start({
			command: `${process.execPath} -e "setTimeout(()=>{}, 30000)"`,
			cwd: dir,
		});
		await sleep(300);

		// 前台任务残骸：只有 .output，没有 .json，且已久（模拟上一进程崩在等待窗口里）。
		const orphan = taskPaths(dir, "orphan1");
		writeFileSync(orphan.outputPath, "leftover\n");
		const old = (Date.now() - ORPHAN_OUTPUT_GRACE_MS * 4) / 1000;
		utimesSync(orphan.outputPath, old, old);
		// 刚建的无主 output：宽限期内不碰（同目录可能还有另一份注册表在写）。
		const fresh = taskPaths(dir, "orphan2");
		writeFileSync(fresh.outputPath, "just now\n");

		const removed = sweepOrphanOutputs(dir, { staleBefore: Date.now() - ORPHAN_OUTPUT_GRACE_MS });
		expect(removed).toEqual(["orphan1"]);
		expect(readdirSync(dir)).not.toContain("orphan1.output");
		expect(readdirSync(dir)).toContain("orphan2.output");
		// 有 metadata 的任务输出永远不动（它是面板回看的证据）。
		expect(readdirSync(dir)).toContain(`${job.id}.output`);
		await registry.stopAndWait(job.id);
		await registry.dispose();
	}, 20_000);

	it("重启对账时顺手收掉旧的无主 output", async () => {
		const dir = tmp();
		const orphan = taskPaths(dir, "crash1");
		writeFileSync(orphan.outputPath, "crashed mid-wait\n");
		const old = (Date.now() - ORPHAN_OUTPUT_GRACE_MS * 4) / 1000;
		utimesSync(orphan.outputPath, old, old);
		// 一条真的「上次跑到哪」的终态记录：必须留下。
		const kept = taskPaths(dir, "kept1");
		writeFileSync(kept.outputPath, "ok\n");
		await writeTaskMetadata({
			id: "kept1",
			name: "kept",
			command: "echo ok",
			status: "completed",
			cwd: dir,
			outputPath: kept.outputPath,
			metadataPath: kept.metadataPath,
			startTime: Date.now() - 60_000,
			endTime: Date.now() - 59_000,
			exitCode: 0,
			notified: false,
			bytesWritten: 3,
			timeoutSec: 0,
		});

		const registry = new BgTaskRegistry({ dir: () => dir });
		await sleep(200);
		const files = readdirSync(dir);
		expect(files).not.toContain("crash1.output");
		expect(files).toContain("kept1.output");
		expect(registry.get("kept1")?.status).toBe("completed");
		await registry.dispose();
	}, 20_000);
});
