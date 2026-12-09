import type { ConversationId } from "../../contracts/ids.js";
import type { ClockPort } from "../../contracts/ports.js";
import type {
	TurnCapableSession,
	TurnEvents,
	TurnInput,
	TurnOutcome,
	TurnPromptDisposition,
	TurnStartOptions,
} from "../../contracts/session.js";
import type { Conversation } from "../../kernel/conversation/index.js";
import { feedSteer, feedTurn, isSessionRetiredError } from "./feed.js";

export type TurnDeliveryState = "delivered" | "queued" | "started" | "missed";

export interface TurnDeliveryReceipt {
	state: TurnDeliveryState;
}

export interface TurnDeliverOptions {
	/**
	 * 空闲态**即将开一轮**之前的同步钩子（例如子代理把已收口的 run 重新挂回在跑）。
	 * 只在这一调用真会开一轮时调；投递到别人正在跑的一轮（steer）不会调。
	 */
	onBeforeStart?: () => void;
}

export class TurnRejectedError extends Error {
	readonly code = "turn_rejected" as const;

	constructor(conversationId: ConversationId, reason: string) {
		super(`conversation ${conversationId} rejected the turn: ${reason}`);
		this.name = "TurnRejectedError";
	}
}

export interface TurnRunnerDeps {
	clock: ClockPort;
	events?: TurnEvents;
}

/**
 * 回合执行口：相位（kernel 聚合）与喂轮（`feed.ts`）之间唯一的接缝。
 * 只负责相位、streaming 与事件；会话退役与否由喂轮出口判定，其错误（`SessionRetiredError`，
 * 按 name/code 识别）必须原样上抛，让调用方按 code 决定留队重投还是如实报错。
 */
export class TurnRunner {
	private readonly streaming = new Set<string>();
	/**
	 * 这一轮是不是被中止的（SDK `agent_settled{aborted}` 是唯一判据）。
	 * 必须单独记：`prompt()` 在被中止时是**正常 resolve** 的，光看喂轮结果会把「用户插话掐断的一轮」
	 * 报成 `done`，子代理就会在仍在跑的时候给父对话发一条「已完成」回执。
	 */
	private readonly abortedRuns = new Set<string>();
	private readonly idleWaiters = new Map<string, Array<() => void>>();
	private readonly activeTools = new Map<string, Set<string>>();

	constructor(private readonly deps: TurnRunnerDeps) {}

	isStreaming(conversationId: string): boolean {
		return this.streaming.has(conversationId);
	}

	/** 追踪当前正在执行中的工具调用，供插队时区分“纯流式吐字”与“工具执行中”。 */
	trackToolEvent(conversationId: string, event: unknown): void {
		if (!event || typeof event !== "object") return;
		const ev = event as { type?: unknown; toolCallId?: unknown };
		if (ev.type === "tool_execution_start" && typeof ev.toolCallId === "string" && ev.toolCallId) {
			let set = this.activeTools.get(conversationId);
			if (!set) {
				set = new Set<string>();
				this.activeTools.set(conversationId, set);
			}
			set.add(ev.toolCallId);
			return;
		}
		if (ev.type === "tool_execution_end" && typeof ev.toolCallId === "string" && ev.toolCallId) {
			const set = this.activeTools.get(conversationId);
			if (set) {
				set.delete(ev.toolCallId);
				if (set.size === 0) this.activeTools.delete(conversationId);
			}
			return;
		}
		if (ev.type === "agent_settled") {
			// 中止的一轮与正常结束同样是「喂轮 promise 正常 resolve」，差别只在这里。
			if ((ev as { aborted?: unknown }).aborted === true) this.abortedRuns.add(conversationId);
			this.activeTools.delete(conversationId);
			return;
		}
		if (ev.type === "agent_end") {
			this.activeTools.delete(conversationId);
		}
	}

	hasActiveTool(conversationId: string): boolean {
		return (this.activeTools.get(conversationId)?.size ?? 0) > 0;
	}

