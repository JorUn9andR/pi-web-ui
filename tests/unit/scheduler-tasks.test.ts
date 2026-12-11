import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
	runBudgetMsFor,
	sameSessionFile,
	schedulerDbFile,
	schedulerHealth,
	SCHEDULER_OVERDUE_GRACE_MS,
	SCHEDULER_STUCK_MS,
	type SchedulerTaskView,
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

describe("等待预算按目标分工", () => {
	it("画布不受对话预算管：图有自己的 30 分钟 deadline 与人工「停止」", () => {
		expect(runBudgetMsFor({ target: "canvas" }, 900_000)).toBe(0);
		expect(runBudgetMsFor({ target: "conversation" }, 900_000)).toBe(900_000);
		expect(runBudgetMsFor({}, 900_000)).toBe(900_000);
	});
});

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

	it("单次画布执行完成后删除（ok=true），周期任务保留", async () => {
		const removed: string[] = [];
		const s = new SchedulerStore(dir, {
			executor: async () => ({ ok: true }),
			onTaskRemoved: (id) => {
				removed.push(id);
			},
		});
		await s.upsert({ ...BASE, id: "once", graphId: "graph-1", oneShot: true, kind: "interval", spec: String(60_000) });
		await s.upsert({ ...BASE, id: "repeat", graphId: "graph-1", kind: "interval", spec: String(60_000) });
		// 只有**槽位到点**才消费一次性槽位；手动「立即运行」是彩排（见「手动运行是彩排」）。
		const due = s.list().find((t) => t.id === "once")!.nextFire!;
		await s.tick(due + 1);
		await flushDisk(() => removed.length === 1 && !s.list().some((t) => t.id === "once"));
		expect(s.list().map((t) => t.id)).toEqual(["repeat"]);
		expect(removed).toEqual(["once"]);
	});

	it("单次任务失败不删：留着并暂停，用户看得到原因也能重试", async () => {
		const removed: string[] = [];
		const s = new SchedulerStore(dir, {
			executor: async () => ({ ok: false, error: "项目不存在" }),
			onTaskRemoved: (id) => {
				removed.push(id);
			},
		});
		await s.upsert({
			...BASE,
			id: "once-fail",
			graphId: "graph-1",
			oneShot: true,
			kind: "interval",
			spec: String(60_000),
		});
		const due = s.list()[0]!.nextFire!;
		await s.tick(due + 1);
		await flushDisk(() => s.list()[0]?.lastRun !== null && s.list()[0]?.running === false);
		const kept = s.list().find((t) => t.id === "once-fail");
		// 旧实现在不论成败都删：一次失败连任务带历史一起没，既无法重试也查不到原因。
		expect(kept).toMatchObject({ id: "once-fail", enabled: false });
		expect(kept?.lastRun).toMatchObject({ ok: false, error: "项目不存在" });
		expect(removed).toEqual([]);
	});

	describe("手动运行是彩排（不消费一次性槽位 / 不动相位）", () => {
		it("一次性任务：手动成功不删，原槽位还在", async () => {
			const s = new SchedulerStore(dir, { executor: async () => ({ ok: true }) });
			await s.upsert({
				...BASE,
				id: "remind",
				kind: "interval",
				spec: String(24 * 3600_000),
				oneShot: true,
			});
			const slot = s.list()[0]!.nextFire;
			expect((await s.runNow("remind")).ok).toBe(true);
			const kept = s.list()[0]!;
			expect(kept).toMatchObject({ id: "remind", enabled: true, nextFire: slot });
			expect(kept.lastRun).toMatchObject({ ok: true, manual: true });
		});

		it("一次性任务：手动失败也不把待触发的提醒暂停", async () => {
			const s = new SchedulerStore(dir, { executor: async () => ({ ok: false, error: "boom" }) });
			await s.upsert({
				...BASE,
				id: "remind-2",
				kind: "interval",
				spec: String(24 * 3600_000),
				oneShot: true,
			});
			await s.runNow("remind-2");
			expect(s.list()[0]).toMatchObject({ id: "remind-2", enabled: true });
			expect(s.list()[0]!.nextFire).not.toBeNull();
		});

		it("间隔任务：手动运行不改变重启后的相位（不再从手动时刻起算）", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const T0 = Date.parse("2026-03-01T00:00:00Z");
			vi.setSystemTime(T0);
			try {
				const s = new SchedulerStore(dir, { executor: async () => ({ ok: true }) });
				await s.upsert({ ...BASE, id: "drift", kind: "interval", spec: String(3600_000) });
				expect(s.list()[0]!.nextFire).toBe(T0 + 3600_000);
				vi.setSystemTime(T0 + 600_000);
				await s.runNow("drift");
				expect(s.list()[0]!.nextFire).toBe(T0 + 3600_000);
				const restarted = new SchedulerStore(dir, {});
				restarted.start();
				try {
					// 相位是落盘的（next_fire），不是从「最后一条运行 + 间隔」反推出来的。
					expect(restarted.list()[0]!.nextFire).toBe(T0 + 3600_000);
				} finally {
					restarted.stop();
				}
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("删除任务 = 停掉这一轮（scope 属于任务）", () => {
		it("remove() 中止在飞执行，槽位随之释放", async () => {
			let signal: AbortSignal | undefined;
			const s = new SchedulerStore(dir, {
				maxRunMs: 0,
				executor: (_task, ctx) =>
					new Promise((resolve) => {
						signal = ctx?.signal;
						ctx?.signal?.addEventListener("abort", () => resolve({ ok: false, error: "aborted" }), { once: true });
					}),
			});
			await s.upsert({ ...BASE, id: "del", kind: "interval", spec: String(60_000) });
			s.start();
			void s.runNow("del");
			await flushDisk(() => signal !== undefined);
			await s.remove("del");
			expect(signal?.aborted).toBe(true);
			await flushDisk(() => (s.runtimeState().runs ?? []).length === 0);
			expect(s.list()).toEqual([]);
			s.stop();
		});

		it("排队中的删除不会被一次触发复活", async () => {
			const s = new SchedulerStore(dir, { executor: async () => ({ ok: true }) });
			await s.upsert({ ...BASE, id: "race" });
			const deleting = s.remove("race");
			const running = s.runNow("race");
			const [, result] = await Promise.all([deleting, running]);
			expect(result.ok).toBe(false);
			expect(s.list()).toEqual([]);
		});

		it("引擎不认 abort 时，孤儿轮次仍被健康快照算成 stuck（不静默占槽位）", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const T0 = Date.parse("2026-04-01T00:00:00Z");
			vi.setSystemTime(T0);
			try {
				const s = new SchedulerStore(dir, { maxRunMs: 0, executor: () => new Promise(() => {}) });
				await s.upsert({ ...BASE, id: "stuck", kind: "interval", spec: String(60_000) });
				s.start();
				void s.runNow("stuck");
				await flushDisk(() => (s.runtimeState().runs ?? []).length === 1);
				await s.remove("stuck");
				expect(s.list()).toEqual([]);
				// 刚删：给它收尾的时间，不报。
				expect(schedulerHealth(s.list(), T0, s.runtimeState()).ok).toBe(true);
				const later = T0 + SCHEDULER_STUCK_MS + 1;
				const health = schedulerHealth(s.list(), later, s.runtimeState());
				expect(health.ok).toBe(false);
				expect(health.stats).toMatchObject({ running: 1, orphanRuns: 1, stuck: 1 });
				s.stop();
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("并发上限是资源边界（手动也不绕过）", () => {
		it("runNow 在槽位占满时如实拒绝", async () => {
			let release!: () => void;
			const s = new SchedulerStore(dir, {
				maxConcurrentRuns: 1,
				maxRunMs: 0,
				executor: () =>
					new Promise((resolve) => {
						release = () => resolve({ ok: true });
					}),
			});
			await s.upsert({ ...BASE, id: "a" });
			await s.upsert({ ...BASE, id: "b" });
			s.start();
			const first = s.runNow("a");
			await flushDisk(() => typeof release === "function");
			const second = await s.runNow("b");
			expect(second.ok).toBe(false);
			expect(second.error).toContain("并发上限");
			release();
			await first;
			s.stop();
		});
	});

	describe("编辑是 patch（只给 id + 一个字段）", () => {
		it("暂停 / 改名不需要重发整行", async () => {
			const s = new SchedulerStore(dir, { executor: async () => ({ ok: true }) });
			await s.upsert({ ...BASE, id: "p1", kind: "interval", spec: String(3600_000) });
			await s.upsert({ id: "p1", enabled: false });
			expect(s.list()[0]).toMatchObject({ id: "p1", enabled: false, nextFire: null });
			await s.upsert({ id: "p1", enabled: true, name: "改名" });
			expect(s.list()[0]).toMatchObject({ id: "p1", enabled: true, name: "改名" });
			expect(s.list()[0]!.nextFire).not.toBeNull();
		});
	});

	describe("任务库读不出来 ≠ 没有任务", () => {
		it("健康快照不 ok、启动告警如实说明", async () => {
			const s = new SchedulerStore(dir, { executor: async () => ({ ok: true }) });
			await s.upsert({ ...BASE, id: "keep-me" });
			writeFileSync(schedulerDbFile(dir), "this is not a sqlite database");
			const notices: string[] = [];
			const restarted = new SchedulerStore(dir, { notify: (_l, text) => notices.push(text) });
			restarted.start();
			try {
				expect(restarted.list()).toEqual([]);
				expect(notices.some((t) => t.includes("读取失败"))).toBe(true);
				const health = schedulerHealth(restarted.list(), Date.now(), restarted.runtimeState());
				expect(health.ok).toBe(false);
				expect(String(health.detail)).toContain("unreadable");
			} finally {
				restarted.stop();
			}
		});
	});

	describe("一次性任务错过槽位（停机期间）", () => {
		it("catchUp=skip：不重排、不静默改期，留记录并暂停", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const T0 = Date.parse("2026-05-01T00:00:00Z");
			vi.setSystemTime(T0);
			try {
				const executor = vi.fn(async () => ({ ok: true }));
				const s = new SchedulerStore(dir, { executor });
				await s.upsert({ ...BASE, id: "once-missed", kind: "interval", spec: String(30 * 60_000), oneShot: true });
				const slot = s.list()[0]!.nextFire!;
				// 停机 40 分钟：槽位已经过去。
				vi.setSystemTime(T0 + 40 * 60_000);
				const notices: string[] = [];
				const onChange = vi.fn();
				const restarted = new SchedulerStore(dir, {
					executor,
					notify: (_l, text) => notices.push(text),
					onChange,
				});
				restarted.start();
				try {
					const task = restarted.list()[0]!;
					expect(task.enabled).toBe(false);
					expect(task.nextFire).toBeNull();
					expect(task.lastRun).toMatchObject({ ok: false, scheduledFor: slot });
					expect(task.lastRun?.error).toContain("错过");
					expect(executor).not.toHaveBeenCalled();
					expect(notices.some((t) => t.includes("一次性提醒"))).toBe(true);
					// 「已暂停 + 留了一条错过记录」必须推给面板：不通知，界面会继续显示启用。
					expect(onChange).toHaveBeenCalled();
					await restarted.flush();
				} finally {
					restarted.stop();
				}
				// 再启动一次也不会被「复活」成未来槽位。
				const again = new SchedulerStore(dir, { executor });
				again.start();
				try {
					expect(again.list()[0]!.enabled).toBe(false);
					expect(again.list()[0]!.nextFire).toBeNull();
					expect(executor).not.toHaveBeenCalled();
				} finally {
					again.stop();
				}
			} finally {
				vi.useRealTimers();
			}
		});

		it("catchUp=once：启动补跑一次（成功即删）", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const T0 = Date.parse("2026-05-01T00:00:00Z");
			vi.setSystemTime(T0);
			try {
				const executor = vi.fn(async () => ({ ok: true }));
				const s = new SchedulerStore(dir, { executor });
				await s.upsert({
					...BASE,
					id: "once-catch",
					kind: "interval",
					spec: String(30 * 60_000),
					oneShot: true,
					catchUp: "once",
				});
				vi.setSystemTime(T0 + 40 * 60_000);
				const restarted = new SchedulerStore(dir, { executor });
				restarted.start();
				try {
					await flushDisk(() => !restarted.list().some((t) => t.id === "once-catch"));
					expect(executor).toHaveBeenCalledOnce();
					expect(restarted.list().some((t) => t.id === "once-catch")).toBe(false);
				} finally {
					restarted.stop();
				}
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("相位持久化（老库回退：跳过手动运行）", () => {
		it("没有 next_fire 的老行按「最后一条计划内槽位」反推，不被手动记录带偏", async () => {
			const interval = 3600_000;
			const s = new SchedulerStore(dir, {});
			await s.upsert({ ...BASE, id: "legacy", kind: "interval", spec: String(interval) });
			const slot = s.list()[0]!.nextFire!;
			// 老库形状：有运行历史（含一条更新的手动记录），没有 next_fire。
			const db = new DatabaseSync(schedulerDbFile(dir));
			try {
				db.prepare(
					"INSERT INTO scheduler_runs (task_id, at, ok, duration_ms, scheduled_for) VALUES (?, ?, ?, ?, ?)",
				).run("legacy", slot, 1, 5, slot);
				db.prepare(
					"INSERT INTO scheduler_runs (task_id, at, ok, duration_ms, scheduled_for, manual) VALUES (?, ?, ?, ?, ?, ?)",
				).run("legacy", slot + 600_000, 1, 5, slot + 600_000, 1);
				db.prepare("UPDATE scheduler_tasks SET next_fire = NULL, updated_at = ? WHERE id = ?").run(
					slot + 600_000,
					"legacy",
				);
			} finally {
				db.close();
			}
			const restarted = new SchedulerStore(dir, {});
			restarted.start();
			try {
				expect(restarted.list()[0]!.nextFire).toBe(slot + interval);
			} finally {
				restarted.stop();
			}
		});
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

	it("预算到点：请求停止 + 告警一次，执行器真停下后才释放槽位", async () => {
		let aborted = false;
		let finish!: () => void;
		const notices: string[] = [];
		const s = new SchedulerStore(dir, {
			maxRunMs: 30,
			executor: (_task, ctx) =>
				new Promise((resolve) => {
					ctx?.signal?.addEventListener("abort", () => {
						aborted = true;
					});
					finish = () => resolve({ ok: false, error: "任务已中止" });
				}),
			notify: (_level, text) => notices.push(text),
		});
		await s.upsert({ ...BASE, id: "hang-1", kind: "interval", spec: "60000" });
		const running = s.runNow("hang-1");
		await flushDisk(() => s.list()[0]!.running);
		await new Promise((r) => realSetTimeout(r, 60));
		expect(aborted).toBe(true);
		expect(notices.some((n) => n.includes("正在停止本轮"))).toBe(true);
		// 槽位属于「工作」，不属于「我们等不等它」：工作没结束就不许下一轮跑。
		expect(s.list()[0]!.running).toBe(true);
		finish();
		const res = await running;
		expect(res.ok).toBe(false);
		expect(res.error).toContain("执行超时");
		const view = s.list()[0]!;
		expect(view.running).toBe(false);
		expect(view.lastRun?.ok).toBe(false);
	});

	it("预算到点后下一槽位不会再起一轮：同一任务不会两轮并飞", async () => {
		let calls = 0;
		let release!: () => void;
		const s = new SchedulerStore(dir, {
			maxRunMs: 20,
			executor: async () => {
				calls++;
				await new Promise<void>((r) => (release = r));
				return { ok: true };
			},
		});
		await s.upsert({ ...BASE, id: "no-overlap", kind: "interval", spec: "60000" });
		const first = s.runNow("no-overlap");
		await flushDisk(() => s.list()[0]!.running);
		await new Promise((r) => realSetTimeout(r, 60));
		// 下一个槽位到了（真实的定时器就是这么干的）：预算过期 ≠ 可以再开一轮
		await s.tick(Date.now() + 120_000);
		await new Promise((r) => realSetTimeout(r, 20));
		expect(calls).toBe(1);
		expect(s.list()[0]!.running).toBe(true);
		release();
		await first;
		expect(calls).toBe(1);
	});

	it("运行中编辑任务不会抹掉 occurrence：重启对账的证据必须还在", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const s = new SchedulerStore(dir, {
			executor: async () => {
				await gate;
				return { ok: true };
			},
		});
		await s.upsert({ ...BASE, id: "occ-1", kind: "interval", spec: "60000" });
		const running = s.runNow("occ-1");
		await flushDisk(() => s.list()[0]!.running);
		// 面板编辑走同一条 upsert：只改名字，运行身份不属于可编辑字段。
		await s.upsert({ ...BASE, id: "occ-1", name: "改名", kind: "interval", spec: "60000" });
		const notices: string[] = [];
		const restarted = new SchedulerStore(dir, { notify: (_l, text) => notices.push(text) });
		restarted.start();
		try {
			expect(restarted.list()[0]).toMatchObject({ id: "occ-1", name: "改名" });
			expect(notices.some((n) => n.includes("没有留下结果记录"))).toBe(true);
		} finally {
			restarted.stop();
			release();
			await running;
		}
	});

	it("一次性任务跑着时不会被判成「顺延下个周期」", async () => {
		const notices: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const s = new SchedulerStore(dir, {
			executor: async () => {
				await gate;
				return { ok: true };
			},
			notify: (_level, text) => notices.push(text),
		});
		await s.upsert({ ...BASE, id: "once-run", kind: "interval", spec: "60000", oneShot: true });
		const running = s.runNow("once-run");
		await flushDisk(() => s.list()[0]!.running);
		await s.tick(Date.now() + 120_000);
		expect(notices.filter((n) => n.includes("顺延"))).toEqual([]);
		release();
		await running;
	});

	it("已投递（accepted）与已完成分开记录，重启后仍然是已投递", async () => {
		const notices: string[] = [];
		const s = new SchedulerStore(dir, {
			executor: async () => ({ ok: true, accepted: true, conversationId: "c-2" }),
			notify: (_level, text) => notices.push(text),
		});
		await s.upsert({ ...BASE, id: "acc-1" });
		const res = await s.runNow("acc-1");
		expect(res.accepted).toBe(true);
		expect(s.list()[0]!.lastRun).toMatchObject({ ok: true, accepted: true });
		expect(notices.some((n) => n.includes("已投递"))).toBe(true);
		const restarted = new SchedulerStore(dir, {});
		restarted.load();
		expect(restarted.list()[0]!.lastRun).toMatchObject({ ok: true, accepted: true });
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

	it("永不命中的 cron 表达式在校验期即被拒绝（不退化为 10s 空转）", () => {
		expect(() =>
			normalizeSchedulerInput({
				...BASE,
				kind: "cron",
				spec: "0 0 31 2 *",
			}),
		).toThrow(/不会触发|never fire/);
	});

	it("启动期 catchUp=once 遵循 maxConcurrentRuns 上限且记录原槽位时间", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-06-01T08:00:00.000Z"));
		try {
			let inFlight = 0;
			let maxObserved = 0;
			let release!: () => void;
			const gate = new Promise<void>((r) => (release = r));
			const s1 = new SchedulerStore(dir, { maxConcurrentRuns: 2 });
			await s1.upsert({ ...BASE, id: "cu-1", kind: "interval", spec: "60000", catchUp: "once" });
			await s1.upsert({ ...BASE, id: "cu-2", kind: "interval", spec: "60000", catchUp: "once" });
			await s1.upsert({ ...BASE, id: "cu-3", kind: "interval", spec: "60000", catchUp: "once" });
			await s1.flush();

			vi.advanceTimersByTime(120_000);

			const s2 = new SchedulerStore(dir, {
				maxConcurrentRuns: 2,
				executor: async () => {
					inFlight++;
					maxObserved = Math.max(maxObserved, inFlight);
					await gate;
					inFlight--;
					return { ok: true };
				},
			});
			s2.start();
			try {
				await vi.advanceTimersByTimeAsync(10);
				expect(maxObserved).toBe(2);
				release();
				await s2.flush();
			} finally {
				s2.stop();
			}
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("编辑不移动槽位（周期属于排期，不属于这次编辑）", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sched-edit-"));
	});
	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	});

	it("改名字 / 换模型不把间隔任务的相位推后；只有排期形状变了才从「现在」重新起算", async () => {
		const s = new SchedulerStore(dir, {});
		const interval = { ...BASE, id: "keep-1", kind: "interval" as const, spec: String(60 * 60_000) };
		await s.upsert(interval);
		const before = s.list()[0]!.nextFire;
		expect(before).toBeGreaterThan(Date.now());

		// 面板编辑：只改元数据（不带 kind/spec/timezone）→ 槽位一动不动。
		await s.upsert({ ...interval, name: "改名", model: "openai/gpt", description: "换个说法" });
		expect(s.list()[0]!.nextFire).toBe(before);

		// 排期形状真的变了 → 旧槽位不再属于新规则，从“现在”重新起算。
		await s.upsert({ ...interval, kind: "cron", spec: "*/5 * * * *" });
		const after = s.list()[0]!.nextFire;
		expect(after).not.toBe(before);
		expect(after!).toBeGreaterThan(Date.now());
	});

	it("停用 → 启用仍然从「现在」重新起算（暂停不是保留旧槽位的理由）", async () => {
		const s = new SchedulerStore(dir, {});
		const interval = { ...BASE, id: "toggle-1", kind: "interval" as const, spec: String(60 * 60_000) };
		await s.upsert(interval);
		const before = s.list()[0]!.nextFire;
		await s.setEnabled("toggle-1", false);
		await s.setEnabled("toggle-1", true);
		expect(s.list()[0]!.nextFire).not.toBe(before);
		expect(s.list()[0]!.nextFire!).toBeGreaterThan(Date.now());
	});
});

describe("换 Bot = 换汇报地址（不留死地址）", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sched-bot-"));
	});
	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	});

	it("改 botId 清掉旧地址，并把任务归为「自有对话」——否则它会永久无头且永不改绑", async () => {
		const s = new SchedulerStore(dir, { executor: async () => ({ ok: true }) });
		const bound = await s.upsert({
			...BASE,
			id: "bot-1",
			conversationId: "c-2",
			sessionFile: "/s/x.jsonl",
			botId: "bot-a",
		});
		expect(bound.ownConversation).toBe(false);

		const switched = await s.upsert({ ...BASE, id: "bot-1", botId: "bot-b" });
		expect(switched.conversationId).toBe("");
		expect(switched.sessionFile).toBe("");
		// 新 Bot 的对话还不存在：按「有就复用、没有就新建」重建，并允许执行器回写新地址。
		expect(switched.ownConversation).toBe(true);

		// 同样的 botId 再存一次不算换 Bot：地址（这里已经清空）不会被再次清理，也不会翻回去。
		const again = await s.upsert({ ...BASE, id: "bot-1", botId: "bot-b" });
		expect(again.ownConversation).toBe(true);
	});
});

describe("截断历史：取消被丢弃分支里创建的定时任务（#966）", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sched-reask-"));
	});
	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	});

	it("只取消「同转录 + 同 toolCallId + 还没启动」的任务；路径写法差异不再漏取消", async () => {
		const s = new SchedulerStore(dir, { executor: async () => ({ ok: true }) });
		const origin = (file: string, call: string) => ({ sessionFile: file, toolCallId: call });
		await s.upsert({ ...BASE, id: "drop-me", prompt: "p" }, origin("/s/a.jsonl", "call-1"));
		await s.upsert({ ...BASE, id: "started", prompt: "p" }, origin("/s/a.jsonl", "call-2"));
		await s.upsert({ ...BASE, id: "other-call", prompt: "p" }, origin("/s/a.jsonl", "call-9"));
		await s.upsert({ ...BASE, id: "other-file", prompt: "p" }, origin("/s/b.jsonl", "call-1"));

		// 「started」真跑过一次：有历史就不再算「未启动」。
		await s.runNow("started");
		const commit = vi.fn();

		// Windows 风格的反斜杠写法与正斜杠是同一份转录（同一支 sameSessionFile）。
		const removed = await s.cancelUnstartedFromCalls("\\s\\a.jsonl", new Set(["call-1", "call-2"]), commit);

		expect(removed).toBe(1);
		expect(commit).toHaveBeenCalledTimes(1);
		expect(
			s
				.list()
				.map((t) => t.id)
				.sort(),
		).toEqual(["other-call", "other-file", "started"]);
	});

	it("落盘取消成功但截断失败：把任务写回去，并如实说明两边都失败了", async () => {
		const s = new SchedulerStore(dir, { executor: async () => ({ ok: true }) });
		await s.upsert({ ...BASE, id: "restore-me", prompt: "p" }, { sessionFile: "/s/a.jsonl", toolCallId: "call-1" });

		await expect(
			s.cancelUnstartedFromCalls("/s/a.jsonl", new Set(["call-1"]), () => {
				throw new Error("transcript boom");
			}),
		).rejects.toThrow("transcript boom");

		expect(s.list().map((t) => t.id)).toEqual(["restore-me"]);
		const reloaded = new SchedulerStore(dir, {});
		reloaded.load();
		expect(reloaded.list().map((t) => t.id)).toEqual(["restore-me"]);
	});
});

describe("优雅停机：在飞执行的终态不丢", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sched-stop-"));
	});
	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	});

	it("stop() 之后 flush() 等这一轮把终态写进历史，重启不会误报「结果未知」", async () => {
		const marks: string[] = [];
		const s = new SchedulerStore(dir, {
			// 认 abort 的执行器：停机信号一到就收尾（真实引擎的同口径）。
			executor: (_task, ctx) =>
				new Promise((resolve) => {
					marks.push("exec");
					ctx?.signal?.addEventListener("abort", () => resolve({ ok: false, error: "任务已中止" }), { once: true });
				}),
			maxRunMs: 0,
		});
		await s.upsert({ ...BASE, id: "inflight", kind: "interval", spec: String(60 * 60_000) });
		// 根 scope 只有 start() 才建：没有它，stop() 的中止信号根本到不了这一轮。
		s.start();

		const running = s.runNow("inflight");
		// 运行位在第一个 await 之前就置上了：这里等到的可能是「已登记、还没进执行器」的窗口，
		// 正是旧实现会丢中止信号（只占着 running、scope 没绑到根）的那个窗口。两边都算覆盖。
		await flushDisk(() => s.list()[0]?.running === true);

		s.stop();
		await s.flush();
		await running;

		const notices: string[] = [];
		const next = new SchedulerStore(dir, { notify: (_level, text) => notices.push(text) });
		next.load();
		next.start();
		try {
			const task = next.list()[0]!;
			expect(task.running).toBe(false);
			expect(task.history[0]?.ok).toBe(false);
			expect(task.history[0]?.error).toContain("中止");
			// 终态已经记下：重启对账不该再报「本次触发没有结果记录」。
			expect(notices.some((t) => t.includes("结果未知"))).toBe(false);
		} finally {
			next.stop();
		}
	});

	it("flush(deadline) 不会把整个强制退出预算吃光：到点就交还写链", async () => {
		const s = new SchedulerStore(dir, {
			// 引擎不认 abort（卡在工具里）：只能靠预算上限收尾。
			executor: () => new Promise(() => {}),
			maxRunMs: 0,
		});
		await s.upsert({ ...BASE, id: "stuck-flush", kind: "interval", spec: String(60 * 60_000) });
		s.start();
		void s.runNow("stuck-flush");
		await flushDisk(() => s.list()[0]?.running === true);
		// 运行位带开始时间：健康快照靠它判「执行器一直没回来」。
		expect(typeof s.list()[0]?.runningSince).toBe("number");

		const started = Date.now();
		await s.flush(Date.now() + 40);
		// 缺省 drain 上限是 5s：拿到截止时刻就不能再等满。
		expect(Date.now() - started).toBeLessThan(1_000);
		s.stop();
	});
});

