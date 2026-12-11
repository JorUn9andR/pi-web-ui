import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { pick, type ServerLang } from "./i18n.js";
import { SCHEDULE_TOOL_NAME } from "./tool-manager.js";
import {
	computeNextFire,
	describeIntervalMs,
	SCHEDULER_MIN_INTERVAL_MS,
	SchedulerValidationError,
	type SchedulerStore,
	type SchedulerTaskInput,
	type SchedulerTaskView,
} from "./scheduler-tasks.js";
import { parseCronSpec } from "./plugin-schedule.js";

/** 报告落到哪里：`conversation` = 投回创建它的对话（默认）；`panel` = 只进后台任务面板历史。 */
export type ScheduleDelivery = "conversation" | "panel";

export interface ScheduleToolHost {
	store: () => SchedulerStore | undefined;
	executionSource?: () => { cwd: string; conversationId: string; sessionFile: string };
	cwd: () => string;
	activeConversationId: () => string;
	botId?: () => string | undefined;
	/**
	 * 当前引擎 id（`pi` / `claude-code` / `dsh`…）：任务要记住「谁建的」。
	 * 不记的后果：在 claude 里建的任务，对话一关就落到 pi 去跑（不同模型/工具/计费）。
	 */
	engine?: () => string | undefined;
	conversationInfo?: (id?: string) => { cwd: string; sessionFile: string } | undefined;
	/**
	 * 谁能收到报告。只有「本引擎真能唤醒自己的对话」才能用 `conversation`；否则必须显式声明 `panel`，
	 * 让描述与回执说实话（不再谎报「触发时投回本对话」）。默认 `conversation`。
	 */
	delivery?: ScheduleDelivery;
	/**
	 * 能不能按转录把对话恢复出来再投（pi 能；通用引擎只能投给「当时还开着」的对话）。
	 * 默认 `true`：会改变创建回执里「汇报到哪」的措辞，不让模型按不存在的恢复路径做计划（#1112）。
	 */
	resumable?: boolean;
}

export interface ParsedSchedule {
	kind: "cron" | "interval";
	spec: string;
}

export function parseScheduleSpec(raw: unknown): ParsedSchedule {
	const s = String(raw ?? "").trim();
	if (!s) throw new Error("empty");
	const single = s.replace(/\s+/g, " ");
	if (single.split(" ").length === 5 && parseCronSpec(single)) {
		return { kind: "cron", spec: single };
	}
	const m =
		/^(?:in\s+)?(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hour|hours|d|day|days|w|week|weeks)?$/i.exec(
			single,
		);
	if (!m) {
		throw new Error(
			`无法解析的时间写法：${s}（要 5 字段 cron 如 "0 * * * *"，或相对时间如 "in 30m" / "in 1h" / "30m"）`,
		);
	}
	const n = Number(m[1]);
	const unit = (m[2] ?? "m").toLowerCase();
	const mult = unit.startsWith("s")
		? 1000
		: unit.startsWith("m")
			? 60_000
			: unit.startsWith("h")
				? 3_600_000
				: unit.startsWith("d")
					? 86_400_000
					: 7 * 86_400_000;
	const ms = Math.floor(n * mult);
	if (!Number.isFinite(ms) || ms <= 0) throw new Error(`时长非法：${s}`);
	return { kind: "interval", spec: String(ms) };
}

function fmtTime(ms: number | null, lang: ServerLang): string {
	if (ms === null || !Number.isFinite(ms)) return lang === "zh" ? "（未知）" : "(unknown)";
	try {
		return new Date(ms).toLocaleString(lang === "zh" ? "zh-CN" : "en-US", { hour12: false });
	} catch {
		return new Date(ms).toISOString();
	}
}

