import { describe, expect, it } from "vitest";
import type { CanvasGraphSummary, CanvasNode, SchedulerTaskView } from "../../web/src/types";
import {
	blankDraft,
	canvasScheduleDraft,
	canSaveDraft,
	draftFromTask,
	rebindMessage,
	runOpenMessage,
	taskInputFromDraft,
	viewableRun,
} from "../../web/src/components/SchedulerPanel";

const graphs = [{ id: "graph-1", name: "Daily workflow" }] as CanvasGraphSummary[];
const canvasDraft = () => ({ ...blankDraft("/project"), name: "Daily", target: "canvas" as const, graphId: "graph-1" });

function existingTask(overrides: Partial<SchedulerTaskView> = {}): SchedulerTaskView {
	return {
		id: "task-1",
		name: "Daily",
		description: "",
		cwd: "/project",
		kind: "cron",
		spec: "0 9 * * *",
		prompt: "",
		model: "provider/model",
		thinkingLevel: "high",
		enabled: true,
		catchUp: "skip",
		conversationId: "",
		sessionFile: "",
		oneShot: false,
		newConversationPerRun: false,
		engine: "pi",
		createdAt: 1,
		updatedAt: 1,
		nextFire: null,
		lastRun: null,
		history: [],
		running: false,
		...overrides,
	};
}

describe("每次运行新建对话（可选）", () => {
	it("草稿默认关闭；往返都带上这个开关", () => {
		expect(blankDraft("/p").newConversationPerRun).toBe(false);
		const draft = { ...blankDraft("/p"), name: "日报", prompt: "汇报", newConversationPerRun: true };
		expect(taskInputFromDraft(draft).newConversationPerRun).toBe(true);
		expect(draftFromTask(existingTask({ newConversationPerRun: true })).newConversationPerRun).toBe(true);
		expect(draftFromTask(existingTask()).newConversationPerRun).toBe(false);
	});
});

describe("单次任务与 cron 时区（可选）", () => {
	it("草稿默认：不是单次、跟随本地时区；往返都带上", () => {
		expect(blankDraft("/p").oneShot).toBe(false);
		expect(blankDraft("/p").timezone).toBe("");
		const draft = { ...blankDraft("/p"), name: "提醒", prompt: "开会", oneShot: true, timezone: "Asia/Tokyo" };
		expect(taskInputFromDraft(draft)).toMatchObject({ oneShot: true, timezone: "Asia/Tokyo" });
		expect(draftFromTask(existingTask({ oneShot: true, timezone: "UTC" }))).toMatchObject({
			oneShot: true,
			timezone: "UTC",
		});
	});

	it("清空时区要显式给空串（服务端是 patch：省略 = 不改）", () => {
		const draft = { ...draftFromTask(existingTask({ timezone: "UTC" })), timezone: "" };
		expect(taskInputFromDraft(draft)).toMatchObject({ timezone: "" });
	});
});

describe("材料（可选）", () => {
	it("草稿默认空；往返保留；清空要显式给空数组", () => {
		expect(blankDraft("/p").materials).toEqual([]);
		const draft = { ...blankDraft("/p"), name: "日报", prompt: "汇报", materials: [" a.md ", "", "docs/b.md"] };
		expect(taskInputFromDraft(draft).materials).toEqual(["a.md", "docs/b.md"]);
		expect(draftFromTask(existingTask({ materials: ["docs/a.md"] })).materials).toEqual(["docs/a.md"]);
		expect(
			taskInputFromDraft({ ...draftFromTask(existingTask({ materials: ["a.md"] })), materials: [] }).materials,
		).toEqual([]);
	});
});

describe("执行引擎（可选）", () => {
	it("草稿默认 pi；引擎随草稿往返", () => {
		expect(blankDraft("/p").engine).toBe("pi");
		expect(taskInputFromDraft({ ...blankDraft("/p"), name: "日报", prompt: "汇报", engine: "claude" }).engine).toBe(
			"claude",
		);
		expect(draftFromTask(existingTask({ engine: "dsh" })).engine).toBe("dsh");
		expect(draftFromTask(existingTask()).engine).toBe("pi");
	});
});