describe("重启不改相位（相位属于槽位，不属于 updatedAt）", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sched-restart-"));
	});
	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	});

	it("跑过一次之后被编辑 / 改绑（updatedAt 变新）再重启，间隔任务不从 updatedAt 重新起算", async () => {
		const interval = 60 * 60_000;
		const s = new SchedulerStore(dir, {});
		await s.upsert({ ...BASE, id: "phase-1", kind: "interval", spec: String(interval) });
		const slot = s.list()[0]!.nextFire!;

		// 模拟「这一轮真的跑过（历史里留下计划槽位）+ 之后 rebind / 改名把 updated_at 推新」：
		// 这就是重启时磁盘上的真实形状（`rebind` 记地址、`setEnabled`、面板编辑都会 bump updatedAt）。
		const db = new DatabaseSync(schedulerDbFile(dir));
		try {
			db.prepare("INSERT INTO scheduler_runs (task_id, at, ok, duration_ms, scheduled_for) VALUES (?, ?, ?, ?, ?)").run(
				"phase-1",
				slot,
				1,
				5,
				slot,
			);
			db.prepare("UPDATE scheduler_tasks SET updated_at = ? WHERE id = ?").run(slot + 10 * 60_000, "phase-1");
		} finally {
			db.close();
		}

		const restarted = new SchedulerStore(dir, {});
		restarted.start();
		try {
			// 相位只从槽位推进：next = slot + 1h；旧实现取 max(槽位, updatedAt) 会变成 slot + 1h + 10min。
			expect(restarted.list()[0]!.nextFire).toBe(slot + interval);
		} finally {
			restarted.stop();
		}
	});
});

