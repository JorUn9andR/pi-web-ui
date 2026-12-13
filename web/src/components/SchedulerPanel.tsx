import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
	FiActivity,
	FiCheck,
	FiClock,
	FiEdit3,
	FiFileText,
	FiLayers,
	FiMessageSquare,
	FiPlay,
	FiPlus,
	FiSliders,
	FiTrash2,
	FiX,
} from "react-icons/fi";
import type {
	CanvasGraphSummary,
	CanvasNode,
	SchedulerRunInfo,
	SchedulerTaskInput,
	SchedulerTaskView,
	UiVisionBridgeModel,
} from "../types";
import { searchCanvasMentions } from "../canvas-mentions";
import { useT } from "../i18n";
import { appSend, useAppField, useEngineStatuses } from "../app-globals";
import { requestJson } from "../api-client";
import { THINKING_VALUES } from "../thinking-levels";
import { useEscapeKey } from "../shortcut-stack";
import { UniversalPathPicker } from "./UniversalPathPicker";
import { useOverlayZIndex } from "../overlay-stack";
import { HintTip } from "./HintTip";

interface SchedulerPanelProps {
	tasks: SchedulerTaskView[];
	cwd: string;
	models: UiVisionBridgeModel[];
	/**
	 * 设置面板所在页面「此刻打开的对话」：只用于「绑定到当前对话」这个显式改绑入口。
	 * 缺省（只读视图 / 拿不到转录）就不给这个入口——没地址的改绑只会制造新的串台。
	 */
	activeConversation?: { conversationId: string; sessionFile: string };
}

const CRON_PRESETS: { value: string; key: string }[] = [
	{ value: "0 9 * * *", key: "schedulerPresetDaily" },
	{ value: "0 * * * *", key: "schedulerPresetHourly" },
	{ value: "*/30 * * * *", key: "schedulerPresetHalfHour" },
	{ value: "0 9 * * 1-5", key: "schedulerPresetWorkday" },
	{ value: "0 9 * * 1", key: "schedulerPresetMonday" },
];

/** cron 时区候选（IANA）：留空 = 跟随服务器本地时区。任务已有但不在表里的时区会单独补一项。 */
const TIMEZONE_CHOICES = [
	"UTC",
	"Asia/Shanghai",
	"Asia/Hong_Kong",
	"Asia/Taipei",
	"Asia/Tokyo",
	"Asia/Seoul",
	"Asia/Singapore",
	"Europe/London",
	"Europe/Paris",
	"Europe/Berlin",
	"America/New_York",
	"America/Chicago",
	"America/Denver",
	"America/Los_Angeles",
	"Australia/Sydney",
];

const PROMPT_TEMPLATES = [
	{
		key: "health",
		labelKey: "schedulerTplHealthLabel",
		promptKey: "schedulerTplHealthPrompt",
	},
	{
		key: "test",
		labelKey: "schedulerTplTestLabel",
		promptKey: "schedulerTplTestPrompt",
	},
	{
		key: "git",
		labelKey: "schedulerTplGitLabel",
		promptKey: "schedulerTplGitPrompt",
	},
	{
		key: "clean",
		labelKey: "schedulerTplCleanLabel",
		promptKey: "schedulerTplCleanPrompt",
	},
] as const;

function explainSchedule(draft: Draft, tr: ReturnType<typeof useT>): { summary: string; nextPreview: string } {
	if (draft.kind === "interval") {
		const min = Math.max(1, Math.floor(Number(draft.intervalMinutes) || 0));
		return {
			summary: tr("schedulerSummaryInterval", { label: tr("schedulerKindInterval"), min }),
			nextPreview: tr("schedulerNextInMinutes", { min }),
		};
	}
	const spec = draft.cron.trim();
	const hit = CRON_PRESETS.find((p) => p.value === spec);
	if (hit) {
		const label = tr(hit.key as Parameters<typeof tr>[0]);
		if (spec === "0 9 * * 1-5") {
			return { summary: tr("schedulerSummaryWorkday", { label }), nextPreview: tr("schedulerNextWorkday") };
		}
		if (spec === "0 9 * * 1") {
			return { summary: tr("schedulerSummaryMonday", { label }), nextPreview: tr("schedulerNextMonday") };
		}
		if (spec === "0 9 * * *") {
			return { summary: tr("schedulerSummaryDaily", { label }), nextPreview: tr("schedulerNextTomorrow") };
		}
		if (spec === "0 * * * *") {
			return { summary: tr("schedulerSummaryHourly", { label }), nextPreview: tr("schedulerNextHour") };
		}
		if (spec === "*/30 * * * *") {
			return { summary: tr("schedulerSummaryHalfHour", { label }), nextPreview: tr("schedulerNextHalfHour") };
		}
		return { summary: label, nextPreview: tr("schedulerNextCycle") };
	}
	if (!spec) {
		return { summary: tr("schedulerCronMissing"), nextPreview: "—" };
	}
	return {
		summary: tr("schedulerCronRuleSummary", { spec }),
		nextPreview: tr("schedulerNextCron"),
	};
}

