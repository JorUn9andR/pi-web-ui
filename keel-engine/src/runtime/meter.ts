import type { CoreMessage, TokenUsage } from "../transport/types.js";
import { estimateTokens } from "./compactor.js";

export interface SessionUsageSnapshot {
	readonly contextTokens: number | null;
	readonly contextWindow?: number;
	readonly tokens: {
		readonly input: number;
		readonly output: number;
		readonly cacheRead: number;
		readonly cacheWrite: number;
	};
	readonly costUSD: number;
}

export interface TurnUsageSummary {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly costUSD: number;
	readonly contextTokens?: number;
	readonly contextWindow?: number;
}

/**
 * 会话级用量计量器（参考 DSH Cordis 独立服务设计）：
 * - 瞬时上下文占用（contextTokens）只取最近一次模型请求或压缩后估算值；
 * - 累计消耗（tokens / costUSD）按每步累加，供宿主结算与状态栏展示。
 */
export class SessionMeter {
	private contextTokens: number | null = null;
	private contextWindow: number | undefined;
	private totalInput = 0;
	private totalOutput = 0;
	private totalCacheRead = 0;
	private totalCacheWrite = 0;
	private totalCostUSD = 0;

	private turnInput = 0;
	private turnOutput = 0;
	private turnCacheRead = 0;
	private turnCacheWrite = 0;
	private turnCostUSD = 0;
	private hasTurnUsage = false;

	private readonly listeners = new Set<(snap: SessionUsageSnapshot) => void>();

	restoreFromMessages(messages: readonly CoreMessage[], contextWindow?: number): void {
		if (typeof contextWindow === "number" && contextWindow > 0) {
			this.contextWindow = contextWindow;
		}
		this.contextTokens = null;
		this.totalInput = 0;
		this.totalOutput = 0;
		this.totalCacheRead = 0;
		this.totalCacheWrite = 0;
		this.totalCostUSD = 0;

		for (const msg of messages) {
			if (msg.role !== "assistant" || !msg.usage) continue;
			const u = msg.usage;
			this.totalInput += u.input;
			this.totalOutput += u.output;
			this.totalCacheRead += u.cacheRead;
			this.totalCacheWrite += u.cacheWrite;
			if (typeof u.costTotal === "number") this.totalCostUSD += u.costTotal;
			this.contextTokens = u.input + u.cacheRead + u.cacheWrite + u.output;
		}
		this.notify();
	}

	beginTurn(): void {
		this.turnInput = 0;
		this.turnOutput = 0;
		this.turnCacheRead = 0;
		this.turnCacheWrite = 0;
		this.turnCostUSD = 0;
		this.hasTurnUsage = false;
	}

	recordStep(usage: TokenUsage, contextWindow?: number): void {
		if (typeof contextWindow === "number" && contextWindow > 0) {
			this.contextWindow = contextWindow;
		}
		this.contextTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
		this.totalInput += usage.input;
		this.totalOutput += usage.output;
		this.totalCacheRead += usage.cacheRead;
		this.totalCacheWrite += usage.cacheWrite;
		if (typeof usage.costTotal === "number") this.totalCostUSD += usage.costTotal;

		this.hasTurnUsage = true;
		this.turnInput += usage.input;
		this.turnOutput += usage.output;
		this.turnCacheRead += usage.cacheRead;
		this.turnCacheWrite += usage.cacheWrite;
		if (typeof usage.costTotal === "number") this.turnCostUSD += usage.costTotal;

		this.notify();
	}

	recordCompaction(messages: readonly CoreMessage[], contextWindow?: number): void {
		if (typeof contextWindow === "number" && contextWindow > 0) {
			this.contextWindow = contextWindow;
		}
		this.contextTokens = estimateTokens(messages);
		this.notify();
	}

	finishTurn(): TurnUsageSummary | undefined {
		if (!this.hasTurnUsage) return undefined;
		return {
			inputTokens: this.turnInput,
			outputTokens: this.turnOutput,
			cacheReadTokens: this.turnCacheRead,
			cacheWriteTokens: this.turnCacheWrite,
			costUSD: this.turnCostUSD,
			...(this.contextTokens !== null ? { contextTokens: this.contextTokens } : {}),
			...(this.contextWindow !== undefined ? { contextWindow: this.contextWindow } : {}),
		};
	}

	getSnapshot(): SessionUsageSnapshot {
		return {
			contextTokens: this.contextTokens,
			...(this.contextWindow !== undefined ? { contextWindow: this.contextWindow } : {}),
			tokens: {
				input: this.totalInput,
				output: this.totalOutput,
				cacheRead: this.totalCacheRead,
				cacheWrite: this.totalCacheWrite,
			},
			costUSD: this.totalCostUSD,
		};
	}

	subscribe(listener: (snap: SessionUsageSnapshot) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	clearListeners(): void {
		this.listeners.clear();
	}

	private notify(): void {
		if (this.listeners.size === 0) return;
		const snap = this.getSnapshot();
		for (const fn of [...this.listeners]) fn(snap);
	}
}
