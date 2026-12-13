/**
 * `bg_task` 工具面的单源（`server/bg-tasks/tool-face.ts`）。
 *
 * 守的是「同一个工具在两种引擎下语义一致」这条：
 *   · `job:` 前缀只剥一次（面板给 `job:<id>`，模型可能给裸 id）；
 *   · **停就是真的停**：`killJob` 必须 await 并如实回报（universal 桥以前是 `Boolean(promise)` 恒真）；
 *   · 增量读的游标按 `consumer` 分开（两个对话各读各的）。
 */
import { describe, expect, it, vi } from "vitest";
import { backgroundToolFace, cleanJobId } from "../../server/bg-tasks/index.js";
import type { BackgroundJobsPort, BgTaskSnapshot } from "../../server/bg-tasks/index.js";

function snapshot(over: Partial<BgTaskSnapshot> = {}): BgTaskSnapshot {
	return {
		id: "abc123",
		pid: 4242,
		command: "npm run dev",
		name: "dev",
		status: "running",
		cwd: "/tmp/ws",
		outputPath: "/tmp/ws/.bg/abc123.output",
		metadataPath: "/tmp/ws/.bg/abc123.json",
		startTime: 1_000,
		notified: false,
		bytesWritten: 0,
		timeoutSec: 0,
		exitCode: null,
		...over,
	};
}

function fakePort(job: BgTaskSnapshot, over: Partial<BackgroundJobsPort> = {}) {
	const killAndWait = vi.fn(async () => ({ ok: false, exited: false, timedOut: true }));
	const readNew = vi.fn(() => "delta");
	const writeInput = vi.fn(() => ({ ok: true }));
	const port: BackgroundJobsPort = {
		start: vi.fn(() => job),
		list: () => (job.status === "running" ? [job] : []),
		listAll: () => [job],
		get: (id) => (id === job.id ? job : undefined),
		tail: vi.fn(() => "tail"),
		readNew,
		writeInput,
		awaitFirstOutput: async () => "",
		awaitCompletionOrTimeout: async () => ({ completed: true, tail: "" }),
		runJobWithWait: async () => ({ completed: true, job, output: "" }),
		kill: vi.fn(() => true),
		forget: vi.fn(() => true),
		killAndWait,
		killAll: vi.fn(() => []),
		dispose: vi.fn(),
		...over,
	};
	return { port, killAndWait, readNew, writeInput };
}

describe("cleanJobId：前缀只在工具面剥一次", () => {
	it("带前缀 / 裸 id / 多余空白都归一到注册表 id", () => {
		expect(cleanJobId("job:abc123")).toBe("abc123");
		expect(cleanJobId("abc123")).toBe("abc123");
		expect(cleanJobId("  job:abc123  ")).toBe("abc123");
		expect(cleanJobId("")).toBe("");
	});
});

describe("工具面：kill 一定 await，不报假成功", () => {
	it("停不掉时如实回 ok:false + timedOut，并且传下去的是归一后的 id", async () => {
		const { port, killAndWait } = fakePort(snapshot());
		const face = backgroundToolFace(port);

		// 旧实现（universal 桥）：`{ ok: Boolean(promise) }` → 恒 true，工具会说「已停止」。
		await expect(face.killJob("job:abc123")).resolves.toEqual({ ok: false, timedOut: true });
		expect(killAndWait).toHaveBeenCalledWith("abc123");
	});

	it("停成功时 ok:true", async () => {
		const { port } = fakePort(snapshot(), {
			killAndWait: async () => ({ ok: true, exited: true, timedOut: false }),
		});
		await expect(backgroundToolFace(port).killJob("abc123")).resolves.toEqual({ ok: true, timedOut: false });
	});
});

describe("工具面：status / send_input", () => {
	it("status 认带前缀的 id，增量读把 consumer 原样交给注册表", () => {
		const { port, readNew } = fakePort(snapshot());
		const res = backgroundToolFace(port).getJobStatus("job:abc123", 20, {
			incremental: true,
			consumer: "conv-7",
		});
		expect(res).toMatchObject({ ok: true, incremental: true, tail: "delta" });
		expect(readNew).toHaveBeenCalledWith("abc123", { advance: true, consumer: "conv-7" });
	});

	it("找不到的任务回 ok:false（不编一条行）", () => {
		const { port } = fakePort(snapshot());
		expect(backgroundToolFace(port).getJobStatus("nope")).toMatchObject({ ok: false });
	});

	it("send_input 同样归一前缀", () => {
		const { port, writeInput } = fakePort(snapshot());
		expect(backgroundToolFace(port).sendJobInput("job:abc123", "y\n")).toEqual({ ok: true });
		expect(writeInput).toHaveBeenCalledWith("abc123", "y\n");
	});

	it("端口不支持 stdin 时明确拒绝（不假装写入）", () => {
		const { port } = fakePort(snapshot(), { writeInput: undefined });
		expect(backgroundToolFace(port).sendJobInput("abc123", "y\n")).toMatchObject({ ok: false });
	});

	it("listJobs 只回注册表视图里的任务（不是面板行）", () => {
		const { port } = fakePort(snapshot());
		expect(backgroundToolFace(port).listJobs()).toHaveLength(1);
	});
});
