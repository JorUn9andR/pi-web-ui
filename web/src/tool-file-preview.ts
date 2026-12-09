import { parseFileMutationArgs, type DiffHunk, type FileDiffData } from "./file-diff";

export interface ToolFileLineRange {
	lineStart?: number;
	lineEnd?: number;
}

function positiveInt(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	const n = Math.floor(value);
	return n > 0 ? n : undefined;
}

function regexInt(text: string, key: string): number | undefined {
	const match = new RegExp(`"${key}"\\s*:\\s*(\\d+)`).exec(text);
	if (!match) return undefined;
	return positiveInt(parseInt(match[1], 10));
}

/**
 * 从 read 工具入参里取要定位的行区间。
 *
 * 只有显式读「第 2 行以后」才返回 lineStart：lineStart 会关掉预览面板的
 * Markdown 渲染（FilePreview 要靠源码视图才能按行滚动），而 read 一个 .md
 * 的默认行为应该是打开渲染视图。第 1 行不算定位目标。
 */
export function readLineRangeFromArgs(argumentsText?: string): ToolFileLineRange {
	if (!argumentsText) return {};

	let parsed: unknown = null;
	try {
		parsed = JSON.parse(argumentsText);
	} catch {
		parsed = null;
	}

	let start: number | undefined;
	let limit: number | undefined;
	if (parsed && typeof parsed === "object") {
		const args = parsed as Record<string, unknown>;
		start = positiveInt(args.offset) ?? positiveInt(args.startLine) ?? positiveInt(args.start);
		limit = positiveInt(args.limit);
	} else {
		start =
			regexInt(argumentsText, "offset") ?? regexInt(argumentsText, "startLine") ?? regexInt(argumentsText, "start");
		limit = regexInt(argumentsText, "limit");
	}

	if (start === undefined || start <= 1) return {};
	return {
		lineStart: start,
		...(limit !== undefined ? { lineEnd: start + limit - 1 } : {}),
	};
}

/**
 * 取 diff 里**第一处改动所在 hunk** 的行区间（新文件行号）。
 *
 * `lineStart` 用于让文件预览滚动到改动处；`lineEnd` 让面板把这段改动高亮出来。
 * 只取第一个有改动的 hunk：一个文件可能有多段相距很远的改动，取「首处改动的首行 →
 * 末处改动的末行」会把整个文件跨度都高亮，预览看起来像被涂满。
 * 纯删除行没有 newLineNum，退回 oldLineNum 作为近似位置。
 */
export function changedLineRange(hunks: DiffHunk[]): ToolFileLineRange {
	if (!Array.isArray(hunks) || hunks.length === 0) return {};

	for (const hunk of hunks) {
		let lineStart: number | undefined;
		let lineEnd: number | undefined;
		for (const line of hunk.lines ?? []) {
			if (line.type !== "add" && line.type !== "del") continue;
			const lineNumber = positiveInt(line.newLineNum) ?? positiveInt(line.oldLineNum);
			if (lineNumber === undefined) continue;
			if (lineStart === undefined) lineStart = lineNumber;
			lineEnd = lineNumber;
		}
		if (lineStart !== undefined) return { lineStart, lineEnd: lineEnd ?? lineStart };
	}

	return {};
}

/** A tool card's file-preview target: which file, and which lines to land on. */
export interface ToolFileTarget {
	path: string;
	lineStart?: number;
	lineEnd?: number;
}

/**
 * Decide what a tool card's path chip opens.
 *
 * Only `read` and file-mutation tools get a target (other tools can carry a `path` argument
 * without being a file view). `read` lands on offset/limit; `edit`/`patch` on the first
 * changed hunk; `write` opens with no line range so Markdown keeps its rendered view.
 * Keeping this in one function stops the three render paths from disagreeing.
 */
export function toolFileTarget(
	tool: { name: string; argumentsText?: string },
	hints: { path?: string },
	details?: unknown,
	output?: string,
	fileDiff?: FileDiffData | null,
): ToolFileTarget | null {
	const path = hints.path;
	if (!path) return null;
	if (tool.name === "read") return { path, ...readLineRangeFromArgs(tool.argumentsText) };
	const diff = fileDiff ?? parseFileMutationArgs(tool.name, tool.argumentsText, details, output);
	if (!diff) return null;
	if (diff.isWrite) return { path };
	return { path, ...changedLineRange(diff.hunks) };
}
