/**
 * 左栏行状态判定单源。
 *
 * 左栏有三种行族（运行中对话 / 历史会话 / 跨端 elsewhere），它们各自知道不同的事实，
 * 但「这些事实该显示哪一种角标、算不算‘在动’」只能有一个答案：
 * 以前三族各写一份优先级表，同一份会话在运行/历史两种表示下会拿到不同图标
 * （`completionPending` 一族显示转圈、另一族显示脉冲），切一次表示就跳一下。
 *
 * 分工：
 * - 行组件只负责**采集事实**（它知道该看哪些字段），不排优先级；
 * - 优先级排在这里，只排一次；
 * - 渲染仍然只走 `RowStatusIndicator`（`components/RowWidgets.tsx`）。
 */
export type RowStatusKind = "switching" | "question" | "streaming" | "error" | "running" | "unread";

export interface RowActivityFacts {
	/** 正在切到这一行（导航进度态），只有历史行用得到。 */
	switching?: boolean;
	/** 本体或子代理在输出。 */
	streaming?: boolean;
	/** 排队 / 收尾 / 通知投递窗口：有人在干活，但没有可显示的输出。 */
	completionPending?: boolean;
	/** 等用户回答 / 授权（含 native CLI 的等待态）。 */
	question?: boolean;
	/** 出错；字符串即错误摘要（角标 title）。 */
	error?: string | boolean | null;
	/** native CLI 单轮在跑。 */
	cliRunning?: boolean;
	/** 有未读完成。 */
	unread?: boolean;
}

/**
 * 这一行「还有事没完」：决定高亮（`is-running`）与未读抑制。
 * 未读与活动是互斥的两种收尾状态，判据必须和角标同源——否则会出现
 * 「角标显示在跑、行上还挂着未读蓝点」。
 */
export function rowIsActive(facts: RowActivityFacts): boolean {
	return Boolean(facts.streaming || facts.completionPending || facts.cliRunning || facts.question);
}

/**
 * 状态角标的唯一优先级：切换 → 问卷 → 输出（含 native CLI 在跑）→ 错误 → 运行（排队/收尾）→ 未读。
 * `cliRunning` 算「输出」不是「运行」：CLI 单轮在跑时终端在持续出字，转圈才是对的；
 * 「运行」脉冲专给 `completionPending`（有人在干活但没有可显示的输出）。
 */
export function rowStatusOf(facts: RowActivityFacts): RowStatusKind | undefined {
	if (facts.switching) return "switching";
	if (facts.question) return "question";
	if (facts.streaming || facts.cliRunning) return "streaming";
	if (facts.error) return "error";
	if (facts.completionPending) return "running";
	if (facts.unread) return "unread";
	return undefined;
}

/** 错误角标的 title（没有具体摘要时由调用方给本地化的兜底文案）。 */
export function rowErrorTitle(facts: RowActivityFacts): string | undefined {
	return typeof facts.error === "string" && facts.error.trim() ? facts.error : undefined;
}
