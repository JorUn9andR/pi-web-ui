/**
 * 定时任务的**领域模型**：类型、校验/归一、槽位数学、等待预算。
 *
 * 纯函数，无 IO（不碰 fs / sqlite / 计时器）：这一层可以被穷举单测，也能被面板、工具、
 * 调度器三方共用同一份判据。持久化在 `scheduler-persistence.ts`，状态机在 `scheduler-tasks.ts`。
 */
import { isValidTimeZone, nextCronFire, parseCronSpec } from "./plugin-schedule.js";
import { MATERIAL_LIMITS } from "./material.js";

export type SchedulerKind = "cron" | "interval";
export type SchedulerCatchUp = "skip" | "once";

export interface SchedulerTaskOrigin {
	sessionFile: string;
	toolCallId: string;
}

/**
 * 一次触发的 identity（issues #976）：
 *
 * `runId` 在**触发那一刻**分配，与 `startedAt` 同一次 `save` 落盘；终态记录后同一次 `save` 清掉。
 * 所以重启后只要看到 `occurrence` 还在，就能确定地说「这次触发没有终态记录」，
 * 而不是靠猜（旧实现只留一个 `startedAt`，既分不清「没跑」也分不清「跑完了没记」）。
 *
 * 不改变 `startedAt` 语义：它仍是「这个 task 曾经开始过」，`cancelUnstartedFromCalls` 依赖它。
 */
export interface SchedulerOccurrence {
	runId: string;
	/** 这次触发本来该跑的时刻（cron / interval 的槽位时间）；手动触发时为触发时间。 */
	scheduledFor: number;
	/**
	 * 这一轮是用户点「立即运行」触发的（彩排），不是槽位到点。
	 *
	 * 崩溃后补记终态时也要带着它：否则「结果未知」那条记录会被当成一次**计划内**运行，
	 * 重启相位就会从一个手动时刻往后推（间隔任务漂一格）。
	 */
	manual?: boolean;
}

export interface SchedulerTaskInput {
	target?: "conversation" | "canvas";
	graphId?: string;
	id?: string;
	name?: string;
	description?: string;
	cwd?: string;
	kind?: SchedulerKind;
	spec?: string | number;
	/** IANA 时区（如 "Asia/Shanghai" / "UTC"），仅对 cron 生效；缺省使用系统本地时区。 */
	timezone?: string;
	prompt?: string;
	/** 材料指针（路径字符串，相对 `cwd` 解释）；见 docs/proposals/material-spec-contract.md */
	materials?: string[];
	enabled?: boolean;
	model?: string;
	thinkingLevel?: string;
	catchUp?: SchedulerCatchUp;
	conversationId?: string;
	sessionFile?: string;
	botId?: string;
	oneShot?: boolean;
	/**
	 * 这条地址是**任务自己的对话**（面板建的任务第一次运行时新建并记住的），不是用户的对话。
	 * 区别只在「地址没了怎么办」：自己的可以重建并改绑，用户的绝不改绑（#959）。
	 */
	ownConversation?: boolean;
	/** 每次运行都新建一条对话（不复用任务自己的那条）。缺省 false = 有就复用、没有就新建。 */
	newConversationPerRun?: boolean;
	/** 用哪个引擎跑（pi / pi-acp / dsh / claude / codex / agy / opencode…）。缺省 pi。 */
	engine?: string;
}

export interface SchedulerTask {
	origin?: SchedulerTaskOrigin;
	startedAt?: number;
	/** 非空 = 触发过但没有终态记录（重启后据此报「结果未知」）。 */
	occurrence?: SchedulerOccurrence;
	target?: "conversation" | "canvas";
	graphId?: string;
	id: string;
	name: string;
	description: string;
	cwd: string;
	kind: SchedulerKind;
	spec: string;
	timezone?: string;
	prompt: string;
	/**
	 * 材料指针：规格里只存**路径字符串**（契约 R1）。
	 * 存在性 / 去重 / 清单 / 跨 cwd 搬迁全部由执行前的 `material.ts` 负责，这里只保存形状。
	 */
	materials?: string[];
	enabled: boolean;
	model: string;
	thinkingLevel: string;
	catchUp: SchedulerCatchUp;
	conversationId: string;
	sessionFile: string;
	botId?: string;
	oneShot: boolean;
	ownConversation: boolean;
	newConversationPerRun: boolean;
	engine: string;
	createdAt: number;
	updatedAt: number;
}