export interface Draft {
	target: "conversation" | "canvas";
	graphId: string;
	id: string;
	name: string;
	description: string;
	cwd: string;
	kind: "cron" | "interval";
	cron: string;
	preset: string;
	intervalMinutes: string;
	prompt: string;
	model: string;
	thinkingLevel: string;
	botId: string;
	catchUp: boolean;
	/** 每次运行都新建一条对话（默认关闭 = 有就复用、没有就新建）。 */
	newConversationPerRun: boolean;
	/** 只触发一次（触发成功后自删；「立即运行」是彩排，不消费）。 */
	oneShot: boolean;
	/** cron 时区（IANA）；空串 = 跟随服务器本地时区。 */
	timezone: string;
	/** 材料指针：工作区相对路径（相对 cwd），每次执行时由服务端归一 + 清单化。 */
	materials: string[];
	/** 用哪个引擎跑（缺省 pi）。 */
	engine: string;
}

export function blankDraft(cwd: string): Draft {
	return {
		target: "conversation",
		graphId: "",
		id: "",
		name: "",
		description: "",
		cwd,
		kind: "cron",
		cron: "0 9 * * *",
		preset: "0 9 * * *",
		intervalMinutes: "60",
		prompt: "",
		model: "",
		thinkingLevel: "",
		botId: "",
		catchUp: false,
		newConversationPerRun: false,
		oneShot: false,
		timezone: "",
		materials: [],
		engine: "pi",
	};
}

export function draftFromTask(t: SchedulerTaskView): Draft {
	const presetHit = t.kind === "cron" && CRON_PRESETS.some((p) => p.value === t.spec);
	return {
		target: t.target ?? (t.graphId ? "canvas" : "conversation"),
		graphId: t.graphId ?? "",
		id: t.id,
		name: t.name,
		description: t.description,
		cwd: t.cwd,
		kind: t.kind,
		cron: t.kind === "cron" ? t.spec : "0 9 * * *",
		preset: presetHit ? t.spec : "custom",
		intervalMinutes: t.kind === "interval" ? String(Math.max(1, Math.round(Number(t.spec) / 60000))) : "60",
		prompt: t.prompt,
		model: t.model,
		thinkingLevel: t.thinkingLevel,
		botId: t.botId ?? "",
		catchUp: t.catchUp === "once",
		newConversationPerRun: t.newConversationPerRun === true,
		oneShot: t.oneShot === true,
		timezone: t.timezone ?? "",
		materials: [...(t.materials ?? [])],
		engine: t.engine || "pi",
	};
}

export function canSaveDraft(draft: Draft, graphs: CanvasGraphSummary[], loading: boolean): boolean {
	return Boolean(
		draft.name.trim() &&
		draft.cwd.trim() &&
		(draft.target === "canvas" ? !loading && graphs.some((graph) => graph.id === draft.graphId) : draft.prompt.trim()),
	);
}

export function taskInputFromDraft(draft: Draft): SchedulerTaskInput {
	return {
		...(draft.id ? { id: draft.id } : {}),
		target: draft.target,
		...(draft.target === "canvas" ? { graphId: draft.graphId } : {}),
		name: draft.name.trim(),
		description: draft.description.trim(),
		cwd: draft.cwd.trim(),
		kind: draft.kind,
		spec:
			draft.kind === "cron"
				? draft.cron.trim()
				: String(Math.max(1, Math.floor(Number(draft.intervalMinutes) || 0)) * 60000),
		prompt: draft.prompt.trim(),
		// 面板自己管的字段一律**显式**给值（`""` = 清空）：服务端是 patch 语义，「没给 = 不改」，
		// 省略会让「清空 Bot / 模型」变成静默无效。画布任务没有这三个字段（模型归节点）。
		...(draft.target === "conversation"
			? {
					model: draft.model.trim(),
					thinkingLevel: draft.thinkingLevel.trim(),
					botId: draft.botId.trim(),
				}
			: {}),
		newConversationPerRun: draft.newConversationPerRun,
		// 一次性与 cron 时区都是**排期**的一部分（与目标无关），面板一律显式给值：
		// 服务端是 patch 语义，「没给 = 不改」，省略会让「取消单次 / 清空时区」静默失效。
		oneShot: draft.oneShot,
		timezone: draft.timezone.trim(),
		// 空数组 = 清空材料（服务端 patch：省略 = 不改）。
		materials: draft.materials.map((ref) => ref.trim()).filter(Boolean),
		engine: draft.engine.trim() || "pi",
		catchUp: draft.catchUp ? "once" : "skip",
	};
}

function specSummary(t: SchedulerTaskView, tr: ReturnType<typeof useT>): string {
	if (t.kind === "interval") {
		const min = Math.round(Number(t.spec) / 60000);
		if (min < 60) return `${tr("schedulerKindInterval")} · ${min} min`;
		if (min % 60 === 0) return `${tr("schedulerKindInterval")} · ${min / 60} h`;
		return `${tr("schedulerKindInterval")} · ${min} min`;
	}
	const hit = CRON_PRESETS.find((p) => p.value === t.spec);
	if (hit) return tr(hit.key as Parameters<typeof tr>[0]);
	return t.spec;
}

function formatTime(ts: number | null): string {
	if (!ts) return "";
	try {
		return new Date(ts).toLocaleString();
	} catch {
		return String(ts);
	}
}

/**
 * 这次运行能不能打开对应对话：有 convId（活会话 / 可只读共享）或有 sessionFile
 * （服务重启、对话被回收后按历史会话打开）就给出入口。
 */
export function viewableRun(task: SchedulerTaskView): SchedulerRunInfo | null {
	if ((task.target ?? (task.graphId ? "canvas" : "conversation")) !== "conversation") return null;
	return task.history.find((h) => Boolean(h.conversationId || h.sessionFile)) ?? null;
}

