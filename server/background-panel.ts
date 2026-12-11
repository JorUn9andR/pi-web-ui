/**
 * 「后台任务」面板的**唯一装配**：job 行（宿主任务服务）+ 插件行。
 *
 * 为什么要有这一层：同一个面板有两条引擎路径（core 适配器 `createCoreBackground` / 通用引擎席位
 * `UniversalSession`），它们以前各写一遍 `new BgServerTracker({... 八个闭包})`。两份装配的差别就是
 * 行为分叉：一份停止后不 `flushSnapshot`、一份没有 30s 补帧；某个 30s 刷新定时器只在其中一份 `start()`。
 * 装配归这里，两条路径只提供 sink（谁发帧、谁的设置）。
 *
 * 这里**不做业务**：job 行与「谁起的」在 `server/background-task-service.ts`，插件行由插件自报，
 * 自动清理阈值解析在 `server/bg-servers.ts`。端口行已删除（见 `bg-servers.ts` 顶部）：
 * AI 起的后台任务只有一个真源 —— `server/bg-tasks/` 注册表。
 */
import { BackgroundRows, resolveCleanupThresholdMs } from "./bg-servers.js";
import type { BackgroundPanelTasks } from "./background-task-service.js";
import type { BgServer, ServerMessage } from "./protocol.js";

export interface BackgroundPanelOptions {
	clientId: string;
	/** job 行与「全部停止 / 过期清理」的唯一实现（宿主任务服务）。 */
	tasks: BackgroundPanelTasks;
	emit(msg: ServerMessage): void;
	flushSnapshot(): void;
	isDisposed(): boolean;
	/** 设置项 `bgAutoCleanupMin`（阈值解析的第二优先级）。 */
	cleanupMinutes(): number;
	/** 插件常驻任务行；不传 = 面板上没有这一类行。 */
	pluginTasks?(): BgServer[];
}

export interface BackgroundPanel {
	/** 重投影一帧（插件行 / job 行变了都走这个）。 */
	push(): void;
	/** 全部关闭：停 job 行。 */
	killAll(): Promise<string[]>;
	/** 「自动清理」：按同一份阈值删已结束的 job 记录，返回被删的 `job:<id>`。 */
	clean(minutesOverride?: number): Promise<string[]>;
	stop(): void;
}

export function createBackgroundPanel(options: BackgroundPanelOptions): BackgroundPanel {
	const { clientId, tasks } = options;
	const rows = new BackgroundRows({
		emit: (msg) => options.emit(msg),
		flushSnapshot: () => options.flushSnapshot(),
		isDisposed: () => options.isDisposed(),
		...(options.pluginTasks ? { pluginTasks: () => options.pluginTasks?.() ?? [] } : {}),
		// job 行：不靠端口 diff，而是注册表显式登记（不监听端口的任务也能看见）。
		jobs: () => tasks.rows(clientId),
		killAllJobs: () => tasks.killAllJobs(clientId),
		pruneFinishedJobs: (thresholdMs) => tasks.pruneFinishedJobs(clientId, thresholdMs),
		// 通道已关就不再跑自动清理（免得留一个 30s tick 去动已断开的会话）。
		cleanupMinutes: () => (options.isDisposed() ? 0 : options.cleanupMinutes()),
	});
	// 老实现在会话 start() 里开定时清理；实例是「每客户端一份」，所以这里同样由构造期起跳。
	rows.start();
	return {
		push: () => rows.push(),
		killAll: () => rows.killAll(),
		clean: (minutesOverride) =>
			rows.cleanup(resolveCleanupThresholdMs(minutesOverride, options.cleanupMinutes()), { manual: true }),
		stop: () => rows.stop(),
	};
}