export function taskLine(t: SchedulerTaskView, lang: ServerLang): string {
	const when =
		t.kind === "cron"
			? `cron ${t.spec}${t.timezone ? ` (${t.timezone})` : ""}`
			: lang === "zh"
				? describeIntervalMs(Number(t.spec))
				: `every ${Math.round(Number(t.spec) / 1000)}s`;
	const state = !t.enabled
		? lang === "zh"
			? "已暂停"
			: "paused"
		: t.running
			? lang === "zh"
				? "执行中"
				: "running"
			: lang === "zh"
				? "启用"
				: "on";
	const once = t.oneShot ? (lang === "zh" ? " · 单次" : " · one-shot") : "";
	const hasAddress = Boolean(String(t.sessionFile ?? "").trim() || t.conversationId);
	// 标签必须跟投递策略说实话：
	// - 「每次新建」不投旧地址，说「汇报→原对话」是假话；
	// - 任务自有对话 vs 用户的对话是两件事（前者失效会重建，后者绝不改绑）；
	// - 没地址但有自有对话 = 第一次运行会建一条，不是「无头」。
	const target =
		t.target === "canvas"
			? lang === "zh"
				? ` · 画布→${t.graphId}`
				: ` · canvas→${t.graphId}`
			: t.newConversationPerRun
				? lang === "zh"
					? " · 每次新建对话"
					: " · new chat per run"
				: hasAddress
					? t.ownConversation
						? lang === "zh"
							? " · 汇报→任务对话"
							: " · reports→task's own chat"
						: lang === "zh"
							? " · 汇报→原对话"
							: " · reports→its conversation"
					: t.ownConversation
						? lang === "zh"
							? " · 汇报→新建任务对话"
							: " · reports→new task chat"
						: lang === "zh"
							? " · 无头执行"
							: " · headless";
	const last = t.lastRun
		? lang === "zh"
			? ` · 上次${t.lastRun.ok ? "成功" : `失败（${t.lastRun.error ?? "未知错误"}）`}`
			: ` · last ${t.lastRun.ok ? "ok" : `failed (${t.lastRun.error ?? "unknown"})`}`
		: "";
	return `• ${t.id} · ${t.name} · ${when} · ${state}${once}${target} · ${lang === "zh" ? "下次" : "next"} ${fmtTime(t.nextFire, lang)}${last}`;
}

export const SCHEDULE_ACTIONS = ["create", "update", "list", "cancel"] as const;

export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number];

