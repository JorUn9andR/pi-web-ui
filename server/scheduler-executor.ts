/**
 * 定时任务的执行器（组合根）：**唯一**一处把「调度器 → 投递策略 → 引擎/画布 → 回执与通知」接起来。
 *
 * 为什么单开一个文件：这段接线原来长在 `server/index.ts` 的引导代码里（130+ 行闭包），
 * 于是「先问哪个引擎、投不进去怎么办、绑定要不要改」这些**路由不变量**没有任何单测能覆盖。
 * 现在边界是：
 *
 * - `scheduler-tasks.ts`：任务/槽位/持久化（不认识引擎）；
 * - `scheduler-delivery.ts`：投递策略（只认持久地址，失败不改绑）；
 * - 本文件：只做接线——谁能唤醒这条对话、投不进去怎么退、结果怎么写进通知中心。
 *
 * 路由不变量（防串台）：
 * 1. 先问**当前持有这条对话的引擎**（通用引擎也能唤醒自己开着的那条，#1112）；
 * 2. 没人持有才回退到 pi——只有它能按转录恢复一条已关闭的对话；
 * 3. 每个引擎都必须自己按持久身份确认「这条是我的」（pi 认 sessions 根下的转录，
 *    通用引擎认 `sessionFile === conv.id`），宿主不替它们猜。
 */
import { executeScheduledCanvas } from "./canvas/canvas-scheduled-task.js";
import type { CanvasOrchestrator } from "./canvas/canvas-orchestrator.js";
import type { NotificationPushInput } from "./notifications.js";
import { deliverScheduledRun, type SchedulerWakeReceipt } from "./scheduler-delivery.js";
import type { SchedulerExecutor, SchedulerStore, SchedulerTask } from "./scheduler-tasks.js";

/** 定时任务需要的引擎能力（可选）：有持有者就投，没持有者就后台跑。 */
export interface SchedulerWakeEngine {
	/** 目标对话的当前 cwd（材料跨 cwd 时先暂存到执行侧；缺失则退回 task.cwd）。 */
	getConversation?: (id: string) => { cwd?: string } | undefined;
	/**
	 * 同一个 cwd 查询，但按**持久身份**（转录文件）寻址。
	 *
	 * 运行时对话 id（`c-1` / `c-2`）只在单个 runtime 内唯一，多客户端同时开着时按 id 查会命中
	 * 另一条对话：材料就会被搬进别人项目的目录，而真正的投递（按转录寻址）落在原对话。
	 * 有转录就只走这一条；没实现它的引擎回退到按 id 查（老行为）。
	 */
	getConversationBySessionFile?: (sessionFile: string) => { cwd?: string; conversationId?: string } | undefined;
	wakeConversation?: (
		id: string,
		text: string,
		opts?: { sessionFile?: string; cwd?: string; taskId?: string },
	) => Promise<SchedulerWakeReceipt | undefined>;
	/** 无头跑一轮。`signal` = 预算到点 / 停机：引擎能中断就中断，中断不了就自己跑完（槽位跟着它走）。 */
	chatFromScheduler?: (
		task: {
			id: string;
			name?: string;
			cwd: string;
			prompt: string;
			model?: string;
			thinkingLevel?: string;
			botId?: string;
			/**
			 * 每次运行新建一条对话（`newConversationPerRun`）。
			 * 没有「复用同一条」概念的引擎（通用引擎：它的无头执行本来就是新对话）可以忽略它。
			 */
			newConversation?: boolean;
		},
		opts?: { signal?: AbortSignal },
	) => Promise<{ ok: boolean; conversationId?: string; sessionFile?: string; error?: string }>;
}

/** 活跃引擎清单里的一项（引擎 id 只用来判断「回退 pi 是否安全」）。 */
export interface SchedulerEngineHolder {
	engine: string;
	service: unknown;
}

export interface SchedulerExecutorDeps {
	dataDir: string;
	/** 画布执行只认这一份编排器（`canvas` 目标的任务不走对话投递）；`stopAll` 给中止用。 */
	canvas: Pick<CanvasOrchestrator, "runAll" | "stopAll">;
	/** 延迟读：`SchedulerStore` 在模块末尾才构造（统一由 backgroundExecutors boot）。 */
	store: () => SchedulerStore;
	/** 当前活跃引擎（宿主 `engineHolders()` 的同一份清单，不另建引擎表）。 */
	engines: () => SchedulerEngineHolder[];
	/** 按引擎 id 取活跃引擎实例（缺省会拉起；未知引擎抛错由调用方兜住）。 */
	ensureEngine: (engine: string) => SchedulerWakeEngine;
	notice: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	publish: (notification: NotificationPushInput) => void;
}

