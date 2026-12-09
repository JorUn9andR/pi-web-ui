/**
 * 模型主动压缩（`compact_context`）：**排队 → 回合结束后执行**。
 *
 * 工具在回合中间被调用，那时不能真压（会 abort 掉这一轮）；所以工具只登记请求并把压缩门关上
 * （`markQueuedCompaction`），回合收口后由 `runManualCompaction()` 真正调 `session.compact()`。
 * 指令文本归宿主（`buildCompactionInstructions`），这里只存「要执行什么」——
 * 状态与执行在内核，文案与判定在宿主叶子，两边都不复制对方的逻辑。
 *
 * **正文单源**：模型自写的 `summary` 不交给摘要模型，而是由宿主装在会话上的压缩补丁
 * （`installCompactionInstructions` 的 `takeProvidedSummary`）在压缩时直接取走——取走即这次请求
 * 已执行（`takePendingCheckpoint`），所以「自动阈值压缩先跑」和「收口后手动压缩」永远只压一次，
 * 也不会为了同一份正文再发一次摘要请求。
 */
import type { HostToolPorts } from "../contracts/host-tools.js";
import type { Conversation } from "../kernel/conversation/index.js";
import { markQueuedCompaction } from "./session-compaction.js";

export interface ManualCompactionRequest {
	/** 已经拼好的压缩指令（宿主 `buildCompactionInstructions` 的产物）。 */
	instructions: string;
	focus: string;
	keepRecentTokens?: number;
	summary?: string;
}

/** 按对话记账（`WeakMap`：对话退役即回收，不会漏一条永远等不到回合结束的请求）。 */
const pending = new WeakMap<Conversation, ManualCompactionRequest>();

/** 登记一次手动压缩：门立刻关上（压缩开始前不再接新回合，也不许外部投递挤进来）。 */
export function requestManualCompaction(conv: Conversation, request: ManualCompactionRequest): void {
	pending.set(conv, request);
	markQueuedCompaction(conv, "manual");
}

export function hasManualCompaction(conv: Conversation): boolean {
	return pending.has(conv);
}

/** 读（不取）：回合收口要执行的那次请求。正文留给压缩补丁在压缩时消费，避免压两遍。 */
export function peekManualCompaction(conv: Conversation): ManualCompactionRequest | undefined {
	return pending.get(conv);
}

/**
 * 取走模型自写的正文（压缩内容单源）：谁先压谁用。取走 = 这次请求已执行，
 * 收口路径之后找不到请求自然不会再压第二遍；自动阈值压缩抢先时也同样吃这份正文。
 * 没正文（宿主没递 / 模型没写）就不取：留给收口路径按普通压缩跑，回落 SDK 摘要。
 */
export function takePendingCheckpoint(conv: Conversation): string | undefined {
	const request = pending.get(conv);
	if (!request?.summary) return undefined;
	pending.delete(conv);
	return request.summary;
}

/** 收口路径的收尾（成功 / 失败都要清）：请求已消费是常态，这里只兜底没被消费的那次。 */
export function clearManualCompaction(conv: Conversation): void {
	pending.delete(conv);
}

/** 消息体量粗估（字符数 / 4）：只用于给工具判断「现在值不值得压」。 */
export function estimateContextStats(messages: readonly unknown[]): { messageCount: number; estimatedTokens: number } {
	let chars = 0;
	for (const message of messages) {
		const content = (message as { content?: unknown })?.content;
		if (typeof content === "string") chars += content.length;
		else if (Array.isArray(content))
			for (const block of content) {
				const text = (block as { text?: unknown })?.text;
				if (typeof text === "string") chars += text.length;
			}
	}
	return { messageCount: messages.length, estimatedTokens: Math.ceil(chars / 4) };
}

/**
 * 把 `compact_context` 挂到一条对话上：定义归宿主（`HostToolPorts.compactContext`），
 * 这里只递上下文与两件内核能力（体量 / 排队）。
 */
export function compactContextToolsOf(input: {
	hostTools?: HostToolPorts;
	conv: Conversation;
	isBotFace: boolean;
	lang(): string;
	messages(): readonly unknown[];
}): unknown[] {
	const make = input.hostTools?.compactContext;
	if (!make || input.isBotFace) return [];
	const tool = make(
		{
			clientId: input.conv.meta.clientId,
			cwd: input.conv.meta.cwd,
			conversationId: input.conv.id,
			sessionFile: () => input.conv.meta.sessionFile,
			lang: input.lang,
		},
		{
			stats: () => estimateContextStats(input.messages()),
			enqueue: (request) => requestManualCompaction(input.conv, request),
		},
	);
	return tool ? [tool] : [];
}
