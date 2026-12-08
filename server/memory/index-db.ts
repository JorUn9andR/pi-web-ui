import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { computeDocHash, parseAndChunkMarkdown } from "./chunker.js";
import { memoryIndexDir } from "./paths.js";
import type {
	EmbeddingProvider,
	MemoryIndexStats,
	MemorySearchHit,
	MemorySearchMode,
	MemorySearchResult,
} from "./types.js";

/**
 * 基于 Node 原生 `node:sqlite` 的记忆混合索引库：
 * - `docs`：文档元信息与文件哈希
 * - `chunks`：语义切片 + L2 归一化 `Float32Array` 向量 BLOB
 * - `chunks_fts`：FTS5 全文检索（BM25）
 *
 * 所有数据均为 `<dataDir>/memory/<scope>/*.md` 的派生索引，删库可随时重建。
 */

const RRF_K = 60;

interface ExistingChunkRow {
	id: string;
	chunk_hash: string;
	embedding: Uint8Array | null;
	embed_model: string | null;
}

interface VectorCandidateRow {
	id: string;
	scope: string;
	path: string;
	heading: string;
	start_line: number;
	end_line: number;
	text: string;
	embedding: Uint8Array;
}

interface FtsCandidateRow {
	id: string;
	scope: string;
	path: string;
	heading: string;
	start_line: number;
	end_line: number;
	text: string;
	rank: number;
}

function bufferToFloat32(buf: Uint8Array): Float32Array {
	const aligned = buf.byteOffset % 4 === 0 ? buf : new Uint8Array(buf);
	return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
}