describe("调度器健康快照", () => {
	const view = (over: Partial<SchedulerTaskView>) =>
		({
			id: "t",
			name: "t",
			enabled: true,
			running: false,
			nextFire: null,
			lastRun: null,
			history: [],
			...over,
		}) as SchedulerTaskView;
	const now = 10_000_000;

	it("到期且没在跑 = 不健康（定时器停摆）；在跑 / 未到期的长跑不算", () => {
		const overdue = schedulerHealth([view({ nextFire: now - SCHEDULER_OVERDUE_GRACE_MS - 1 })], now);
		expect(overdue.ok).toBe(false);
		expect(overdue.stats.overdue).toBe(1);
		expect(overdue.detail).toContain("overdue");

		// 长跑任务（running）自己的 nextFire 在跑的过程中就该在将来；即便不算，也只按 running 排除。
		expect(schedulerHealth([view({ nextFire: now - 1, running: true })], now).ok).toBe(true);
		// 宽限内（并发上限挤在后面）不报。
		expect(schedulerHealth([view({ nextFire: now - 60_000 })], now).ok).toBe(true);
		// 暂停的任务不参与判定。
		expect(schedulerHealth([view({ enabled: false, nextFire: 1 })], now).ok).toBe(true);
	});

	it("在飞太久没收尾 = 执行器没回来（预算只请求停止，不能证明它停了）", () => {
		const stuck = schedulerHealth([view({ running: true, runningSince: now - SCHEDULER_STUCK_MS - 1 })], now);
		expect(stuck.ok).toBe(false);
		expect(stuck.stats.stuck).toBe(1);
		expect(stuck.detail).toContain("stuck");
		// 刚起跑不算；老视图没有 runningSince 也不误判。
		expect(schedulerHealth([view({ running: true, runningSince: now - 60_000 })], now).ok).toBe(true);
		expect(schedulerHealth([view({ running: true })], now).ok).toBe(true);
	});

	it("任务自己失败另算一档：不把「任务坏了」说成「调度器坏了」", () => {
		const health = schedulerHealth(
			[
				view({ id: "a", nextFire: now + 60_000, lastRun: { at: now, ok: false, durationMs: 1 } }),
				view({ id: "b", nextFire: now + 60_000, lastRun: { at: now, ok: true, durationMs: 1 } }),
			],
			now,
		);
		expect(health.ok).toBe(true);
		expect(health.stats.lastRunFailed).toBe(1);
		expect(health.detail).toContain("2 task(s)");
	});
});

