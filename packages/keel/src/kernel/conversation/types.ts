import type { ClientId, ConversationId, SessionFile } from "../../contracts/ids.js";

export type ConversationKind = "user" | "subagent" | "child" | "cli" | "scheduled" | "bot";

/** 内存态。`retiring` 起不再接新回合（fail-closed），`retired` 为终态。 */
export type ConversationPhase = "idle" | "running" | "retiring" | "retired";

export interface ConversationMeta {
	id: ConversationId;
	clientId: ClientId;
	cwd: string;
	title: string;
	/** 对话种类：`subagent` = 由对话派发的一次性运行；`child` = 由对话派生的普通对话（有转录、进历史）。 */
	kind: ConversationKind;
	createdAt: number;
	lastActiveAt: number;
	parentId?: ConversationId;
	sessionFile?: SessionFile;
	/**
	 * 不落 `.jsonl`（会话开在内存里）。**这是存储事实，不是身份**：
	 * 派发出去的运行也不落盘，但它不是「用户草稿」（见 `isDraftEphemeral`）。
	 */
	ephemeral?: boolean;
	botId?: string;
	botName?: string;
	readOnly?: boolean;
}
