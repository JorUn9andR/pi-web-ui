import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	SchedulerStore,
	computeNextFire,
	describeIntervalMs,
	nextIntervalSlot,
	nextSlotFrom,
	normalizeSchedulerInput,
	sameSessionFile,
	schedulerDbFile,
} from "../../server/scheduler-tasks.js";

/**
 * 真实的 setTimeout（fake timers 会替换全局实现）：落盘改成异步后，触发循环与跑完收尾都要多等几轮
 * I/O 才能看到内存投影。断言前一律走它，别写死等固定轮数。
 */
const realSetTimeout = globalThis.setTimeout;
async function flushDisk(check: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => realSetTimeout(resolve, 1));
}

const BASE = {
	name: "每日巡检",
	cwd: process.platform === "win32" ? "C:\\tmp" : "/tmp",
	kind: "cron" as const,
	spec: "0 9 * * *",
	prompt: "审计依赖并报告",
};

describe("任务自有对话（有就用，没有就新建）", () => {
	let ownDir = "";
	beforeEach(() => {
		ownDir = mkdtempSync(join(tmpdir(), "sched-own-"));
	});
	afterEach(() => {
		try {
			rmSync(ownDir, { recursive: true, force: true });
		} catch {}
	});

	it("没地址的新任务 = 自有对话；编辑不带地址也不会把它翻成 false", async () => {
		const s = new SchedulerStore(ownDir, { executor: async () => ({ ok: true }) });
		const created = await s.upsert({ ...BASE, id: "own-1", prompt: "汇报" });
		expect(created.ownConversation).toBe(true);

		// 面板编辑走同一条 upsert（不带地址）：归一化不能靠输入猜，否则会把任务误判成「用户对话」。
		await s.upsert({ ...BASE, id: "own-1", name: "改名", prompt: "汇报" });
		expect(s.list().find((t) => t.id === "own-1")!.ownConversation).toBe(true);
	});

	it("从对话里建的任务不是自有：用户那条对话永不改绑", async () => {
		const s = new SchedulerStore(ownDir, { executor: async () => ({ ok: true }) });
		const bound = await s.upsert({
			...BASE,
			id: "bound-1",
			prompt: "汇报",
			conversationId: "c-2",
			sessionFile: process.platform === "win32" ? "C:\\s\\x.jsonl" : "/s/x.jsonl",
		});
		expect(bound.ownConversation).toBe(false);
	});

	it("「每次运行新建对话」默认关闭；打开后随任务持久化", async () => {
		const s = new SchedulerStore(ownDir, { executor: async () => ({ ok: true }) });
		const plain = await s.upsert({ ...BASE, id: "mode-1", prompt: "汇报" });
		expect(plain.newConversationPerRun).toBe(false);

		await s.upsert({ ...BASE, id: "mode-2", prompt: "汇报", newConversationPerRun: true });
		const reloaded = new SchedulerStore(ownDir);
		reloaded.load();
		expect(reloaded.list().find((t) => t.id === "mode-2")!.newConversationPerRun).toBe(true);

		// 面板编辑不带这个字段：保持原值（不能被静默重置）。
		await s.upsert({ ...BASE, id: "mode-2", name: "改名", prompt: "汇报" });
		expect(s.list().find((t) => t.id === "mode-2")!.newConversationPerRun).toBe(true);
	});

	it("重启后仍记住（SQLite 补列的老库也按「没地址 = 自有」恢复）", async () => {
		const s = new SchedulerStore(ownDir, { executor: async () => ({ ok: true }) });
		await s.upsert({ ...BASE, id: "own-2", prompt: "汇报" });
		const reloaded = new SchedulerStore(ownDir);
		reloaded.load();
		expect(reloaded.list().find((t) => t.id === "own-2")!.ownConversation).toBe(true);
	});
});

