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
	/**
	 * 活跃时间（驻留位 / 腾位 / 机器人选择 / 别处排序的判据）。**物化即算活跃**：
	 * 对话对象一建起来就由 `createdAt` 播种，所以它回答的是「这个对象多久没被动过」，
	 * 而不是「这份转录多久没被编辑过」。别拿它当左栏的修改时间（见 `lastEditedAt`）。
	 */
	lastActiveAt: number;
	/**
	 * **真实编辑时间**：只有真实内容活动才写（`beginTurn` / `endTurn` / 带时间的改名）。
	 * 打开一条已关闭的历史会话会新建对话对象，但那不是编辑 —— 所以这个字段此时仍是 `undefined`，
	 * 协议里 `ConversationSummary.modified` 也就缺席，左栏按既有位置排（不会「一打开就置顶」）。
	 */
	lastEditedAt?: number;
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
