/**
 * 定时任务的**持久化**：SQLite 表结构 / 老库补列 / 老 JSON 迁移，以及「行形状」的合并规则。
 *
 * 这一层只认「一张表怎么读写」，不认识引擎、计时器、通知；状态机在 `scheduler-tasks.ts`。
 * 三个不变量在这里：
 * - 编辑是 patch（`editablePatch` / `mergeEditedTask`），运行身份（origin/startedAt/occurrence）不可被覆盖；
 * - 终态记录与「清 occurrence」在同一个事务里提交（`saveRunAndClearOccurrence`）；
 * - 相位（`next_fire`）跟任务行一起落盘：重启只读它，不从历史反推（`StoredTask.nextFireAt`）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
	normalizeSchedulerInput,
	SCHEDULER_HISTORY_MAX,
	type SchedulerCatchUp,
	type SchedulerKind,
	type SchedulerOccurrence,
	type SchedulerRunRecord,
	type SchedulerTask,
	type SchedulerTaskInput,
	type SchedulerTaskOrigin,
} from "./scheduler-model.js";

export const SCHEDULER_FILE = "scheduler-tasks.json";
export const SCHEDULER_DB_FILE = "scheduler-tasks.db";

export function schedulerFile(dataDir: string): string {
	return join(dataDir, SCHEDULER_FILE);
}

export function schedulerDbFile(dataDir: string): string {
	return join(dataDir, SCHEDULER_DB_FILE);
}

export function validOrigin(value: unknown): value is SchedulerTaskOrigin {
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
		Number.isFinite(occ.scheduledFor) &&
		(occ.manual === undefined || typeof occ.manual === "boolean")
	);
}

export interface StoredTask extends SchedulerTask {
	history?: SchedulerRunRecord[];
	/**
	 * 下一次触发的**计划槽位**（相位真相源）。
	 *
	 * 它不是任务语义，也不进协议：只在「重启后接上节奏」时被读。
	 * 旧实现不存它，重启时靠「最后一条运行的 scheduledFor + 间隔」反推，于是手动运行
	 * （`scheduledFor` = 手动时刻）会把相位永久推后一格（间隔任务漂移）。
	 */
	nextFireAt?: number;
}

/**
 * 编辑落到已有任务上：**patch，不是整行覆盖**。
 *
 * 「运行身份」三件（`origin` / `startedAt` / `occurrence`）只有 `fire` / `recordRun` 能写，任何表单编辑都碰不到。
 * 旧实现是「新行 + 逐字段白名单保留」，漏一个字段就丢一次证据——`occurrence` 就是这样被面板编辑抹掉的：
 * 运行中改个名字，重启对账再也不知道那次触发有没有结果，`catchUp: once` 还会照样补跑一遍。
 */
export function mergeEditedTask(
	prev: StoredTask,
	patch: Partial<SchedulerTask>,
	history: SchedulerRunRecord[],
): StoredTask {
	const next: StoredTask = { ...prev, ...patch, createdAt: prev.createdAt, history };
	if (prev.origin) next.origin = { ...prev.origin };
	if (prev.startedAt !== undefined) next.startedAt = prev.startedAt;
	if (prev.occurrence) next.occurrence = { ...prev.occurrence };
	return next;
}

/**
 * 这次编辑到底改哪些字段：**只有调用方真的给了的字段**。
 *
 * 没给 = 保持库里最新值（面板编辑不会静默重置暂停态 / 时区 / 一次性标记 / 绑定地址），
 * 给了 = 改（`""` 也算给了，就是清空）。旧实现用归一化后的默认值整行写回，
 * 于是「哪些字段没给」得靠逐字段白名单猜，新加一个字段就得记得补一次。
 */
