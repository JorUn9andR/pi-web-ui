/**
 * 后台任务模块（`server/bg-tasks/`）的对外入口。
 *
 * 为什么有这个模块：keel 原来的 `server/job-runner.ts` 只保留「运行中」的任务（终态直接删记录）、
 * 没有持久化、没有「完成即通知」的挂点，而且是「一个客户端一份注册表」。这里把
 * `pi-background-tasks` v2.6.10（ISC，© 2026 Ismail）的 shell 任务机件按 keel 契约重写进来，
 * 作为后台任务的**唯一真值源**：
 *
 * ```
 * types.ts    状态词表 / 启动规格 / 快照 / job: 前缀（与 web 的 bg-task-* 同一套词）
 * shell.ts    启动目标解析（Windows 优先 Git Bash）
 * durable.ts  <dataDir>/bg-tasks 落盘：metadata 走 versioned-doc，输出按字节窗口读
 * registry.ts BgTaskRegistry：起停 / 超时 / 看门狗 / 终态保留 / 重启对账
 * host.ts     宿主单例 + <dataDir>/bg-tasks 目录单源
 * port.ts     调用面（`BackgroundJobsPort`）+ 起任务入参 `JobRegistrySpec` + JOB_TASK_PREFIX 转出
 * client.ts   ClientJobs：共享注册表上的按客户端视图 + 内核边界翻译 `toJobInfo`
 * tool-face.ts bg_task 工具面：前缀剥离 + list/status/input/kill 的唯一翻译（两个引擎共用）
 * ```
 *
 * 装配口径：**一个 dataDir 一份 `BgTaskRegistry`**。客户端隔离靠 `clientId` 过滤，
 * 不靠实例边界 —— 两份实例会对同一目录互相「重启对账」，把对方运行中的任务判成 failed。
 */
export {
	isTerminalStatus,
	JOB_TASK_PREFIX,
	normalizeStatus,
	type BgTaskRegistryOptions,
	type BgTaskSnapshot,
	type BgTaskSpec,
	type BgTaskStatus,
} from "./types.js";
export { BgTaskRegistry } from "./registry.js";
export { bootCommand, pickJobShell } from "./shell.js";
export { listTaskMetadata, outputSize, readFromOffset, readTailText, taskPaths } from "./durable.js";
export {
	backgroundTaskHost,
	bgTasksDir,
	currentBackgroundTaskHost,
	disposeBackgroundTaskHost,
	resetBackgroundTaskHostForTests,
} from "./host.js";
export { ClientJobs, toJobInfo, toJobSpec } from "./client.js";
export { backgroundToolFace, cleanJobId } from "./tool-face.js";
export type { BackgroundToolFace, JobKillResult, JobStatusResult } from "./tool-face.js";
export type { BackgroundJobsPort, JobRegistrySpec } from "./port.js";
