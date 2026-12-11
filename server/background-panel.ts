/**
 * 「后台任务」面板的**唯一装配**：端口行（`BgServerTracker`）+ job 行（宿主任务服务）+ 插件行。
 *
 * 为什么要有这一层：同一个面板有两条引擎路径（core 适配器 `createCoreBackground` / 通用引擎席位
 * `UniversalSession`），它们以前各写一遍 `new BgServerTracker({... 八个闭包})`。两份装配的差别就是
 * 行为分叉：一份停止后不 `flushSnapshot`、一份没有 2s 补帧；某个 30s 刷新定时器只在其中一份 `start()`。
 * 装配归这里，两条路径只提供 sink（谁发帧、谁的 cwd、谁的设置）。
 *
 * 这里**不做业务**：端口 diff / 杀前复核 / 插件行 / 清理阈值全部留在 `server/bg-servers.ts`，
 * job 行与「谁起的」全部留在 `server/background-task-service.ts`。
 */
import { BgServerTracker, resolveCleanupThresholdMs } from "./bg-servers.js";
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
	workspaceCwd(): string | undefined;
	/** 插件常驻任务行；不传 = 面板上没有这一类行。 */
	pluginTasks?(): BgServer[];
}

export interface BackgroundPanel {
	/** 端口行的叶子（`killOne` / `trackAfterBash` / `snapshotBefore` 由调用方直接用）。 */
	tracker: BgServerTracker;
	/** 只重投影一帧（不重扫端口）：插件行变了、job 行变了都走这个。 */
	push(): void;
	/** 重算端口行 + 出帧。 */
	listAndPush(): Promise<void>;
	killOne(port: number): Promise<boolean>;
	killAll(): Promise<string[]>;
	setKeep(port: number, keep: boolean): boolean;
	/** 「自动清理」：端口行与已结束的 job 行共用同一份阈值（入参 > 设置项 > 兜底）。 */
	clean(minutesOverride?: number): Promise<number[]>;
	stop(): void;
}

export function createBackgroundPanel(options: BackgroundPanelOptions): BackgroundPanel {
	const { clientId, tasks } = options;
	const tracker = new BgServerTracker({
		emit: (msg) => options.emit(msg),
		flushSnapshot: () => options.flushSnapshot(),
		isDisposed: () => options.isDisposed(),
		...(options.pluginTasks ? { pluginTasks: () => options.pluginTasks?.() ?? [] } : {}),
		// job 行：不靠端口 diff，而是注册表显式登记（不监听端口的任务也能看见）。
		jobs: () => tasks.rows(clientId),
		killAllJobs: () => tasks.killAllJobs(clientId),
		pruneFinishedJobs: (thresholdMs) => tasks.pruneFinishedJobs(clientId, thresholdMs),
		// 通道已关就不再跑自动清理（`refresh()` 自己已按 `isDisposed` 早退，这里同理，免得留一个 30s tick 去扫端口）。
		cleanupMinutes: () => (options.isDisposed() ? 0 : options.cleanupMinutes()),
		workspaceCwd: () => options.workspaceCwd(),
	});
	// 老实现在会话 start() 里开定时刷新；端口实例是「每客户端一份」，所以这里同样由构造期起跳。
	tracker.start();
	return {
		tracker,
		push: () => tracker.push(),
		listAndPush: () => tracker.listAndPush(),
		killOne: (port) => tracker.killOne(port),
		killAll: () => tracker.killAll(),
		setKeep: (port, keep) => tracker.setKeep(port, keep),
		clean: (minutesOverride) =>
			tracker.cleanup(resolveCleanupThresholdMs(minutesOverride, options.cleanupMinutes()), { manual: true }),
		stop: () => tracker.stop(),
	};
}