export function runOpenMessage(taskId: string, run: SchedulerRunInfo) {
	return {
		type: "open_scheduled_conversation" as const,
		taskId,
		...(run.conversationId ? { conversationId: run.conversationId } : {}),
		...(run.sessionFile ? { sessionFile: run.sessionFile } : {}),
	};
}

/**
 * 「绑定到当前对话」这条消息该不该给、带什么（空 = 不给入口）。
 *
 * 只接对话型、非「每次新建」的任务，且当前对话确实不是它已在用的那一份：
 * 其余情况点了也只会得到一条「没有可改绑的任务」的回执。
 */
export function rebindMessage(
	task: SchedulerTaskView,
	active: { conversationId: string; sessionFile: string } | null | undefined,
) {
	const sessionFile = String(active?.sessionFile ?? "").trim();
	if (!sessionFile) return null;
	if ((task.target ?? (task.graphId ? "canvas" : "conversation")) !== "conversation") return null;
	if (task.newConversationPerRun) return null;
	if (String(task.sessionFile ?? "").trim() === sessionFile) return null;
	const conversationId = String(active?.conversationId ?? "").trim();
	return {
		type: "schedule_rebind" as const,
		id: task.id,
		...(conversationId ? { conversationId } : {}),
		sessionFile,
	};
}

