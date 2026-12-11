import type { BackgroundPort } from "../packages/keel/src/contracts/background.js";
import { createBackgroundPanel } from "./background-panel.js";
import type { BackgroundPanelTasks } from "./background-task-service.js";
import { JOB_TASK_PREFIX, backgroundToolFace, type BackgroundJobsPort } from "./bg-tasks/index.js";
import type { BgServer, ServerMessage } from "./protocol.js";

/** 宿主实现 `BackgroundPort` 时要拼的几块现成东西：本客户端的帧出口 + 老实现里现取的那几个值。 */
export interface CoreBackgroundSinks {
	/** 本客户端 id：共享 job 注册表按客户端隔离。 */
	clientId: string;
	/**
	 * 宿主任务服务（`BackgroundTaskService`）——**人操作**（起脚本 / 重启 / 停一条 job / 面板行）
	 * 的唯一实现。适配器只转发，不再自己写一遍：走线的 `start_bg_script` / `restart_bg_job` /
	 * `kill_background_server[job:]` 本来就是宿主先接（`handleHostBackgroundTaskMessage`），
	 * 这里再写一份等于第二套文案、第二套副作用（漏了转录补写 / 漏了 refresh）。
	 */
	tasks: BackgroundTaskActions;
	/** 本客户端活的 id（孤儿运行时过户后跟着变）：job 行视图按它取。 */
	getClientId?: () => string;
	/** 本客户端帧出口（`bg_servers` 帧与每条 notice 都从这里发）。 */
	emit(msg: ServerMessage): void;
	flushSnapshot(): void;
	/** 通道已关：`BgServerTracker` 据此不再刷端口行（老实现 `this.disposed`）。 */
	isDisposed(): boolean;
	/** 当前对话的 cwd（老实现 `convs.get(activeId)?.cwd ?? cwd`）。 */
	getCwd(): string;
	/** 当前对话 id（job 行的 `origin`，老实现 `this.activeId`）。 */
	activeConversationId(): string;
	/** 设置项 `bgAutoCleanupMin`（阈值解析的第二优先级，见 `cleanBackgroundLeftovers`）。 */
	cleanupMinutes(): number;
	/** 插件常驻任务行；core 引擎还没有插件子系统时不传 = 面板上没有这一类行。 */
	pluginTasks?(): BgServer[];
	/** 停一个插件常驻任务；不传 = 没有这类任务（老实现 `pluginStopBgTask` 缺省 `false`）。 */
	stopBgTask?(taskId: string): boolean;
}

/** 适配器需要的任务服务面：面板行 + 三条人操作 + 工具面视图。 */
export interface BackgroundTaskActions extends BackgroundPanelTasks {
	registryFor(clientId: string, getClientId?: () => string): BackgroundJobsPort;
	startScript(clientId: string, script: string, cwd?: string): void;
	restartJob(clientId: string, taskId: string): void;
	killJob(clientId: string, taskId: string): Promise<boolean>;
}

/** job 行停掉后补一帧：端口可能还没把行摘干净，老实现也是 2s 后再推一次。 */
const KILL_ROW_REPUSH_MS = 2000;

/**
 * 宿主侧适配器：把「后台任务面板」（`server/background-panel.ts`：端口行 + job 行 + 插件行）
 * 与后台任务注册表（`server/bg-tasks/`，工具面）按 `BackgroundPort` 的窄面交给内核。
 *
 * 两层分工，别混：
 * - **工具面**（`startJob` / `runJobWithWait` / `getJobStatus` / `sendJobInput` / `killJob` / `listJobs`）
 *   走本客户端的注册表视图（`ClientJobs`）——不产生 notice、不写转录，回执全在工具结果里。
 * - **人操作**（起脚本 / 重启 / 停一条 job 行）走宿主任务服务——notice、转录补写、面板刷新都在那边。
 *
 * `abortBash` 是唯一没有真实现的一个：老实现靠 `ClientSession.bashKillsOf()` 按对话登记
 * `AbortController`，新树的 bash 走 SDK 的 `createBashToolDefinition`（`adapters/tools/guarded.ts`），
 * 没有这层登记。这里**不假装**「已停止」（那会永远报「当前没有正在运行的 bash 命令」），
 * 直接抛出缺什么，由 wire 层把错误回给前端。
 */
