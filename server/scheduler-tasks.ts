import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { armDelay, isValidTimeZone, nextCronFire, parseCronSpec } from "./plugin-schedule.js";
import { MATERIAL_LIMITS } from "./material.js";
import { createSchedulerRunScope } from "./scheduler-run-scope.js";
import { Scope } from "../packages/keel/src/scope.js";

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
	error?: string;
}

export type SchedulerExecutor = (
	task: SchedulerTask,
	ctx?: { signal?: AbortSignal },
) => Promise<SchedulerExecutorResult>;

export const SCHEDULER_FILE = "scheduler-tasks.json";
export const SCHEDULER_DB_FILE = "scheduler-tasks.db";
export const SCHEDULER_MIN_INTERVAL_MS = 60_000;
export const SCHEDULER_MAX_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
export const SCHEDULER_HISTORY_MAX = 20;
export const DEFAULT_MAX_CONCURRENT_RUNS = 3;
export const DEFAULT_MAX_RUN_MS = 15 * 60_000;
const TICK_MS = 10_000;
/** 并发上限打满时重看「到期但起不来」任务的间隔：避免 setTimeout(0) 空转。 */
const CAP_RETRY_MS = 1_000;

export const SCHEDULER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function schedulerFile(dataDir: string): string {
	return join(dataDir, SCHEDULER_FILE);
}

export function schedulerDbFile(dataDir: string): string {
	return join(dataDir, SCHEDULER_DB_FILE);
}

function randomTaskId(): string {
	const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
	let s = "";
	for (let i = 0; i < 6; i++) s += abc[Math.floor(Math.random() * abc.length)];
	return `task-${s}`;
}

function randomOccurrenceId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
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
function scheduleKey(task: Pick<SchedulerTask, "kind" | "spec" | "timezone">): string {
	return `${task.kind}\u0000${task.spec}\u0000${task.timezone ?? ""}`;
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

function validOrigin(value: unknown): value is SchedulerTaskOrigin {
	if (!value || typeof value !== "object") return false;
	const origin = value as SchedulerTaskOrigin;
	return (
		typeof origin.sessionFile === "string" &&
		origin.sessionFile.length > 0 &&
		origin.sessionFile.length <= 4096 &&
		typeof origin.toolCallId === "string" &&
		origin.toolCallId.length > 0 &&
		origin.toolCallId.length <= 1024
	);
}

function validOccurrence(value: unknown): value is SchedulerOccurrence {
	if (!value || typeof value !== "object") return false;
	const occ = value as SchedulerOccurrence;
	return (
		typeof occ.runId === "string" &&
		occ.runId.length > 0 &&
		occ.runId.length <= 128 &&
		typeof occ.scheduledFor === "number" &&
		Number.isFinite(occ.scheduledFor)
	);
}

interface StoredTask extends SchedulerTask {
	history?: SchedulerRunRecord[];
}

function sanitizeHistory(v: unknown): SchedulerRunRecord[] {
	if (!Array.isArray(v)) return [];
	const out: SchedulerRunRecord[] = [];
	for (const r of v) {
		if (!r || typeof r !== "object") continue;
		const rec = r as Record<string, unknown>;
		if (typeof rec.at !== "number" || !Number.isFinite(rec.at)) continue;
		out.push({
			at: rec.at,
			ok: rec.ok === true,
			durationMs: typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) ? rec.durationMs : 0,
			...(typeof rec.conversationId === "string" && rec.conversationId ? { conversationId: rec.conversationId } : {}),
			...(typeof rec.sessionFile === "string" && rec.sessionFile
				? { sessionFile: rec.sessionFile.slice(0, 4096) }
				: {}),
			...(rec.target === "canvas" || rec.target === "conversation" ? { target: rec.target } : {}),
			...(typeof rec.graphId === "string" && rec.graphId ? { graphId: rec.graphId.slice(0, 64) } : {}),
			...(typeof rec.runId === "string" && rec.runId ? { runId: rec.runId.slice(0, 128) } : {}),
			...(typeof rec.scheduledFor === "number" && Number.isFinite(rec.scheduledFor)
				? { scheduledFor: rec.scheduledFor }
				: {}),
			...(typeof rec.error === "string" && rec.error ? { error: rec.error.slice(0, 500) } : {}),
			...(rec.manual === true ? { manual: true as const } : {}),
		});
	}
	return out.sort((a, b) => b.at - a.at).slice(0, SCHEDULER_HISTORY_MAX);
}

export function sameSessionFile(a: string, b: string): boolean {
	const x = String(a ?? "").trim();
	const y = String(b ?? "").trim();
	if (!x || !y) return false;
	const norm = (s: string): string => s.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	return norm(x) === norm(y);
}

const SCHEDULER_RUNS_KEEP_MAX = 200;