describe("槽位推进（周期不随执行时长漂移）", () => {
	const interval = { kind: "interval" as const, spec: String(60 * 60_000) };

	it("间隔任务从计划槽位推进一格，而不是从跑完时刻重新起算", () => {
		const slot = 1_000_000;
		// 跑完那一刻已经过了 5 分钟：下一格仍是 slot + 1h，不是 finish + 1h。
		expect(nextIntervalSlot(slot, 60 * 60_000, slot + 5 * 60_000)).toBe(slot + 60 * 60_000);
		expect(nextSlotFrom(interval, slot, slot + 5 * 60_000)).toBe(slot + 60 * 60_000);
	});

	it("超过一个周期时跳过错过的槽位（不补跑、不爆发）", () => {
		const slot = 1_000_000;
		expect(nextIntervalSlot(slot, 60 * 60_000, slot + 3 * 60 * 60_000 + 1)).toBe(slot + 4 * 60 * 60_000);
		expect(nextIntervalSlot(slot, 60 * 60_000, slot + 4 * 60 * 60_000)).toBe(slot + 5 * 60 * 60_000);
	});

	it("cron 同样从槽位推进：长跑不拖慢节奏", () => {
		const cron = { kind: "cron" as const, spec: "*/15 * * * *" };
		const slot = Date.parse("2026-06-01T08:00:00.000Z");
		expect(nextSlotFrom(cron, slot, slot + 2 * 60_000)).toBe(slot + 15 * 60_000);
		expect(nextSlotFrom(cron, slot, slot + 20 * 60_000)).toBe(slot + 30 * 60_000);
	});
});