export function createSchedulerExecutor(deps: SchedulerExecutorDeps): SchedulerExecutor {
	return async (task, ctx) => {
		const signal = ctx?.signal;
		if (signal?.aborted) {
			return { ok: false, error: "任务已中止" };
		}
		if (task.target === "canvas") {
			// 画布：中止 = `stopAll`（它自己的 30 分钟 deadline 与人工「停止」是同一支），所以 abort 真能停。
			const res = await executeScheduledCanvas(deps.dataDir, deps.canvas, task, { signal });
			if (!signal?.aborted) publishResult(deps, task, res);
			return res;
		}
		const engineId = String(task.engine ?? "").trim() || "pi";
		const target = deps.ensureEngine(engineId);
		if (typeof target.chatFromScheduler !== "function" && typeof target.wakeConversation !== "function") {
			return { ok: false, error: `所选引擎「${engineId}」不支持定时任务` };
		}
		const conversationId = String(task.conversationId ?? "");
		const sessionFile = String(task.sessionFile ?? "").trim();
		const holders = deps.engines();
		// 寻址只认持久身份：**有转录就先按转录找持有者**（与 `wakeConversation` 同一口径），
		// 找不到再按运行时 id 回退（老任务 / 没实现转录寻址的引擎）。
		// 顺序不能反：运行时 id（`c-1` / `c-2`）在每个客户端都从头数，先按 id 找会命中**另一个客户端的另一条对话**
		// （cwd / 引擎都可能错），而它本该只用来给「没转录的老任务」兜底。
		const holder =
			(sessionFile
				? holders.find((entry) =>
						Boolean((entry.service as SchedulerWakeEngine).getConversationBySessionFile?.(sessionFile)),
					)
				: undefined) ??
			holders.find(
				(entry) =>
					Boolean(conversationId.trim()) &&
					typeof (entry.service as SchedulerWakeEngine).getConversation === "function" &&
					Boolean((entry.service as SchedulerWakeEngine).getConversation?.(conversationId)),
			);
		const holderSvc = (holder?.service ?? null) as SchedulerWakeEngine | null;
		const result = await deliverScheduledRun(
			task,
			{
				// R7：执行侧真实 cwd（会话可能被切到别的工作区/工作树）
				runCwd: (t) => {
					const file = String(t.sessionFile ?? "").trim();
					if (file) {
						// 有转录就按转录（与投递同一份寻址口径），不拿可能歧义的运行时 id 去猜。
						const byFile =
							holderSvc?.getConversationBySessionFile?.(file) ?? target.getConversationBySessionFile?.(file);
						const cwd = String(byFile?.cwd ?? "").trim();
						if (cwd) return cwd;
					}
					const id = String(t.conversationId ?? "").trim();
					if (!id) return undefined;
					const cwd = holderSvc?.getConversation?.(id)?.cwd ?? target.getConversation?.(id)?.cwd;
					return String(cwd ?? "").trim() || undefined;
				},
				wake: async (o) => {
					const opts = {
						...(o.sessionFile ? { sessionFile: o.sessionFile } : {}),
						cwd: o.cwd,
						taskId: o.taskId,
					};
					let triedHolder = false;
					if (holderSvc?.wakeConversation) {
						triedHolder = true;
						const receipt = await holderSvc.wakeConversation(o.conversationId, o.text, opts);
						if (receipt) return receipt;
					}
					// 通用引擎的对话关掉后没有转录可恢复：别让 pi 去认领一条不属于它的对话，直接说实话。
					if (!holder && !String(o.sessionFile ?? "").trim()) {
						return { ok: false, error: "原对话已关闭，且没有可恢复的转录地址" };
					}
					// 回退到**所选引擎**：pi 能按转录恢复（并会自验转录所有权），通用引擎只认自己开着的对话。
					if ((!holder || (holder.engine === engineId && !triedHolder)) && target.wakeConversation) {
						const receipt = await target.wakeConversation(o.conversationId, o.text, opts);
						if (receipt) return receipt;
					}
					return { ok: false, error: `原对话已不在运行中（${engineId} 无法按转录恢复）` };
				},
				headless: (t) =>
					target.chatFromScheduler
						? target.chatFromScheduler(
								{
									id: t.id,
									name: t.name,
									cwd: t.cwd,
									prompt: t.prompt,
									model: t.model,
									thinkingLevel: t.thinkingLevel,
									...(t.botId ? { botId: t.botId } : {}),
									...(t.newConversationPerRun ? { newConversation: true } : {}),
								},
								{ signal },
							)
						: Promise.resolve({ ok: false, error: `所选引擎「${engineId}」不支持运行定时任务` }),
				notice: (level, text, textEn) => deps.notice(level, text, textEn),
			},
			{ signal },
		);
		if (signal?.aborted) {
			// 中止后不再回写地址；但错误要说真话：投递等待自己报的「结果未知」比笼统的「任务已中止」更有用。
			return { ok: false, error: result.error || "任务已中止" };
		}
		const nextAddress = addressToPersist(task, result);
		if (nextAddress) {
			try {
				await deps.store().rebind(task.id, {
					...(nextAddress.sessionFile !== undefined ? { sessionFile: nextAddress.sessionFile } : {}),
					...(nextAddress.conversationId !== undefined ? { conversationId: nextAddress.conversationId } : {}),
				});
			} catch {}
		}
		publishResult(deps, task, result);
		return result;
	};
}

