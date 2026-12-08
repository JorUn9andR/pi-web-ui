import type { EmbeddingProvider } from "./types.js";

/**
 * 向量化（Embedding）提供器。
 * 默认支持任意 OpenAI `/v1/embeddings` 兼容接口（OpenAI / Ollama / vLLM / OneAPI）。
 * 未配置时返回 null，索引层自动降级为纯 FTS5 全文检索，不阻塞记忆读写。
 */

export interface OpenAiEmbeddingOptions {
	baseUrl: string;
	apiKey?: string;
	model: string;
	timeoutMs?: number;
	batchSize?: number;
}

export function l2Normalize(vec: ArrayLike<number>): Float32Array {
	const out = new Float32Array(vec.length);
	let normSq = 0;
	for (let i = 0; i < vec.length; i++) {
		const v = Number(vec[i]) || 0;
		out[i] = v;
		normSq += v * v;
	}
	if (normSq > 0) {
		const inv = 1 / Math.sqrt(normSq);
		for (let i = 0; i < out.length; i++) out[i] *= inv;
	}
	return out;
}

export function createOpenAiEmbeddingProvider(opts: OpenAiEmbeddingOptions): EmbeddingProvider {
	const base = opts.baseUrl.replace(/\/+$/, "");
	const url = base.endsWith("/embeddings") ? base : `${base}/embeddings`;
	const timeoutMs = opts.timeoutMs ?? 20_000;
	const batchSize = Math.max(1, Math.min(opts.batchSize ?? 32, 128));

	return {
		id: "openai-compatible",
		model: opts.model,
		async embed(texts: readonly string[]): Promise<Float32Array[]> {
			if (texts.length === 0) return [];
			const results: Float32Array[] = [];
			for (let i = 0; i < texts.length; i += batchSize) {
				const slice = texts.slice(i, i + batchSize);
				const headers: Record<string, string> = {
					"Content-Type": "application/json",
				};
				if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
				const res = await fetch(url, {
					method: "POST",
					headers,
					body: JSON.stringify({ model: opts.model, input: slice }),
					signal: AbortSignal.timeout(timeoutMs),
				});
				if (!res.ok) {
					const msg = await res.text().catch(() => "");
					throw new Error(`Embedding request failed (${res.status}): ${msg.slice(0, 300)}`);
				}
				const json = (await res.json()) as {
					data?: Array<{ index?: number; embedding?: number[] }>;
				};
				const items = Array.isArray(json.data) ? [...json.data] : [];
				items.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
				if (items.length !== slice.length) {
					throw new Error(`Embedding count mismatch: expected ${slice.length}, got ${items.length}`);
				}
				for (const item of items) {
					if (!Array.isArray(item.embedding)) {
						throw new Error("Invalid embedding vector payload");
					}
					results.push(l2Normalize(item.embedding));
				}
			}
			return results;
		},
	};
}