export interface SchedulerRunRecord {
	target?: "conversation" | "canvas";
	graphId?: string;
	runId?: string;
	/** 这次运行的槽位时间（occurrence 对账用） */
	scheduledFor?: number;
	at: number;
	ok: boolean;
	/**
	 * true = 这一轮只是**把报告投进了对话**，那一轮还在跑（wake 路径只等「受理」）。
	 * 与 `ok` 不是一回事：`ok` 只回答「这一趟投递/执行有没有出错」，`accepted` 回答「跑完了没有」。
	 */
	accepted?: boolean;
	durationMs: number;
	conversationId?: string;
	/** 本次运行报告的会话文件：持有方没了也能打开历史对话 */
	sessionFile?: string;
	error?: string;
	manual?: boolean;
}

export interface SchedulerTaskView extends SchedulerTask {
	nextFire: number | null;
	lastRun: SchedulerRunRecord | null;
	history: SchedulerRunRecord[];
	running: boolean;
	/** 这一轮开始的时间（`running` 为 true 时才有）：健康快照用它判断「执行器一直没回来」。 */
	runningSince?: number;
}

export interface SchedulerExecutorResult {
	target?: "conversation" | "canvas";
	graphId?: string;
	runId?: string;
	ok: boolean;
	conversationId?: string;
	sessionFile?: string;
	/**
	 * 只用于**补录持久地址**（老任务第一次真正投回原对话时）。
	 * 只有「成功投回原对话」的回执才允许填，转后台执行的路径一律留空：
	 * 否则失败→转后台会把它当成新地址写回任务绑定（#959 的错就是这样传开的）。
	 */
	backfill?: { conversationId?: string; sessionFile?: string };
	/** 只投递不等待（wake 路径）：面板与通知据此说「已投递」而不是「已完成」。 */
	accepted?: boolean;
	error?: string;
}

export type SchedulerExecutor = (
	task: SchedulerTask,
	ctx?: { signal?: AbortSignal },
) => Promise<SchedulerExecutorResult>;

export const SCHEDULER_MIN_INTERVAL_MS = 60_000;
export const SCHEDULER_MAX_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
export const SCHEDULER_HISTORY_MAX = 20;
/**
 * 任务总数上限（磁盘/内存/广播都有界）：每个任务每次变更都会进一次 `scheduler_tasks` 帧，
 * 带最多 `SCHEDULER_HISTORY_MAX` 条历史。无人值守的 agent 能无限建任务 = token/WS 放大器。
 * `SchedulerStore` 的 `maxTasks` 可覆盖（默认就是它）。
 */
export const SCHEDULER_MAX_TASKS = 50;
export const DEFAULT_MAX_CONCURRENT_RUNS = 3;
export const DEFAULT_MAX_RUN_MS = 15 * 60_000;
/**
 * 健康快照的「到期未触发」宽限：超过这么久 `nextFire` 还在过去、且任务不在跑，才算调度器停摆。
 * 取「默认单轮预算 × 2」：并发上限把自己的任务挤在后面（合法长跑占满槽位）不算故障。
 */
export const SCHEDULER_OVERDUE_GRACE_MS = DEFAULT_MAX_RUN_MS * 2;
/**
 * 在飞运行的「迟迟不收尾」阈值（`schedulerHealth().stats.stuck`）。
 *
 * 预算到点只**请求**停止（`abort`），不能证明执行器真停了：引擎卡在工具调用里、外部 CLI 不认 abort 时，
 * 这一轮会一直占着运行位。只看到期未触发是看不到它的（它正是在「跑」），所以健康快照还要盯运行时长。
 * 取两头上界的 2 倍：对话预算 15min × 4，或画布自带 deadline 30min × 2，都是 60min。
 */
export const SCHEDULER_STUCK_MS = 60 * 60_000;