describe("scheduler panel targets", () => {
	it("prefills the reusable canvas editor from a cron anchor", () => {
		const node: CanvasNode = {
			id: "cron-node",
			title: "Morning report",
			role: "cron",
			x: 0,
			y: 0,
			engine: "pi",
			model: "",
			cwd: "/reports",
			useWorktree: false,
			status: "idle",
			instruction: "Prepare the report",
			config: { cron: "0 9 * * *", triggerId: "trigger_1" },
		};
		const draft = canvasScheduleDraft("graph-1", node, "/fallback");
		expect(draft).toMatchObject({
			target: "canvas",
			graphId: "graph-1",
			name: "Morning report",
			cwd: "/reports",
			cron: "0 9 * * *",
			preset: "custom",
			prompt: "Prepare the report",
		});
		expect(taskInputFromDraft(draft)).toMatchObject({ target: "canvas", graphId: "graph-1", cwd: "/reports" });
		expect(taskInputFromDraft(draft)).not.toHaveProperty("triggerId");
	});

	it("preserves canvas targets and graph IDs when editing existing tasks", () => {
		const draft = draftFromTask(existingTask({ target: "canvas", graphId: "graph-1" }));
		const input = taskInputFromDraft(draft);
		expect(input).toMatchObject({ id: "task-1", target: "canvas", graphId: "graph-1", cwd: "/project", prompt: "" });
		expect(input).not.toHaveProperty("model");
		expect(input).not.toHaveProperty("thinkingLevel");
	});

	it("keeps legacy conversation tasks as conversations", () => {
		const draft = draftFromTask(existingTask({ prompt: "Inspect dependencies" }));
		expect(draft.target).toBe("conversation");
		expect(taskInputFromDraft(draft)).toMatchObject({
			target: "conversation",
			model: "provider/model",
			thinkingLevel: "high",
		});
		expect(canSaveDraft(draft, [], false)).toBe(true);
		expect(canSaveDraft({ ...draft, prompt: "  " }, [], false)).toBe(false);
	});

	it("accepts blank canvas input but requires a loaded, valid graph and run base", () => {
		const draft = canvasDraft();
		expect(canSaveDraft(draft, graphs, false)).toBe(true);
		expect(canSaveDraft(draft, graphs, true)).toBe(false);
		expect(canSaveDraft(draft, [], false)).toBe(false);
		expect(canSaveDraft({ ...draft, graphId: "" }, graphs, false)).toBe(false);
		expect(canSaveDraft({ ...draft, cwd: " " }, graphs, false)).toBe(false);
	});

	it("retains an unavailable graph ID for display while refusing to save it", () => {
		const draft = draftFromTask(existingTask({ target: "canvas", graphId: "deleted-graph" }));
		expect(draft.graphId).toBe("deleted-graph");
		expect(canSaveDraft(draft, graphs, false)).toBe(false);
	});

	it("drops the canvas graph when switching to a conversation and restores conversation overrides", () => {
		const draft = {
			...canvasDraft(),
			target: "conversation" as const,
			prompt: "Inspect",
			model: "p/m",
			thinkingLevel: "low",
		};
		expect(taskInputFromDraft(draft)).toMatchObject({ target: "conversation", model: "p/m", thinkingLevel: "low" });
		expect(taskInputFromDraft(draft)).not.toHaveProperty("graphId");
	});
});

describe("scheduler panel: 打开某次运行的对话", () => {
	it("取最近一次能打开的运行（会话 id 或会话文件任一有就行）", () => {
		const task = existingTask({
			history: [
				{ at: 300, ok: true, durationMs: 1000 },
				{ at: 200, ok: true, durationMs: 1000, sessionFile: "/sessions/a.jsonl" },
				{ at: 100, ok: true, durationMs: 1000, conversationId: "c1" },
			],
		});
		expect(viewableRun(task)?.at).toBe(200);
		expect(viewableRun(existingTask({ history: [{ at: 1, ok: true, durationMs: 1 }] }))).toBeNull();
	});

	it("画布任务不给对话入口", () => {
		const task = existingTask({
			target: "canvas",
			graphId: "graph-1",
			history: [{ at: 1, ok: true, durationMs: 1, conversationId: "c1" }],
		});
		expect(viewableRun(task)).toBeNull();
	});

	it("消息带上会话 id 与会话文件（缺哪个就不带哪个）", () => {
		expect(
			runOpenMessage("task-1", { at: 1, ok: true, durationMs: 1, conversationId: "c1", sessionFile: "/a.jsonl" }),
		).toEqual({
			type: "open_scheduled_conversation",
			taskId: "task-1",
			conversationId: "c1",
			sessionFile: "/a.jsonl",
		});
		expect(runOpenMessage("task-1", { at: 1, ok: true, durationMs: 1 })).toEqual({
			type: "open_scheduled_conversation",
			taskId: "task-1",
		});
	});
});

describe("绑定到当前对话（显式改绑）", () => {
	const active = { conversationId: "c-live", sessionFile: "/sessions/live.jsonl" };

	it("只给对话型、非「每次新建」、且不是在用同一份转录的任务", () => {
		expect(rebindMessage(existingTask(), active)).toEqual({
			type: "schedule_rebind",
			id: "task-1",
			conversationId: "c-live",
			sessionFile: "/sessions/live.jsonl",
		});
		expect(rebindMessage(existingTask({ target: "canvas", graphId: "g1" }), active)).toBeNull();
		expect(rebindMessage(existingTask({ newConversationPerRun: true }), active)).toBeNull();
		expect(rebindMessage(existingTask({ sessionFile: active.sessionFile }), active)).toBeNull();
		expect(rebindMessage(existingTask(), undefined)).toBeNull();
		expect(rebindMessage(existingTask(), { conversationId: "", sessionFile: "" })).toBeNull();
	});

	it("没有运行时 id 就不带 conversationId（寻址只认转录）", () => {
		expect(rebindMessage(existingTask(), { conversationId: "", sessionFile: "/sessions/live.jsonl" })).toEqual({
			type: "schedule_rebind",
			id: "task-1",
			sessionFile: "/sessions/live.jsonl",
		});
	});
});