describe("同进程重启：上一代运行不占新一代的位", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sched-gen-"));
	});
	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	});

	it("stop() 释放运行位：上一代卡住的轮次不会让任务永久停摆", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-06-01T08:00:00.000Z"));
		try {
			let calls = 0;
			const s = new SchedulerStore(dir, {
				// 第一轮永不返回（引擎卡在工具里，忽略 abort）；之后恢复正常。
				executor: () => {
					calls += 1;
					return calls === 1 ? new Promise(() => {}) : Promise.resolve({ ok: true });
				},
			});
			await s.upsert({ ...BASE, id: "zombie", kind: "interval", spec: String(60_000) });
			s.start();
			await vi.advanceTimersByTimeAsync(70_000);
			expect(calls).toBe(1);
			expect(s.list()[0]?.running).toBe(true);

			s.stop();
			// 停止 = 所有在飞执行都已请求中止：槽位不能留给一个永远不会 settle 的旧轮次。
			expect(s.list()[0]?.running).toBe(false);

			s.start();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(calls).toBe(2);
			expect(s.list()[0]?.running).toBe(false);
			s.stop();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("任务数量上限", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sched-cap-"));
	});
	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	});

	it("到上限后不再新建；编辑已有任务照旧", async () => {
		const s = new SchedulerStore(dir, { maxTasks: 2 });
		await s.upsert({ ...BASE, id: "cap-1" });
		await s.upsert({ ...BASE, id: "cap-2" });
		await expect(s.upsert({ ...BASE, id: "cap-3" })).rejects.toThrow(/上限/);
		// 被拒的那次什么都不落：内存与磁盘都还是两条。
		expect(s.list()).toHaveLength(2);
		await s.upsert({ ...BASE, id: "cap-1", name: "改名" });
		expect(s.list().find((t) => t.id === "cap-1")?.name).toBe("改名");
	});
});

