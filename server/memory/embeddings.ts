import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { EmbeddingProvider } from "./types.js";

/**
 * 向量化（Embedding）提供器：
 * 1. OpenAI `/v1/embeddings` 兼容接口（OpenAI / Ollama / vLLM / OneAPI）
 * 2. 可选本地轻量模型（`@huggingface/transformers` + ONNX，默认不安装不下载，仅用户显式启用时按需安装到 `<dataDir>/memory/.runtime`）
 */

export const DEFAULT_LOCAL_EMBED_MODEL = "Xenova/bge-small-zh-v1.5";

export interface OpenAiEmbeddingOptions {
	baseUrl: string;
	apiKey?: string;
	model: string;
	timeoutMs?: number;
	batchSize?: number;
}

export interface LocalEmbeddingOptions {
	dataDir: string;
	model?: string;
	hfMirror?: boolean;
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

export function localEmbeddingRuntimeDir(dataDir: string): string {
	return join(resolve(dataDir), "memory", ".runtime");
}

export function localEmbeddingModelsDir(dataDir: string): string {
	return join(resolve(dataDir), "memory", ".models");
}

function resolveTransformersEntry(dataDir: string): string | null {
	const runtimeDir = localEmbeddingRuntimeDir(dataDir);
	const runtimePkg = join(runtimeDir, "node_modules", "@huggingface", "transformers", "package.json");
	if (existsSync(runtimePkg)) {
		const req = createRequire(runtimePkg);
		return req.resolve("@huggingface/transformers");
	}
	try {
		const req = createRequire(import.meta.url);
		return req.resolve("@huggingface/transformers");
	} catch {
		return null;
	}
}

export function isLocalEmbeddingRuntimeReady(dataDir: string): boolean {
	return resolveTransformersEntry(dataDir) !== null;
}

/**
 * 仅在用户显式点击启用本地模型时调用，将 `@huggingface/transformers` 安装到 `<dataDir>/memory/.runtime`。
 */
export async function installLocalEmbeddingRuntime(dataDir: string): Promise<void> {
	if (isLocalEmbeddingRuntimeReady(dataDir)) return;
	const runtimeDir = localEmbeddingRuntimeDir(dataDir);
	await mkdir(runtimeDir, { recursive: true });
	const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
	await new Promise<void>((resolveInstall, rejectInstall) => {
		const child = spawn(
			npmCmd,
			["install", "--no-save", "--no-audit", "--no-fund", "--prefix", runtimeDir, "@huggingface/transformers"],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += String(d);
		});
		child.on("error", (err) => rejectInstall(err));
		child.on("close", (code) => {
			if (code === 0) resolveInstall();
			else rejectInstall(new Error(`npm install @huggingface/transformers failed (${code}): ${stderr.slice(-400)}`));
		});
	});
}

type FeatureExtractionPipeline = (
	texts: string[],
	options: { pooling: "mean"; normalize: boolean },
) => Promise<{ tolist?: () => number[][]; data?: Float32Array; dims?: number[] }>;

const pipelineCache = new Map<string, Promise<FeatureExtractionPipeline>>();

export function createLocalTransformersEmbeddingProvider(opts: LocalEmbeddingOptions): EmbeddingProvider {
	const model = (opts.model ?? "").trim() || DEFAULT_LOCAL_EMBED_MODEL;
	const cacheKey = `${resolve(opts.dataDir)}::${model}::${opts.hfMirror ? "mirror" : "hf"}`;

	const getExtractor = (): Promise<FeatureExtractionPipeline> => {
		const cached = pipelineCache.get(cacheKey);
		if (cached) return cached;

		const loading = (async () => {
			const entry = resolveTransformersEntry(opts.dataDir);
			if (!entry) {
				throw new Error("Local embedding runtime is not installed yet. Install it from Settings first.");
			}
			const mod = (await import(pathToFileURL(entry).href)) as {
				env?: {
					cacheDir?: string;
					allowLocalModels?: boolean;
					remoteHost?: string;
				};
				pipeline?: (task: string, modelId: string, cfg?: Record<string, unknown>) => Promise<FeatureExtractionPipeline>;
			};
			if (!mod.pipeline) throw new Error("Invalid @huggingface/transformers module");
			if (mod.env) {
				const modelsDir = localEmbeddingModelsDir(opts.dataDir);
				await mkdir(modelsDir, { recursive: true });
				mod.env.cacheDir = modelsDir;
				mod.env.allowLocalModels = true;
				if (opts.hfMirror !== false) {
					mod.env.remoteHost = "https://hf-mirror.com/";
				}
			}
			return await mod.pipeline("feature-extraction", model, { dtype: "q8" });
		})().catch((err) => {
			pipelineCache.delete(cacheKey);
			throw err;
		});

		pipelineCache.set(cacheKey, loading);
		return loading;
	};

	return {
		id: "local-transformers",
		model,
		async embed(texts: readonly string[]): Promise<Float32Array[]> {
			if (texts.length === 0) return [];
			const extractor = await getExtractor();
			const out = await extractor([...texts], { pooling: "mean", normalize: true });
			if (typeof out.tolist === "function") {
				return out.tolist().map((row) => l2Normalize(row));
			}
			if (out.data && Array.isArray(out.dims) && out.dims.length === 2) {
				const [rows, cols] = out.dims;
				const list: Float32Array[] = [];
				for (let r = 0; r < rows; r++) {
					list.push(l2Normalize(out.data.subarray(r * cols, (r + 1) * cols)));
				}
				return list;
			}
			throw new Error("Unexpected embedding tensor output from local model");
		},
	};
}