export const SCHEDULER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 中断的一轮补记终态时的原因（重启对账用）。
 *
 * 与 `scheduler-notices.ts` 的「结果未知」同一句话：对账不能只清运行身份（那会让相位留在
 * 「这一格还没跑」上，`catchUp: "once"` 接着就把它重跑一遍），必须留下一条终态记录，
 * 让历史和下一次槽位都从它继续。
 */
export const SCHEDULER_LOST_RUN_ERROR = "结果未知（进程中断，没有留下终态记录）";

/**
 * 一次性任务的槽位在停机期间错过（`catchUp: "skip"`）时的终态原因。
 *
 * 一次性任务只有一个槽位：错过就是错过，**不能像周期任务那样顺延一个 interval**
 * （那等于把 9 点的提醒改到 10 点——一个用户没选的时刻）。留下这条记录并暂停，让用户决定要不要补。
 */
export const SCHEDULER_MISSED_RUN_ERROR = "错过触发（停机期间，一次性任务不顺延）";

function randomTaskId(): string {
	const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
	let s = "";
	for (let i = 0; i < 6; i++) s += abc[Math.floor(Math.random() * abc.length)];
	return `task-${s}`;
}

export class SchedulerValidationError extends Error {
	constructor(
		public readonly code: string,
		public readonly messageZh: string,
		public readonly messageEn: string,
	) {
		super(messageZh);
		this.name = "SchedulerValidationError";
	}
}

/**
 * 规格里的材料指针只做**形状**校验（契约 R1/R8）：字符串数组、去空、≤ `MATERIAL_LIMITS.maxItems`。
 * 这里**不 stat、不解析、不拼清单文案**——存在性 / 去重 / 清单都在执行前的 `normalizeMaterials()`。
 */
function sanitizeMaterials(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const ref = item.trim();
		if (!ref) continue;
		out.push(ref);
		if (out.length >= MATERIAL_LIMITS.maxItems) break;
	}
	return out;
}

