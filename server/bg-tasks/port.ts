/**
 * **一个 dataDir 一份注册表，按客户端切视图**：旧实现是「一个客户端一个 `JobRegistry`」，
 * 两份实例各自持有子进程句柄，谁也看不见谁的任务；新实现只有一份真值，客户端只是过滤条件。
 *
 * 为什么必须这样（不是审美）：`BgTaskRegistry` 构造时会对目录做重启对账。假设每个客户端一份实例，
 * 客户端 B 启动时就会把客户端 A 正在跑的任务对成 `failed`，清理时还会删掉别人的文件。
 * 所以真值只能一份 —— 隔离靠 `clientId` 字段，不靠实例边界。
 *
 * `ClientJobs` 就是那层过滤视图：写入口自动带 `clientId`，读/停只看得见自己的任务。
 *
 * **快照只有一个形状**（`BgTaskSnapshot`）：以前这里还有一层 `JobSnapshotCompat`（`state` 二态 +
 * `label`/`since`/`logPath`），它把「failed 还是 killed」压成 `exited`，下游只能靠
 * `error.startsWith("timeout after")` 反解原因 —— 措辞一改就静默失效。现在视图直接把注册表快照交出去，
 * 与面板/Tool 面之间只有 `bgJobRow` 一处投影。需要旧字段名的边界（内核 `BackgroundJobInfo`）走
 * `toJobInfo()` 一次翻译，不再有「兼容面」这种东西。
 */
import { JOB_TASK_PREFIX, type BgTaskSnapshot } from "./types.js";

/** 后台任务注册表的**调用面**：宿主各处只认这一份声明。 */
export interface BackgroundJobsPort {
	start(spec: JobRegistrySpec): BgTaskSnapshot;
	list(): BgTaskSnapshot[];
	/** 运行中 + 保留的终态（面板用它；`list()` 只回运行中）。 */
	listAll(): BgTaskSnapshot[];
	get(id: string): BgTaskSnapshot | undefined;
	tail(id: string, lines?: number): string;
	/** 增量读；`consumer` 把游标按读取方隔开（同一个任务可被对话 / 面板 / 工具各读各的）。 */
	readNew(id: string, opts?: { advance?: boolean; consumer?: string }): string;
	writeInput?(id: string, input: string): { ok: boolean; error?: string };
	awaitFirstOutput(id: string, ms?: number): Promise<string>;
	awaitCompletionOrTimeout(
		id: string,
		waitMs: number,
		signal?: AbortSignal,
	): Promise<{ completed: boolean; snapshot?: BgTaskSnapshot; tail: string }>;
	/**
	 * **先前台等 `waitMs`，超时才算后台任务**：等待窗口内跑完的命令结果随本次调用返回，
	 * 不留记录、不进面板、不发通知；只有真的还在跑才 `promote` 成正式任务（进面板 + 终态通知）。
	 * `waitMs` 缺省/非正 = 不等待（等价于直接起后台任务）。
	 */
	runJobWithWait(
		spec: JobRegistrySpec,
		waitMs: number,
		signal?: AbortSignal,
	): Promise<{ completed: boolean; job: BgTaskSnapshot; output: string; aborted?: boolean }>;
	kill(id: string): boolean;
	/** 删掉一条终态记录（运行中的不删，返回 false）；面板上的「清除」走这里。 */
	forget(id: string): boolean;
	/**
	 * 批量过期：删掉**终态**且结束早于 `now - olderThanMs` 的记录（运行中的不动），返回被删的 job id。
	 * 面板「自动清理」的 job 行那一半走这里；视图层按 `clientId` 收窄，可选是为了不打断既有 fake。
	 */
	pruneTerminalOlderThan?(olderThanMs: number, opts?: { now?: number }): string[];
	killAndWait(id: string, timeoutMs?: number): Promise<{ ok: boolean; exited: boolean; timedOut: boolean }>;
	killAll(): string[];
	dispose(): void | Promise<void>;
}

/**
 * **起任务的入参**（不是快照）：宿主侧 API 就长这样——`label` / `notificationTimeoutSec` 是
 * 面板与内核契约既有的叫法，`ClientJobs` 在写入口一次翻成 `BgTaskSpec`（`name` / `progressNotifySec`）。
 * 别再为它造第二个「兼容快照」：形状归一在快照层，不在参数层。
 */
export interface JobRegistrySpec {
	command: string;
	cwd: string;
	label?: string;
	timeoutSec?: number;
	idleTimeoutSec?: number;
	notificationTimeoutSec?: number;
	origin?: string;
	/** 前台等待任务（`runJobWithWait` 内部置 true）：不进面板、不报通知，终态即删。 */
	foreground?: boolean;
}

export { JOB_TASK_PREFIX };