export function editablePatch(
	input: SchedulerTaskInput,
	task: SchedulerTask,
	now = Date.now(),
): Partial<SchedulerTask> {
	const patch: Partial<SchedulerTask> = {
		name: task.name,
		description: task.description,
		cwd: task.cwd,
		kind: task.kind,
		spec: task.spec,
		prompt: task.prompt,
		updatedAt: now,
	};
	if (input.target !== undefined || input.graphId !== undefined) {
		// 目标与工程 id 是同一件事的两面（`graphId` 单独给也意味着 canvas）：要么一起改，要么都不改。
		patch.target = task.target;
		patch.graphId = task.graphId;
	}
	if (input.timezone !== undefined) patch.timezone = task.timezone;
	if (input.enabled !== undefined) patch.enabled = task.enabled;
	if (input.model !== undefined) patch.model = task.model;
	if (input.thinkingLevel !== undefined) patch.thinkingLevel = task.thinkingLevel;
	if (input.catchUp !== undefined) patch.catchUp = task.catchUp;
	if (input.oneShot !== undefined) patch.oneShot = task.oneShot;
	if (input.newConversationPerRun !== undefined) patch.newConversationPerRun = task.newConversationPerRun;
	if (input.engine !== undefined) patch.engine = task.engine;
	if (input.materials !== undefined) patch.materials = task.materials;
	if (input.botId !== undefined) patch.botId = task.botId;
	if (input.conversationId !== undefined) patch.conversationId = task.conversationId;
	if (input.sessionFile !== undefined) patch.sessionFile = task.sessionFile;
	if (input.ownConversation !== undefined) patch.ownConversation = task.ownConversation;
	return patch;
}

export function sanitizeHistory(v: unknown): SchedulerRunRecord[] {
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
			...(rec.accepted === true ? { accepted: true as const } : {}),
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
		-- 防御：正常只有一个内核写这个库（shared/instance-lock），但备份/同步/误起的第二个进程
		-- 也能把 BEGIN IMMEDIATE 变成 SQLITE_BUSY。默认 busy_timeout 是 0（立即抛错 = 一次触发凭空失败）。
		PRAGMA busy_timeout = 5000;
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
			next_fire INTEGER,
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
			accepted INTEGER,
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
	// 相位（下次触发的计划槽位）是后加的持久列：老库没有它时按历史反推（见 `SchedulerStore.start()`）。
	if (!cols.some((c) => c.name === "next_fire")) {
		db.exec("ALTER TABLE scheduler_tasks ADD COLUMN next_fire INTEGER");
	}
	// 「已投递（未跑完）」是后加的记录维度：老库补列，读侧缺省就是 false（= 真跑完）。
	const runCols = db.prepare("PRAGMA table_info(scheduler_runs)").all() as { name?: string }[];
	if (!runCols.some((c) => c.name === "accepted")) {
		db.exec("ALTER TABLE scheduler_runs ADD COLUMN accepted INTEGER");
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
		} catch (err) {
			console.error(`[scheduler] failed to load task ${id}:`, err);
		}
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
			...(Number(r.accepted) === 1 ? { accepted: true as const } : {}),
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
				...(typeof r.next_fire === "number" && Number.isFinite(r.next_fire) ? { nextFireAt: r.next_fire } : {}),
				// 老库没有这一列：没有地址的行本来就是「任务自己找一条」，按自有处理。
				ownConversation:
					Number(r.own_conversation) === 1 || (task.target !== "canvas" && !task.conversationId && !task.sessionFile),
				history: sanitizeHistory(runsByTask.get(id) ?? []),
			});
		} catch (err) {
			console.error(`[scheduler] failed to load task ${id}:`, err);
		}
	}
	return next;
}

