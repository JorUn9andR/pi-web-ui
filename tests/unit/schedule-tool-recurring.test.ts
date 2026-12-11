import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeScheduleTool, taskLine, type ScheduleToolHost } from "../../server/schedule-agent-tool.js";
import { SchedulerStore, type SchedulerTaskView } from "../../server/scheduler-tasks.js";

/**
 * `recurring` 的缺省由**排期形状**定（`server/schedule-agent-tool.ts`）：
 * - cron 天然是周期 → 缺省周期；
 * - 延迟（`in 30m` / `30m`）天然是一次 → 缺省一次性；
 * - 显式 `recurring` 覆盖两边。
 *
 * 旧实现一律 `oneShot = !recurring`，于是 `schedule("0 9 * * *")` 建出来的是「跑一次就自删」的任务——
 * 模型不传 recurring 是最常见的情况，用户只会看到「每天 9 点的报告只来过一次」。
 */

let dir = "";
let store: SchedulerStore;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "piweb-sched-recurring-"));
	store = new SchedulerStore(dir, { executor: async () => ({ ok: true }) });
});

afterEach(() => {
	store.stop();
	rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function create(params: Record<string, unknown>): Promise<{ oneShot: boolean; kind: string }> {
	const host: ScheduleToolHost = { store: () => store, cwd: () => dir, activeConversationId: () => "c7" };
	const tool = makeScheduleTool(host, "c7", () => "zh");
	const result = (await tool.execute(
		"call-1",
		{ action: "create", prompt: "汇报", ...params } as never,
		undefined,
		undefined,
		{
			cwd: dir,
		} as never,
	)) as { details?: { task?: { id: string; oneShot: boolean; kind: string } } };
	const task = store.list().find((t) => t.id === result.details?.task?.id);
	expect(task, "任务应当已落库").toBeDefined();
	return { oneShot: task!.oneShot, kind: task!.kind };
}

async function exec(params: Record<string, unknown>): Promise<{ text: string }> {
	const host: ScheduleToolHost = { store: () => store, cwd: () => dir, activeConversationId: () => "c7" };
	const tool = makeScheduleTool(host, "c7", () => "zh");
	const res = (await tool.execute("call-2", params as never, undefined, undefined, { cwd: dir } as never)) as {
		content?: { text?: string }[];
	};
	return { text: res.content?.[0]?.text ?? "" };
}

describe("schedule 工具的 update（按 id 改已有任务）", () => {
	it("只改给了的字段，不重建任务", async () => {
		await create({ schedule: "0 9 * * *", label: "日报" });
		const before = store.list()[0]!;
		const res = await exec({
			action: "update",
			id: before.id,
			schedule: "in 2h",
			prompt: "新指令",
			label: "改名",
			timezone: "Asia/Tokyo",
			recurring: true,
		});
		const after = store.list().find((t) => t.id === before.id)!;
		expect(store.list()).toHaveLength(1);
		expect(after.id).toBe(before.id);
		expect(after.createdAt).toBe(before.createdAt);
		expect(after).toMatchObject({
			name: "改名",
			prompt: "新指令",
			kind: "interval",
			spec: String(2 * 60 * 60_000),
			timezone: "Asia/Tokyo",
			oneShot: false,
		});
		expect(res.text).toContain("已更新");
	});

	it("能暂停 / 恢复，不删任务也不清历史", async () => {
		await create({ schedule: "0 9 * * *", label: "暂停我" });
		const id = store.list()[0]!.id;
		await exec({ action: "update", id, enabled: false });
		expect(store.list()[0]).toMatchObject({ enabled: false, nextFire: null });
		await exec({ action: "update", id, enabled: true });
		expect(store.list()[0]!.enabled).toBe(true);
		expect(store.list()[0]!.nextFire).not.toBeNull();
	});

	it("未知 id 不新建任务；空 patch 明确拒绝", async () => {
		await create({ schedule: "0 9 * * *" });
		const before = store.list().length;
		const missing = await exec({ action: "update", id: "nope" });
		expect(missing.text).toContain("没有 id=nope");
		expect(store.list()).toHaveLength(before);
		const id = store.list()[0]!.id;
		const empty = await exec({ action: "update", id });
		expect(empty.text).toContain("没有要改的字段");
	});

	it("清空时区 / 材料要显式给空值", async () => {
		await create({ schedule: "0 9 * * *", timezone: "UTC", materials: ["a.md"] });
		const id = store.list()[0]!.id;
		await exec({ action: "update", id, timezone: "", materials: [] });
		expect(store.list()[0]!.timezone).toBeUndefined();
		expect(store.list()[0]!.materials).toBeUndefined();
	});
});

describe("schedule 工具的 recurring 缺省", () => {
	it("cron 缺省是周期（不是跑完自删）", async () => {
		expect(await create({ schedule: "0 9 * * *" })).toEqual({ oneShot: false, kind: "cron" });
	});

	it("延迟缺省是一次性", async () => {
		expect(await create({ schedule: "in 30m" })).toEqual({ oneShot: true, kind: "interval" });
		expect(await create({ schedule: "45m" })).toEqual({ oneShot: true, kind: "interval" });
	});

	it("显式 recurring 覆盖两边的缺省", async () => {
		expect(await create({ schedule: "0 9 * * *", recurring: false })).toEqual({ oneShot: true, kind: "cron" });
		expect(await create({ schedule: "in 10m", recurring: true })).toEqual({ oneShot: false, kind: "interval" });
	});

	it("创建回执把「一次 / 周期」告诉模型（用户不会看到静默自删）", async () => {
		const host: ScheduleToolHost = { store: () => store, cwd: () => dir, activeConversationId: () => "c7" };
		const tool = makeScheduleTool(host, "c7", () => "zh");
		const once = (await tool.execute(
			"call-2",
			{ action: "create", schedule: "in 5m", prompt: "提醒" } as never,
			undefined,
			undefined,
			{
				cwd: dir,
			} as never,
		)) as { content: { text: string }[] };
		expect(once.content[0]!.text).toContain("单次");
		const every = (await tool.execute(
			"call-3",
			{ action: "create", schedule: "*/30 * * * *", prompt: "巡检" } as never,
			undefined,
			undefined,
			{
				cwd: dir,
			} as never,
		)) as { content: { text: string }[] };
		expect(every.content[0]!.text).toContain("周期");
	});
});

const taskView = (over: Partial<SchedulerTaskView> = {}): SchedulerTaskView => ({
	id: "task-1",
	name: "日报",
	description: "",
	cwd: "/proj",
	kind: "cron",
	spec: "0 9 * * *",
	prompt: "汇报",
	enabled: true,
	model: "",
	thinkingLevel: "",
	catchUp: "skip",
	conversationId: "",
	sessionFile: "",
	oneShot: false,
	ownConversation: false,
	newConversationPerRun: false,
	engine: "pi",
	createdAt: 1,
	updatedAt: 1,
	nextFire: null,
	lastRun: null,
	history: [],
	running: false,
	...over,
});

describe("schedule 工具 list 的汇报目标标签", () => {
	it("标签跟投递策略说实话：「每次新建」/ 任务自有对话 / 用户对话 / 首次建对话 各说各的", () => {
		expect(taskLine(taskView({ newConversationPerRun: true, sessionFile: "/s.jsonl" }), "zh")).toContain("每次新建");
		expect(taskLine(taskView({ ownConversation: true, sessionFile: "/s.jsonl" }), "zh")).toContain("任务对话");
		expect(taskLine(taskView({ sessionFile: "/s.jsonl" }), "zh")).toContain("汇报→原对话");
		// 没地址但有自有对话 = 第一次运行会建一条，不该说「无头执行」。
		expect(taskLine(taskView({ ownConversation: true }), "zh")).toContain("新建任务对话");
		expect(taskLine(taskView(), "zh")).toContain("无头");
	});
});