describe("normalizeSchedulerInput", () => {
	it("旧任务默认对话，画布允许空输入并剥离会话和模型覆盖", async () => {
		expect(normalizeSchedulerInput(BASE).target).toBe("conversation");
		expect(() => normalizeSchedulerInput({ ...BASE, prompt: "" })).toThrow();
		const task = normalizeSchedulerInput({
			...BASE,
			graphId: "graph-1",
			prompt: "",
			conversationId: "c1",
			sessionFile: "/old",
			model: "invalid",
			thinkingLevel: "high",
		});
		expect(task).toMatchObject({
			target: "canvas",
			graphId: "graph-1",
			prompt: "",
			conversationId: "",
			sessionFile: "",
			model: "",
			thinkingLevel: "",
		});
		expect(normalizeSchedulerInput({ ...BASE, target: "conversation", graphId: "graph-1" }).graphId).toBeUndefined();
	});

	it("画布 graphId 必填并拒绝路径及非法目标", async () => {
		for (const graphId of ["", "..", ".", "../escape", "a/b", "a\\b", "a".repeat(65)]) {
			expect(() => normalizeSchedulerInput({ ...BASE, target: "canvas", graphId })).toThrow();
		}
		expect(() => normalizeSchedulerInput({ ...BASE, target: "invalid" as any })).toThrow();
	});
	it("cron 归一化（多余空白压缩）", async () => {
		const t = normalizeSchedulerInput({ ...BASE, spec: "  0  9  *  *  * " });
		expect(t.spec).toBe("0 9 * * *");
		expect(t.enabled).toBe(true);
		expect(t.catchUp).toBe("skip");
	});

	it("非法 cron 抛错", async () => {
		expect(() => normalizeSchedulerInput({ ...BASE, spec: "not a cron" })).toThrow();
		expect(() => normalizeSchedulerInput({ ...BASE, spec: "0 9 * *" })).toThrow();
	});

	it("interval 按毫秒归一化，过短拒绝", async () => {
		const t = normalizeSchedulerInput({ ...BASE, kind: "interval", spec: "3600000" });
		expect(t.spec).toBe("3600000");
		expect(() => normalizeSchedulerInput({ ...BASE, kind: "interval", spec: "1000" })).toThrow();
		expect(() => normalizeSchedulerInput({ ...BASE, kind: "interval", spec: "abc" })).toThrow();
	});

	it("必填缺失抛错（名称/cwd/prompt）", async () => {
		expect(() => normalizeSchedulerInput({ ...BASE, name: "  " })).toThrow();
		expect(() => normalizeSchedulerInput({ ...BASE, cwd: "" })).toThrow();
		expect(() => normalizeSchedulerInput({ ...BASE, prompt: "" })).toThrow();
	});

	it("prompt 超长拒绝（与 host.chat 同口径 8000）", async () => {
		expect(() => normalizeSchedulerInput({ ...BASE, prompt: "x".repeat(8001) })).toThrow();
	});

	it("模型格式校验（provider/id）", async () => {
		expect(normalizeSchedulerInput({ ...BASE, model: "openai/gpt-5" }).model).toBe("openai/gpt-5");
		expect(() => normalizeSchedulerInput({ ...BASE, model: "gpt-5" })).toThrow();
	});

	it("缺 id 自动生成合法 id", async () => {
		const t = normalizeSchedulerInput({ ...BASE });
		expect(t.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
	});

	it("issue #231：sessionFile 归一化（去空白/封顶，缺省空串）", async () => {
		expect(normalizeSchedulerInput({ ...BASE }).sessionFile).toBe("");
		expect(normalizeSchedulerInput({ ...BASE, sessionFile: "  /s/a.jsonl  " }).sessionFile).toBe("/s/a.jsonl");
	});

	it("issue #231：sameSessionFile 分隔符/大小写归一", async () => {
		expect(sameSessionFile("/a/b.jsonl", "/a/b.jsonl")).toBe(true);
		expect(sameSessionFile("C:\\a\\b.jsonl", "C:/a/b.jsonl")).toBe(true);
		expect(sameSessionFile("/a/b.jsonl", "/a/c.jsonl")).toBe(false);
		expect(sameSessionFile("", "")).toBe(false);
	});
});

describe("computeNextFire", () => {
	it("cron：每天 9 点从当天 8 点起算是今天 9 点", async () => {
		const from = new Date(2026, 8, 17, 8, 0, 0).getTime();
		const next = computeNextFire({ kind: "cron", spec: "0 9 * * *" }, from);
		const d = new Date(next!);
		expect(d.getHours()).toBe(9);
		expect(d.getMinutes()).toBe(0);
		expect(d.getDate()).toBe(17);
	});

	it("interval：fromMs + 毫秒", async () => {
		expect(computeNextFire({ kind: "interval", spec: "3600000" }, 1000)).toBe(3601000);
	});

	it("非法回 null", async () => {
		expect(computeNextFire({ kind: "cron", spec: "nope" }, Date.now())).toBeNull();
		expect(computeNextFire({ kind: "interval", spec: "0" }, Date.now())).toBeNull();
	});
});

describe("describeIntervalMs", () => {
	it("秒/分/时/天", async () => {
		expect(describeIntervalMs(30_000)).toBe("每 30 秒");
		expect(describeIntervalMs(3_600_000)).toBe("每 1 小时");
		expect(describeIntervalMs(7_200_000)).toBe("每 2 小时");
		expect(describeIntervalMs(86_400_000)).toBe("每 1 天");
	});
});

describe("SchedulerStore", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "scheduler-test-"));
	});
	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	});

	it("upsert → list → 持久化往返（新 Store 读盘）", async () => {
		const s = new SchedulerStore(dir, {});
		const task = await s.upsert({ ...BASE, id: "daily" });
		expect(task.id).toBe("daily");
		const views = s.list();
		expect(views).toHaveLength(1);
		expect(views[0]!.nextFire).toBeGreaterThan(Date.now());
		expect(views[0]!.running).toBe(false);

		const s2 = new SchedulerStore(dir, {});
		s2.load();
		expect(s2.list()).toHaveLength(1);
		expect(s2.list()[0]!.prompt).toBe("审计依赖并报告");
	});

	it("坏文件当空表（不抛错）", async () => {
		writeFileSync(schedulerDbFile(dir), "not-a-sqlite-db");
		const s2 = new SchedulerStore(dir, {});
		s2.load();
		expect(s2.list()).toHaveLength(0);
	});

	it("setEnabled 关 → nextFire 为 null；开 → 恢复", async () => {
		const s = new SchedulerStore(dir, {});
		await s.upsert({ ...BASE, id: "a" });
		await s.setEnabled("a", false);
		expect(s.list()[0]!.enabled).toBe(false);
		expect(s.list()[0]!.nextFire).toBeNull();
		await s.setEnabled("a", true);
		expect(s.list()[0]!.nextFire).toBeGreaterThan(Date.now());
	});

	it("remove 删任务；未知 id 回 false", async () => {
		const s = new SchedulerStore(dir, {});
		await s.upsert({ ...BASE, id: "a" });
		expect(await s.remove("nope")).toBe(false);
		expect(await s.remove("a")).toBe(true);
		expect(s.list()).toHaveLength(0);
	});

	it("issue #231：面板编辑（不带绑定字段）保留旧绑定，显式给空才清", async () => {
		const s = new SchedulerStore(dir, {});
		await s.upsert({ ...BASE, id: "a", conversationId: "c1", sessionFile: "/s/old.jsonl" });
		await s.upsert({ ...BASE, id: "a", name: "新名字" });
		expect(s.list()[0]!.name).toBe("新名字");
		expect(s.list()[0]!.conversationId).toBe("c1");
		expect(s.list()[0]!.sessionFile).toBe("/s/old.jsonl");
		await s.upsert({ ...BASE, id: "a", conversationId: "", sessionFile: "" });
		expect(s.list()[0]!.conversationId).toBe("");
		expect(s.list()[0]!.sessionFile).toBe("");
	});

	it("issue #231：rebind 只改绑定（不碰下次触发/历史），无变化免写盘", async () => {
		const s = new SchedulerStore(dir, {});
		await s.upsert({ ...BASE, id: "a", conversationId: "c1", sessionFile: "/s/old.jsonl" });
		const before = s.list()[0]!;
		const nextBefore = before.nextFire;
		expect(await s.rebind("a", { conversationId: "c1", sessionFile: "/s/old.jsonl" })).toBe(false);
		expect(await s.rebind("a", { conversationId: "c9" })).toBe(true);
		const after = s.list()[0]!;
		expect(after.conversationId).toBe("c9");
		expect(after.sessionFile).toBe("/s/old.jsonl");
		expect(after.nextFire).toBe(nextBefore);
		expect(await s.rebind("nope", { conversationId: "c1" })).toBe(false);
		const s2 = new SchedulerStore(dir, {});
		s2.load();
		expect(s2.list()[0]!.conversationId).toBe("c9");
	});

	it("issue #231：老文件无 sessionFile 照读（迁移到 SQLite 默认空串，不炸）", async () => {
		const legacyDir = mkdtempSync(join(tmpdir(), "sched-legacy-"));
		try {
			const now = Date.now();
			writeFileSync(
				join(legacyDir, "scheduler-tasks.json"),
				JSON.stringify({
					v: 1,
					tasks: {
						a: {
							...BASE,
							id: "a",
							conversationId: "c1",
							createdAt: now,
							updatedAt: now,
						},
					},
				}),
			);
			const s2 = new SchedulerStore(legacyDir, {});
			s2.load();
			expect(s2.list()).toHaveLength(1);
			expect(s2.list()[0]!.sessionFile).toBe("");
			expect(s2.list()[0]!.conversationId).toBe("c1");
		} finally {
			rmSync(legacyDir, { recursive: true, force: true });
		}
	});

	it("runNow 无 executor 记失败（不抛错）", async () => {
		const s = new SchedulerStore(dir, {});
		await s.upsert({ ...BASE, id: "a" });
		const r = await s.runNow("a");
		expect(r.ok).toBe(false);
		expect(s.list()[0]!.history).toHaveLength(1);
		expect(s.list()[0]!.lastRun!.ok).toBe(false);
	});

	it("runNow 调 executor 并记录成功 + 会话 id", async () => {
		const s = new SchedulerStore(dir, {
			executor: async () => ({ ok: true, conversationId: "conv-1" }),
		});
		await s.upsert({ ...BASE, id: "a" });
		const r = await s.runNow("a");
		expect(r.ok).toBe(true);
		const v = s.list()[0]!;
		expect(v.lastRun!.ok).toBe(true);
		expect(v.lastRun!.conversationId).toBe("conv-1");
		expect(v.lastRun!.manual).toBe(true);
	});

	it("运行记录带上会话文件，重读后仍能按文件打开历史对话", async () => {
		const sessionFile = process.platform === "win32" ? "C:\\tmp\\s.jsonl" : "/tmp/s.jsonl";
		const s = new SchedulerStore(dir, {
			executor: async () => ({ ok: true, conversationId: "conv-1", sessionFile }),
		});
		await s.upsert({ ...BASE, id: "a" });
		await s.runNow("a");
		expect(s.list()[0]!.lastRun!.sessionFile).toBe(sessionFile);

		const restored = new SchedulerStore(dir);
		restored.load();
		expect(restored.list()[0]!.history[0]).toMatchObject({ conversationId: "conv-1", sessionFile });
	});

	it("画布持久化、编辑保留目标、拒绝会话重绑定并保留运行历史", async () => {
		const s = new SchedulerStore(dir, {
			executor: async () => ({ ok: false, runId: "run-1", graphId: "graph-1", error: "paused" }),
		});
		await s.upsert({ ...BASE, id: "canvas", graphId: "graph-1", prompt: "" });
		await s.runNow("canvas");
		const restored = new SchedulerStore(dir);
		restored.load();
		expect(restored.list()[0]).toMatchObject({
			target: "canvas",
			graphId: "graph-1",
			lastRun: { target: "canvas", graphId: "graph-1", runId: "run-1", ok: false, error: "paused" },
		});
		expect(await restored.upsert({ ...BASE, id: "canvas", prompt: "" })).toMatchObject({
			target: "canvas",
			graphId: "graph-1",
		});
		expect(await restored.rebind("canvas", { conversationId: "c2", sessionFile: "/old" })).toBe(false);
		expect(await restored.upsert({ ...BASE, id: "canvas", target: "conversation" })).toMatchObject({
			target: "conversation",
			conversationId: "",
			sessionFile: "",
		});
		expect(restored.list()[0].graphId).toBeUndefined();
	});

	it("upsert 引用验证失败不保存或发布，load 不依赖工程可用性", async () => {
		const s = new SchedulerStore(dir, {
			validateTask: (task) => {
				if (task.graphId !== "exists") throw new Error("missing graph");
			},
		});
		await s.upsert({ ...BASE, id: "a", graphId: "exists" });
		const readDbGraphId = () => {
			const db = new DatabaseSync(schedulerDbFile(dir));
			try {
				return (db.prepare("SELECT graph_id FROM scheduler_tasks WHERE id = 'a'").get() as { graph_id: string })
					.graph_id;
			} finally {
				db.close();
			}
		};
		expect(readDbGraphId()).toBe("exists");
		await expect(s.upsert({ ...BASE, id: "a", graphId: "missing" })).rejects.toThrow("missing graph");
		expect(s.list()[0].graphId).toBe("exists");
		expect(readDbGraphId()).toBe("exists");
		const restored = new SchedulerStore(dir, {
			validateTask: () => {
				throw new Error("offline");
			},
		});
		restored.load();
		expect(restored.list()[0].graphId).toBe("exists");
	});

	it.each([true, false])("单次画布执行完成后删除（ok=%s），周期任务保留", async (ok) => {
		const removed: string[] = [];
		const s = new SchedulerStore(dir, {
			executor: async () => ({ ok }),
			onTaskRemoved: (id) => {
				removed.push(id);
			},
		});
		await s.upsert({ ...BASE, id: "once", graphId: "graph-1", oneShot: true });
		await s.upsert({ ...BASE, id: "repeat", graphId: "graph-1" });
		await s.runNow("once");
		await s.runNow("repeat");
		expect(s.list().map((t) => t.id)).toEqual(["repeat"]);
		expect(removed).toEqual(["once"]);
	});

	it("执行中 runNow 拒绝重入", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const s = new SchedulerStore(dir, {
			executor: async () => {
				await gate;
				return { ok: true };
			},
		});
		await s.upsert({ ...BASE, id: "a" });
		const first = s.runNow("a");
		const second = await s.runNow("a");
		expect(second.ok).toBe(false);
		release();
		await first;
	});

	it("issue #836: 定时任务触发瞬间立即推进 nextFire 到下一周期（面板不显示过期时间）", async () => {
		vi.useFakeTimers();
		try {
			let finishRun!: () => void;
			const gate = new Promise<void>((r) => (finishRun = r));
			const s = new SchedulerStore(dir, {
				executor: async () => {
					await gate;
					return { ok: true };
				},
			});
			await s.upsert({ ...BASE, id: "t1", kind: "interval", spec: "300000" });
			const next0 = s.list().find((t) => t.id === "t1")!.nextFire!;
			expect(next0).toBeDefined();

			vi.setSystemTime(next0);
			await s.tick(next0);
			const viewWhileRunning = s.list().find((t) => t.id === "t1")!;
			expect(viewWhileRunning.running).toBe(true);
			expect(viewWhileRunning.nextFire).toBe(next0 + 300000);

			finishRun();
			await vi.advanceTimersByTimeAsync(0);
			await flushDisk(() => !s.list().find((t) => t.id === "t1")!.running);
			const viewAfterRun = s.list().find((t) => t.id === "t1")!;
			expect(viewAfterRun.running).toBe(false);
			expect(viewAfterRun.nextFire).toBe(next0 + 300000);
		} finally {
			vi.useRealTimers();
		}
	});

	it("issue #836: 单次执行耗时超过任务间隔时，顺延下次触发且任务完成后继续正常调度", async () => {
		vi.useFakeTimers();
		try {
			let finishRun!: () => void;
			const gate = new Promise<void>((r) => (finishRun = r));
			const s = new SchedulerStore(dir, {
				executor: async () => {
					await gate;
					return { ok: true };
				},
			});
			await s.upsert({ ...BASE, id: "t1", kind: "interval", spec: "300000" });
			const next0 = s.list()[0]!.nextFire!;

			vi.setSystemTime(next0);
			await s.tick(next0);
			expect(s.list()[0]!.running).toBe(true);
			expect(s.list()[0]!.nextFire).toBe(next0 + 300000);

			vi.setSystemTime(next0 + 300000);
			await s.tick(next0 + 300000);
			const viewDelayed = s.list()[0]!;
			expect(viewDelayed.running).toBe(true);
			expect(viewDelayed.nextFire).toBe(next0 + 600000);

			vi.setSystemTime(next0 + 400000);
			finishRun();
			await vi.advanceTimersByTimeAsync(0);
			await flushDisk(() => !s.list()[0]!.running);
			expect(s.list()[0]!.running).toBe(false);
			// 周期锁在槽位上（下一格 next0+10min），不是「跑完时刻 + 间隔」：
			// 否则每次跑多久就往后拖多久，60 分钟的巡检跑 5 分钟会变成 65 分钟一格。
			expect(s.list()[0]!.nextFire).toBe(next0 + 600000);

			let secondRunStarted = false;
			(s as any).opts.executor = async () => {
				secondRunStarted = true;
				return { ok: true };
			};
			vi.setSystemTime(next0 + 700000);
			await s.tick(next0 + 700000);
			await vi.advanceTimersByTimeAsync(0);
			await flushDisk(() => secondRunStarted && !s.list()[0]!.running);
			expect(secondRunStarted).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("issue #836: 耗时任务在 tick 循环中不阻塞同批其他定时任务的触发", async () => {
		let finishA!: () => void;
		const gateA = new Promise<void>((r) => (finishA = r));
		let runBCount = 0;
		const s = new SchedulerStore(dir, {
			executor: async (task) => {
				if (task.id === "task-a") {
					await gateA;
					return { ok: true };
				}
				runBCount++;
				return { ok: true };
			},
		});
		await s.upsert({ ...BASE, id: "task-a", kind: "interval", spec: "300000" });
		await s.upsert({ ...BASE, id: "task-b", kind: "interval", spec: "300000" });
		const nextA = s.list().find((t) => t.id === "task-a")!.nextFire!;
		const nextB = s.list().find((t) => t.id === "task-b")!.nextFire!;

		await s.tick(Math.max(nextA, nextB));
		await new Promise((r) => setTimeout(r, 20));

		expect(s.list().find((t) => t.id === "task-a")!.running).toBe(true);
		expect(runBCount).toBe(1);

		finishA();
		await flushDisk(() => !s.list().find((t) => t.id === "task-a")!.running);
		expect(s.list().find((t) => t.id === "task-a")!.running).toBe(false);
	});

	it("issue #836: cron 任务触发瞬间推进 nextFire 且超长执行顺延时不损坏后续 cron 排期", async () => {
		let finishRun!: () => void;
		const gate = new Promise<void>((r) => (finishRun = r));
		const s = new SchedulerStore(dir, {
			executor: async () => {
				await gate;
				return { ok: true };
			},
		});
		await s.upsert({ ...BASE, id: "cron-1", kind: "cron", spec: "*/15 * * * *" });
		const next0 = s.list()[0]!.nextFire!;
		expect(next0).toBeDefined();

		await s.tick(next0);
		expect(s.list()[0]!.running).toBe(true);
		expect(s.list()[0]!.nextFire).toBe(next0 + 15 * 60 * 1000);

		await s.tick(next0 + 15 * 60 * 1000);
		expect(s.list()[0]!.nextFire).toBe(next0 + 30 * 60 * 1000);

		finishRun();
		await flushDisk(() => !s.list()[0]!.running);
		expect(s.list()[0]!.running).toBe(false);
		expect(s.list()[0]!.nextFire).toBe(next0 + 30 * 60 * 1000);
	});

	it("timezone：校验非法时区并按指定 IANA 时区计算下次触发", async () => {
		expect(() => normalizeSchedulerInput({ ...BASE, timezone: "Invalid/Zone" })).toThrow();
		const t = normalizeSchedulerInput({ ...BASE, timezone: "UTC" });
		expect(t.timezone).toBe("UTC");
		const from = Date.UTC(2026, 8, 20, 0, 0, 0);
		expect(computeNextFire(t, from)).toBe(Date.UTC(2026, 8, 20, 9, 0, 0));
		const sh = normalizeSchedulerInput({ ...BASE, timezone: "Asia/Shanghai" });
		expect(computeNextFire(sh, from)).toBe(Date.UTC(2026, 8, 20, 1, 0, 0));
	});

	it("并发上限：tick 超过 maxConcurrentRuns 时顺延剩余任务到下一次 tick", async () => {
		const started: string[] = [];
		const releases = new Map<string, () => void>();
		const s = new SchedulerStore(dir, {
			maxConcurrentRuns: 2,
			executor: (task) =>
				new Promise((resolve) => {
					started.push(task.id);
					releases.set(task.id, () => resolve({ ok: true }));
				}),
		});
		await s.upsert({ ...BASE, id: "t1", kind: "interval", spec: "60000" });
		await s.upsert({ ...BASE, id: "t2", kind: "interval", spec: "60000" });
		await s.upsert({ ...BASE, id: "t3", kind: "interval", spec: "60000" });
		const due = Math.max(...s.list().map((t) => t.nextFire!));

		await s.tick(due);
		await flushDisk(() => started.length === 2);
		expect(started).toEqual(["t1", "t2"]);

		// 释放 t1 后，下一次 tick 应补跑 t3
		releases.get("t1")!();
		await flushDisk(() => !s.list().find((t) => t.id === "t1")!.running);

		await s.tick(due);
		await flushDisk(() => started.length === 3);
		expect(started).toEqual(["t1", "t2", "t3"]);

		releases.get("t2")!();
		releases.get("t3")!();
		await flushDisk(() => s.list().every((t) => !t.running));
	});

	it("并发上限打满时重试退避到 ≥1s，不把定时器压成 0ms 空转", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-06-01T08:00:00.000Z"));
		const delays: number[] = [];
		const originalSetTimeout = globalThis.setTimeout;
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			fn: Parameters<typeof setTimeout>[0],
			ms?: number,
			...args: unknown[]
		) => {
			delays.push(Number(ms ?? 0));
			return originalSetTimeout(fn, ms, ...args);
		}) as unknown as typeof setTimeout);
		try {
			const s = new SchedulerStore(dir, {
				maxConcurrentRuns: 1,
				// 永不结束：第一轮就占满并发，剩下的任务只能等退避重看。
				executor: () => new Promise(() => {}),
			});
			await s.upsert({ ...BASE, id: "cap-1", kind: "interval", spec: String(60_000) });
			await s.upsert({ ...BASE, id: "cap-2", kind: "interval", spec: String(60_000) });
			const due = Math.max(...s.list().map((t) => t.nextFire!));
			vi.setSystemTime(due);
			s.start();
			try {
				await vi.advanceTimersByTimeAsync(10);
				// 当前一轮触发的定时器间隔：不能是 0/1ms（那会在并发满的时间里反复空转 tick）。
				expect(Math.max(...delays)).toBeGreaterThanOrEqual(1_000);
			} finally {
				s.stop();
			}
		} finally {
			spy.mockRestore();
			vi.useRealTimers();
		}
	});

	it("单次执行硬超时：卡死任务触发 AbortSignal、记失败并释放 running", async () => {
		let aborted = false;
		const s = new SchedulerStore(dir, {
			maxRunMs: 30,
			executor: (_task, ctx) =>
				new Promise(() => {
					ctx?.signal?.addEventListener("abort", () => {
						aborted = true;
					});
				}),
		});
		await s.upsert({ ...BASE, id: "hang-1", kind: "interval", spec: "60000" });
		const res = await s.runNow("hang-1");
		expect(res.ok).toBe(false);
		expect(res.error).toContain("超时");
		expect(aborted).toBe(true);
		const view = s.list()[0]!;
		expect(view.running).toBe(false);
		expect(view.lastRun?.ok).toBe(false);
	});

	it("单定时器按最近 nextFire 精确触发（无需 10s 轮询等待）", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-06-01T08:00:00.000Z"));
		try {
			const fired: string[] = [];
			const s = new SchedulerStore(dir, {
				executor: async (task) => {
					fired.push(task.id);
					return { ok: true };
				},
			});
			await s.upsert({ ...BASE, id: "exact-1", kind: "interval", spec: "75000" });
			s.start();
			try {
				await vi.advanceTimersByTimeAsync(74_999);
				expect(fired).toEqual([]);
				await vi.advanceTimersByTimeAsync(1);
				expect(fired).toEqual(["exact-1"]);
			} finally {
				s.stop();
			}
		} finally {
			vi.useRealTimers();
		}
	});
});
