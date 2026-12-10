/**
 * 一次定时任务执行的 scope（Cordis 语义：**注册即 effect，卸载自动回滚**）。
 *
 * 一次执行要收尾的东西只有三样：中止信号、硬超时定时器、父 scope 里的登记。
 * 以前它们分散在 `fire()` 的局部变量与 `try/finally` 里，新增一种收尾原因（超时之后又加了
 * 用户取消时）就得再改一遍三处。现在收尾只有 `dispose(reason)` 一个出口：
 *
 * - `abort`     → `AbortSignal`（执行器据此停子进程 / 停轮次）
 * - `timeout`   → 同一个 abort，外加一个失败回执
 * - `settled`   → 正常收尾（定时器与信号一起回收）
 *
 * 父 scope 是调度器自己的根：`SchedulerStore.stop()` 会连带中止所有在飞的执行，
 * 不需要每个调用点各自记得清理。
 */
import { Scope } from "../packages/keel/src/scope.js";
import type { SchedulerExecutorResult } from "./scheduler-tasks.js";

export interface SchedulerRunScope {
	/** 执行器拿到的中止信号。 */
	readonly signal: AbortSignal;
	/** 执行 promise 与硬超时赛跑；没设超时就是原 promise。 */
	race(work: Promise<SchedulerExecutorResult>): Promise<SchedulerExecutorResult>;
	/** 唯一收尾出口（幂等）。 */
	dispose(reason: string): void;
}

export function createSchedulerRunScope(input: {
	taskId: string;
	/** 硬超时毫秒数；0 = 不限制。 */
	maxRunMs: number;
	timeoutMessage: string;
	/** 调度器根 scope（`stop()` 时连同中止）；缺省 = 独立 scope（单测直接 tick 的场景）。 */
	parent?: Scope;
}): SchedulerRunScope {
	const scope = input.parent
		? input.parent.derive(`scheduler:run:${input.taskId}`)
		: new Scope(undefined, `scheduler:run:${input.taskId}`);
	const ac = new AbortController();
	// 先登记的 effect 后回滚：先清定时器，再 abort（顺序不影响语义，但保持一致）。
	scope.effect(() => () => ac.abort());
	let timeout: Promise<SchedulerExecutorResult> | null = null;
	if (input.maxRunMs > 0) {
		let handle: ReturnType<typeof setTimeout> | null = null;
		timeout = new Promise<SchedulerExecutorResult>((resolve) => {
			handle = setTimeout(() => resolve({ ok: false, error: input.timeoutMessage }), input.maxRunMs);
			// 与旧实现一致：单次执行的兜底定时器不吊住进程退出。
			handle.unref?.();
		});
		scope.effect(() => () => {
			if (handle) clearTimeout(handle);
		});
	}
	return {
		signal: ac.signal,
		race: (work) => (timeout ? Promise.race([work, timeout]) : work),
		dispose: (reason) => scope.dispose(reason),
	};
}