describe("改绑与目标切换", () => {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "sched-rebind-"));
	});
	afterEach(() => {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	});

	it("切到画布清掉旧汇报地址；切回对话按「自有对话」重新开始", async () => {
		const s = new SchedulerStore(dir, {});
		await s.upsert({ ...BASE, id: "swap", conversationId: "conv-1", sessionFile: "/tmp/a.jsonl" });
		await s.upsert({ ...BASE, id: "swap", target: "canvas", graphId: "g1" });
		const view = () => {
			const t = s.list()[0]!;
			return {
				target: t.target,
				conversationId: t.conversationId,
				sessionFile: t.sessionFile,
				ownConversation: t.ownConversation,
			};
		};
		// canvas 任务没有「汇报对话」：留着就是一个用户看不见、切回来却突然生效的旧绑定。
		expect(view()).toEqual({ target: "canvas", conversationId: "", sessionFile: "", ownConversation: false });
		await s.upsert({ ...BASE, id: "swap", target: "conversation" });
		expect(view()).toEqual({ target: "conversation", conversationId: "", sessionFile: "", ownConversation: true });
	});

	it("显式改绑到当前对话：ownConversation 一起翻回 false；重复/画布不改", async () => {
		const s = new SchedulerStore(dir, {});
		await s.upsert({ ...BASE, id: "rb-1" });
		expect(s.list()[0]!.ownConversation).toBe(true);
		expect(await s.rebind("rb-1", { conversationId: "c-9", sessionFile: "/tmp/u.jsonl", ownConversation: false })).toBe(
			true,
		);
		expect(s.list()[0]).toMatchObject({ conversationId: "c-9", sessionFile: "/tmp/u.jsonl", ownConversation: false });
		// 同样的绑定再点一次：不算变更（面板据此不重复提示成功）。
		expect(await s.rebind("rb-1", { conversationId: "c-9", sessionFile: "/tmp/u.jsonl", ownConversation: false })).toBe(
			false,
		);
		await s.upsert({ ...BASE, id: "rb-2", target: "canvas", graphId: "g2" });
		expect(await s.rebind("rb-2", { sessionFile: "/tmp/x.jsonl" })).toBe(false);
	});
});