function openSchedulerDb(dbPath: string): DatabaseSync {
	const { DatabaseSync: NodeDatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite");
	const db = new NodeDatabaseSync(dbPath);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		CREATE TABLE IF NOT EXISTS scheduler_tasks (
			id TEXT PRIMARY KEY,
			target TEXT NOT NULL DEFAULT 'conversation',
			graph_id TEXT,
			name TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			cwd TEXT NOT NULL,
			kind TEXT NOT NULL,
			spec TEXT NOT NULL,
			timezone TEXT,
			prompt TEXT NOT NULL DEFAULT '',
			materials_json TEXT,
			enabled INTEGER NOT NULL DEFAULT 1,
			model TEXT NOT NULL DEFAULT '',
			thinking_level TEXT NOT NULL DEFAULT '',
			catch_up TEXT NOT NULL DEFAULT 'skip',
			conversation_id TEXT NOT NULL DEFAULT '',
			session_file TEXT NOT NULL DEFAULT '',
			bot_id TEXT,
			one_shot INTEGER NOT NULL DEFAULT 0,
			own_conversation INTEGER NOT NULL DEFAULT 0,
			new_conversation_per_run INTEGER NOT NULL DEFAULT 0,
			engine TEXT NOT NULL DEFAULT 'pi',
			origin_json TEXT,
			started_at INTEGER,
			occurrence_json TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		CREATE TABLE IF NOT EXISTS scheduler_runs (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			task_id TEXT NOT NULL,
			at INTEGER NOT NULL,
			ok INTEGER NOT NULL,
			duration_ms INTEGER NOT NULL,
			target TEXT,
			graph_id TEXT,
			run_id TEXT,
			scheduled_for INTEGER,
			conversation_id TEXT,
			session_file TEXT,
			error TEXT,
			manual INTEGER
		);
		CREATE INDEX IF NOT EXISTS idx_scheduler_runs_task_seq ON scheduler_runs(task_id, seq DESC);
	`);
	// 老库补列（`CREATE TABLE IF NOT EXISTS` 不会给已有表加列）：任务自有对话是后加的语义。
	const cols = db.prepare("PRAGMA table_info(scheduler_tasks)").all() as { name?: string }[];
	if (!cols.some((c) => c.name === "own_conversation")) {
		db.exec("ALTER TABLE scheduler_tasks ADD COLUMN own_conversation INTEGER NOT NULL DEFAULT 0");
	}
	if (!cols.some((c) => c.name === "new_conversation_per_run")) {
		db.exec("ALTER TABLE scheduler_tasks ADD COLUMN new_conversation_per_run INTEGER NOT NULL DEFAULT 0");
	}
	if (!cols.some((c) => c.name === "engine")) {
		db.exec("ALTER TABLE scheduler_tasks ADD COLUMN engine TEXT NOT NULL DEFAULT 'pi'");
	}
	return db;
}

function parseJsonSafe<T>(raw: unknown): T | undefined {
	if (typeof raw !== "string" || !raw) return undefined;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return undefined;
	}
}

function parseLegacyJsonTasks(filePath: string): Map<string, StoredTask> {
	const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
		v?: unknown;
		tasks?: unknown;
	};
	if (!parsed || typeof parsed !== "object" || !parsed.tasks || typeof parsed.tasks !== "object") {
		return new Map();
	}
	const next = new Map<string, StoredTask>();
	for (const [id, raw] of Object.entries(parsed.tasks as Record<string, unknown>)) {
		if (!raw || typeof raw !== "object") continue;
		const r = raw as Record<string, unknown>;
		try {
			const task = normalizeSchedulerInput({
				id,
				target: r.target as SchedulerTaskInput["target"],
				graphId: r.graphId as string,
				name: r.name as string,
				description: r.description as string,
				cwd: r.cwd as string,
				kind: r.kind as SchedulerKind,
				spec: r.spec as string,
				timezone: (r as { timezone?: unknown }).timezone as string,
				prompt: r.prompt as string,
				enabled: r.enabled as boolean,
				model: r.model as string,
				thinkingLevel: r.thinkingLevel as string,
				catchUp: r.catchUp as SchedulerCatchUp,
				conversationId: r.conversationId as string,
				sessionFile: (r as { sessionFile?: unknown }).sessionFile as string,
				botId: (r as { botId?: unknown }).botId as string,
				ownConversation: (r as { ownConversation?: unknown }).ownConversation as boolean,
				newConversationPerRun: (r as { newConversationPerRun?: unknown }).newConversationPerRun as boolean,
				engine: (r as { engine?: unknown }).engine as string,
				materials: (r as { materials?: unknown }).materials as string[],
				oneShot: r.oneShot as boolean,
			});
			task.createdAt = typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : Date.now();
			task.updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : task.createdAt;
			next.set(id, {
				...task,
				...(validOrigin(r.origin) ? { origin: { ...r.origin } } : {}),
				...(typeof r.startedAt === "number" && Number.isFinite(r.startedAt) ? { startedAt: r.startedAt } : {}),
				...(validOccurrence(r.occurrence) ? { occurrence: { ...r.occurrence } } : {}),
				history: sanitizeHistory(r.history),
			});
		} catch {}
	}
	return next;
}

function readTasksFromDb(db: DatabaseSync): Map<string, StoredTask> {
	const taskRows = db.prepare("SELECT * FROM scheduler_tasks").all() as Record<string, unknown>[];
	const runRows = db.prepare("SELECT * FROM scheduler_runs ORDER BY at DESC, seq DESC").all() as Record<
		string,
		unknown
	>[];
	const runsByTask = new Map<string, SchedulerRunRecord[]>();
	for (const r of runRows) {
		const taskId = String(r.task_id ?? "");
		if (!taskId) continue;
		let list = runsByTask.get(taskId);
		if (!list) {
			list = [];
			runsByTask.set(taskId, list);
		}
		if (list.length >= SCHEDULER_HISTORY_MAX) continue;
		list.push({
			at: Number(r.at),
			ok: Number(r.ok) === 1,
			durationMs: Number(r.duration_ms ?? 0),
			...(r.target === "canvas" || r.target === "conversation" ? { target: r.target } : {}),
			...(typeof r.graph_id === "string" && r.graph_id ? { graphId: r.graph_id } : {}),
			...(typeof r.run_id === "string" && r.run_id ? { runId: r.run_id } : {}),
			...(typeof r.scheduled_for === "number" && Number.isFinite(r.scheduled_for)
				? { scheduledFor: r.scheduled_for }
				: {}),
			...(typeof r.conversation_id === "string" && r.conversation_id ? { conversationId: r.conversation_id } : {}),
			...(typeof r.session_file === "string" && r.session_file ? { sessionFile: r.session_file } : {}),
			...(typeof r.error === "string" && r.error ? { error: r.error } : {}),
			...(Number(r.manual) === 1 ? { manual: true as const } : {}),
		});
	}
	const next = new Map<string, StoredTask>();
	for (const r of taskRows) {
		const id = String(r.id ?? "");
		if (!id) continue;
		try {
			const materials = parseJsonSafe<string[]>(r.materials_json);
			const task = normalizeSchedulerInput({
				id,
				target: r.target as SchedulerTaskInput["target"],
				graphId: (r.graph_id as string) ?? undefined,
				name: r.name as string,
				description: r.description as string,
				cwd: r.cwd as string,
				kind: r.kind as SchedulerKind,
				spec: r.spec as string,
				timezone: (r.timezone as string) ?? undefined,
				prompt: r.prompt as string,
				enabled: Number(r.enabled) !== 0,
				model: r.model as string,
				thinkingLevel: r.thinking_level as string,
				catchUp: r.catch_up as SchedulerCatchUp,
				conversationId: r.conversation_id as string,
				sessionFile: r.session_file as string,
				botId: (r.bot_id as string) ?? undefined,
				ownConversation: Number(r.own_conversation) === 1,
				newConversationPerRun: Number(r.new_conversation_per_run) === 1,
				engine: (r.engine as string) ?? undefined,
				materials,
				oneShot: Number(r.one_shot) === 1,
			});
			task.createdAt = typeof r.created_at === "number" && Number.isFinite(r.created_at) ? r.created_at : Date.now();
			task.updatedAt =
				typeof r.updated_at === "number" && Number.isFinite(r.updated_at) ? r.updated_at : task.createdAt;
			const origin = parseJsonSafe<SchedulerTaskOrigin>(r.origin_json);
			const occurrence = parseJsonSafe<SchedulerOccurrence>(r.occurrence_json);
			next.set(id, {
				...task,
				...(validOrigin(origin) ? { origin: { ...origin } } : {}),
				...(typeof r.started_at === "number" && Number.isFinite(r.started_at) ? { startedAt: r.started_at } : {}),
				...(validOccurrence(occurrence) ? { occurrence: { ...occurrence } } : {}),
				// 老库没有这一列：没有地址的行本来就是「任务自己找一条」，按自有处理。
				ownConversation:
					Number(r.own_conversation) === 1 || (task.target !== "canvas" && !task.conversationId && !task.sessionFile),
				history: sanitizeHistory(runsByTask.get(id) ?? []),
			});
		} catch {}
	}
	return next;
}

function upsertTaskStmt(db: DatabaseSync) {
	return db.prepare(`
		INSERT INTO scheduler_tasks (
			id, target, graph_id, name, description, cwd, kind, spec, timezone, prompt,
			materials_json, enabled, model, thinking_level, catch_up, conversation_id,
			session_file, bot_id, one_shot, own_conversation, new_conversation_per_run, engine,
			origin_json, started_at, occurrence_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			target = excluded.target,
			graph_id = excluded.graph_id,
			name = excluded.name,
			description = excluded.description,
			cwd = excluded.cwd,
			kind = excluded.kind,
			spec = excluded.spec,
			timezone = excluded.timezone,
			prompt = excluded.prompt,
			materials_json = excluded.materials_json,
			enabled = excluded.enabled,
			model = excluded.model,
			thinking_level = excluded.thinking_level,
			catch_up = excluded.catch_up,
			conversation_id = excluded.conversation_id,
			session_file = excluded.session_file,
			bot_id = excluded.bot_id,
			one_shot = excluded.one_shot,
			own_conversation = excluded.own_conversation,
			new_conversation_per_run = excluded.new_conversation_per_run,
			engine = excluded.engine,
			origin_json = excluded.origin_json,
			started_at = excluded.started_at,
			occurrence_json = excluded.occurrence_json,
			created_at = excluded.created_at,
			updated_at = excluded.updated_at
	`);
}

function runUpsertTask(stmt: ReturnType<DatabaseSync["prepare"]>, t: StoredTask): void {
	stmt.run(
		t.id,
		t.target ?? "conversation",
		t.graphId ?? null,
		t.name,
		t.description,
		t.cwd,
		t.kind,
		t.spec,
		t.timezone ?? null,
		t.prompt,
		t.materials?.length ? JSON.stringify(t.materials) : null,
		t.enabled ? 1 : 0,
		t.model,
		t.thinkingLevel,
		t.catchUp,
		t.conversationId,
		t.sessionFile ?? "",
		t.botId ?? null,
		t.oneShot ? 1 : 0,
		t.ownConversation ? 1 : 0,
		t.newConversationPerRun ? 1 : 0,
		t.engine,
		t.origin ? JSON.stringify(t.origin) : null,
		t.startedAt ?? null,
		t.occurrence ? JSON.stringify(t.occurrence) : null,
		t.createdAt,
		t.updatedAt,
	);
}

function insertRunStmt(db: DatabaseSync) {
	return db.prepare(`
		INSERT INTO scheduler_runs (
			task_id, at, ok, duration_ms, target, graph_id, run_id, scheduled_for,
			conversation_id, session_file, error, manual
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
}

function runInsertRun(stmt: ReturnType<DatabaseSync["prepare"]>, taskId: string, r: SchedulerRunRecord): void {
	stmt.run(
		taskId,
		r.at,
		r.ok ? 1 : 0,
		r.durationMs,
		r.target ?? null,
		r.graphId ?? null,
		r.runId ?? null,
		r.scheduledFor ?? null,
		r.conversationId ?? null,
		r.sessionFile ?? null,
		r.error ?? null,
		r.manual ? 1 : 0,
	);
}

export class SchedulerStore {
	private tasks = new Map<string, StoredTask>();
	private nextFire = new Map<string, number>();
	private running = new Set<string>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private started = false;
	/** 调度器根 scope：`stop()` 连带中止所有在飞的执行（每个执行是它的子 scope）。 */
	private root: Scope | null = null;
	/** 并发上限打满时的重试时刻：防止「到期但起不来」被 setTimeout(0) 反复空转。 */
	private capRetryAt = 0;

	/** 变更与落盘的串行链（见 commit）。 */
	private chain: Promise<unknown> = Promise.resolve();

	private readonly maxConcurrentRuns: number;
	private readonly maxRunMs: number;

	constructor(
		private readonly dataDir: string,
		private readonly opts: {
			executor?: SchedulerExecutor;
			validateTask?: (task: SchedulerTask) => void;
			onChange?: () => void;
			notify?: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
			onTaskRemoved?: (taskId: string) => void;
			/** 同一时刻允许并发执行的定时任务上限（默认 3，防止整点并发打爆资源）。 */
			maxConcurrentRuns?: number;
			/** 单次执行硬超时毫秒数（默认 15 分钟；传 0 表示不限制）。 */
			maxRunMs?: number;
			/** 仅测试注入：拦截落盘前校验（模拟磁盘故障回滚）。 */
			beforePersist?: () => void;
		} = {},
	) {
		this.maxConcurrentRuns =
			typeof opts.maxConcurrentRuns === "number" &&
			Number.isFinite(opts.maxConcurrentRuns) &&
			opts.maxConcurrentRuns > 0
				? Math.floor(opts.maxConcurrentRuns)
				: DEFAULT_MAX_CONCURRENT_RUNS;
		this.maxRunMs =
			typeof opts.maxRunMs === "number" && Number.isFinite(opts.maxRunMs) && opts.maxRunMs >= 0
				? Math.floor(opts.maxRunMs)
				: DEFAULT_MAX_RUN_MS;
	}

	setExecutor(executor: SchedulerExecutor): void {
		this.opts.executor = executor;
	}

	start(): void {
		this.load();
		if (this.started) return;
		this.started = true;
		this.root = new Scope(undefined, "scheduler");
		this.reconcileInterruptedRuns();
		const now = Date.now();
		for (const task of this.tasks.values()) {
			if (!task.enabled) continue;
			const lastRun = task.history?.[0];
			// 锁在**上一次的计划时刻**上：重启不该把节奏往后推（旧实现用「上次跑完时间 + 间隔」）。
			const anchor = Math.max(0, lastRun?.scheduledFor ?? lastRun?.at ?? task.updatedAt);
			const fromBase = Math.max(anchor, task.updatedAt);
			const next = nextSlotFrom(task, fromBase, fromBase);
			if (next === null) continue;
			if (next <= now && task.catchUp === "once" && fromBase < now) {
				this.nextFire.set(task.id, now + 5000);
				void this.fire(task.id, false).catch((err) => this.reportFailure(err));
			} else if (next <= now) {
				this.nextFire.set(task.id, nextSlotFrom(task, fromBase, now) ?? now + TICK_MS);
			} else {
				this.nextFire.set(task.id, next);
			}
		}
		this.scheduleNextTimer();
	}

	stop(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		this.capRetryAt = 0;
		// 连带中止在飞的执行：停止不应该留下一个还在写历史的后台轮次。
		this.root?.dispose("scheduler:stop");
		this.root = null;
		this.started = false;
	}

	private scheduleNextTimer(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (!this.started) return;
		const now = Date.now();
		let earliest: number | null = null;
		for (const task of this.tasks.values()) {
			if (!task.enabled || this.running.has(task.id)) continue;
			let next = this.nextFire.get(task.id);
			if (next === undefined) {
				next = computeNextFire(task, Math.max(now, task.updatedAt)) ?? now + TICK_MS;
				this.nextFire.set(task.id, next);
			}
			if (earliest === null || next < earliest) earliest = next;
		}
		if (earliest === null) return;
		// 到期却没起来（并发上限）时不能 setTimeout(0) 空转：退到 1s 后再看，
		// 而任何一次跑完都会重新排定时器，所以不会错过空出槽位的时刻。
		const delay = Math.max(armDelay(earliest, now), this.capRetryAt - now, 1);
		this.timer = setTimeout(() => {
			void this.onTimerFired().catch((err) => this.reportFailure(err));
		}, delay);
		this.timer.unref?.();
	}

	private async onTimerFired(): Promise<void> {
		if (!this.started) return;
		try {
			await this.tick(Date.now());
		} finally {
			this.scheduleNextTimer();
		}
	}

	load(): void {
		try {
			const dbPath = schedulerDbFile(this.dataDir);
			const legacyPath = schedulerFile(this.dataDir);
			if (existsSync(dbPath)) {
				const db = openSchedulerDb(dbPath);
				try {
					this.tasks = readTasksFromDb(db);
				} finally {
					db.close();
				}
				return;
			}
			if (existsSync(legacyPath)) {
				const migrated = parseLegacyJsonTasks(legacyPath);
				if (migrated.size > 0) {
					mkdirSync(this.dataDir, { recursive: true });
					const db = openSchedulerDb(dbPath);
					try {
						this.writeFullTx(db, migrated, true);
					} finally {
						db.close();
					}
					try {
						renameSync(legacyPath, `${legacyPath}.migrated`);
					} catch {}
				}
				this.tasks = migrated;
				return;
			}
			this.tasks = new Map();
		} catch {
			this.tasks = new Map();
		}
	}

	private writeFullTx(db: DatabaseSync, next: Map<string, StoredTask>, includeRuns: boolean): void {
		const upsertStmt = upsertTaskStmt(db);
		const runStmt = includeRuns ? insertRunStmt(db) : null;
		db.exec("BEGIN IMMEDIATE");
		try {
			const existingIds = (db.prepare("SELECT id FROM scheduler_tasks").all() as { id: string }[]).map((r) => r.id);
			const delTaskStmt = db.prepare("DELETE FROM scheduler_tasks WHERE id = ?");
			const delRunsStmt = db.prepare("DELETE FROM scheduler_runs WHERE task_id = ?");
			for (const oldId of existingIds) {
				if (!next.has(oldId)) {
					delTaskStmt.run(oldId);
					delRunsStmt.run(oldId);
				}
			}
			for (const task of next.values()) {
				runUpsertTask(upsertStmt, task);
				if (runStmt && task.history?.length) {
					// 按时间升序插入，保证 seq 与历史顺序一致
					const chronological = [...task.history].reverse();
					for (const r of chronological) runInsertRun(runStmt, task.id, r);
				}
			}
			db.exec("COMMIT");
		} catch (err) {
			try {
				db.exec("ROLLBACK");
			} catch {}
			throw err;
		}
	}

	/**
	 * 真值提交：把这次变更应用到**最新状态**上，串行落盘，写完才切换内存投影。
	 * 落盘失败则不提交（内存保持原样，调用方各自兜底）。
	 */
	private commit(apply: (tasks: Map<string, StoredTask>) => void): Promise<void> {
		const run = async () => {
			const next = new Map(this.tasks);
			apply(next);
			await this.persist(next);
			this.tasks = next;
		};
		const chained = this.chain.then(run, run);
		this.chain = chained.catch(() => {});
		return chained;
	}

	/** 同步读侧（start() 的重启对账）触发的清理：排队提交，不阻塞启动。 */
	private queueCommit(apply: (tasks: Map<string, StoredTask>) => void): void {
		void this.commit(apply).catch((err) => this.reportFailure(err));
	}

	private async persist(next: Map<string, StoredTask>): Promise<void> {
		this.opts.beforePersist?.();
		mkdirSync(this.dataDir, { recursive: true });
		const db = openSchedulerDb(schedulerDbFile(this.dataDir));
		try {
			this.writeFullTx(db, next, false);
		} finally {
			db.close();
		}
	}

	private persistRunAndClearOccurrence(id: string, run: SchedulerRunRecord): void {
		this.opts.beforePersist?.();
		mkdirSync(this.dataDir, { recursive: true });
		const db = openSchedulerDb(schedulerDbFile(this.dataDir));
		try {
			db.exec("BEGIN IMMEDIATE");
			try {
				const exists = db.prepare("SELECT 1 FROM scheduler_tasks WHERE id = ?").get(id);
				if (exists) {
					runInsertRun(insertRunStmt(db), id, run);
					db.prepare("UPDATE scheduler_tasks SET occurrence_json = NULL WHERE id = ?").run(id);
					db.prepare(
						`DELETE FROM scheduler_runs WHERE task_id = ? AND seq NOT IN (
							SELECT seq FROM scheduler_runs WHERE task_id = ? ORDER BY seq DESC LIMIT ?
						)`,
					).run(id, id, SCHEDULER_RUNS_KEEP_MAX);
				}
				db.exec("COMMIT");
			} catch (err) {
				try {
					db.exec("ROLLBACK");
				} catch {}
				throw err;
			}
		} finally {
			db.close();
		}
	}

	private reportFailure(err: unknown): void {
		console.error("[scheduler] execution failed:", err);
	}

	private notify(...args: Parameters<NonNullable<typeof this.opts.notify>>): void {
		try {
			this.opts.notify?.(...args);
		} catch (err) {
			this.reportFailure(err);
		}
	}

	private changed(): void {
		try {
			this.opts.onChange?.();
		} catch {}
	}

	list(): SchedulerTaskView[] {
		const now = Date.now();
		return [...this.tasks.values()]
			.map((t) => {
				const history = sanitizeHistory(t.history);
				return {
					id: t.id,
					target: t.target ?? "conversation",
					...(t.graphId ? { graphId: t.graphId } : {}),
					name: t.name,
					description: t.description,
					cwd: t.cwd,
					kind: t.kind,
					spec: t.spec,
					...(t.timezone ? { timezone: t.timezone } : {}),
					prompt: t.prompt,
					...(t.materials?.length ? { materials: [...t.materials] } : {}),
					enabled: t.enabled,
					model: t.model,
					thinkingLevel: t.thinkingLevel,
					catchUp: t.catchUp,
					conversationId: t.conversationId,
					sessionFile: t.sessionFile ?? "",
					...(t.botId ? { botId: t.botId } : {}),
					oneShot: t.oneShot,
					ownConversation: t.ownConversation,
					newConversationPerRun: t.newConversationPerRun,
					engine: t.engine,
					...(t.origin ? { origin: { ...t.origin } } : {}),
					...(t.startedAt !== undefined ? { startedAt: t.startedAt } : {}),
					createdAt: t.createdAt,
					updatedAt: t.updatedAt,
					nextFire: !t.enabled ? null : (this.nextFire.get(t.id) ?? computeNextFire(t, Math.max(now, t.updatedAt))),
					lastRun: history[0] ?? null,
					history,
					running: this.running.has(t.id),
				} satisfies SchedulerTaskView;
			})
			.sort((a, b) => a.name.localeCompare(b.name, "zh"));
	}

	async upsert(input: SchedulerTaskInput, origin?: SchedulerTaskOrigin): Promise<SchedulerTask> {
		if (origin !== undefined && !validOrigin(origin)) throw new Error("Invalid scheduled-task creation origin");
		const prev = this.tasks.get(String(input.id ?? "").trim());
		const task = normalizeSchedulerInput({
			...input,
			...(prev && input.target === undefined && input.graphId === undefined
				? { target: prev.target, graphId: prev.graphId }
				: {}),
		});
		if (origin) task.origin = { ...origin };
		if (prev) {
			task.origin = prev.origin;
			task.startedAt = prev.startedAt;
			task.createdAt = prev.createdAt;
			task.updatedAt = Date.now();
			// 表单未显式传入的字段保留原值，避免编辑名称/提示词时把暂停态、时区或一次性标记静默重置。
			if (input.enabled === undefined) task.enabled = prev.enabled;
			if (input.timezone === undefined && prev.timezone) task.timezone = prev.timezone;
			if (input.oneShot === undefined) task.oneShot = prev.oneShot;
			if (input.newConversationPerRun === undefined) task.newConversationPerRun = prev.newConversationPerRun;
			if (input.engine === undefined) task.engine = prev.engine;
			// 面板编辑不会重发 materials（它是 AI 侧输入）：省略 = 保持原值；显式 [] = 清空。
			if (input.materials === undefined && prev.materials?.length) task.materials = [...prev.materials];
			if (
				task.target !== "canvas" &&
				prev.target !== "canvas" &&
				(prev.botId ?? "") === (task.botId ?? "") &&
				input.conversationId === undefined &&
				input.sessionFile === undefined
			) {
				task.conversationId = prev.conversationId;
				task.sessionFile = prev.sessionFile ?? "";
			}
			// 自有/绑定只跟**原值**走：面板编辑不带地址，不能靠 normalize 猜（那会把用户对话标成自有，
			// 一旦投递失败就会违规改绑，#959）。
			if (input.ownConversation === undefined) task.ownConversation = prev.ownConversation;
		} else if (task.target !== "canvas" && !task.conversationId && !task.sessionFile) {
			// 新建时没有地址 = 这条任务还没有自己的对话：第一次运行会建一条并记住。
			task.ownConversation = true;
		}
		this.opts.validateTask?.(task);
		const history = prev?.history ? sanitizeHistory(prev.history) : [];
		await this.commit((tasks) => tasks.set(task.id, { ...task, history }));
		this.nextFire.set(task.id, computeNextFire(task, Date.now()) ?? Date.now() + TICK_MS);
		this.scheduleNextTimer();
		this.changed();
		return task;
	}

	async cancelUnstartedFromCalls(
		sessionFile: string,
		toolCallIds: ReadonlySet<string>,
		commit?: () => void,
	): Promise<number> {
		const removed: string[] = [];
		for (const [id, task] of this.tasks) {
			if (
				!task.origin ||
				!(process.platform === "win32"
					? sameSessionFile(task.origin.sessionFile, sessionFile)
					: task.origin.sessionFile === sessionFile) ||
				!toolCallIds.has(task.origin.toolCallId) ||
				this.running.has(id) ||
				task.startedAt !== undefined ||
				task.history?.length
			)
				continue;
			removed.push(id);
		}
		const previous = this.tasks;
		if (removed.length)
			await this.commit((tasks) => {
				for (const id of removed) tasks.delete(id);
			});
		try {
			commit?.();
		} catch (err) {
			if (removed.length) {
				try {
					await this.commit((tasks) => {
						for (const id of removed) {
							const before = previous.get(id);
							if (before) tasks.set(id, before);
						}
					});
				} catch (restoreError) {
					throw new Error(
						`Transcript update failed (${String(err)}); scheduled tasks could not be restored (${String(restoreError)}). Inspect the scheduler before retrying.`,
					);
				}
			}
			throw err;
		}
		if (!removed.length) return 0;
		for (const id of removed) {
			this.nextFire.delete(id);
			try {
				this.opts.onTaskRemoved?.(id);
			} catch (err) {
				this.reportFailure(err);
			}
		}
		this.scheduleNextTimer();
		this.changed();
		return removed.length;
	}

	async remove(id: string): Promise<boolean> {
		const ok = this.tasks.has(id);
		if (ok) {
			await this.commit((tasks) => tasks.delete(id));
			this.nextFire.delete(id);
			this.scheduleNextTimer();
			this.changed();
			try {
				this.opts.onTaskRemoved?.(id);
			} catch {}
		}
		return ok;
	}

	async setEnabled(id: string, enabled: boolean): Promise<SchedulerTask | null> {
		const prev = this.tasks.get(id);
		if (!prev) return null;
		const t = { ...prev, enabled, updatedAt: Date.now() };
		await this.commit((tasks) => tasks.set(id, t));
		this.nextFire.set(id, computeNextFire(t, Date.now()) ?? Date.now() + TICK_MS);
		this.scheduleNextTimer();
		this.changed();
		return { ...t };
	}

	async rebind(id: string, binding: { conversationId?: string; sessionFile?: string }): Promise<boolean> {
		const prev = this.tasks.get(id);
		if (!prev || prev.target === "canvas") return false;
		const t = { ...prev };
		let dirty = false;
		if (binding.conversationId !== undefined) {
			const v = String(binding.conversationId ?? "")
				.trim()
				.slice(0, 128);
			if (v !== t.conversationId) {
				t.conversationId = v;
				dirty = true;
			}
		}
		if (binding.sessionFile !== undefined) {
			const v = String(binding.sessionFile ?? "")
				.trim()
				.slice(0, 1024);
			if (v !== (t.sessionFile ?? "")) {
				t.sessionFile = v;
				dirty = true;
			}
		}
		if (!dirty) return false;
		t.updatedAt = Date.now();
		await this.commit((tasks) => tasks.set(id, t));
		this.changed();
		return true;
	}

	async tick(now = Date.now()): Promise<void> {
		const dueTasks: Array<{ task: StoredTask; next: number }> = [];
		for (const task of this.tasks.values()) {
			if (!task.enabled) continue;
			let next = this.nextFire.get(task.id);
			if (next === undefined) {
				next = computeNextFire(task, Math.max(now, task.updatedAt)) ?? now + TICK_MS;
				this.nextFire.set(task.id, next);
			}
			if (this.running.has(task.id)) {
				if (next <= now) {
					const nextSlot = nextSlotFrom(task, next, now) ?? now + TICK_MS;
					this.nextFire.set(task.id, nextSlot);
					this.changed();
					this.notify(
						"info",
						`定时任务「${task.name}」上一轮仍在执行中，本次定时触发已顺延至下个周期（${new Date(nextSlot).toLocaleTimeString()}）。`,
						`Scheduled task "${task.name}" is still running from previous turn; postponed to next interval (${new Date(nextSlot).toLocaleTimeString()}).`,
					);
				}
				continue;
			}
			if (next <= now) {
				dueTasks.push({ task, next });
			}
		}
		// 按到期时间升序触发，避免并发上限下排在前面的高频任务饿死更早到期的任务。
		dueTasks.sort((a, b) => a.next - b.next);
		for (const { task, next } of dueTasks) {
			if (this.running.size >= this.maxConcurrentRuns) {
				// 起不来的任务仍然是「到期」状态；给它一个退避时刻，不要在每个 tick 里空转重试。
				this.capRetryAt = now + CAP_RETRY_MS;
				break;
			}
			// 传计划槽位而不是 tick 时刻：周期记账与下一次推进都以槽位为准（否则每晚几秒，累积成漂移）。
			void this.fire(task.id, false, next).catch((err) => this.reportFailure(err));
		}
	}

	async runNow(id: string): Promise<SchedulerExecutorResult> {
		const task = this.tasks.get(id);
		if (!task) return { ok: false, error: "任务不存在" };
		if (this.running.has(id)) return { ok: false, error: "任务正在执行中" };
		return this.fire(id, true);
	}

	private async fire(id: string, manual: boolean, triggerAt?: number): Promise<SchedulerExecutorResult> {
		const task = this.tasks.get(id);
		if (!task) return { ok: false, error: "任务不存在" };
		const executor = this.opts.executor;
		const startedAt = Date.now();
		// occurrence 与 startedAt 必须同一次 save 落盘：分开写就会出现「记了开始、没记 identity」的窗口。
		const occurrence: SchedulerOccurrence = {
			runId: `run-${randomOccurrenceId()}`,
			scheduledFor: triggerAt !== undefined ? Math.max(0, triggerAt) : startedAt,
		};
		const scheduleBase = triggerAt !== undefined ? Math.max(triggerAt, startedAt) : startedAt;
		// 这一轮开始时的排期形状：跑的过程里被改成另一个 cron / 间隔，就不能再拿旧槽位当锚点。
		const scheduleKeyAtStart = scheduleKey(task);
		// 运行位与下次触发时间必须在第一个 await 之前落到内存：落盘是异步的，否则同一个 tick 里的
		// 第二次触发会穿过重入检查，面板也会在那几毫秒里显示成「没在跑」。落盘失败时逐个回滚，
		// 保持「写失败 = 没开始」这条旧语义。
		const prevNextFire = this.nextFire.get(id);
		this.running.add(id);
		if (!task.oneShot && !manual) {
			this.nextFire.set(id, nextSlotFrom(task, occurrence.scheduledFor, scheduleBase) ?? scheduleBase + TICK_MS);
		}
		try {
			await this.commit((tasks) =>
				tasks.set(id, {
					...(tasks.get(id) ?? task),
					occurrence,
					...(task.origin && task.startedAt === undefined ? { startedAt } : {}),
				}),
			);
		} catch (err) {
			// 落盘失败 = 这次触发**没有留下运行记录**：不执行（否则会产生没有任何痕迹的副作用，
			// 重启对账也无从判断结果），回滚「已开始」投影并如实告警，下一次槽位再试。
			this.running.delete(id);
			// 保留已推进的下次触发时间：失败一次不该在同一槽位反复重试。
			if (prevNextFire === undefined) this.nextFire.delete(id);
			this.scheduleNextTimer();
			this.reportFailure(err);
			const persistError = `Failed to persist scheduled-task start: ${String(err)}`;
			this.notify(
				"warning",
				`定时任务「${task.name}」${manual ? "手动" : "定时"}触发失败：${persistError}`,
				`Scheduled task "${task.name}" ${manual ? "manual" : "automatic"} run failed: ${persistError}`,
			);
			return { ok: false, error: persistError };
		}
		this.changed();
		let result: SchedulerExecutorResult;
		// 一次执行的收尾（中止信号 / 硬超时 / 父 scope 登记）只有一条路：`dispose(reason)`。
		const run = createSchedulerRunScope({
			taskId: id,
			maxRunMs: this.maxRunMs,
			timeoutMessage: `执行超时（超过 ${Math.max(1, Math.round(this.maxRunMs / 1000))} 秒）`,
			...(this.root ? { parent: this.root } : {}),
		});
		try {
			if (!executor) {
				result = { ok: false, error: "调度器执行器未接入（当前引擎不支持定时任务）" };
			} else {
				result = await run.race(executor({ ...task }, { signal: run.signal }));
			}
		} catch (err) {
			result = { ok: false, error: String(err instanceof Error ? err.message : err) };
		} finally {
			run.dispose("settled");
		}
		const durationMs = Date.now() - startedAt;
		try {
			await this.recordRun(id, {
				at: Date.now(),
				ok: result.ok,
				durationMs,
				target: task.target ?? "conversation",
				...(task.graphId ? { graphId: task.graphId } : {}),
				// 执行器没给 runId 时用触发分配的 identity：历史与账本才对得上同一次运行。
				runId: result.runId ?? occurrence.runId,
				scheduledFor: occurrence.scheduledFor,
				...(result.conversationId ? { conversationId: result.conversationId } : {}),
				...(result.sessionFile ? { sessionFile: result.sessionFile } : {}),
				...(result.error ? { error: result.error.slice(0, 500) } : {}),
				...(manual ? { manual } : {}),
			});
			if (task.oneShot) await this.remove(id);
		} catch (err) {
			result = {
				ok: false,
				error: `Failed to persist scheduled-task run: ${String(err instanceof Error ? err.message : err)}`,
			};
			this.reportFailure(err);
		} finally {
			const cur = this.tasks.get(id);
			if (cur && task.oneShot) {
				this.tasks.set(id, { ...cur, enabled: false });
				this.nextFire.delete(id);
			} else if (cur && cur.enabled && !manual) {
				const now = Date.now();
				const currentNext = this.nextFire.get(id);
				if (scheduleKey(cur) !== scheduleKeyAtStart) {
					// 排期被改过：旧槽位不再属于新规则，从“现在”重新起算一个完整周期。
					this.nextFire.set(id, computeNextFire(cur, now) ?? now + TICK_MS);
				} else if (currentNext === undefined || currentNext <= now) {
					// 只从「这一轮的计划槽位」推进：跑得久就跳过错过的槽位，但周期不会被执行时长拖慢；
					// 已经排到未来的下次触发（例如运行中顺延）不覆盖。
					this.nextFire.set(id, nextSlotFrom(cur, occurrence.scheduledFor, now) ?? now + TICK_MS);
				}
			}
			this.running.delete(id);
			if (this.running.size < this.maxConcurrentRuns) this.capRetryAt = 0;
			this.scheduleNextTimer();
			this.changed();
		}
		const label = `⏰ ${task.name}`;
		if (result.ok) {
			this.notify(
				"info",
				`定时任务「${task.name}」${manual ? "手动" : "定时"}触发完成（${(durationMs / 1000).toFixed(0)}s）——${label}`,
				`Scheduled task "${task.name}" ${manual ? "manually" : "automatically"} finished (${Math.round(durationMs / 1000)}s) — ${label}`,
			);
		} else {
			this.notify(
				"warning",
				`定时任务「${task.name}」${manual ? "手动" : "定时"}触发失败：${result.error ?? "未知错误"}`,
				`Scheduled task "${task.name}" ${manual ? "manual" : "automatic"} run failed: ${result.error ?? "unknown error"}`,
			);
		}
		return result;
	}

	private async recordRun(id: string, run: SchedulerRunRecord): Promise<void> {
		if (!this.tasks.has(id)) return;
		// 终态与「清 occurrence」在同一个 SQLite 事务内提交，并与 commit() 串行链保持顺序一致。
		const execute = async () => {
			if (!this.tasks.has(id)) return;
			this.persistRunAndClearOccurrence(id, run);
			const next = new Map(this.tasks);
			const t = next.get(id);
			if (!t) return;
			const { occurrence: _settled, ...rest } = t;
			next.set(id, { ...rest, history: [run, ...sanitizeHistory(t.history)].slice(0, SCHEDULER_HISTORY_MAX) });
			this.tasks = next;
		};
		const chained = this.chain.then(execute, execute);
		this.chain = chained.catch(() => {});
		return chained;
	}

	/**
	 * 重启对账（issues #976）：上一次进程留下了 `occurrence` 却没有终态记录 = 这次触发的结果未知。
	 * 不静默重投（会真的再跑一遍、可能重复推送/重复写数据），只如实告知并提示手动 `runNow`。
	 */
	private reconcileInterruptedRuns(): void {
		const pending = [...this.tasks.values()].filter((task) => task.occurrence);
		if (pending.length === 0) return;
		for (const task of pending) {
			const { occurrence: lost } = task;
			const when = new Date(lost?.scheduledFor ?? Date.now()).toLocaleString();
			this.notify(
				"warning",
				`定时任务「${task.name}」上次触发（${when}，runId=${lost?.runId ?? "?"}）没有留下结果记录：结果未知。本次不会自动重投，需要的话请手动「立即运行」。`,
				`Scheduled task "${task.name}" was fired at ${when} (runId=${lost?.runId ?? "?"}) but never recorded a result: outcome unknown. It will not be re-fired automatically — use "Run now" if you need it.`,
			);
		}
		// start() 是同步启动钩子：这里只排队提交（同一条队列，不会逆序覆盖后面的写入）。
		this.queueCommit((tasks) => {
			for (const task of pending) {
				const cur = tasks.get(task.id);
				if (!cur) continue;
				const { occurrence: _lost, ...rest } = cur;
				tasks.set(task.id, rest);
			}
		});
		this.changed();
	}
}
