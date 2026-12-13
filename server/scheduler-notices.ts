/**
 * 定时任务**用户可见文案**的唯一出处（一条消息 = 一句 zh + 一句 en）。
 *
 * 单独一层的原因：这些句子描述的是「运行相位」（顺延 / 预算到点 / 已投递 / 已完成 / 结果未知），
 * 而相位的判据在 `scheduler-tasks.ts`。文案跟状态机长在一起时，两件事会互相牵着改：
 * 加一个相位就得在 `fire()` 里翻六个分支找句子，改一句话又怕动到分支。
 *
 * 约定：
 * - 每个函数只回答「这件事该怎么说」，不判断该不该说（判据在状态机）；
 * - `level` 由事件性质决定：顺延/完成是 info，预算到点/投递失败是 warning；
 * - 文案里出现的数字/时间在调用方算好传进来，避免两句话各算一次、算出不同的值。
 */
import { formatBudget, type SchedulerOccurrence, type SchedulerTask } from "./scheduler-model.js";

export type SchedulerNoticeLevel = "info" | "warning" | "error";

export interface SchedulerNotice {
	level: SchedulerNoticeLevel;
	/** 中文（宿主 notify 的两个参数就是 zh / en）。 */
	zh: string;
	en: string;
}

function verb(manual: boolean): { zh: string; en: string } {
	return manual ? { zh: "手动", en: "manually" } : { zh: "定时", en: "automatically" };
}

/** 上一轮还在跑：本次定时触发让位给下一个周期（每个 run 只提醒一次）。 */
export function postponedNotice(task: Pick<SchedulerTask, "name">, nextSlot: number): SchedulerNotice {
	const at = new Date(nextSlot).toLocaleTimeString();
	return {
		level: "info",
		zh: `定时任务「${task.name}」上一轮仍在执行中，本次定时触发已顺延至下个周期（${at}）。`,
		en: `Scheduled task "${task.name}" is still running from previous turn; postponed to next interval (${at}).`,
	};
}

/** 触发连「开始」都没记下来（落盘失败）：这一轮没有执行，槽位留给下一次。 */
export function triggerFailedNotice(
	task: Pick<SchedulerTask, "name">,
	manual: boolean,
	error: string,
): SchedulerNotice {
	const v = verb(manual);
	return {
		level: "warning",
		zh: `定时任务「${task.name}」${v.zh}触发失败：${error}`,
		en: `Scheduled task "${task.name}" ${manual ? "manual" : "automatic"} run failed: ${error}`,
	};
}

/** 预算到点：**请求停止**而不是「我们不等了」——这一轮结束前不会再开下一轮。 */
export function budgetExceededNotice(task: Pick<SchedulerTask, "name">, budgetMs: number): SchedulerNotice {
	return {
		level: "warning",
		zh: `定时任务「${task.name}」已运行超过 ${formatBudget(budgetMs, "zh")}，正在停止本轮（这一轮结束前不会并发下一轮）。`,
		en: `Scheduled task "${task.name}" exceeded ${formatBudget(budgetMs, "en")}; stopping this run now (no overlap until it really ends).`,
	};
}

/** 一轮跑完（`accepted` = 只投进了对话，报告还在那边跑）。 */
export function runSettledNotice(
	task: Pick<SchedulerTask, "name">,
	run: { manual: boolean; accepted: boolean; durationMs: number },
): SchedulerNotice {
	const v = verb(run.manual);
	const label = `⏰ ${task.name}`;
	const secs = Math.round(run.durationMs / 1000);
	return {
		level: "info",
		zh: run.accepted
			? `定时任务「${task.name}」${v.zh}触发已投递到它的对话（${secs}s）——${label}`
			: `定时任务「${task.name}」${v.zh}触发完成（${secs}s）——${label}`,
		en: run.accepted
			? `Scheduled task "${task.name}" ${v.en} delivered into its conversation (${secs}s) — ${label}`
			: `Scheduled task "${task.name}" ${v.en} finished (${secs}s) — ${label}`,
	};
}

/** 一轮失败（超时、中止、投递不到、引擎报错都走这一句，原因原样带上）。 */
export function runFailedNotice(
	task: Pick<SchedulerTask, "name">,
	run: { manual: boolean; error?: string },
): SchedulerNotice {
	const v = verb(run.manual);
	return {
		level: "warning",
		zh: `定时任务「${task.name}」${v.zh}触发失败：${run.error ?? "未知错误"}`,
		en: `Scheduled task "${task.name}" ${run.manual ? "manual" : "automatic"} run failed: ${run.error ?? "unknown error"}`,
	};
}

/** 重启对账：上一次进程留下了运行身份、却没有终态记录 → 结果未知（不静默重投）。 */
export function interruptedRunNotice(
	task: Pick<SchedulerTask, "name">,
	lost: SchedulerOccurrence | undefined,
): SchedulerNotice {
	const when = new Date(lost?.scheduledFor ?? Date.now()).toLocaleString();
	const runId = lost?.runId ?? "?";
	return {
		level: "warning",
		zh: `定时任务「${task.name}」上次触发（${when}，runId=${runId}）没有留下结果记录：结果未知。本次不会自动重投，需要的话请手动「立即运行」。`,
		en: `Scheduled task "${task.name}" was fired at ${when} (runId=${runId}) but never recorded a result: outcome unknown. It will not be re-fired automatically — use "Run now" if you need it.`,
	};
}

/**
 * 任务库读不出来：**不是**「没有任务」。
 *
 * 这条必须说清两件事，否则用户会以为任务被清空了：磁盘上的行没有被删；这一轮启动不会触发任何任务。
 */
export function loadFailedNotice(error: string): SchedulerNotice {
	return {
		level: "error",
		zh: `定时任务库读取失败：${error}。本次启动不会触发任何定时任务；磁盘上的任务没有被删除，修好数据目录（或等占用进程退出）后重启即可恢复。`,
		en: `Failed to read the scheduled-task database: ${error}. No scheduled task will fire this session; tasks on disk were not deleted — fix the data directory (or wait for the other process to release it) and restart.`,
	};
}

/**
 * 一次性任务的槽位在停机期间错过：**不重排**，留下记录并暂停。
 *
 * 这句话必须说清「不会改期」——否则用户会以为过一会儿还会响。
 */
export function missedOneShotNotice(task: Pick<SchedulerTask, "name">, slot: number): SchedulerNotice {
	const when = new Date(slot).toLocaleString();
	return {
		level: "warning",
		zh: `定时任务「${task.name}」是一次性提醒：${when} 那次触发在停机期间错过了，已暂停（不会改期到别的时刻）。需要的话点「立即运行」补一次。`,
		en: `Scheduled task "${task.name}" is a one-shot reminder: its trigger at ${when} was missed while the server was down, so it is paused (it is not rescheduled to another time). Use "Run now" if you still need it.`,
	};
}
