import { createHash } from "node:crypto";
import type { MemoryChunk, ParsedMarkdownDoc } from "./types.js";

/**
 * Markdown 解析与语义切片器。
 * - 提取轻量 YAML frontmatter（title / tags / summary 等）
 * - 按 `#` / `##` / `###` 标题边界切分，保留精确行号（1-based）
 * - 超长段落按字符上限与重叠窗口二次切分
 * - 为每个 Chunk 生成稳定的 sha256 `chunkHash`，供增量向量更新 Diff 使用
 */

const DEFAULT_MAX_CHUNK_CHARS = 1200;
const DEFAULT_OVERLAP_CHARS = 160;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const FENCE_RE = /^(`{3,}|~{3,})/;

export function computeChunkHash(heading: string, text: string): string {
	return createHash("sha256").update(`${heading}\n${text}`, "utf8").digest("hex");
}

export function computeDocHash(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * 极简无依赖 YAML frontmatter 解析（对齐 Folio 的 frontmatter 约定）。
 */
export function parseFrontmatter(rawContent: string): {
	frontmatter: Record<string, unknown>;
	body: string;
	bodyStartLine: number;
} {
	const text = rawContent.replace(/\r\n/g, "\n");
	if (!text.startsWith("---\n")) {
		return { frontmatter: {}, body: text, bodyStartLine: 1 };
	}
	const endIdx = text.indexOf("\n---\n", 4);
	const endIdxEof = endIdx === -1 && text.endsWith("\n---") ? text.length - 4 : endIdx;
	if (endIdxEof === -1) {
		return { frontmatter: {}, body: text, bodyStartLine: 1 };
	}
	const yamlBlock = text.slice(4, endIdxEof);
	const afterDelimiter = endIdx !== -1 ? endIdx + 5 : text.length;
	const body = text.slice(afterDelimiter);
	const consumedLines = text.slice(0, afterDelimiter).split("\n").length;

	const fm: Record<string, unknown> = {};
	for (const line of yamlBlock.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const colon = trimmed.indexOf(":");
		if (colon <= 0) continue;
		const key = trimmed.slice(0, colon).trim();
		let val = trimmed.slice(colon + 1).trim();
		if (val.startsWith("[") && val.endsWith("]")) {
			fm[key] = val
				.slice(1, -1)
				.split(",")
				.map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
				.filter(Boolean);
		} else if (val === "true") {
			fm[key] = true;
		} else if (val === "false") {
			fm[key] = false;
		} else if (/^-?\d+(\.\d+)?$/.test(val)) {
			fm[key] = Number(val);
		} else {
			fm[key] = val.replace(/^['"]|['"]$/g, "");
		}
	}

	return { frontmatter: fm, body, bodyStartLine: consumedLines };
}

function splitLongSection(
	heading: string,
	lines: string[],
	startLine: number,
	maxChars: number,
	overlapChars: number,
): MemoryChunk[] {
	const fullText = lines.join("\n").trim();
	if (!fullText) return [];
	if (fullText.length <= maxChars) {
		return [
			{
				heading,
				startLine,
				endLine: startLine + lines.length - 1,
				text: fullText,
				chunkHash: computeChunkHash(heading, fullText),
			},
		];
	}

	const chunks: MemoryChunk[] = [];
	let curLines: string[] = [];
	let curStart = startLine;
	let curLen = 0;

	for (let idx = 0; idx < lines.length; idx++) {
		const line = lines[idx];
		const addLen = line.length + (curLines.length > 0 ? 1 : 0);
		if (curLines.length > 0 && curLen + addLen > maxChars) {
			const text = curLines.join("\n").trim();
			if (text) {
				chunks.push({
					heading,
					startLine: curStart,
					endLine: startLine + idx - 1,
					text,
					chunkHash: computeChunkHash(heading, text),
				});
			}
			// 回退少量重叠行以保留上下文连贯性
			const overlapLines: string[] = [];
			let overlapLen = 0;
			for (let j = curLines.length - 1; j >= 0; j--) {
				const l = curLines[j];
				if (overlapLen + l.length > overlapChars && overlapLines.length > 0) break;
				overlapLines.unshift(l);
				overlapLen += l.length + 1;
			}
			curLines = overlapLines;
			curStart = startLine + idx - overlapLines.length;
			curLen = overlapLen;
		}
		curLines.push(line);
		curLen += addLen;
	}

	const tail = curLines.join("\n").trim();
	if (tail) {
		chunks.push({
			heading,
			startLine: curStart,
			endLine: startLine + lines.length - 1,
			text: tail,
			chunkHash: computeChunkHash(heading, tail),
		});
	}
	return chunks;
}

export function parseAndChunkMarkdown(
	rawContent: string,
	options?: { maxChunkChars?: number; overlapChars?: number },
): ParsedMarkdownDoc {
	const maxChars = options?.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
	const overlapChars = options?.overlapChars ?? DEFAULT_OVERLAP_CHARS;
	const { frontmatter, body, bodyStartLine } = parseFrontmatter(rawContent);

	const tags = Array.isArray(frontmatter.tags)
		? frontmatter.tags.map((t) => String(t).trim()).filter(Boolean)
		: typeof frontmatter.tags === "string"
			? frontmatter.tags
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean)
			: [];

	const lines = body.split("\n");
	const sections: Array<{ heading: string; startLine: number; lines: string[] }> = [];
	const headingStack: Array<{ level: number; text: string }> = [];
	let currentLines: string[] = [];
	let currentStart = bodyStartLine;
	let inFence = false;
	let fenceChar = "";
	let firstH1: string | undefined;

	const flushSection = () => {
		const heading = headingStack.map((h) => h.text).join(" > ");
		if (currentLines.some((l) => l.trim() !== "")) {
			sections.push({ heading, startLine: currentStart, lines: currentLines });
		}
		currentLines = [];
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const fenceMatch = FENCE_RE.exec(line.trim());
		if (fenceMatch) {
			const marker = fenceMatch[1][0];
			if (!inFence) {
				inFence = true;
				fenceChar = marker;
			} else if (fenceChar === marker) {
				inFence = false;
				fenceChar = "";
			}
			currentLines.push(line);
			continue;
		}

		if (!inFence) {
			const hMatch = HEADING_RE.exec(line);
			if (hMatch) {
				flushSection();
				const level = hMatch[1].length;
				const text = hMatch[2].trim();
				if (level === 1 && !firstH1) firstH1 = text;
				while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
					headingStack.pop();
				}
				headingStack.push({ level, text });
				currentStart = bodyStartLine + i;
				currentLines = [line];
				continue;
			}
		}

		currentLines.push(line);
	}
	flushSection();

	const chunks: MemoryChunk[] = [];
	for (const sec of sections) {
		chunks.push(...splitLongSection(sec.heading, sec.lines, sec.startLine, maxChars, overlapChars));
	}

	const title = typeof frontmatter.title === "string" && frontmatter.title.trim() ? frontmatter.title.trim() : firstH1;
	return { frontmatter, title, tags, body, chunks };
}
