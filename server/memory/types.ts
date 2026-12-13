/**
 * 通用记忆层（Universal Memory Layer）核心类型定义。
 *
 * 设计原则：
 * - 以 `<dataDir>/memory/<scope>/<path>.md` 为唯一事实源；
 * - 同一套操作函数同时服务于代码直调（服务端 / `ctx.memory`）、AI Agent 工具与 Folio 前端编辑器；
 * - 索引库（SQLite FTS5 + 向量 BLOB）为纯派生缓存，可随时从 `.md` 重建。
 */

export type MemoryCallerKind = "server" | "plugin" | "bot" | "agent" | "ui";

export interface MemoryCaller {
	kind: MemoryCallerKind;
	id: string;
	/**
	 * 允许访问的 scope 列表（精确匹配或前缀 `<scope>/*`）。
	 * 省略或包含 `"*"` 表示不限制（仅宿主内部 / UI 可用）。
	 */
	allowedScopes?: readonly string[];
}

export type MemoryWriteMode = "overwrite" | "append" | "section";

export interface MemoryWriteInput {
	/** 相对存储根，如 `"global"`、`"bot/qq-helper"`、`"plugin/notes"`、`"workspace/my-app"` */
	scope: string;
	/** scope 内的相对 `.md` 路径，如 `"MEMORY.md"`、`"topics/arch.md"` */
	path: string;
	content: string;
	/** 写入模式：overwrite（整篇覆盖）、append（文末追加）、section（替换或追加指定二级标题段落） */
	mode?: MemoryWriteMode;
	/** mode === "section" 时的目标标题文本（不含 `#`） */
	section?: string;
}

export interface MemoryWriteResult {
	ok: true;
	scope: string;
	path: string;
	bytes: number;
	totalLines: number;
	vectorStatus: "synced" | "fts_only";
	chunksIndexed: number;
	chunksReused: number;
	chunksEmbedded: number;
}

export interface MemoryReadInput {
	scope: string;
	path: string;
	/** 1-based 起始行号（可选） */
	startLine?: number;
	/** 1-based 结束行号（可选，含） */
	endLine?: number;
}

export interface MemoryReadResult {
	scope: string;
	path: string;
	content: string;
	totalLines: number;
	startLine: number;
	endLine: number;
	frontmatter: Record<string, unknown>;
	mtimeMs: number;
}

export type MemorySearchMode = "hybrid" | "vector" | "fts";

export interface MemorySearchInput {
	/** 支持单 scope 或跨多 scope 联合检索 */
	scopes: string | readonly string[];
	query: string;
	topK?: number;
	mode?: MemorySearchMode;
	minScore?: number;
}

export interface MemorySearchHit {
	scope: string;
	path: string;
	heading: string;
	startLine: number;
	endLine: number;
	snippet: string;
	score: number;
	vectorScore?: number;
	ftsScore?: number;
}

export interface MemorySearchResult {
	query: string;
	modeUsed: MemorySearchMode;
	hits: MemorySearchHit[];
	totalChunks: number;
}

export interface MemoryDocMeta {
	scope: string;
	path: string;
	name: string;
	title?: string;
	tags: string[];
	mtimeMs: number;
	sizeBytes: number;
	vectorSynced: boolean;
}

export interface MemoryTreeFolder {
	name: string;
	path: string;
	folders: MemoryTreeFolder[];
	docs: MemoryDocMeta[];
}

export interface MemoryTreeResult {
	scope: string;
	folders: MemoryTreeFolder[];
	docs: MemoryDocMeta[];
	/**
	 * 显示别名表：键 = 相对 `<dataDir>/memory` 的路径（文章带 `.md`，文件夹不带），值 = 人类可读名字。
	 * 只给 UI 当标签用，**不参与定位**；节点自身不冗余一份（见 `server/memory/aliases.ts`）。
	 */
	aliases: Record<string, string>;
}

export interface MemoryChunk {
	heading: string;
	startLine: number;
	endLine: number;
	text: string;
	chunkHash: string;
}

export interface ParsedMarkdownDoc {
	frontmatter: Record<string, unknown>;
	title?: string;
	tags: string[];
	body: string;
	chunks: MemoryChunk[];
}

export interface EmbeddingProvider {
	readonly id: string;
	readonly model: string;
	embed(texts: readonly string[]): Promise<Float32Array[]>;
}

export interface MemoryIndexStats {
	docs: number;
	chunks: number;
	embeddedChunks: number;
	embedder: { id: string; model: string } | null;
}