	/**
	 * 等这个对话正在跑的这一轮真的收尾（相位回到 idle）。`abort()` 之后 SDK 已经是 idle，
	 * 但回合的结算在喂轮 promise 的 `finally` 里：编辑重问要等它落地，否则会撞上「相位还在跑」。
	 */
	whenIdle(conversationId: string): Promise<void> {
		if (!this.streaming.has(conversationId)) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const waiters = this.idleWaiters.get(conversationId) ?? [];
			waiters.push(resolve);
			this.idleWaiters.set(conversationId, waiters);
		});
	}

	async start(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: TurnStartOptions,
	): Promise<TurnOutcome> {
		this.assertAcceptsTurns(conv);
		if (conv.phase === "running") {
			if (!opts?.deliverAs) {
				throw new TurnRejectedError(conv.id, `a turn is already running in phase ${conv.phase}`);
			}
			await feedTurn(session, input, {
				deliverAs: opts.deliverAs,
				...(opts.onDisposition ? { onDisposition: opts.onDisposition } : {}),
			});
			return "done";
		}
		if (conv.phase !== "idle")
			throw new TurnRejectedError(conv.id, `conversation cannot start a turn in phase ${conv.phase}`);

		const at = this.deps.clock.now();
		conv.beginTurn(at);
		this.setStreaming(conv.id, true, at);
		let outcome: TurnOutcome = "failed";
		let failure: unknown;
		let disposition: TurnPromptDisposition | undefined;
		let ownsTurn = true;
		try {
			await feedTurn(session, input, {
				deliverAs: opts?.deliverAs ?? "steer",
				onDisposition: (next) => {
					disposition = next;
					opts?.onDisposition?.(next);
				},
			});
			ownsTurn = disposition !== "queued";
			outcome = this.outcomeOf(conv.id, "done");
			return outcome;
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			// SDK 在准备期间撞上另一轮时只会把输入入队，这一调用不拥有该轮，不能替别人 endTurn。
			if (ownsTurn) this.settle(conv, outcome, failure);
		}
	}

	async steer(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: { onDisposition?(disposition: TurnPromptDisposition): void },
	): Promise<void> {
		this.assertAcceptsTurns(conv);
		if (conv.phase !== "running") {
			throw new TurnRejectedError(conv.id, `steer needs a running turn, phase is ${conv.phase}`);
		}
		await (opts ? feedSteer(session, input, opts) : feedSteer(session, input));
	}

	/**
	 * 统一投递口（运行中 steer、空闲重开新一轮、不可接输入/已退役回 missed），
	 * 并返回真实的投递回执（delivered / queued / started / missed）。
	 *
	 * 不提供「这一轮收尾」回调：投递成功 ≠ 这一轮真的跑过（SDK 可能只把输入排进另一轮，
	 * 也可能延到下一轮），收尾只有一个来源——轮次结算事件（`TurnEvents.onTurnSettled`）。
	 */
	async deliver(
		conv: Conversation,
		session: TurnCapableSession,
		input: string | TurnInput,
		opts?: TurnDeliverOptions,
	): Promise<TurnDeliveryReceipt> {
		if (!conv.acceptsTurns) return { state: "missed" };
		if (conv.phase === "idle") {
			opts?.onBeforeStart?.();
			void this.start(conv, session, input).catch((error: unknown) => {
				// 收口（含原因）由 `onTurnSettled` 报；这里只保一条运行日志，别把「开不了一轮」吞成静默。
				console.error("[core] turn started by deliver() failed:", error);
			});
			return { state: "started" };
		}
		if (conv.phase !== "running") return { state: "missed" };
		let disposition: TurnPromptDisposition | undefined;
		try {
			await this.steer(conv, session, input, {
				onDisposition: (next) => {
					disposition = next;
				},
			});
		} catch (error) {
			if (isSessionRetiredError(error)) return { state: "missed" };
			throw error;
		}
		return { state: conv.compaction || disposition === "queued" ? "queued" : "delivered" };
	}

	/** 以结构化自定义消息开启一轮（如后台任务完成通知），复用统一的相位与 streaming 生命周期。 */
	async startCustom(conv: Conversation, deliver: () => Promise<void>): Promise<TurnOutcome> {
		this.assertAcceptsTurns(conv);
		if (conv.phase !== "idle") throw new TurnRejectedError(conv.id, `a turn is already running in phase ${conv.phase}`);

		const at = this.deps.clock.now();
		conv.beginTurn(at);
		this.setStreaming(conv.id, true, at);
		let outcome: TurnOutcome = "failed";
		let failure: unknown;
		try {
			await deliver();
			outcome = this.outcomeOf(conv.id, "done");
			return outcome;
		} catch (error) {
			failure = error;
			throw error;
		} finally {
			this.settle(conv, outcome, failure);
		}
	}

	/** 中止的一轮不是「完成」：只把 `done` 翻成 `aborted`，失败照旧。判据只有 `abortedRuns`。 */
	private outcomeOf(conversationId: string, outcome: TurnOutcome): TurnOutcome {
		return outcome === "done" && this.abortedRuns.has(conversationId) ? "aborted" : outcome;
	}

	private settle(conv: Conversation, outcome: TurnOutcome, error?: unknown): void {
		const at = this.deps.clock.now();
		this.activeTools.delete(conv.id);
		const final = this.outcomeOf(conv.id, outcome);
		// 中止标记跟这一轮走完：下一轮是干净的，不能继承上一轮的「被掐断」。
		this.abortedRuns.delete(conv.id);
		// 相位可能已被退役路径带走（running → retiring）：跳过 endTurn，别让它掩盖原始错误。
		if (conv.phase === "running") conv.endTurn(at);
		this.setStreaming(conv.id, false, at);
		this.deps.events?.onTurnSettled?.(conv.id, final, at, error);
	}

	private setStreaming(conversationId: ConversationId, streaming: boolean, at: number): void {
		if (streaming) {
			// 新一轮开跑：上一轮留下的中止标记到此为止。
			this.abortedRuns.delete(conversationId);
			this.streaming.add(conversationId);
		} else {
			this.streaming.delete(conversationId);
			const waiters = this.idleWaiters.get(conversationId);
			if (waiters) {
				this.idleWaiters.delete(conversationId);
				for (const resolve of waiters) resolve();
			}
		}
		this.deps.events?.onStreamingChanged?.(conversationId, streaming, at);
	}

	private assertAcceptsTurns(conv: Conversation): void {
		if (!conv.acceptsTurns) throw new TurnRejectedError(conv.id, `phase ${conv.phase} no longer accepts turns`);
	}
}
