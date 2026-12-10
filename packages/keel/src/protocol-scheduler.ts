/**
 * 定时任务协议类型（WS `schedule_*` / `scheduler_tasks` 的正交面）。
 *
 * 单独一份而不是继续堆在 `protocol.ts`：`protocol.ts` 有行数预算（只许降），而这几张表
 * 与调度域一一对应、没有任何跨域引用 —— 与 `protocol-canvas` / `protocol-background` 同一刀法。
 */
export interface SchedulerRunInfo {
	target?: "conversation" | "canvas";
	graphId?: string;
	runId?: string;
	at: number;
	ok: boolean;
	durationMs: number;
	conversationId?: string;
	/** 本次运行落盘的会话文件：持有方没了（服务重启/对话被回收）也能按文件打开历史 */
	sessionFile?: string;
	error?: string;
	manual?: boolean;
}

export interface SchedulerTaskInput {
	target?: "conversation" | "canvas";
	graphId?: string;
	id?: string;
	name?: string;
	description?: string;
	cwd?: string;
	kind?: "cron" | "interval";
	spec?: string | number;
	prompt?: string;
	/** 任务材料指针（工作区相对路径），每次执行时归一 + 清单化 */
	materials?: string[];
	enabled?: boolean;
	model?: string;
	thinkingLevel?: string;
	catchUp?: "skip" | "once";
	conversationId?: string;
	sessionFile?: string;
	botId?: string;
	oneShot?: boolean;
	engine?: string;
}

export interface SchedulerTaskView {
	target?: "conversation" | "canvas";
	graphId?: string;
	id: string;
	name: string;
	description: string;
	cwd: string;
	kind: "cron" | "interval";
	spec: string;
	prompt: string;
	materials?: string[];
	enabled: boolean;
	model: string;
	thinkingLevel: string;
	catchUp: "skip" | "once";
	conversationId: string;
	sessionFile: string;
	botId?: string;
	oneShot: boolean;
	newConversationPerRun: boolean;
	engine: string;
	createdAt: number;
	updatedAt: number;
	nextFire: number | null;
	lastRun: SchedulerRunInfo | null;
	history: SchedulerRunInfo[];
	running: boolean;
}