export function makeScheduleTool(
	host: ScheduleToolHost,
	ownerConversationId?: string,
	lang?: () => ServerLang,
): ToolDefinition {
	const getLang: () => ServerLang = lang ?? (() => "en");
	const text = (t: string, details: unknown = {}): { content: { type: "text"; text: string }[]; details: unknown } => ({
		content: [{ type: "text", text: t }],
		details,
	});
	const noStore = () =>
		text(
			pick(
				getLang(),
				"当前引擎不支持定时任务（调度存储未接入）。",
				"Scheduled tasks are not wired for the current engine.",
				"sched.not.wired",
			),
		);
	/** 报告落到哪：决定模型看到的说明（描述里绝不能承诺实现做不到的事，#1112）。 */
	const panelDelivery = (host.delivery ?? "conversation") === "panel";
	const resumable = host.resumable !== false;

	return defineTool({
		name: SCHEDULE_TOOL_NAME,
		label: "Manage scheduled tasks",
		description: panelDelivery
			? "Schedule persistent headless tasks that fire later or on a cron: each fire runs headless and reports into the background-tasks panel (this engine cannot wake this conversation), or runs an existing canvas graph. Create, update, list or cancel them by id. Minimum delay 60s."
			: resumable
				? "Schedule persistent tasks that fire later or on a cron: a turn in this conversation, or a run of an existing canvas graph. Create, update, list or cancel them by id. Minimum delay 60s."
				: "Schedule persistent tasks that fire later or on a cron: a turn in this conversation while it is open (headless if it is closed by then), or a run of an existing canvas graph. Create, update, list or cancel them by id. Minimum delay 60s.",
		promptSnippet: "Create, list, or cancel conversation or canvas schedules",
		promptGuidelines: [
			"Use action=create for periodic checks, delayed reminders, and scheduled summaries — never sleep loops (they cannot push messages back)",
			panelDelivery
				? "Fires run headless here: reports land in the background-tasks panel and never come back into this conversation"
				: resumable
					? "Reports are delivered back into the conversation that created the task"
					: "Reports are delivered back only while that conversation is open; otherwise the fire runs headless",
			"Use action=update to change an existing task by id (schedule, prompt, label, timezone, materials, recurring, enabled) instead of creating a duplicate",
			"Use action=list to inspect existing tasks and action=cancel to stop one by id",
			// 默认规则写在提示里（schema 只留字段名/类型）：模型不需要猜 recurring 的缺省。
			'A cron spec repeats by default and a delay like "in 30m" fires once; pass recurring to override either way',
		],
		parameters: Type.Object({
			action: Type.Unsafe<ScheduleAction>({
				type: "string",
				enum: [...SCHEDULE_ACTIONS],
				description:
					"list | cancel(id) | create(schedule,prompt?,graphId?,label?,recurring?) | update(id,+fields) — cron repeats, a delay fires once",
			}),
			schedule: Type.Optional(
				Type.String({
					description: 'create: 5-field cron ("0 * * * *") or relative delay ("in 30m"), minimum 60s',
				}),
			),
			graphId: Type.Optional(Type.String()),
			prompt: Type.Optional(Type.String()),
			/** 只收路径字符串（R3）：文件怎么读、以什么形式投递都不是 AI 决定的事。 */
			materials: Type.Optional(Type.Array(Type.String())),
			label: Type.Optional(Type.String()),
			recurring: Type.Optional(Type.Boolean()),
			timezone: Type.Optional(Type.String()),
			/** update: 暂停 / 恢复（不删任务、不清历史）。 */
			enabled: Type.Optional(Type.Boolean()),
			id: Type.Optional(Type.String()),
		}),
		execute: async (_id, p, signal) => {
			signal?.throwIfAborted();
			const source = host.executionSource?.();
			const action = (p.action ?? "").trim().toLowerCase();
			if (!action) {
				return text(
					pick(
						getLang(),
						"schedule 工具缺少 action 参数（可选：create, update, list, cancel）。",
						"schedule tool requires an action parameter (one of: create, update, list, cancel).",
						"sched.action.missing",
					),
				);
			}
			const store = host.store();
			if (!store) return noStore();
			switch (action) {
				case "create": {
					let parsed: ParsedSchedule;
					try {
						parsed = parseScheduleSpec(p.schedule);
					} catch (err) {
						const errorMsg = (err as Error).message;
						return text(
							pick(
								getLang(),
								`时间写法非法：${String(p.schedule ?? "")}（要 5 字段 cron 如 "0 * * * *" 或相对时间如 "in 30m"）：${errorMsg}`,
								`Invalid schedule: ${String(p.schedule ?? "")} (want 5-field cron like "0 * * * *" or a delay like "in 30m"): ${errorMsg}`,
								"sched.task.bad.schedule",
								{ schedule: String(p.schedule ?? ""), error: errorMsg },
							),
						);
					}
					if (parsed.kind === "interval" && Number(parsed.spec) < SCHEDULER_MIN_INTERVAL_MS) {
						return text(
							pick(
								getLang(),
								`间隔太短（最短 60s，防 token 烧穿）。`,
								`Interval too short (minimum 60s, prevents token burn).`,
								"sched.task.interval.too.short",
							),
						);
					}
					const graphId = String(p.graphId ?? "").trim();
					const isCanvas = graphId.length > 0;
					const prompt = String(p.prompt ?? "").trim();
					if (!prompt && !isCanvas) {
						return text(
							pick(
								getLang(),
								"触发指令（prompt）不能为空：写清楚触发时要检查什么、汇报什么。",
								"Prompt must not be empty: say what to check and report on fire.",
								"sched.task.empty.prompt",
							),
						);
					}
					const cwd = String(source?.cwd ?? host.cwd() ?? "").trim();
					if (!cwd) {
						return text(
							pick(
								getLang(),
								"当前没有工作目录，无法创建定时任务。",
								"No working directory, cannot create the scheduled task.",
								"sched.task.no.cwd",
							),
						);
					}
					const labelRaw = typeof p.label === "string" ? p.label.trim().slice(0, 80) : "";
					const name = labelRaw || prompt.split("\n")[0]!.slice(0, 40) || (isCanvas ? `Canvas ${graphId}` : "定时任务");
					// 空字符串不算地址：`executionSource` 交了 cwd 但没拿到对话时，不能把 `activeConversationId` 的兜底短路掉。
					const convId = panelDelivery
						? ""
						: ([source?.conversationId, ownerConversationId, host.activeConversationId()]
								.map((v) => String(v ?? "").trim())
								.find((v) => v) ?? "");
					let bindCwd = cwd;
					let bindSessionFile = panelDelivery ? "" : (source?.sessionFile ?? "");
					try {
						const info =
							isCanvas || source || panelDelivery
								? undefined
								: host.conversationInfo?.((ownerConversationId ?? "").trim() || convId || undefined);
						if (info) {
							if (String(info.cwd ?? "").trim()) bindCwd = String(info.cwd).trim();
							bindSessionFile = String(info.sessionFile ?? "")
								.trim()
								.slice(0, 1024);
						}
					} catch {}
					// 一次性还是周期：**由排期形状定默认**，不是一律一次性。
					// 旧实现 `!recurring` 让「0 9 * * *」这种天然周期的表达式默认成一次性，跑完就自删——
					// 用户只会看到「每天 9 点的报告只来过一次」。延迟（"in 30m" / "30m"）反过来默认一次性。
					// 显式 `recurring` 仍然覆盖两边。
					const recurring = p.recurring === undefined ? parsed.kind === "cron" : p.recurring === true;
					const botId = host.botId?.()?.trim();
					let task;
					try {
						signal?.throwIfAborted();
						task = await store.upsert(
							{
								name,
								target: isCanvas ? "canvas" : "conversation",
								...(isCanvas ? { graphId } : {}),
								cwd: bindCwd,
								kind: parsed.kind,
								spec: parsed.spec,
								...(typeof p.timezone === "string" && p.timezone.trim() ? { timezone: p.timezone.trim() } : {}),
								prompt,
								...(Array.isArray(p.materials) && p.materials.length ? { materials: p.materials } : {}),
								conversationId: convId,
								sessionFile: bindSessionFile,
								...(!isCanvas && botId ? { botId } : {}),
								oneShot: !recurring,
								// 创建引擎落到任务上：没地址可投时的无头执行就在这个引擎里跑，不偷偷换成 pi。
								...(String(host.engine?.() ?? "").trim() ? { engine: String(host.engine?.()).trim() } : {}),
							},
							source?.sessionFile ? { sessionFile: source.sessionFile, toolCallId: _id } : undefined,
						);
					} catch (err) {
						signal?.throwIfAborted();
						const L = getLang();
						if (err instanceof SchedulerValidationError) {
							return text(L === "zh" ? err.messageZh : err.messageEn);
						}
						return text(String((err as Error)?.message ?? err));
					}
					const L = getLang();
					const next = computeNextFire(task, Date.now());
					const head =
						L === "zh"
							? `定时任务已创建：${task.id}（${task.name}）`
							: `Scheduled task created: ${task.id} (${task.name})`;
					const tzLabel = task.timezone ? (L === "zh" ? `（${task.timezone}）` : ` (${task.timezone})`) : "";
					const whenLine =
						L === "zh"
							? `触发：${parsed.kind === "cron" ? `cron ${parsed.spec}${tzLabel}` : describeIntervalMs(Number(parsed.spec))}，下次 ${fmtTime(next, L)}${recurring ? "（周期）" : "（单次，触发后自动删除）"}`
							: `Fires: ${parsed.kind === "cron" ? `cron ${parsed.spec}${tzLabel}` : `every ${Math.round(Number(parsed.spec) / 1000)}s`}, next ${fmtTime(next, L)}${recurring ? " (recurring)" : " (one-shot, auto-deleted after firing)"}`;
					const targetLine = isCanvas
						? L === "zh"
							? `目标：画布 ${graphId}；${prompt ? "使用提供的触发指令" : "使用图自带输入"}，模型由画布节点配置。`
							: `Target: canvas ${graphId}; ${prompt ? "uses the supplied instruction" : "uses the graph's input"}, with models configured by canvas nodes.`
						: convId
							? resumable
								? L === "zh"
									? `汇报：触发时投回本对话（按转录寻址：对话没打开会先按记录恢复再投；确实找不回来才转后台执行，绑定不变）。`
									: `Reports: delivered back into this conversation (addressed by transcript: it is reopened from disk if closed; headless only when the transcript is gone, and the binding never changes).`
								: L === "zh"
									? `汇报：对话开着时触发会投回本对话；没开着则本次转后台执行（绑定不变，报告在后台任务面板）。`
									: `Reports: delivered back into this conversation while it is open; when it is closed the fire runs headless instead (binding unchanged, report in the background-tasks panel).`
							: panelDelivery
								? L === "zh"
									? "汇报：当前引擎不能唤醒原对话，触发时无头执行，报告进后台任务面板历史。"
									: "Reports: this engine cannot wake its conversations, so runs are headless and reports land in the background-tasks panel history."
								: L === "zh"
									? "汇报：无头执行，报告进调度面板历史（创建时没拿到对话 id）。"
									: "Reports: headless run, report in panel history (no conversation id captured at creation).";
					const tail =
						L === "zh"
							? `取消：schedule(action="cancel", id="${task.id}")，或后台任务面板手动取消；查看：schedule(action="list")。`
							: `Cancel: schedule(action="cancel", id="${task.id}"), or from the background-tasks panel; inspect: schedule(action="list").`;
					return text(`${head}\n${whenLine}\n${targetLine}\n${tail}`, { task });
				}
				case "update": {
					const L = getLang();
					const id = String(p.id ?? "").trim();
					if (!id) {
						return text(
							pick(
								getLang(),
								'要更新哪个任务？给 id（先 schedule(action="list") 查）。',
								'Which task? Give its id (see schedule(action="list") first).',
								"sched.update.empty.id",
							),
						);
					}
					if (!store.list().some((t) => t.id === id)) {
						return text(
							pick(
								getLang(),
								`没有 id=${id} 的任务（可能已触发自删或被删过，用 schedule(action="list") 看现有的）。`,
								`No task id=${id} (it may have fired-and-deleted or been removed; see schedule(action="list")).`,
								"sched.update.not.found",
								{ id },
							),
						);
					}
					// 只改调用方真的给了的字段（服务端是 patch：省略 = 不改，`""` / `[]` = 清空）。
					const patch: SchedulerTaskInput = { id };
					if (p.schedule !== undefined) {
						let parsed: ParsedSchedule;
						try {
							parsed = parseScheduleSpec(p.schedule);
						} catch (err) {
							const errorMsg = (err as Error).message;
							return text(
								pick(
									getLang(),
									`时间写法非法：${String(p.schedule ?? "")}（要 5 字段 cron 如 "0 9 * * *" 或相对时间如 "in 30m"）：${errorMsg}`,
									`Invalid schedule: ${String(p.schedule ?? "")} (want 5-field cron like "0 9 * * *" or a delay like "in 30m"): ${errorMsg}`,
									"sched.task.bad.schedule",
									{ schedule: String(p.schedule ?? ""), error: errorMsg },
								),
							);
						}
						patch.kind = parsed.kind;
						patch.spec = parsed.spec;
					}
					if (p.prompt !== undefined) patch.prompt = String(p.prompt);
					if (typeof p.label === "string" && p.label.trim()) patch.name = p.label.trim().slice(0, 80);
					if (typeof p.timezone === "string") patch.timezone = p.timezone.trim();
					if (Array.isArray(p.materials)) patch.materials = p.materials;
					if (p.recurring !== undefined) patch.oneShot = p.recurring !== true;
					if (p.enabled !== undefined) patch.enabled = p.enabled === true;
					if (Object.keys(patch).length === 1) {
						return text(
							pick(
								getLang(),
								"没有要改的字段：update 至少给 schedule / prompt / label / timezone / materials / recurring / enabled 之一。",
								"Nothing to change: pass at least one of schedule / prompt / label / timezone / materials / recurring / enabled.",
								"sched.update.empty.patch",
							),
						);
					}
					try {
						signal?.throwIfAborted();
						await store.upsert(patch);
					} catch (err) {
						signal?.throwIfAborted();
						if (err instanceof SchedulerValidationError) return text(L === "zh" ? err.messageZh : err.messageEn);
						return text(String((err as Error)?.message ?? err));
					}
					const view = store.list().find((t) => t.id === id);
					const head = L === "zh" ? `定时任务已更新：${id}` : `Scheduled task updated: ${id}`;
					return text(`${head}\n${view ? taskLine(view, L) : ""}`, { task: view });
				}
				case "list": {
					const L = getLang();
					const tasks = store.list();
					if (tasks.length === 0) {
						return text(
							pick(
								getLang(),
								'当前没有定时任务。用 schedule(action="create") 创建（cron 或 in 30m 这类延迟，最短 60s）。',
								'No scheduled tasks. Create one with schedule(action="create") (cron or a delay like in 30m, minimum 60s).',
								"sched.list.empty",
							),
							{ tasks: [] },
						);
					}
					const lines = tasks.slice(0, 50).map((t) => taskLine(t, L));
					const more =
						tasks.length > 50
							? L === "zh"
								? `\n…还有 ${tasks.length - 50} 条没列（去后台任务面板看全量）。`
								: `\n…${tasks.length - 50} more not shown (see the background-tasks panel).`
							: "";
					const head = L === "zh" ? `定时任务（${tasks.length}）：` : `Scheduled tasks (${tasks.length}):`;
					return text(`${head}\n${lines.join("\n")}${more}`, { tasks });
				}
				case "cancel": {
					const id = String(p.id ?? "").trim();
					if (!id) {
						return text(
							pick(
								getLang(),
								'要删哪个任务？给 id（先 schedule(action="list") 查）。',
								'Which task? Give its id (see schedule(action="list") first).',
								"sched.cancel.empty.id",
							),
						);
					}
					if (!(await store.remove(id))) {
						return text(
							pick(
								getLang(),
								`没有 id=${id} 的任务（可能已触发自删或被删过，用 schedule(action="list") 看现有的）。`,
								`No task id=${id} (may have fired-and-deleted or been removed; see schedule(action="list")).`,
								"sched.cancel.not.found",
								{ id },
							),
						);
					}
					return text(
						pick(
							getLang(),
							`定时任务 ${id} 已删除，不再触发。`,
							`Scheduled task ${id} deleted, will not fire again.`,
							"sched.cancel.ok",
							{ id },
						),
						{ id },
					);
				}
				default:
					return text(
						pick(
							getLang(),
							`未知 action：${action}。支持的 action：create, list, cancel。`,
							`Unknown action: ${action}. Supported actions: create, list, cancel.`,
							"sched.action.unknown",
							{ action },
						),
					);
			}
		},
	});
}
