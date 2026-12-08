import { join, resolve } from "node:path";
import { openVersionedDoc } from "../../packages/keel/src/versioned-doc.js";
import { createOpenAiEmbeddingProvider } from "./embeddings.js";
import type { EmbeddingProvider } from "./types.js";

/**
 * 全局记忆 Embedding 配置（`<dataDir>/memory-config.json`）。
 * 走 `openVersionedDoc` 单源读写，不依赖环境变量。
 */

export interface MemoryEmbeddingConfig {
	enabled: boolean;
	/** 是否在普通对话开局自动把 `global/MEMORY.md` 与当前工作区 `MEMORY.md` 注入系统提示词（默认关闭）。 */
	autoInject: boolean;
	baseUrl: string;
	model: string;
	apiKey?: string;
	timeoutMs?: number;
	batchSize?: number;
}

export interface MemoryEmbeddingConfigDoc extends MemoryEmbeddingConfig {
	version: 1;
	updatedAt: number;
}

export interface MemoryEmbeddingPublicConfig {
	enabled: boolean;
	autoInject: boolean;
	baseUrl: string;
	model: string;
	hasApiKey: boolean;
	apiKeyMasked: string;
	timeoutMs?: number;
	batchSize?: number;
	updatedAt: number;
}

export interface MemoryEmbeddingConfigPatch {
	enabled?: boolean;
	autoInject?: boolean;
	baseUrl?: string;
	model?: string;
	apiKey?: string;
	clearApiKey?: boolean;
	timeoutMs?: number;
	batchSize?: number;
}

const DEFAULT_CONFIG_DOC = (): MemoryEmbeddingConfigDoc => ({
	version: 1,
	enabled: false,
	autoInject: false,
	baseUrl: "",
	model: "",
	updatedAt: 0,
});

export function memoryConfigPath(dataDir: string): string {
	return join(resolve(dataDir), "memory-config.json");
}

function openMemoryConfigDoc(dataDir: string) {
	return openVersionedDoc<MemoryEmbeddingConfigDoc>({
		file: memoryConfigPath(dataDir),
		label: "记忆 Embedding 全局配置",
		versions: [1],
		empty: DEFAULT_CONFIG_DOC,
		parse: (obj) => {
			if (
				obj.version !== 1 ||
				typeof obj.enabled !== "boolean" ||
				typeof obj.baseUrl !== "string" ||
				typeof obj.model !== "string"
			) {
				return null;
			}
			return {
				version: 1,
				enabled: obj.enabled,
				autoInject: obj.autoInject === true,
				baseUrl: obj.baseUrl,
				model: obj.model,
				...(typeof obj.apiKey === "string" && obj.apiKey ? { apiKey: obj.apiKey } : {}),
				...(typeof obj.timeoutMs === "number" ? { timeoutMs: obj.timeoutMs } : {}),
				...(typeof obj.batchSize === "number" ? { batchSize: obj.batchSize } : {}),
				updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : 0,
			};
		},
		serialize: (doc) => ({ ...doc }),
	});
}

function maskApiKey(key?: string): string {
	const raw = (key ?? "").trim();
	if (!raw) return "";
	if (raw.length <= 8) return "****";
	return `${raw.slice(0, 4)}****${raw.slice(-4)}`;
}

export function toPublicMemoryConfig(doc: MemoryEmbeddingConfigDoc): MemoryEmbeddingPublicConfig {
	const hasApiKey = Boolean(doc.apiKey && doc.apiKey.trim());
	return {
		enabled: doc.enabled,
		autoInject: doc.autoInject === true,
		baseUrl: doc.baseUrl,
		model: doc.model,
		hasApiKey,
		apiKeyMasked: maskApiKey(doc.apiKey),
		...(doc.timeoutMs !== undefined ? { timeoutMs: doc.timeoutMs } : {}),
		...(doc.batchSize !== undefined ? { batchSize: doc.batchSize } : {}),
		updatedAt: doc.updatedAt,
	};
}

export function loadMemoryEmbeddingConfig(dataDir: string): MemoryEmbeddingConfigDoc {
	return openMemoryConfigDoc(dataDir).read();
}

export async function saveMemoryEmbeddingConfig(
	dataDir: string,
	patch: MemoryEmbeddingConfigPatch,
): Promise<MemoryEmbeddingConfigDoc> {
	const handle = openMemoryConfigDoc(dataDir);
	const prev = handle.assertWritable();

	const enabled = typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled;
	const autoInject = typeof patch.autoInject === "boolean" ? patch.autoInject : prev.autoInject === true;
	const baseUrl = typeof patch.baseUrl === "string" ? patch.baseUrl.trim() : prev.baseUrl;
	const model = typeof patch.model === "string" ? patch.model.trim() : prev.model;

	if (baseUrl) {
		let parsed: URL;
		try {
			parsed = new URL(baseUrl);
		} catch {
			throw new Error(`Invalid embedding baseUrl: ${baseUrl}`);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error(`Embedding baseUrl must use http/https: ${baseUrl}`);
		}
	}
	if (enabled && (!baseUrl || !model)) {
		throw new Error("Enabling embedding requires both baseUrl and model");
	}

	let apiKey = prev.apiKey;
	if (patch.clearApiKey) {
		apiKey = undefined;
	} else if (typeof patch.apiKey === "string") {
		const trimmed = patch.apiKey.trim();
		if (trimmed) apiKey = trimmed;
	}

	const timeoutMs =
		patch.timeoutMs !== undefined
			? Math.max(1000, Math.min(120_000, Math.floor(Number(patch.timeoutMs) || 20_000)))
			: prev.timeoutMs;
	const batchSize =
		patch.batchSize !== undefined
			? Math.max(1, Math.min(128, Math.floor(Number(patch.batchSize) || 32)))
			: prev.batchSize;

	const next: MemoryEmbeddingConfigDoc = {
		version: 1,
		enabled,
		autoInject,
		baseUrl,
		model,
		...(apiKey ? { apiKey } : {}),
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
		...(batchSize !== undefined ? { batchSize } : {}),
		updatedAt: Date.now(),
	};

	await handle.write(next);
	return next;
}

export function buildEmbeddingProviderFromConfig(config: MemoryEmbeddingConfig): EmbeddingProvider | null {
	if (!config.enabled) return null;
	const baseUrl = config.baseUrl.trim();
	const model = config.model.trim();
	if (!baseUrl || !model) return null;
	return createOpenAiEmbeddingProvider({
		baseUrl,
		apiKey: config.apiKey?.trim() || undefined,
		model,
		timeoutMs: config.timeoutMs,
		batchSize: config.batchSize,
	});
}