/**
 * 地址回写：下一次该投哪条对话。
 *
 * - **任务自有对话**（面板建的任务，第一次运行时新建）：这次跑在哪条就记哪条 —— 下次「有就用」；
 * - **用户对话**（`ownConversation=false`）：只接受「成功投回原对话」的显式回执（#959）。
 *   转无头产生的地址**绝不**写回绑定：那会把报告永久挪到别处。
 */
function addressToPersist(
	task: SchedulerTask,
	result: Awaited<ReturnType<SchedulerExecutor>>,
): { conversationId?: string; sessionFile?: string } | null {
	if (!result.ok) return null;
	// 每次新建对话的任务不记地址：每次运行各自一条，地址由运行历史承载（任务级「查看对话」也不显示）。
	if (task.newConversationPerRun) return null;
	if (!task.ownConversation) return result.backfill ?? null;
	const next = {
		...(result.conversationId ? { conversationId: result.conversationId } : {}),
		...(result.sessionFile ? { sessionFile: result.sessionFile } : {}),
	};
	if (!next.conversationId && !next.sessionFile) return null;
	const unchanged =
		(next.conversationId ?? "") === (task.conversationId ?? "") &&
		(next.sessionFile ?? "") === (task.sessionFile ?? "");
	return unchanged ? null : next;
}

/** 一次执行的通知回执（失败也不许抛：通知中心坏了不能影响调度记账）。 */
function publishResult(
	deps: SchedulerExecutorDeps,
	task: SchedulerTask,
	result: Awaited<ReturnType<SchedulerExecutor>>,
): void {
	try {
		const taskLabel = String(task.name ?? "").trim() || task.id;
		const targetConvId = result.conversationId || task.conversationId || undefined;
		const targetSessionFile = result.sessionFile || task.sessionFile || undefined;
		// 「已投递」与「已完成」不能共用一句话：wake 路径只等受理，报告还在那条对话里跑。
		const title = result.ok
			? result.accepted
				? `定时任务已投递：${taskLabel}`
				: `定时任务已完成：${taskLabel}`
			: `定时任务执行失败：${taskLabel}`;
		deps.publish({
			title,
			body: result.error ? result.error : task.prompt.slice(0, 160),
			level: result.ok ? "success" : "error",
			sourceKind: task.botId ? "bot" : "scheduler",
			sourceId: task.botId || task.id,
			sourceName: task.botId ? `Bot · ${task.botId}` : "定时任务",
			target:
				targetConvId || targetSessionFile
					? {
							kind: "conversation",
							taskId: task.id,
							...(targetConvId ? { conversationId: targetConvId } : {}),
							...(targetSessionFile ? { sessionFile: targetSessionFile } : {}),
							...(task.cwd ? { cwd: task.cwd } : {}),
						}
					: task.botId
						? { kind: "bot", botId: task.botId }
						: { kind: "view", view: "scheduler" },
		});
	} catch {}
}