export function SchedulerPanel({ tasks, cwd, models, activeConversation }: SchedulerPanelProps) {
	const t = useT();
	const projects = useAppField("projects") ?? [];
	// 可选执行引擎：pi 恒在（默认），其余按宿主的引擎状态列出来（未安装的也能选，运行时如实报错）。
	const engineStatuses = useEngineStatuses();
	const engineIds = ["pi", ...engineStatuses.map((e) => e.id).filter((id) => id !== "pi")];
	const [draft, setDraft] = useState<Draft | null>(null);
	// 编辑弹窗自己也是叠栈里的一层：面板住在设置弹窗里，弹窗还得再往上开目录选择器，
	// 写死 z-index 只能二选一（要么压住设置、要么被选择器压住）。
	const draftZIndex = useOverlayZIndex(Boolean(draft));
	const [pathPickerOpen, setPathPickerOpen] = useState(false);
	const [isNew, setIsNew] = useState(false);
	const [graphs, setGraphs] = useState<CanvasGraphSummary[]>([]);
	const [graphsLoading, setGraphsLoading] = useState(false);
	const [bots, setBots] = useState<{ id: string; name: string; cwd?: string; enabled: boolean }[]>([]);

	useEffect(() => {
		const controller = new AbortController();
		void requestJson<{ bots?: { id: string; name: string; cwd?: string; enabled: boolean }[] }>(
			"/api/device-center/bot-panel",
			{ signal: controller.signal },
		)
			.then((data) => {
				if (!controller.signal.aborted && Array.isArray(data.bots)) {
					setBots(data.bots.filter((b) => b.enabled));
				}
			})
			.catch(() => {});
		return () => controller.abort();
	}, []);
	const draftTarget = draft?.target;
	useEffect(() => {
		if (draftTarget !== "canvas") return;
		let active = true;
		setGraphs([]);
		setGraphsLoading(true);
		void searchCanvasMentions(() => appSend({ type: "canvas_list" })).then((items) => {
			if (!active) return;
			setGraphs(items);
			setGraphsLoading(false);
		});
		return () => {
			active = false;
		};
	}, [draftTarget, cwd]);
	const [openHistory, setOpenHistory] = useState<Set<string>>(new Set());

	useEscapeKey(() => setDraft(null), Boolean(draft && !pathPickerOpen));

	useEffect(() => {
		appSend({ type: "schedule_list" });
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const toggleHistory = (id: string) =>
		setOpenHistory((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});

	const save = () => {
		if (!draft || !canSaveDraft(draft, graphs, graphsLoading)) return;
		appSend({ type: "schedule_save", task: taskInputFromDraft(draft) });
		setDraft(null);
	};

	return (
		<div className="set-section">
			<div className="set-section-title">
				<FiClock className="set-section-icon" />
				{t("settingsScheduler")}
				<HintTip text={t("schedulerDesc")} />
				<span className="set-count">{tasks.length}</span>
				<button
					type="button"
					className="set-save-btn"
					title={t("schedulerNew")}
					onClick={() => {
						setDraft(blankDraft(cwd));
						setIsNew(true);
					}}
				>
					<FiPlus /> {t("schedulerNew")}
				</button>
			</div>

			{tasks.length === 0 ? (
				<p className="set-hint">{t("schedulerEmpty")}</p>
			) : (
				<ul className="scheduler-list">
					{tasks.map((task) => {
						const rebind = rebindMessage(task, activeConversation);
						return (
							<li key={task.id} className={`scheduler-item ${task.enabled ? "" : "off"}`}>
								<div className="scheduler-line1">
									<span className="scheduler-name" title={task.description || task.name}>
										{task.running ? `${t("schedulerRunning")} ` : ""}
										{task.name}
									</span>
									<span className={`scheduler-badge ${task.enabled ? "on" : ""}`}>
										{task.enabled ? t("schedulerEnabled") : t("schedulerDisabled")}
									</span>
									{task.oneShot && <span className="scheduler-badge">{t("schedulerOneShot")}</span>}
									<button
										type="button"
										className={`set-switch ${task.enabled ? "on" : ""}`}
										title={task.enabled ? t("schedulerDisable") : t("schedulerEnable")}
										onClick={() => appSend({ type: "schedule_toggle", id: task.id, enabled: !task.enabled })}
									>
										<span className="set-switch-knob" />
									</button>
								</div>
								<div className="scheduler-line2">
									{(task.target ?? (task.graphId ? "canvas" : "conversation")) === "canvas" && (
										<span>
											{t("schedulerTargetCanvas")} · {task.graphId}
										</span>
									)}
									{task.botId && <span>Bot: {bots.find((b) => b.id === task.botId)?.name ?? task.botId} ·</span>}
									<span title={task.cwd}>{task.cwd}</span>
									<span>·</span>
									<span title={task.kind === "cron" ? task.spec : `${task.spec} ms`}>{specSummary(task, t)}</span>
								</div>
								{task.materials && task.materials.length > 0 && (
									<div className="scheduler-line2">
										<span title={task.materials.join("\n")}>
											{t("schedulerMaterials")}: {task.materials.join("、")} · {task.materials.length}
										</span>
									</div>
								)}
								<div className="scheduler-line2">
									<span>
										{t("schedulerNextFire")}: {task.nextFire ? formatTime(task.nextFire) : "—"}
									</span>
									<span>·</span>
									<span>
										{t("schedulerLastRun")}:{" "}
										{task.lastRun ? (
											<>
												{formatTime(task.lastRun.at)} ·{" "}
												<span className={task.lastRun.ok ? "scheduler-ok" : "scheduler-fail"}>
													{task.lastRun.ok
														? task.lastRun.accepted
															? t("schedulerRunDelivered")
															: t("schedulerRunOk")
														: t("schedulerRunFail")}
												</span>
												{task.lastRun.manual ? ` · ${t("schedulerManualBadge")}` : ""}
												{task.lastRun.error ? ` · ${task.lastRun.error}` : ""}
											</>
										) : (
											t("schedulerNeverRun")
										)}
									</span>
									{task.history.length > 1 && (
										<button type="button" className="scheduler-link" onClick={() => toggleHistory(task.id)}>
											{t("schedulerHistory")} ({task.history.length})
										</button>
									)}
									{task.sessionFile && !task.newConversationPerRun && (
										<button
											type="button"
											className="scheduler-link"
											title={t("schedulerOpenConversationTip")}
											onClick={() =>
												appSend({
													type: "open_scheduled_conversation",
													taskId: task.id,
													...(task.conversationId ? { conversationId: task.conversationId } : {}),
													sessionFile: task.sessionFile,
												})
											}
										>
											<FiMessageSquare /> {t("schedulerOpenConversation")}
										</button>
									)}
									{viewableRun(task) && (
										<button
											type="button"
											className="scheduler-link"
											title={t("schedulerOpenConversationTip")}
											onClick={() => {
												const run = viewableRun(task);
												if (run) appSend(runOpenMessage(task.id, run));
											}}
										>
											<FiMessageSquare /> {t("schedulerOpenConversation")}
										</button>
									)}
								</div>
								{openHistory.has(task.id) && task.history.length > 0 && (
									<ul className="scheduler-history">
										{task.history.map((h, i) => (
											<li key={`${h.at}-${i}`}>
												{formatTime(h.at)} ·{" "}
												<span className={h.ok ? "scheduler-ok" : "scheduler-fail"}>
													{h.ok
														? h.accepted
															? t("schedulerRunDelivered")
															: t("schedulerRunOk")
														: t("schedulerRunFail")}
												</span>
												{` · ${(h.durationMs / 1000).toFixed(0)}s`}
												{h.manual ? ` · ${t("schedulerManualBadge")}` : ""}
												{h.error ? ` · ${h.error}` : ""}
												{(h.conversationId || h.sessionFile) && (
													<>
														{" · "}
														<button
															type="button"
															className="scheduler-link"
															title={t("schedulerOpenConversationTip")}
															onClick={() => appSend(runOpenMessage(task.id, h))}
														>
															{t("schedulerOpenConversation")}
														</button>
													</>
												)}
											</li>
										))}
									</ul>
								)}
								<div className="scheduler-actions">
									<button
										type="button"
										className="btn"
										disabled={task.running}
										title={t("schedulerRunNow")}
										onClick={() => appSend({ type: "schedule_run", id: task.id })}
									>
										<FiPlay /> {t("schedulerRunNow")}
									</button>
									<button
										type="button"
										className="btn"
										title={t("schedulerEdit")}
										onClick={() => {
											setDraft(draftFromTask(task));
											setIsNew(false);
										}}
									>
										<FiEdit3 /> {t("schedulerEdit")}
									</button>
									<button
										type="button"
										className="btn"
										title={t("schedulerDelete")}
										onClick={() => {
											if (window.confirm(t("schedulerConfirmDelete", { name: task.name })))
												appSend({ type: "schedule_delete", id: task.id });
										}}
									>
										<FiTrash2 /> {t("schedulerDelete")}
									</button>
									{rebind && (
										<button
											type="button"
											className="btn"
											title={t("schedulerRebindTip")}
											onClick={() => appSend(rebind)}
										>
											<FiMessageSquare /> {t("schedulerRebind")}
										</button>
									)}
								</div>
							</li>
						);
					})}
				</ul>
			)}

			{draft &&
				typeof document !== "undefined" &&
				createPortal(
					<div
						className="modal-backdrop scheduler-modal-backdrop"
						style={{ zIndex: draftZIndex }}
						onClick={() => setDraft(null)}
					>
						<div className="modal scheduler-modal" onClick={(e) => e.stopPropagation()}>
							<div className="modal-head">
								<div className="scheduler-head-icon">
									<FiClock />
								</div>
								<div className="scheduler-head-titles">
									<h2>{isNew ? t("schedulerNew") : `${t("schedulerEdit")} · ${draft.name || ""}`}</h2>
								</div>
								<button
									type="button"
									className="modal-close scheduler-modal-close"
									aria-label={t("close")}
									onClick={() => setDraft(null)}
								>
									<FiX />
								</button>
							</div>
							<div className="modal-body">
								<div className="scheduler-card">
									<div className="scheduler-card-head">
										<span className="scheduler-card-title">
											<FiFileText /> {t("schedulerCardIdentity")}
										</span>
									</div>
									<div className="scheduler-grid-2">
										<div className="scheduler-field">
											<label className="scheduler-field-label">{t("schedulerFieldName")}</label>
											<input
												className="set-input"
												placeholder={t("schedulerNamePlaceholder")}
												value={draft.name}
												onChange={(e) => setDraft({ ...draft, name: e.target.value })}
											/>
										</div>
										<div className="scheduler-field">
											<label className="scheduler-field-label">{t("schedulerFieldDescription")}</label>
											<input
												className="set-input"
												placeholder={t("schedulerDescPlaceholder")}
												value={draft.description}
												onChange={(e) => setDraft({ ...draft, description: e.target.value })}
											/>
										</div>
									</div>

									<div className="scheduler-grid-2">
										<div className="scheduler-field">
											<label className="scheduler-field-label">
												{t(draft.target === "canvas" ? "schedulerRunBaseLabel" : "schedulerCwdLabel")}
											</label>
											<div className="scheduler-cwd-row">
												<UniversalPathPicker
													commitOnBlur
													cwd={draft.cwd}
													baseCwd={cwd}
													projects={projects}
													placeholder={t("schedulerCwdPlaceholder")}
													onPickerOpenChange={setPathPickerOpen}
													onSelectCwd={(nextCwd) => setDraft((prev) => (prev ? { ...prev, cwd: nextCwd } : prev))}
												/>
												<button type="button" className="btn sm" onClick={() => setDraft({ ...draft, cwd })}>
													{t("schedulerUseCurrentCwd")}
												</button>
											</div>
										</div>
										<div className="scheduler-field">
											<label className="scheduler-field-label">{t("schedulerTargetLabel")}</label>
											<div className="scheduler-seg-group">
												<button
													type="button"
													className={`scheduler-seg-btn ${draft.target === "conversation" ? "active" : ""}`}
													onClick={() => setDraft({ ...draft, target: "conversation" })}
												>
													<FiMessageSquare /> {t("schedulerTargetConversation")}
												</button>
												<button
													type="button"
													className={`scheduler-seg-btn ${draft.target === "canvas" ? "active" : ""}`}
													onClick={() => setDraft({ ...draft, target: "canvas" })}
												>
													<FiLayers /> {t("schedulerTargetCanvas")}
												</button>
											</div>
										</div>
									</div>

									{draft.target === "conversation" && (
										<div className="scheduler-field">
											<label className="scheduler-field-label">{t("schedulerEngineLabel")}</label>
											<select
												className="set-select"
												aria-label={t("schedulerEngineLabel")}
												value={draft.engine}
												onChange={(e) => setDraft({ ...draft, engine: e.target.value })}
											>
												{!engineIds.includes(draft.engine.trim() || "pi") && (
													<option value={draft.engine}>{draft.engine || "pi"}</option>
												)}
												{engineIds.map((id) => (
													<option key={id} value={id}>
														{id}
													</option>
												))}
											</select>
										</div>
									)}

									{draft.target === "conversation" && (
										<label className="scheduler-check">
											<input
												type="checkbox"
												checked={draft.newConversationPerRun}
												onChange={(e) => setDraft({ ...draft, newConversationPerRun: e.target.checked })}
											/>
											<span>{t("schedulerNewConversation")}</span>
											<span className="scheduler-check-hint">{t("schedulerNewConversationHint")}</span>
										</label>
									)}

									{draft.target === "conversation" && (
										<div className="scheduler-field" style={{ marginTop: 2 }}>
											<label className="scheduler-field-label">{t("schedulerBotLabel")}</label>
											<select
												className="set-select"
												aria-label={t("schedulerBotLabel")}
												value={draft.botId}
												onChange={(e) => {
													const nextBotId = e.target.value;
													const picked = bots.find((b) => b.id === nextBotId);
													setDraft({
														...draft,
														botId: nextBotId,
														...(picked?.cwd ? { cwd: picked.cwd } : {}),
													});
												}}
											>
												<option value="">{t("schedulerBotNone")}</option>
												{draft.botId && !bots.some((b) => b.id === draft.botId) && (
													<option value={draft.botId}>{draft.botId}</option>
												)}
												{bots.map((b) => (
													<option key={b.id} value={b.id}>
														{b.name}
													</option>
												))}
											</select>
										</div>
									)}

									{draft.target === "canvas" && (
										<div className="scheduler-field" style={{ marginTop: 2 }}>
											<label className="scheduler-field-label">{t("schedulerGraphLabel")}</label>
											<select
												className="set-select"
												aria-label={t("schedulerGraphLabel")}
												value={draft.graphId}
												disabled={graphsLoading}
												onChange={(e) => setDraft({ ...draft, graphId: e.target.value })}
											>
												<option value="">{t("schedulerGraphPlaceholder")}</option>
												{draft.graphId && !graphs.some((graph) => graph.id === draft.graphId) && (
													<option value={draft.graphId}>
														{draft.graphId} · {t("schedulerGraphUnavailable")}
													</option>
												)}
												{graphs.map((graph) => (
													<option key={graph.id} value={graph.id}>
														{graph.name} · {graph.id}
													</option>
												))}
											</select>
											{!graphsLoading && (!draft.graphId || !graphs.some((graph) => graph.id === draft.graphId)) && (
												<p className="set-hint">{t("schedulerGraphHint")}</p>
											)}
										</div>
									)}
								</div>

								<div className="scheduler-card">
									<div className="scheduler-card-head">
										<span className="scheduler-card-title">
											<FiClock /> {t("schedulerCardSchedule", { label: t("schedulerKindLabel") })}
										</span>
										<span className="scheduler-spec-badge">
											{draft.kind === "cron" ? draft.cron : `${draft.intervalMinutes || 1} min`}
										</span>
									</div>

									<div className="scheduler-field">
										<label className="scheduler-field-label">{t("schedulerPresetQuickLabel")}</label>
										<div className="scheduler-pills">
											{CRON_PRESETS.map((p) => {
												const active = draft.kind === "cron" && draft.preset === p.value;
												return (
													<button
														key={p.value}
														type="button"
														className={`scheduler-pill-btn ${active ? "active" : ""}`}
														onClick={() =>
															setDraft({
																...draft,
																kind: "cron",
																preset: p.value,
																cron: p.value,
															})
														}
													>
														{t(p.key as Parameters<typeof t>[0])}
													</button>
												);
											})}
											<button
												type="button"
												className={`scheduler-pill-btn ${draft.kind === "cron" && draft.preset === "custom" ? "active" : ""}`}
												onClick={() =>
													setDraft({
														...draft,
														kind: "cron",
														preset: "custom",
													})
												}
											>
												{t("schedulerPresetCustom")}
											</button>
											<button
												type="button"
												className={`scheduler-pill-btn ${draft.kind === "interval" ? "active" : ""}`}
												onClick={() =>
													setDraft({
														...draft,
														kind: "interval",
													})
												}
											>
												{t("schedulerKindInterval")}
											</button>
										</div>
									</div>

									{draft.kind === "cron" && draft.preset === "custom" && (
										<div className="scheduler-sub-row">
											<div className="scheduler-field" style={{ flex: 1 }}>
												<label className="scheduler-field-label">
													{t("schedulerKindCron")} {t("schedulerCronFormat")}
												</label>
												<input
													className="set-input"
													placeholder={t("schedulerCronPlaceholder")}
													value={draft.cron}
													onChange={(e) => setDraft({ ...draft, cron: e.target.value })}
												/>
											</div>
										</div>
									)}
									{draft.kind === "interval" && (
										<div className="scheduler-sub-row">
											<div className="scheduler-field" style={{ flex: 1 }}>
												<label className="scheduler-field-label">{t("schedulerIntervalMinutes")}</label>
												<input
													className="set-input"
													type="number"
													min={1}
													placeholder={t("schedulerIntervalMinutes")}
													value={draft.intervalMinutes}
													onChange={(e) => setDraft({ ...draft, intervalMinutes: e.target.value })}
												/>
											</div>
										</div>
									)}

									{draft.kind === "cron" && (
										<div className="scheduler-sub-row">
											<div className="scheduler-field" style={{ flex: 1 }}>
												<label className="scheduler-field-label">{t("schedulerTimezone")}</label>
												<select
													className="set-input"
													value={draft.timezone}
													onChange={(e) => setDraft({ ...draft, timezone: e.target.value })}
												>
													<option value="">{t("schedulerTimezoneLocal")}</option>
													{TIMEZONE_CHOICES.map((tz) => (
														<option key={tz} value={tz}>
															{tz}
														</option>
													))}
													{draft.timezone && !TIMEZONE_CHOICES.includes(draft.timezone) && (
														<option value={draft.timezone}>{draft.timezone}</option>
													)}
												</select>
												<span className="set-hint">{t("schedulerTimezoneHint")}</span>
											</div>
										</div>
									)}

									{(() => {
										const exp = explainSchedule(draft, t);
										return (
											<div className="scheduler-preview-banner">
												<div className="scheduler-preview-left">
													<span className="scheduler-live-dot" />
													<span className="scheduler-preview-text">{exp.summary}</span>
												</div>
												<div className="scheduler-preview-right">
													<span className="scheduler-preview-tag">
														{t("schedulerNextFire")}: {exp.nextPreview}
													</span>
												</div>
											</div>
										);
									})()}
								</div>

								<div className="scheduler-card">
									<div className="scheduler-card-head">
										<span className="scheduler-card-title">
											<FiActivity />{" "}
											{draft.target === "canvas" ? t("schedulerCardCanvasPrompt") : t("schedulerCardAgentPrompt")}
										</span>
										<span className="scheduler-card-hint">
											{draft.prompt.length > 0
												? t("schedulerPromptCharCount", { count: draft.prompt.length })
												: t("schedulerPromptSupportsMarkdown")}
										</span>
									</div>

									{draft.target === "conversation" && (
										<div className="scheduler-tpl-bar">
											<span className="scheduler-tpl-label">{t("schedulerTemplateQuickFill")}</span>
											<div className="scheduler-tpl-chips">
												{PROMPT_TEMPLATES.map((tpl) => (
													<button
														key={tpl.key}
														type="button"
														className="scheduler-tpl-chip"
														onClick={() => setDraft({ ...draft, prompt: t(tpl.promptKey) })}
													>
														{t(tpl.labelKey)}
													</button>
												))}
											</div>
										</div>
									)}

									<textarea
										className="set-input scheduler-prompt-area"
										rows={6}
										placeholder={t(
											draft.target === "canvas" ? "schedulerCanvasPromptPlaceholder" : "schedulerPromptPlaceholder",
										)}
										value={draft.prompt}
										onChange={(e) => setDraft({ ...draft, prompt: e.target.value })}
									/>
								</div>

								<div className="scheduler-card">
									<div className="scheduler-card-head">
										<span className="scheduler-card-title">
											<FiFileText /> {t("schedulerMaterials")}
										</span>
										<button
											type="button"
											className="scheduler-pill-btn"
											onClick={() => setDraft({ ...draft, materials: [...draft.materials, ""] })}
										>
											<FiPlus /> {t("schedulerMaterialsAdd")}
										</button>
									</div>
									<span className="set-hint">{t("schedulerMaterialsHint")}</span>
									{draft.materials.length > 0 && (
										<div className="scheduler-material-list">
											{draft.materials.map((value, index) => (
												<div className="scheduler-material-row" key={index}>
													<input
														className="set-input"
														placeholder={t("schedulerMaterialsPlaceholder")}
														value={value}
														onChange={(e) => {
															const next = [...draft.materials];
															next[index] = e.target.value;
															setDraft({ ...draft, materials: next });
														}}
													/>
													<button
														type="button"
														className="btn sm"
														title={t("schedulerMaterialsRemove")}
														onClick={() =>
															setDraft({
																...draft,
																materials: draft.materials.filter((_, i) => i !== index),
															})
														}
													>
														<FiX />
													</button>
												</div>
											))}
										</div>
									)}
								</div>

								<div className="scheduler-card">
									<div className="scheduler-card-head">
										<span className="scheduler-card-title">
											<FiSliders /> {t("schedulerCardModel")}
										</span>
									</div>

									<div className="scheduler-grid-2">
										{draft.target === "conversation" ? (
											<>
												<div className="scheduler-field">
													<label className="scheduler-field-label">{t("schedulerModelLabel")}</label>
													<select
														className="set-select"
														value={draft.model}
														onChange={(e) => setDraft({ ...draft, model: e.target.value })}
													>
														<option value="">{t("subagentFollowMain")}</option>
														{draft.model && !models.some((m) => `${m.provider}/${m.id}` === draft.model) && (
															<option value={draft.model}>{draft.model}</option>
														)}
														{models.map((m) => (
															<option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
																{m.label}
															</option>
														))}
													</select>
												</div>
												<div className="scheduler-field">
													<label className="scheduler-field-label">
														{t("schedulerThinkingLabel")} <HintTip text={t("tplThinkingHint")} />
													</label>
													<select
														className="set-select"
														value={draft.thinkingLevel}
														onChange={(e) => setDraft({ ...draft, thinkingLevel: e.target.value })}
													>
														<option value="">{t("tplThinkingFollowMain")}</option>
														{THINKING_VALUES.map((v) => (
															<option key={v} value={v}>
																{t(`thinking.${v}`)}
															</option>
														))}
													</select>
												</div>
											</>
										) : (
											<div className="scheduler-field" style={{ gridColumn: "span 2" }}>
												<span className="set-hint">{t("schedulerCanvasModelHint")}</span>
											</div>
										)}
									</div>

									<div
										className={`scheduler-switch-row ${draft.catchUp ? "on" : ""}`}
										onClick={() => setDraft({ ...draft, catchUp: !draft.catchUp })}
									>
										<div className="scheduler-switch-info">
											<span className="scheduler-switch-title">
												{t("schedulerCatchUp")} <HintTip text={t("schedulerCatchUpHint")} />
											</span>
											<span className="scheduler-switch-desc">{t("schedulerCatchUpHint")}</span>
										</div>
										<span className="scheduler-switch-knob-track">
											<span className="scheduler-switch-knob-thumb" />
										</span>
									</div>

									<div
										className={`scheduler-switch-row ${draft.oneShot ? "on" : ""}`}
										onClick={() => setDraft({ ...draft, oneShot: !draft.oneShot })}
									>
										<div className="scheduler-switch-info">
											<span className="scheduler-switch-title">
												{t("schedulerOneShot")} <HintTip text={t("schedulerOneShotHint")} />
											</span>
											<span className="scheduler-switch-desc">{t("schedulerOneShotHint")}</span>
										</div>
										<span className="scheduler-switch-knob-track">
											<span className="scheduler-switch-knob-thumb" />
										</span>
									</div>
								</div>
							</div>

							<div className="scheduler-foot">
								<div className="scheduler-foot-tip">
									<span>{t("schedulerFooterTip")}</span>
								</div>
								<div className="scheduler-foot-btns">
									<button type="button" className="btn" onClick={() => setDraft(null)}>
										{t("schedulerCancelEdit")}
									</button>
									<button
										type="button"
										className="btn primary"
										disabled={!canSaveDraft(draft, graphs, graphsLoading)}
										onClick={save}
									>
										<FiCheck /> {t("schedulerSave")}
									</button>
								</div>
							</div>
						</div>
					</div>,
					document.body,
				)}
		</div>
	);
}

export function canvasScheduleDraft(graphId: string, node: CanvasNode, fallbackCwd: string): Draft {
	const draft = blankDraft(node.cwd || fallbackCwd);
	return {
		...draft,
		target: "canvas",
		graphId,
		name: node.title,
		cron: String(node.config?.cron ?? draft.cron),
		preset: "custom",
		prompt: node.instruction ?? "",
	};
}

export function CanvasScheduleEditor({
	draft,
	graphId,
	onChange,
	onCancel,
	onSave,
}: {
	draft: Draft;
	graphId: string;
	onChange: (draft: Draft) => void;
	onCancel: () => void;
	onSave: (task: SchedulerTaskInput) => void;
}) {
	const t = useT();
	const zIndex = useOverlayZIndex();
	const fixed = { ...draft, target: "canvas" as const, graphId };
	const preview = explainSchedule(fixed, t);
	const valid = Boolean(
		fixed.name.trim() &&
		fixed.cwd.trim() &&
		(fixed.kind === "cron" ? fixed.cron.trim() : Number(fixed.intervalMinutes) >= 1),
	);
	useEscapeKey(onCancel, true);
	return createPortal(
		<div className="modal-backdrop scheduler-modal-backdrop" style={{ zIndex }} onClick={onCancel}>
			<form
				className="modal scheduler-modal canvas-schedule-editor"
				onClick={(event) => event.stopPropagation()}
				onSubmit={(event) => {
					event.preventDefault();
					if (valid) onSave(taskInputFromDraft(fixed));
				}}
			>
				<div className="modal-head">
					<div className="scheduler-head-icon">
						<FiClock />
					</div>
					<div className="scheduler-head-titles">
						<h2>
							{t("schedulerNew")} · {graphId}
						</h2>
					</div>
					<button
						type="button"
						className="modal-close scheduler-modal-close"
						aria-label={t("close")}
						onClick={onCancel}
					>
						<FiX />
					</button>
				</div>
				<div className="modal-body">
					<div className="scheduler-card">
						<div className="scheduler-grid-2">
							<label className="scheduler-field">
								<span className="scheduler-field-label">{t("schedulerFieldName")}</span>
								<input
									className="set-input"
									required
									maxLength={120}
									value={fixed.name}
									onChange={(event) => onChange({ ...fixed, name: event.target.value })}
								/>
							</label>
							<label className="scheduler-field">
								<span className="scheduler-field-label">{t("schedulerCwdLabel")}</span>
								<input
									className="set-input"
									required
									value={fixed.cwd}
									onChange={(event) => onChange({ ...fixed, cwd: event.target.value })}
								/>
							</label>
						</div>
						<p className="set-hint">
							{t("schedulerRunBaseLabel")}: {graphId}
						</p>
					</div>
					<div className="scheduler-card">
						<div className="scheduler-pills">
							{CRON_PRESETS.map((preset) => (
								<button
									key={preset.value}
									type="button"
									className={`scheduler-pill-btn ${fixed.kind === "cron" && fixed.preset === preset.value ? "active" : ""}`}
									onClick={() => onChange({ ...fixed, kind: "cron", preset: preset.value, cron: preset.value })}
								>
									{t(preset.key as Parameters<typeof t>[0])}
								</button>
							))}
							<button
								type="button"
								className={`scheduler-pill-btn ${fixed.preset === "custom" ? "active" : ""}`}
								onClick={() => onChange({ ...fixed, kind: "cron", preset: "custom" })}
							>
								{t("schedulerPresetCustom")}
							</button>
							<button
								type="button"
								className={`scheduler-pill-btn ${fixed.kind === "interval" ? "active" : ""}`}
								onClick={() => onChange({ ...fixed, kind: "interval" })}
							>
								{t("schedulerKindInterval")}
							</button>
						</div>
						{fixed.kind === "cron" && fixed.preset === "custom" ? (
							<input
								className="set-input"
								value={fixed.cron}
								onChange={(event) => onChange({ ...fixed, cron: event.target.value })}
								placeholder={t("schedulerCronPlaceholder")}
							/>
						) : fixed.kind === "interval" ? (
							<input
								className="set-input"
								type="number"
								min={1}
								value={fixed.intervalMinutes}
								onChange={(event) => onChange({ ...fixed, intervalMinutes: event.target.value })}
							/>
						) : null}
						<div className="scheduler-preview-banner">
							<span>{preview.summary}</span>
							<span>{preview.nextPreview}</span>
						</div>
					</div>
					<div className="scheduler-card">
						<label className="scheduler-field">
							<span className="scheduler-field-label">{t("schedulerCardCanvasPrompt")}</span>
							<textarea
								className="set-input scheduler-prompt-area"
								rows={4}
								value={fixed.prompt}
								onChange={(event) => onChange({ ...fixed, prompt: event.target.value })}
								placeholder={t("schedulerCanvasPromptPlaceholder")}
							/>
						</label>
					</div>
				</div>
				<div className="scheduler-foot">
					<div className="scheduler-foot-btns">
						<button type="button" className="btn" onClick={onCancel}>
							{t("schedulerCancelEdit")}
						</button>
						<button type="submit" className="btn primary" disabled={!valid}>
							<FiCheck /> {t("schedulerSave")}
						</button>
					</div>
				</div>
			</form>
		</div>,
		document.body,
	);
}