function upsertTaskStmt(db: DatabaseSync) {
	return db.prepare(`
		INSERT INTO scheduler_tasks (
			id, target, graph_id, name, description, cwd, kind, spec, timezone, prompt,
			materials_json, enabled, model, thinking_level, catch_up, conversation_id,
			session_file, bot_id, one_shot, own_conversation, new_conversation_per_run, engine,
			origin_json, started_at, occurrence_json, next_fire, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
			next_fire = excluded.next_fire,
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
		typeof t.nextFireAt === "number" && Number.isFinite(t.nextFireAt) ? t.nextFireAt : null,
		t.createdAt,
		t.updatedAt,
	);
}

function insertRunStmt(db: DatabaseSync) {
	return db.prepare(`
		INSERT INTO scheduler_runs (
			task_id, at, ok, duration_ms, target, graph_id, run_id, scheduled_for,
			conversation_id, session_file, error, accepted, manual
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
		r.accepted ? 1 : null,
		r.manual ? 1 : 0,
	);
}

/** 整表写入（仅老 JSON 迁移用一次）：先把不在本次集合里的行清掉，再逐行 upsert。 */
function writeFullTx(db: DatabaseSync, next: Map<string, StoredTask>, includeRuns: boolean): void {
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
 * 读任务表：有 SQLite 就读它；只有老 `scheduler-tasks.json` 就一次性迁进来（迁完改名留档）。
 *
 * **读失败与「没有任务」是两件事**：调用方拿到 `error` 必须如实报出去（健康快照 + 一条告警）。
 * 旧实现把两者都吞成空表：DB 损坏 / `SQLITE_BUSY`（备份、误起的第二个进程）时，面板显示 0 条、
 * 健康快照说 ok，用户以为任务全没了，而且本进程内再也不重试。
 *
 * 失败时返回的空表**不会**导致磁盘上的行被删：`saveTaskDiff()` 只删「prev 里有、next 里没有」的 id。
 */
export interface LoadedTasks {
	tasks: Map<string, StoredTask>;
	/** 读盘失败的原因（成功/无文件时为 undefined）。 */
	error?: string;
}

export function loadTasks(dataDir: string): LoadedTasks {
	try {
		const dbPath = schedulerDbFile(dataDir);
		const legacyPath = schedulerFile(dataDir);
		if (existsSync(dbPath)) {
			const db = openSchedulerDb(dbPath);
			try {
				return { tasks: readTasksFromDb(db) };
			} finally {
				db.close();
			}
		}
		if (existsSync(legacyPath)) {
			const migrated = parseLegacyJsonTasks(legacyPath);
			if (migrated.size > 0) {
				mkdirSync(dataDir, { recursive: true });
				const db = openSchedulerDb(dbPath);
				try {
					writeFullTx(db, migrated, true);
				} finally {
					db.close();
				}
				try {
					renameSync(legacyPath, `${legacyPath}.migrated`);
				} catch {}
			}
			return { tasks: migrated };
		}
		return { tasks: new Map() };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error("[scheduler] load failed:", err);
		return { tasks: new Map(), error: message };
	}
}

/** 任务行的增量落盘：只写变了的行；删掉的行连带删掉运行历史。 */
export function saveTaskDiff(dataDir: string, prev: Map<string, StoredTask>, next: Map<string, StoredTask>): void {
	mkdirSync(dataDir, { recursive: true });
	const db = openSchedulerDb(schedulerDbFile(dataDir));
	try {
		const upsertStmt = upsertTaskStmt(db);
		const delTaskStmt = db.prepare("DELETE FROM scheduler_tasks WHERE id = ?");
		const delRunsStmt = db.prepare("DELETE FROM scheduler_runs WHERE task_id = ?");
		db.exec("BEGIN IMMEDIATE");
		try {
			for (const oldId of prev.keys()) {
				if (!next.has(oldId)) {
					delTaskStmt.run(oldId);
					delRunsStmt.run(oldId);
				}
			}
			for (const [id, task] of next) {
				if (prev.get(id) !== task) {
					runUpsertTask(upsertStmt, task);
				}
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

/**
 * 终态记录 + 清 `occurrence` 在**同一个事务**里提交（#976）：
 * 分两次写就会出现「记了结果、没清 identity」或反过来的窗口，重启对账只能猜。
 */
export function saveRunAndClearOccurrence(dataDir: string, id: string, run: SchedulerRunRecord): void {
	mkdirSync(dataDir, { recursive: true });
	const db = openSchedulerDb(schedulerDbFile(dataDir));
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
