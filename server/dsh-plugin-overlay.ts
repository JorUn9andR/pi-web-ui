/**
 * DSH profile 插件行的**唯一**读 / 写口径：列出引擎侧组合出来的行，写我们自己的覆盖层。
 *
 * 为什么要有这个文件：
 * - DSH 的插件树是「bundle 层 → profile patch → home patch → `--patch` overlay」组合出来的。
 *   我们启动 `dsh acp` 时本来就要带一份 `--patch`（自定义 provider），所以「改开关」这件事
 *   必须写进**我们自己的**覆盖层，而不是去改用户 `~/.dsh` 里手写的 `cordis.patch.yml`。
 * - 覆盖层排在最后一层，所以 `disabled` 以我们写的为准；用户随时删掉这个文件就能恢复原样。
 * - 生效时机由 DSH 的进程模型决定：`AcpAgentDriver.sendPrompt` 每一轮都 spawn 一个新的
 *   `dsh acp` 进程（`server/universal/acp/acp-driver.ts`），所以**下一轮对话生效**，
 *   既不需要热重载，也不需要重启服务。
 *
 * 这里只做三件事：读覆盖层、写覆盖层、跑一次 `--dump-config` 并解析出组合后的行。
 * 解析器是纯函数（`parseDshDumpConfig`），单测直接喂文本。
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { writeAtomic } from "./atomic-file.js";
import { resolveEngineCliLaunch } from "./engine-cli.js";
import { runProcess, firstLine } from "./run-process.js";

/** 我们启动的 DSH profile。`dsh acp` 缩写即 `dsh --profile acp`，两处必须同一个名字。 */
export const DSH_ACP_PROFILE = "acp";

/** DSH home：CLI 自己的默认目录（我们不给子进程设 `DSH_HOME`，所以用户手装的插件落在这里）。 */
export function dshHome(): string {
	return process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
}

export function dshProfileDir(profile: string = DSH_ACP_PROFILE): string {
	return join(dshHome(), "profiles", profile);
}

/** 我们自己维护的覆盖层（不是用户的 `cordis.patch.yml`）。 */
export function dshOverlayPath(dataDir: string): string {
	return join(dataDir, "dsh", "overlay.json");
}

/** 一条覆盖：`disabled` 是我们这一层给出的判定。 */
export interface DshRowOverride {
	id: string;
	disabled: boolean;
}

/** 组合树里的一行（读的是 `dsh --dump-config` 的输出，不含我们的覆盖层）。 */
export interface DshProfileRow {
	id: string;
	name?: string;
	/** 该行在**不含我们覆盖层**的组合里是否被关掉。 */
	disabled: boolean;
	/** 打出这一行的层（`# == @deepseek-ai/dsh-base, patched by ...` 这类注释的正文）。 */
	source?: string;
}

function normalizeOverrides(value: unknown): DshRowOverride[] {
	if (!Array.isArray(value)) return [];
	const out: DshRowOverride[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object") continue;
		const id = (entry as { id?: unknown }).id;
		const disabled = (entry as { disabled?: unknown }).disabled;
		if (typeof id !== "string" || !id.trim() || typeof disabled !== "boolean") continue;
		out.push({ id: id.trim(), disabled });
	}
	return out;
}

/**
 * 读覆盖层。缺文件 / 坏 JSON / 形状不对一律当作「没有覆盖」：覆盖层是可选的加速层，
 * 读不懂就当空的，绝不让它把引擎启动带崩（与 `versioned-doc` 的 fail-closed 不同的是，
 * 这里丢掉覆盖的后果只是开关回到用户配置）。
 */
export async function readDshOverlay(dataDir: string): Promise<DshRowOverride[]> {
	try {
		const raw = await readFile(dshOverlayPath(dataDir), "utf8");
		return normalizeOverrides(JSON.parse(raw));
	} catch {
		return [];
	}
}

export async function writeDshOverlay(dataDir: string, rows: readonly DshRowOverride[]): Promise<void> {
	const deduped = new Map<string, boolean>();
	for (const row of rows) deduped.set(row.id, row.disabled);
	const body = [...deduped].map(([id, disabled]) => ({ id, disabled }));
	await writeAtomic(
		dshOverlayPath(dataDir),
		JSON.stringify(
			body.sort((a, b) => a.id.localeCompare(b.id)),
			null,
			2,
		) + "\n",
		{ mode: 0o600 },
	);
}