function float32ToBuffer(vec: Float32Array): Uint8Array {
	return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

function dotProduct(a: Float32Array, b: Float32Array): number {
	const len = Math.min(a.length, b.length);
	let sum = 0;
	for (let i = 0; i < len; i++) sum += a[i] * b[i];
	return sum;
}

/**
 * 把任意用户查询转为安全的 FTS5 查询表达式（避免 `-`、`+`、`"`、`:` 触发 FTS5 语法错误）。
 */
function buildFtsQuery(raw: string): string | null {
	const tokens = String(raw ?? "")
		.trim()
		.split(/\s+/)
		.map((t) => t.replace(/["*^():]/g, "").trim())
		.filter((t) => t.length > 0);
	if (tokens.length === 0) return null;
	// 用双引号包裹每个词并用 OR 连接，兼顾中英文多词召回
	return tokens.map((t) => `"${t}"`).join(" OR ");
}

function makeSnippet(text: string, maxChars = 420): string {
	const clean = text.trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, maxChars - 1)}…`;
}

export class MemoryIndexDb {
	private readonly db: DatabaseSync;
	private embedder: EmbeddingProvider | null;

	constructor(dataDir: string, embedder: EmbeddingProvider | null = null) {
		const dbPath = join(memoryIndexDir(dataDir), "memory.sqlite");
		mkdirSync(dirname(dbPath), { recursive: true });
		const { DatabaseSync: NodeDatabaseSync } = createRequire(import.meta.url)(
			"node:sqlite",
		) as typeof import("node:sqlite");
		this.db = new NodeDatabaseSync(dbPath);
		this.embedder = embedder;
		this.initSchema();
	}

	setEmbedder(embedder: EmbeddingProvider | null): void {
		this.embedder = embedder;
	}

	getEmbedder(): EmbeddingProvider | null {
		return this.embedder;
	}

	private closed = false;

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}

	private initSchema(): void {
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = NORMAL;

			CREATE TABLE IF NOT EXISTS docs (
				scope TEXT NOT NULL,
				path TEXT NOT NULL,
				mtime_ms REAL NOT NULL,
				size_bytes INTEGER NOT NULL,
				content_hash TEXT NOT NULL,
				title TEXT,
				tags_json TEXT NOT NULL DEFAULT '[]',
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (scope, path)
			);

			CREATE TABLE IF NOT EXISTS chunks (
				id TEXT PRIMARY KEY,
				scope TEXT NOT NULL,
				path TEXT NOT NULL,
				ord INTEGER NOT NULL,
				heading TEXT NOT NULL,
				start_line INTEGER NOT NULL,
				end_line INTEGER NOT NULL,
				chunk_hash TEXT NOT NULL,
				text TEXT NOT NULL,
				embedding BLOB,
				embed_model TEXT,
				updated_at INTEGER NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_chunks_scope_path ON chunks(scope, path);
			CREATE INDEX IF NOT EXISTS idx_chunks_hash ON chunks(chunk_hash);

			CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
				id UNINDEXED,
				scope UNINDEXED,
				path UNINDEXED,
				heading,
				text,
				tokenize = 'unicode61'
			);
		`);
	}

	getDocMeta(
		scope: string,
		path: string,
	): {
		mtimeMs: number;
		sizeBytes: number;
		contentHash: string;
		title?: string;
		tags: string[];
		vectorSynced: boolean;
	} | null {
		const row = this.db
			.prepare(`SELECT mtime_ms, size_bytes, content_hash, title, tags_json FROM docs WHERE scope = ? AND path = ?`)
			.get(scope, path) as
			| { mtime_ms: number; size_bytes: number; content_hash: string; title: string | null; tags_json: string }
			| undefined;
		if (!row) return null;
		let vectorSynced = true;
		if (this.embedder) {
			const missing = this.db
				.prepare(
					`SELECT 1 FROM chunks WHERE scope = ? AND path = ? AND (embedding IS NULL OR embed_model != ?) LIMIT 1`,
				)
				.get(scope, path, this.embedder.model);
			vectorSynced = !missing;
		}
		let tags: string[] = [];
		try {
			tags = JSON.parse(row.tags_json) as string[];
		} catch {
			tags = [];
		}
		return {
			mtimeMs: row.mtime_ms,
			sizeBytes: row.size_bytes,
			contentHash: row.content_hash,
			title: row.title ?? undefined,
			tags,
			vectorSynced,
		};
	}

	/**
	 * 增量同步单篇 Markdown 文档到索引库：
	 * - 对比 `chunkHash`，未变化且模型一致的切片直接复用旧向量；
	 * - 仅对新增/改动的切片调用 Embedding API。
	 */
	async syncDoc(input: { scope: string; path: string; content: string; mtimeMs: number; sizeBytes: number }): Promise<{
		chunksIndexed: number;
		chunksReused: number;
		chunksEmbedded: number;
		vectorStatus: "synced" | "fts_only";
	}> {
		const parsed = parseAndChunkMarkdown(input.content);
		const docHash = computeDocHash(input.content);
		const now = Date.now();
		const activeModel = this.embedder?.model ?? null;

		const existingRows = this.db
			.prepare(`SELECT id, chunk_hash, embedding, embed_model FROM chunks WHERE scope = ? AND path = ?`)
			.all(input.scope, input.path) as unknown as ExistingChunkRow[];

		const reusableByHash = new Map<string, Uint8Array>();
		for (const row of existingRows) {
			if (row.embedding && activeModel && row.embed_model === activeModel) {
				reusableByHash.set(row.chunk_hash, row.embedding);
			}
		}

		const pendingIndices: number[] = [];
		const pendingTexts: string[] = [];
		const resolvedEmbeddings: Array<Uint8Array | null> = new Array(parsed.chunks.length).fill(null);

		let chunksReused = 0;
		for (let i = 0; i < parsed.chunks.length; i++) {
			const chunk = parsed.chunks[i];
			const cached = reusableByHash.get(chunk.chunkHash);
			if (cached) {
				resolvedEmbeddings[i] = cached;
				chunksReused++;
			} else if (this.embedder) {
				pendingIndices.push(i);
				pendingTexts.push(chunk.heading ? `${chunk.heading}\n${chunk.text}` : chunk.text);
			}
		}

		let chunksEmbedded = 0;
		let vectorStatus: "synced" | "fts_only" = this.embedder ? "synced" : "fts_only";
		if (this.embedder && pendingTexts.length > 0) {
			try {
				const vectors = await this.embedder.embed(pendingTexts);
				for (let k = 0; k < pendingIndices.length; k++) {
					const idx = pendingIndices[k];
					resolvedEmbeddings[idx] = float32ToBuffer(vectors[k]);
					chunksEmbedded++;
				}
			} catch {
				// Embedding 服务暂时不可用时降级保留 FTS5 索引，不阻塞文档保存
				vectorStatus = "fts_only";
			}
		}

		this.db.exec("BEGIN");
		try {
			this.db.prepare(`DELETE FROM chunks WHERE scope = ? AND path = ?`).run(input.scope, input.path);
			this.db.prepare(`DELETE FROM chunks_fts WHERE scope = ? AND path = ?`).run(input.scope, input.path);

			const insertChunk = this.db.prepare(`
				INSERT INTO chunks (id, scope, path, ord, heading, start_line, end_line, chunk_hash, text, embedding, embed_model, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`);
			const insertFts = this.db.prepare(`
				INSERT INTO chunks_fts (id, scope, path, heading, text)
				VALUES (?, ?, ?, ?, ?)
			`);

			for (let i = 0; i < parsed.chunks.length; i++) {
				const c = parsed.chunks[i];
				const id = randomUUID();
				const emb = resolvedEmbeddings[i];
				insertChunk.run(
					id,
					input.scope,
					input.path,
					i,
					c.heading,
					c.startLine,
					c.endLine,
					c.chunkHash,
					c.text,
					emb,
					emb ? activeModel : null,
					now,
				);
				insertFts.run(id, input.scope, input.path, c.heading, c.text);
			}

			this.db
				.prepare(
					`
					INSERT INTO docs (scope, path, mtime_ms, size_bytes, content_hash, title, tags_json, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(scope, path) DO UPDATE SET
						mtime_ms = excluded.mtime_ms,
						size_bytes = excluded.size_bytes,
						content_hash = excluded.content_hash,
						title = excluded.title,
						tags_json = excluded.tags_json,
						updated_at = excluded.updated_at
				`,
				)
				.run(
					input.scope,
					input.path,
					input.mtimeMs,
					input.sizeBytes,
					docHash,
					parsed.title ?? null,
					JSON.stringify(parsed.tags),
					now,
				);

			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}

		return {
			chunksIndexed: parsed.chunks.length,
			chunksReused,
			chunksEmbedded,
			vectorStatus,
		};
	}

	deleteDoc(scope: string, path: string): void {
		this.db.exec("BEGIN");
		try {
			this.db.prepare(`DELETE FROM chunks WHERE scope = ? AND path = ?`).run(scope, path);
			this.db.prepare(`DELETE FROM chunks_fts WHERE scope = ? AND path = ?`).run(scope, path);
			this.db.prepare(`DELETE FROM docs WHERE scope = ? AND path = ?`).run(scope, path);
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
	}

	deleteFolder(scope: string, subRel?: string): void {
		this.db.exec("BEGIN");
		try {
			if (subRel) {
				const prefix = `${subRel}/%`;
				this.db.prepare(`DELETE FROM chunks WHERE scope = ? AND (path = ? OR path LIKE ?)`).run(scope, subRel, prefix);
				this.db
					.prepare(`DELETE FROM chunks_fts WHERE scope = ? AND (path = ? OR path LIKE ?)`)
					.run(scope, subRel, prefix);
				this.db.prepare(`DELETE FROM docs WHERE scope = ? AND (path = ? OR path LIKE ?)`).run(scope, subRel, prefix);
			} else {
				const scopePrefix = `${scope}/%`;
				this.db.prepare(`DELETE FROM chunks WHERE scope = ? OR scope LIKE ?`).run(scope, scopePrefix);
				this.db.prepare(`DELETE FROM chunks_fts WHERE scope = ? OR scope LIKE ?`).run(scope, scopePrefix);
				this.db.prepare(`DELETE FROM docs WHERE scope = ? OR scope LIKE ?`).run(scope, scopePrefix);
			}
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
	}

	async search(input: {
		scopes: readonly string[];
		query: string;
		topK?: number;
		mode?: MemorySearchMode;
		minScore?: number;
	}): Promise<MemorySearchResult> {
		const scopes = [...new Set(input.scopes.filter(Boolean))];
		const topK = Math.max(1, Math.min(input.topK ?? 8, 50));
		const minScore = input.minScore ?? 0;
		const requestedMode = input.mode ?? "hybrid";

		if (scopes.length === 0 || !input.query.trim()) {
			return { query: input.query, modeUsed: requestedMode, hits: [], totalChunks: 0 };
		}

		const placeholders = scopes.map(() => "?").join(", ");
		const countRow = this.db
			.prepare(`SELECT COUNT(*) AS cnt FROM chunks WHERE scope IN (${placeholders})`)
			.get(...scopes) as { cnt: number };
		const totalChunks = Number(countRow?.cnt ?? 0);
		if (totalChunks === 0) {
			return { query: input.query, modeUsed: requestedMode, hits: [], totalChunks: 0 };
		}

		let queryVec: Float32Array | null = null;
		if (requestedMode !== "fts" && this.embedder) {
			try {
				const vecs = await this.embedder.embed([input.query]);
				queryVec = vecs[0] ?? null;
			} catch {
				queryVec = null;
			}
		}

		const modeUsed: MemorySearchMode =
			requestedMode === "vector"
				? queryVec
					? "vector"
					: "fts"
				: requestedMode === "fts" || !queryVec
					? "fts"
					: "hybrid";

		const vectorRanked: Array<{ row: VectorCandidateRow; score: number }> = [];
		if (queryVec && (modeUsed === "vector" || modeUsed === "hybrid")) {
			const rows = this.db
				.prepare(
					`SELECT id, scope, path, heading, start_line, end_line, text, embedding
					 FROM chunks
					 WHERE scope IN (${placeholders}) AND embedding IS NOT NULL`,
				)
				.all(...scopes) as unknown as VectorCandidateRow[];
			for (const row of rows) {
				const vec = bufferToFloat32(row.embedding);
				const sim = dotProduct(queryVec, vec);
				if (sim > 0) vectorRanked.push({ row, score: sim });
			}
			vectorRanked.sort((a, b) => b.score - a.score);
		}

		const ftsRanked: Array<{ row: FtsCandidateRow; score: number }> = [];
		if (modeUsed === "fts" || modeUsed === "hybrid") {
			const ftsQuery = buildFtsQuery(input.query);
			if (ftsQuery) {
				const rows = this.db
					.prepare(
						`SELECT c.id, c.scope, c.path, c.heading, c.start_line, c.end_line, c.text,
						        bm25(chunks_fts) AS rank
						 FROM chunks_fts
						 JOIN chunks c ON c.id = chunks_fts.id
						 WHERE chunks_fts MATCH ? AND c.scope IN (${placeholders})
						 ORDER BY rank ASC
						 LIMIT ?`,
					)
					.all(ftsQuery, ...scopes, topK * 4) as unknown as FtsCandidateRow[];
				for (const row of rows) {
					// bm25() 在 SQLite FTS5 中越小（越负）越相关，转换为 (0, 1] 正分数
					const normScore =
						1 / (1 + Math.max(0, -row.rank === 0 ? 0 : Math.abs(row.rank) === 0 ? 1 : 1 / (1 + Math.abs(row.rank))));
					ftsRanked.push({ row, score: Number.isFinite(normScore) ? normScore : 0.5 });
				}
			}

			// unicode61 对无空格中文长词不会按子串切分，补充 LIKE 子串兜底以支持中文短词检索
			if (ftsRanked.length < topK) {
				const seenIds = new Set(ftsRanked.map((x) => x.row.id));
				const rawTokens = input.query
					.trim()
					.split(/\s+/)
					.map((t) => t.replace(/[%_]/g, ""))
					.filter((t) => t.length >= 2);
				const terms = rawTokens.length > 0 ? rawTokens : [input.query.trim().replace(/[%_]/g, "")].filter(Boolean);
				if (terms.length > 0) {
					const likeClauses = terms.map(() => `(text LIKE ? OR heading LIKE ?)`).join(" OR ");
					const likeArgs: string[] = [];
					for (const term of terms) {
						const pat = `%${term}%`;
						likeArgs.push(pat, pat);
					}
					const fallbackRows = this.db
						.prepare(
							`SELECT id, scope, path, heading, start_line, end_line, text, 0 AS rank
							 FROM chunks
							 WHERE scope IN (${placeholders}) AND (${likeClauses})
							 LIMIT ?`,
						)
						.all(...scopes, ...likeArgs, topK * 2) as unknown as FtsCandidateRow[];
					for (const row of fallbackRows) {
						if (seenIds.has(row.id)) continue;
						seenIds.add(row.id);
						ftsRanked.push({ row, score: 0.45 });
					}
				}
			}
		}

		const merged = new Map<
			string,
			{
				scope: string;
				path: string;
				heading: string;
				startLine: number;
				endLine: number;
				text: string;
				score: number;
				vectorScore?: number;
				ftsScore?: number;
			}
		>();

		if (modeUsed === "vector") {
			for (const item of vectorRanked.slice(0, topK * 2)) {
				merged.set(item.row.id, {
					scope: item.row.scope,
					path: item.row.path,
					heading: item.row.heading,
					startLine: item.row.start_line,
					endLine: item.row.end_line,
					text: item.row.text,
					score: item.score,
					vectorScore: item.score,
				});
			}
		} else if (modeUsed === "fts") {
			ftsRanked.forEach((item, idx) => {
				const rrf = 1 / (RRF_K + idx + 1);
				merged.set(item.row.id, {
					scope: item.row.scope,
					path: item.row.path,
					heading: item.row.heading,
					startLine: item.row.start_line,
					endLine: item.row.end_line,
					text: item.row.text,
					score: rrf * 60,
					ftsScore: item.score,
				});
			});
		} else {
			// Hybrid RRF 融合
			vectorRanked.slice(0, topK * 4).forEach((item, idx) => {
				const rrf = 1 / (RRF_K + idx + 1);
				merged.set(item.row.id, {
					scope: item.row.scope,
					path: item.row.path,
					heading: item.row.heading,
					startLine: item.row.start_line,
					endLine: item.row.end_line,
					text: item.row.text,
					score: rrf,
					vectorScore: item.score,
				});
			});
			ftsRanked.forEach((item, idx) => {
				const rrf = 1 / (RRF_K + idx + 1);
				const prev = merged.get(item.row.id);
				if (prev) {
					prev.score += rrf;
					prev.ftsScore = item.score;
				} else {
					merged.set(item.row.id, {
						scope: item.row.scope,
						path: item.row.path,
						heading: item.row.heading,
						startLine: item.row.start_line,
						endLine: item.row.end_line,
						text: item.row.text,
						score: rrf,
						ftsScore: item.score,
					});
				}
			});
		}

		const hits: MemorySearchHit[] = [...merged.values()]
			.filter((h) => h.score >= minScore)
			.sort((a, b) => b.score - a.score)
			.slice(0, topK)
			.map((h) => ({
				scope: h.scope,
				path: h.path,
				heading: h.heading,
				startLine: h.startLine,
				endLine: h.endLine,
				snippet: makeSnippet(h.text),
				score: Number(h.score.toFixed(4)),
				...(h.vectorScore !== undefined ? { vectorScore: Number(h.vectorScore.toFixed(4)) } : {}),
				...(h.ftsScore !== undefined ? { ftsScore: Number(h.ftsScore.toFixed(4)) } : {}),
			}));

		return { query: input.query, modeUsed, hits, totalChunks };
	}

	stats(scope?: string): MemoryIndexStats {
		const where = scope ? `WHERE scope = ?` : "";
		const args = scope ? [scope] : [];
		const docRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM docs ${where}`).get(...args) as { cnt: number };
		const chunkRow = this.db.prepare(`SELECT COUNT(*) AS cnt FROM chunks ${where}`).get(...args) as { cnt: number };
		const embRow = this.db
			.prepare(
				scope
					? `SELECT COUNT(*) AS cnt FROM chunks WHERE scope = ? AND embedding IS NOT NULL`
					: `SELECT COUNT(*) AS cnt FROM chunks WHERE embedding IS NOT NULL`,
			)
			.get(...args) as { cnt: number };
		return {
			docs: Number(docRow?.cnt ?? 0),
			chunks: Number(chunkRow?.cnt ?? 0),
			embeddedChunks: Number(embRow?.cnt ?? 0),
			embedder: this.embedder ? { id: this.embedder.id, model: this.embedder.model } : null,
		};
	}
}