export function normalizeSchedulerInput(input: SchedulerTaskInput, now = Date.now()): SchedulerTask {
	const idRaw = String(input.id ?? "").trim();
	const id = idRaw || randomTaskId();
	if (!SCHEDULER_ID_RE.test(id)) {
		throw new SchedulerValidationError(
			"invalid_id",
			"任务 id 非法（只收字母/数字/下划线/连字符，≤64 字）",
			"Invalid task id (letters/numbers/underscores/hyphens only, <= 64 chars)",
		);
	}
	const name = String(input.name ?? "")
		.trim()
		.slice(0, 80);
	if (!name) {
		throw new SchedulerValidationError("empty_name", "任务名称不能为空", "Task name cannot be empty");
	}
	const description = String(input.description ?? "")
		.trim()
		.slice(0, 500);
	const cwd = String(input.cwd ?? "").trim();
	if (!cwd) {
		throw new SchedulerValidationError(
			"empty_cwd",
			"执行目标项目（cwd）不能为空",
			"Target project directory (cwd) cannot be empty",
		);
	}
	const kind: SchedulerKind = input.kind === "interval" ? "interval" : "cron";
	let spec: string;
	if (kind === "cron") {
		spec = String(input.spec ?? "")
			.trim()
			.replace(/\s+/g, " ");
		if (!parseCronSpec(spec)) {
			throw new SchedulerValidationError(
				"invalid_cron",
				"cron 表达式非法（要 5 字段：分 时 日 月 周，如 0 9 * * *）",
				"Invalid cron expression (requires 5 fields: min hour day month weekday, e.g. 0 9 * * *)",
			);
		}
	} else {
		const ms = Math.floor(Number(input.spec));
		if (!Number.isFinite(ms) || ms <= 0) {
			throw new SchedulerValidationError("invalid_interval", "间隔毫秒数非法", "Invalid interval milliseconds");
		}
		if (ms < SCHEDULER_MIN_INTERVAL_MS) {
			throw new SchedulerValidationError(
				"interval_too_short",
				`间隔太短（最短 ${SCHEDULER_MIN_INTERVAL_MS / 1000}s，防 token 烧穿）`,
				`Interval too short (minimum ${SCHEDULER_MIN_INTERVAL_MS / 1000}s)`,
			);
		}
		if (ms > SCHEDULER_MAX_INTERVAL_MS) {
			throw new SchedulerValidationError(
				"interval_too_long",
				"间隔太长（最长 30 天）",
				"Interval too long (maximum 30 days)",
			);
		}
		spec = String(ms);
	}
	const timezone = String(input.timezone ?? "").trim();
	if (timezone && !isValidTimeZone(timezone)) {
		throw new SchedulerValidationError(
			"invalid_timezone",
			`时区非法（需 IANA 时区名如 "Asia/Shanghai" / "UTC"）：${timezone}`,
			`Invalid timezone (requires IANA timezone like "Asia/Shanghai" / "UTC"): ${timezone}`,
		);
	}
	if (kind === "cron") {
		const parts = parseCronSpec(spec)!;
		if (nextCronFire(parts, now, timezone || undefined) === null) {
			throw new SchedulerValidationError(
				"unreachable_cron",
				`cron 表达式在可预见的时间范围内不会触发：${spec}`,
				`Cron expression will never fire within the scheduling window: ${spec}`,
			);
		}
	}
	if (input.target !== undefined && input.target !== "conversation" && input.target !== "canvas") {
		throw new SchedulerValidationError("invalid_target", "任务目标非法", "Invalid task target");
	}
	const graphId = String(input.graphId ?? "").trim();
	const target = input.target ?? (graphId ? "canvas" : "conversation");
	if (target === "canvas" && (!/^[A-Za-z0-9._-]{1,64}$/.test(graphId) || graphId === "." || graphId === "..")) {
		throw new SchedulerValidationError(
			"invalid_graph_id",
			"画布工程 id 非法或为空",
			"Invalid or missing canvas graph id",
		);
	}
	const prompt = String(input.prompt ?? "").trim();
	if (!prompt && target === "conversation") {
		throw new SchedulerValidationError(
			"empty_prompt",
			"触发指令（prompt）不能为空",
			"Trigger instruction (prompt) cannot be empty",
		);
	}
	if (prompt.length > 8000) {
		throw new SchedulerValidationError(
			"prompt_too_long",
			"触发指令超长（>8000 字），请裁剪后重试",
			"Trigger instruction too long (>8000 characters), please shorten and retry",
		);
	}
	const model = target === "canvas" ? "" : String(input.model ?? "").trim();
	if (model && !model.includes("/")) {
		throw new SchedulerValidationError(
			"invalid_model",
			"模型格式非法（应为 provider/id）",
			"Invalid model format (expected provider/id)",
		);
	}
	const thinkingLevel = target === "canvas" ? "" : String(input.thinkingLevel ?? "").trim();
	const catchUp: SchedulerCatchUp = input.catchUp === "once" ? "once" : "skip";
	const conversationId = String(input.conversationId ?? "")
		.trim()
		.slice(0, 128);
	const sessionFile = String(input.sessionFile ?? "")
		.trim()
		.slice(0, 1024);
	const botId = String(input.botId ?? "")
		.trim()
		.slice(0, 64);
	const engine = String(input.engine ?? "")
		.trim()
		.slice(0, 32);
	const materials = sanitizeMaterials(input.materials);
	return {
		id,
		target,
		...(target === "canvas" ? { graphId } : {}),
		name,
		description,
		cwd,
		kind,
		spec,
		...(timezone ? { timezone } : {}),
		prompt,
		...(materials.length ? { materials } : {}),
		enabled: input.enabled !== false,
		model,
		thinkingLevel,
		catchUp,
		conversationId: target === "canvas" ? "" : conversationId,
		sessionFile: target === "canvas" ? "" : sessionFile,
		...(target !== "canvas" && botId ? { botId } : {}),
		oneShot: input.oneShot === true,
		// 是否「任务自有对话」由 upsert 按**最终地址**裁定（面板编辑不带地址，不能在这里猜）。
		ownConversation: input.ownConversation === true,
		newConversationPerRun: input.newConversationPerRun === true,
		engine: engine || "pi",
		createdAt: now,
		updatedAt: now,
	};
}

