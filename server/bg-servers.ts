/**
 * 后台任务面板的**行聚合 + 自动清理节拍**。
 *
 * 这个文件以前还管「端口行」：靠 `lsof`/`netstat` diff 猜「本机新监听的口是不是 AI 起的」。
 * 那套已经整体删除，理由不是没时间维护，而是它**回答不了它声称要回答的问题**：
 *
 *   · 只能回答「本机多了个监听口」，回答不了「是不是 AI 起的」——AI 的任务真值在
 *     `server/bg-tasks/`（有 pid、日志、退出码、origin，可停可看），端口 diff 是猜测；
 *   · 猜测会串台：父链断掉时「进程名属于 dev runtime」或「命令行含 workspaceCwd」就无条件算成 AI 的
 *     （用户自己终端/IDE 里起的 node 服务、别的 agent 起的服务都会被贴成「AI 启动」）；
 *   · 串台的代价是**误杀**：「全部关闭」与自动清理会 `killPidTree` 这些行。误报一行就可能杀掉
 *     用户自己的服务，这比少看见一行糟得多；
 *   · 它唯一真正新增的覆盖是「AI 用前台 bash 起了常驻服务」，而提示词正在禁止这种写法
 *     （长驻服务必须走 `background=true`）；「自己 `&` 掉的服务」它压根抓不到（父链已断）。
 *
 * 现在面板只聚合两类**确定性事实**：`job` 行（注册表登记）与 `plugin` 行（插件自报）。
 * 远程工作区与外部引擎的常驻命令走 `terminal`（PTY，含 remote keep-alive），不进这个面板。
 */
import type { BgServer, ServerMessage } from "./protocol.js";

/** 自动清理节拍：只做「按阈值删已结束的 job 记录」，不再扫端口。 */
const BG_CLEANUP_TICK_MS = 30_000;

export const BG_CLEANUP_FALLBACK_MIN = 30;

/**
 * 「自动清理」阈值的**唯一解析**：入参 > 设置项 `bgAutoCleanupMin` > 兜底 30 分钟。
 *
 * 以前这段式子（带两处「非有限 / 负 / 0 回兜底」）在 core 适配器与通用引擎席位各抄一遍，
 * 改一处忘一处就是「一个引擎会自动清理、另一个不会」。
 */
export function resolveCleanupThresholdMs(
	minutesOverride: number | undefined,
	policyMinutes: number | undefined,
): number {
	const override = Number(minutesOverride);
	const policy = Number(policyMinutes ?? 0);
	const minutes = Number.isFinite(override) && override > 0 ? override : Number.isFinite(policy) ? policy : 0;
	return (minutes > 0 ? minutes : BG_CLEANUP_FALLBACK_MIN) * 60_000;
}

export interface BackgroundRowsOptions {
	emit(msg: ServerMessage): void;
	flushSnapshot(): void;
	isDisposed(): boolean;
	/** 插件常驻任务行（插件自报，原样透传）。 */
	pluginTasks?(): BgServer[];
	/** `bash({background:true})` 一类任务的 job 行（`bg-tasks` 注册表投影）。 */
	jobs?(): BgServer[];
	/** 「全部关闭」时停掉 job 行，返回被停的 job id。 */
	killAllJobs?(): string[];
	/** 「自动清理」的 job 行那一半：删掉结束超阈值的终态记录，返回被删的 job id。 */
	pruneFinishedJobs?(thresholdMs: number): string[];
	cleanupMinutes?(): number;
}

/**
 * 面板行的唯一聚合点：`list()` 是 `bg_servers` 帧的内容，`killAll()` / `cleanup()` 是「全部关闭」与
 * 「自动清理」的唯一实现。**不持有任何进程状态**（进程真值在 `bg-tasks` 注册表里）。
 */
export class BackgroundRows {
	private cleanupTimer: ReturnType<typeof setInterval> | null = null;

	constructor(private readonly opts: BackgroundRowsOptions) {}

	start(): void {
		if (this.cleanupTimer) return;
		this.cleanupTimer = setInterval(() => void this.tick(), BG_CLEANUP_TICK_MS);
		this.cleanupTimer.unref?.();
	}

	stop(): void {
		if (!this.cleanupTimer) return;
		clearInterval(this.cleanupTimer);
		this.cleanupTimer = null;
	}

	private async tick(): Promise<void> {
		if (this.opts.isDisposed()) return;
		const minutes = Number(this.opts.cleanupMinutes?.() ?? 0);
		if (!Number.isFinite(minutes) || minutes <= 0) return;
		await this.cleanup(minutes * 60_000, { manual: false });
	}

	/** 面板的一帧：插件行 + job 行（各自的真值来源在上面各自的注释里）。 */
	list(): BgServer[] {
		const out: BgServer[] = [];
		for (const t of this.opts.pluginTasks?.() ?? []) out.push({ kind: "plugin", ...t });
		for (const j of this.opts.jobs?.() ?? []) out.push({ kind: "job", ...j });
		return out;
	}

	push(): void {
		this.opts.emit({ type: "bg_servers", servers: this.list() });
	}

	/** 「全部关闭」：只停 job 行；插件常驻任务由插件自己的 stop 回调负责。 */
	async killAll(): Promise<string[]> {
		const killedJobs = this.opts.killAllJobs?.() ?? [];
		const killed: string[] = killedJobs.map((id) => `job:${id}`);
		// 一个都没停成 / 本来就没有运行中的行也要推一帧：面板点完得拿到权威列表，
		// 静默返回（老行为）会让「全部关闭」看起来毫无反应。
		this.push();
		this.opts.flushSnapshot();
		return killed;
	}

	/**
	 * 面板「自动清理 / 立即清理」的**唯一实现**：删掉**已结束且结束超阈值**的 job 记录
	 * （连 metadata 带输出），运行中的永远不动。
	 *
	 * 曾经的坑：这里只扫端口行，面板上攒到 `maxRetained`（默认 200）的已完成任务永远不参与清理，
	 * 于是「闲置 30 分钟」这个设置看起来毫无作用。现在只有 job 行一种可清理对象，语义反而清楚了。
	 *
	 * 返回被删的 job 标识（`job:<id>`，与 `killAll()` 同形）。
	 */
	async cleanup(thresholdMs: number, opts: { manual: boolean }): Promise<string[]> {
		const pruned = this.opts.pruneFinishedJobs?.(thresholdMs) ?? [];
		const minutes = Math.round(thresholdMs / 60_000);
		if (pruned.length > 0) {
			// 过期删除不推帧的话，面板不会掉行（这正是原来「看起来无效」的一半）。
			this.push();
			this.opts.emit({
				type: "notice",
				level: "info",
				text: `已清理 ${pruned.length} 条已完成后台任务（闲置超 ${minutes} 分钟）`,
				textEn: `Cleaned ${pruned.length} finished background task(s) (idle over ${minutes} min)`,
			});
		} else if (opts.manual) {
			this.opts.emit({
				type: "notice",
				level: "info",
				text: `没有需要清理的后台任务（阈值 ${minutes} 分钟；运行中的任务不算）`,
				textEn: `No background task to clean (threshold ${minutes} min; running jobs excluded)`,
			});
		}
		// 自动清理每 30s 跑一次：没变化就不刷屏；手动点了一定要刷（用户在看结果）。
		if (pruned.length > 0 || opts.manual) this.opts.flushSnapshot();
		return pruned.map((id) => `job:${id}`);
	}
}
