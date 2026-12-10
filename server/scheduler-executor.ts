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
	wakeConversation?: (
		id: string,
		text: string,
		opts?: { sessionFile?: string; cwd?: string; taskId?: string },
	) => Promise<SchedulerWakeReceipt | undefined>;
	chatFromScheduler?: (task: {
		id: string;
		name?: string;
		cwd: string;
		prompt: string;
		model?: string;
		thinkingLevel?: string;
		botId?: string;
	}) => Promise<{ ok: boolean; conversationId?: string; sessionFile?: string; error?: string }>;
}

/** 活跃引擎清单里的一项（引擎 id 只用来判断「回退 pi 是否安全」）。 */
export interface SchedulerEngineHolder {
	engine: string;
	service: unknown;
}

export interface SchedulerExecutorDeps {
	dataDir: string;
	/** 画布执行只认这一份编排器（`canvas` 目标的任务不走对话投递）。 */
	canvas: Pick<CanvasOrchestrator, "runAll">;
	/** 延迟读：`SchedulerStore` 在模块末尾才构造（统一由 backgroundExecutors boot）。 */
	store: () => SchedulerStore;
	/** 当前活跃引擎（宿主 `engineHolders()` 的同一份清单，不另建引擎表）。 */
	engines: () => SchedulerEngineHolder[];
	/** 保证 pi 引擎实例存在（按转录恢复的能力只它有）。 */
	ensurePi: () => SchedulerWakeEngine;
	notice: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	publish: (notification: NotificationPushInput) => void;
}

export function createSchedulerExecutor(deps: SchedulerExecutorDeps): SchedulerExecutor {
	return async (task) => {
		if (task.target === "canvas") {
			return executeScheduledCanvas(deps.dataDir, deps.canvas, task);
		}
		const pi = deps.ensurePi();
		if (typeof pi.chatFromScheduler !== "function" && typeof pi.wakeConversation !== "function") {
			return { ok: false, error: "当前引擎不支持定时任务（仅标准 pi 引擎）" };
		}
		const conversationId = String(task.conversationId ?? "");
		const holders = deps.engines();
		const holder = holders.find(
			(entry) =>
				Boolean(conversationId.trim()) &&
				typeof (entry.service as SchedulerWakeEngine).getConversation === "function" &&
				Boolean((entry.service as SchedulerWakeEngine).getConversation?.(conversationId)),
		);
		const holderSvc = (holder?.service ?? null) as SchedulerWakeEngine | null;
		const result = await deliverScheduledRun(task, {
			// R7：执行侧真实 cwd（会话可能被切到别的工作区/工作树）
			runCwd: (t) => {
				const id = String(t.conversationId ?? "").trim();
				if (!id) return undefined;
				const cwd = holderSvc?.getConversation?.(id)?.cwd ?? pi.getConversation?.(id)?.cwd;
				return String(cwd ?? "").trim() || undefined;
			},
			wake: async (o) => {
				const opts = {
					...(o.sessionFile ? { sessionFile: o.sessionFile } : {}),
					cwd: o.cwd,
					taskId: o.taskId,
				};
				if (holderSvc?.wakeConversation) {
					const receipt = await holderSvc.wakeConversation(o.conversationId, o.text, opts);
					if (receipt) return receipt;
				}
				// 通用引擎的对话关掉后没有转录可恢复：别让 pi 去认领一条不属于它的对话，直接说实话。
				if (!holder && !String(o.sessionFile ?? "").trim()) {
					return { ok: false, error: "原对话已关闭，且没有可恢复的转录地址" };
				}
				if ((!holder || holder.engine === "pi") && pi.wakeConversation) {
					const receipt = await pi.wakeConversation(o.conversationId, o.text, opts);
					if (receipt) return receipt;
				}
				return { ok: false, error: "原对话已不在运行中（通用引擎不能按转录恢复）" };
			},
			headless: (t) =>
				pi.chatFromScheduler
					? pi.chatFromScheduler({
							id: t.id,
							name: t.name,
							cwd: t.cwd,
							prompt: t.prompt,
							model: t.model,
							thinkingLevel: t.thinkingLevel,
							...(t.botId ? { botId: t.botId } : {}),
						})
					: Promise.resolve({ ok: false, error: "当前引擎不支持后台执行定时任务" }),
			notice: (level, text, textEn) => deps.notice(level, text, textEn),
		});
		// 老任务只存了运行时 id：补录持久地址必须是「成功投递」的显式产物（issue #959）。
		// 不能用任意结果里的 sessionFile 反推：唤醒失败转无头执行时它也带着一个 sessionFile，
		// 那会把绑定永久改到无头会话上。
		const backfill = result.backfill;
		if (!String(task.sessionFile ?? "").trim() && backfill?.sessionFile) {
			try {
				await deps.store().rebind(task.id, {
					sessionFile: backfill.sessionFile,
					conversationId: backfill.conversationId ?? "",
				});
			} catch {}
		}
		publishResult(deps, task, result);
		return result;
	};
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
		deps.publish({
			title: result.ok ? `定时任务已完成：${taskLabel}` : `定时任务执行失败：${taskLabel}`,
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
