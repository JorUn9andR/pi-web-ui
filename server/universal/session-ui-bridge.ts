import { WebUIContext } from "../webui-context.js";
import type { ServerMessage } from "../protocol.js";

/**
 * 通用引擎（claude / codex / opencode / dsh / agy）席位的**桌面部**：一份 `WebUIContext` + 会话级门面。
 *
 * 与 core 引擎同一套所有权契约（`server/webui-context.ts` / issue #1130）：
 *
 * - `convId` 只回答「**投给哪一屏**」——`WebUIContext` 里存着所有会话的条目，投影时只发当前这一屏 + 全局；
 * - 条目寿命归**写者**——写它的是哪条对话的插件命令 / 扩展，那条对话从本席位消失才 `release`
 *   （`refresh` / `syncCurrent` 是纯投影，一条都不删）；
 * - 根 context 的写入是**全局**条目（TUI 语义），还没有对话时命令就落在这里。
 *
 * 单列一个文件是因为：`universal-session.ts` 是派发器（行数棘轮只许降），而这里是一块独立的
 * 小责任面 —— 与 core 那侧的 `server/core-ui-bridge-adapter.ts` 同一个形状。
 */
export interface UniversalUiBridge {
	readonly webUi: WebUIContext;
	/** 会话列表变了 / 活动对话换了：重投影（切到没有条目的对话也要把面板清空）。 */
	refresh(): void;
	/** 新 sink（重连）手上没有基线：把当前这一屏的 statuses / widgets 补一遍。 */
	syncCurrent(): void;
	/** 某条对话里跑的插件命令 / 扩展用的 UI 门面；没有对话时退回根 context（全局条目）。 */
	uiContextOf(conversationId: string): unknown;
	/** 这条对话从本席位消失（关闭 / 删除 / 过户离开）：它名下写下的条目到此为止。 */
	release(conversationId: string): void;
}

export function createUniversalUiBridge(opts: {
	/** 帧出口（这个席位所有 sink 的扇出）。 */
	send: (msg: ServerMessage) => void;
	/** 当前活动对话（空串 = 还没有）：投影只认这一个事实。 */
	activeConversationId: () => string;
}): UniversalUiBridge {
	const webUi = new WebUIContext((msg) => opts.send(msg), {
		activeConversationId: () => opts.activeConversationId() || null,
	});
	return {
		webUi,
		refresh: () => webUi.refresh(),
		syncCurrent: () => webUi.syncCurrent(),
		uiContextOf: (conversationId) => (conversationId ? webUi.forConversation(conversationId) : webUi),
		release: (conversationId) => webUi.releaseConversation(conversationId),
	};
}