export function computeNextFire(
	task: Pick<SchedulerTask, "kind" | "spec" | "timezone">,
	fromMs: number,
): number | null {
	try {
		if (task.kind === "cron") {
			const parts = parseCronSpec(task.spec);
			if (!parts) return null;
			return nextCronFire(parts, fromMs, task.timezone);
		}
		const ms = Math.floor(Number(task.spec));
		if (!Number.isFinite(ms) || ms <= 0) return null;
		return Math.floor(Number(fromMs)) + ms;
	} catch {
		return null;
	}
}

/**
 * 固定间隔任务的「下一个槽位」：锁在**计划时刻**上，不锁在这次跑完的时刻。
 *
 * 旧实现在一次跑完之后用 `computeNextFire(task, Date.now())`（跑完时间 + 间隔），每跑一次就把
 * 周期往后推一个执行时长：60 分钟的巡检跑 5 分钟 → 实际周期 65 分钟，一天偏出两小时。
 * 槽位推进保持 `slot + k*interval`，并且直接跳过已经错过的槽位（不补跑、不爆发）。
 */
export function nextIntervalSlot(slotMs: number, intervalMs: number, nowMs: number): number {
	const iv = Math.max(1, Math.floor(Number(intervalMs)));
	const base = Number.isFinite(slotMs) ? Math.floor(slotMs) : Math.floor(Number(nowMs));
	const now = Number.isFinite(nowMs) ? Math.floor(nowMs) : base;
	const steps = base > now ? 1 : Math.floor((now - base) / iv) + 1;
	return base + steps * iv;
}

/**
 * 从**上一次的计划时刻**推进到下一个槽位（cron 与 interval 共用这一条口径）。
 * `now` 只用来跳过错过的槽位：一次长跑不会把之后的节奏永久拖慢。
 */
export function nextSlotFrom(
	task: Pick<SchedulerTask, "kind" | "spec" | "timezone">,
	slotMs: number,
	nowMs: number,
): number | null {
	const slot = Number.isFinite(slotMs) ? Math.floor(slotMs) : Math.floor(Number(nowMs));
	const now = Number.isFinite(nowMs) ? Math.floor(nowMs) : slot;
	if (task.kind === "interval") {
		const iv = Math.floor(Number(task.spec));
		if (!Number.isFinite(iv) || iv <= 0) return null;
		return nextIntervalSlot(slot, iv, now);
	}
	return computeNextFire(task, Math.max(slot, now));
}

/** 排期形状：改了就重置相位，没改就继续锁在槽位上。 */
export function scheduleKey(task: Pick<SchedulerTask, "kind" | "spec" | "timezone">): string {
	return `${task.kind}\u0000${task.spec}\u0000${task.timezone ?? ""}`;
}

/**
 * 一次执行的等待预算：到点**请求停止**，不等于这一轮结束（见 `scheduler-run-scope`）。
 *
 * 画布不受对话预算管：一张图可以合法地跑几十分钟，而它自带 30 分钟 run deadline 与人工「停止」。
 * 拿「一轮对话」的 15 分钟去砍它，只会把本来会成功的运行记成失败，之后每次触发还锜 `already running`。
 */
export function runBudgetMsFor(task: Pick<SchedulerTask, "target">, dialogBudgetMs: number): number {
	return task.target === "canvas" ? 0 : dialogBudgetMs;
}

export function formatBudget(ms: number, lang: "zh" | "en"): string {
	if (ms >= 60_000) {
		const min = Math.round(ms / 60_000);
		return lang === "zh" ? `${min} 分钟` : `${min} minute(s)`;
	}
	const sec = Math.max(1, Math.round(ms / 1000));
	return lang === "zh" ? `${sec} 秒` : `${sec}s`;
}

export function describeIntervalMs(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `每 ${s} 秒`;
	if (s < 3600) {
		const m = Math.floor(s / 60);
		return s % 60 === 0 ? `每 ${m} 分钟` : `每 ${m} 分 ${s % 60} 秒`;
	}
	if (s < 86400) {
		const h = Math.floor(s / 3600);
		return s % 3600 === 0 ? `每 ${h} 小时` : `每 ${h} 小时 ${Math.floor((s % 3600) / 60)} 分`;
	}
	const d = Math.floor(s / 86400);
	return `每 ${d} 天`;
}