/** 覆盖层作为 `--patch` 传给 `dsh acp` 的载荷；空数组 = 不必传这一层。 */
export function dshOverlayPatch(rows: readonly DshRowOverride[]): DshRowOverride[] {
	return rows.map((row) => ({ id: row.id, disabled: row.disabled }));
}

/**
 * 解析 `dsh --dump-config` 的输出。
 *
 * 只认两种行：`- id: <name>` 开一条新条目，其后缩进的 `name:` / `disabled:` 是它的字段；
 * 顶格 `# == <layer>` 注释标明这一层是谁打的 patch。别的字段（含 `!!js` 表达式）一律跳过——
 * 我们只要「有哪些行、叫什么、关没关」，不去理解配置本身。
 */
export function parseDshDumpConfig(text: string): DshProfileRow[] {
	const rows: DshProfileRow[] = [];
	let source: string | undefined;
	let current: DshProfileRow | undefined;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trimEnd();
		const layer = /^#\s*==\s*(.+)$/.exec(line);
		if (layer) {
			source = layer[1].trim();
			current = undefined;
			continue;
		}
		const start = /^-\s*id:\s*(.+)$/.exec(line);
		if (start) {
			const id = unquote(start[1]);
			if (!id) {
				current = undefined;
				continue;
			}
			current = { id, disabled: false, ...(source ? { source } : {}) };
			rows.push(current);
			continue;
		}
		if (!current || !/^\s+\S/.test(line)) continue;
		const field = /^\s+([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
		if (!field) continue;
		const [, key, value] = field;
		if (key === "name" && !current.name) {
			const name = unquote(value);
			if (name) current.name = name;
		} else if (key === "disabled") {
			current.disabled = value.trim().toLowerCase() === "true";
		}
	}
	return rows;
}

function unquote(value: string): string {
	const trimmed = value.trim();
	if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
		return trimmed.slice(1, -1).trim();
	}
	return trimmed;
}

export interface DshDumpResult {
	rows: DshProfileRow[];
	/** 组合树读失败的原因（CLI 没装 / 超时 / 退出码非零）；此时 `rows` 为空。 */
	error?: string;
}

/**
 * 跑一次 `dsh --profile acp --dump-config` 读组合树。
 *
 * 这是 DSH 官方文档写明的契约（"Any row it prints can be replaced by a patch of your own"）：
 * 不 boot、不打模型，实测 ~80ms。**不**传我们的覆盖层，这样读到的才是「我们这一层之下」的基础树。
 */
export async function readDshProfileRows(options: {
	timeoutMs?: number;
	executablePath?: string;
	profile?: string;
}): Promise<DshDumpResult> {
	const profile = options.profile ?? DSH_ACP_PROFILE;
	let launch: { file: string; args: string[] };
	try {
		launch = resolveEngineCliLaunch("dsh", {
			args: ["--profile", profile, "--dump-config"],
			...(options.executablePath ? { executablePath: options.executablePath } : {}),
		});
	} catch (error) {
		return { rows: [], error: error instanceof Error ? error.message : String(error) };
	}
	const result = await runProcess({
		cmd: launch.file,
		args: launch.args,
		timeoutMs: options.timeoutMs ?? 15_000,
		maxBytes: 4 * 1024 * 1024,
	});
	if (result.code !== 0) {
		const detail = firstLine(result.stderr) || firstLine(result.stdout);
		const reason = result.spawnError
			? result.spawnError
			: result.timedOut
				? "dsh --dump-config timed out"
				: detail || `dsh --dump-config exited with code ${result.code ?? "null"}`;
		return { rows: [], error: reason };
	}
	return { rows: parseDshDumpConfig(result.stdout) };
}

/** 合并「基础树的判定」与「我们覆盖层的判定」，得到界面上应该显示的最终状态。 */
export function effectiveRows(
	rows: readonly DshProfileRow[],
	overrides: readonly DshRowOverride[],
): Array<DshProfileRow & { overridden: boolean }> {
	const byId = new Map(overrides.map((row) => [row.id, row.disabled]));
	return rows.map((row) => {
		const override = byId.get(row.id);
		return override === undefined ? { ...row, overridden: false } : { ...row, disabled: override, overridden: true };
	});
}