export function createCoreBackground(options: CoreBackgroundSinks): BackgroundPort & {
	dispose(): void;
} {
	const { clientId, tasks } = options;
	const notice = (level: "info" | "warning" | "error", text: string, textEn?: string): void => {
		options.emit({ type: "notice", level, text, ...(textEn ? { textEn } : {}) });
	};
	// 工具面的注册表视图：与宿主服务共用同一份单例注册表，按 clientId 收窄。
	const jobs = tasks.registryFor(clientId, options.getClientId);
	/**
	 * 工具面（list / status / send_input / kill）**唯一实现**在 `server/bg-tasks/tool-face.ts`：
	 * universal 桥以前把这一套手写了一遍（`Boolean(promise)` 恒真、用面板行冒充任务列表）。
	 */
	const toolFace = backgroundToolFace(jobs);
	const panel = createBackgroundPanel({
		clientId,
		tasks,
		emit: (msg) => options.emit(msg),
		flushSnapshot: () => options.flushSnapshot(),
		isDisposed: () => options.isDisposed(),
		cleanupMinutes: () => options.cleanupMinutes(),
		workspaceCwd: () => options.getCwd(),
		...(options.pluginTasks ? { pluginTasks: () => options.pluginTasks?.() ?? [] } : {}),
	});

	return {
		refreshBgTasks: () => panel.push(),

		listBgServers: () => panel.listAndPush(),

		async killBackgroundServer(port: number | undefined, taskId?: string): Promise<boolean> {
			// 三条分支的顺序就是老实现的判定顺序：`job:` 前缀 → 插件常驻任务 → 只有端口。
			if (taskId?.startsWith(JOB_TASK_PREFIX)) {
				const ok = await tasks.killJob(clientId, taskId);
				panel.push();
				options.flushSnapshot();
				const timer = setTimeout(() => {
					if (options.isDisposed()) return;
					panel.push();
					options.flushSnapshot();
				}, KILL_ROW_REPUSH_MS);
				timer.unref?.();
				return ok;
			}
			if (taskId) {
				const ok = options.stopBgTask?.(taskId) ?? false;
				if (!ok) {
					notice(
						"info",
						`后台任务「${taskId}」不存在或已结束`,
						`Background task "${taskId}" does not exist or has ended`,
					);
				}
				panel.push();
				options.flushSnapshot();
				return ok;
			}
			if (typeof port !== "number") return false;
			return panel.killOne(port);
		},

		killAllBackgroundServers: () => panel.killAll(),

		// 脚本名校验、`package.json` 解析、「没有这个脚本 / 起不来」的 notice 全在宿主服务里（单源）。
		startBgScript: (script: string, cwd?: string) => tasks.startScript(clientId, script, cwd),

		restartBgJob: (taskId: string) => tasks.restartJob(clientId, taskId),

		setBackgroundKeep: (port: number, keep: boolean) => panel.setKeep(port, keep),

		cleanBackgroundLeftovers: (minutesOverride?: number) => panel.clean(minutesOverride),

		async startJob(spec) {
			const job = jobs.start(spec);
			const head = await jobs.awaitFirstOutput(job.id);
			return { ...job, head };
		},

		async runJobWithWait({ waitMs, signal, ...spec }) {
			// 语义全在视图层（`ClientJobs.runJobWithWait`）：等完了的命令不该沉淀成后台任务行。
			return await jobs.runJobWithWait(spec, waitMs, signal);
		},

		listJobs: () => toolFace.listJobs(),

		getJobStatus: (id, tailLines, opts) => toolFace.getJobStatus(id, tailLines, opts),

		sendJobInput: (id, input) => toolFace.sendJobInput(id, input),

		killJob: (id) => toolFace.killJob(id),

		dispose(): void {
			// 面板的刷新定时器归本适配器；共享注册表与任务本体归 `disposeBackgroundTaskHost()`（进程退出一次）。
			panel.stop();
		},
	};
}
