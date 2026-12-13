import type { Dispatch, MouseEvent, ReactNode, SetStateAction } from "react";
import { FiEdit2 } from "react-icons/fi";
import { HostIcon } from "../../../host-icon";
import { useT } from "../../../i18n";
import { nativeCliRowState } from "../../../native-cli";
import type { EngineId, SessionSummary } from "../../../types";
import type { UiSlotEntry } from "../../../ui-slots";
import { clearConversationUnread } from "../../../unread-conversations";
import { normalizeSessionPathKey } from "../../../use-chat";
import { categorizeTitle, type SessionMenuTarget } from "../model";
import type { HistoryRunningInfo } from "../project-tree";
import { rowErrorTitle, rowIsActive, rowStatusOf, type RowActivityFacts, type RowStatusKind } from "../row-status";
import { EngineGlyph, RowMain, RowStatusIndicator } from "./RowWidgets";

export interface HistorySessionRowProps {
	session: SessionSummary;
	currentFile: string | null;
	sharedConversationOwner?: string;
	activeConversationId: string;
	transition?: { kind: string; target: string } | null;
	getHistoryRunningInfo: (s: SessionSummary) => HistoryRunningInfo | undefined;
	checkUnread: (keys: { id?: string; sessionId?: string; sessionFile?: string; path?: string }) => boolean;
	renameOverrides: Record<string, string>;
	renaming: string | null;
	setRenaming: Dispatch<SetStateAction<string | null>>;
	renameDraft: string;
	setRenameDraft: Dispatch<SetStateAction<string>>;
	commitRename: (key: string, msg: { type: "rename_session"; path: string }, path: string, prevTitle: string) => void;
	cancelRename: () => void;
	confirmDel: string | null;
	setConfirmDel: Dispatch<SetStateAction<string | null>>;
	openSessionMenu: (e: MouseEvent, target: SessionMenuTarget) => void;
	panelSend: (
		msg:
			| { type: "switch_conversation"; id: string; engine?: EngineId }
			| { type: "switch_session"; path: string; engine?: EngineId }
			| { type: "delete_session"; path: string; engine?: EngineId },
	) => boolean;
	delButton: (key: string, title: string, confirmTitle: string, onConfirm: () => void) => ReactNode;
	renderInlineEntries: (entries: UiSlotEntry[] | undefined, cls: string) => ReactNode;
	historyRowEntries: UiSlotEntry[];
}

export function HistorySessionRow({
	session: s,
	currentFile,
	sharedConversationOwner,
	activeConversationId,
	transition,
	getHistoryRunningInfo,
	checkUnread,
	renameOverrides,
	renaming,
	setRenaming,
	renameDraft,
	setRenameDraft,
	commitRename,
	cancelRename,
	confirmDel,
	setConfirmDel,
	openSessionMenu,
	panelSend,
	delButton,
	renderInlineEntries,
	historyRowEntries,
}: HistorySessionRowProps) {
	const t = useT();
	const displayTitle = s.displayName || s.name || s.firstMessage?.trim();
	const defaultTitle = displayTitle && displayTitle.length > 0 ? displayTitle : t("emptyChat");

	const normCur = normalizeSessionPathKey(currentFile);
	const normPath = normalizeSessionPathKey(s.path);
	const runInfo = getHistoryRunningInfo(s);
	const active = Boolean(
		(!sharedConversationOwner && activeConversationId && runInfo?.conv?.id === activeConversationId) ||
		(normCur &&
			normCur === normPath &&
			(!runInfo?.conv?.id || !activeConversationId || runInfo.conv.id === activeConversationId)),
	);
	const switching = transition?.kind === "session" && normalizeSessionPathKey(transition.target) === normPath;
	const isStreaming = Boolean(runInfo?.isStreaming);
	const hasQuestion = Boolean(runInfo?.hasQuestion);
	const hasError = Boolean(runInfo?.hasError || runInfo?.error);
	const isCli = Boolean(s.nativeCli || runInfo?.conv?.nativeCli);
	const cliPhase = runInfo?.conv?.nativeCli?.status?.phase;
	const cliState = isCli ? nativeCliRowState(runInfo?.conv?.nativeCli, runInfo?.conv?.error) : undefined;
	const isCliRunning = cliState === "busy";
	const isCliWaiting = cliState === "waiting";
	const isCliExited = cliState === "ended";
	// 事实先采集，优先级由 `row-status` 单源裁定（与运行/跨端行共用同一张表）。
	const rowFacts: RowActivityFacts = {
		switching,
		streaming: Boolean(runInfo?.isStreaming || runInfo?.conv?.isStreaming),
		completionPending: Boolean(runInfo?.completionPending),
		question: Boolean(hasQuestion || isCliWaiting),
		error: runInfo?.error || runInfo?.conv?.nativeCli?.status?.error || hasError || cliPhase === "error",
		cliRunning: isCliRunning,
	};
	const isActuallyRunning = rowIsActive(rowFacts);
	const isUnread =
		!active &&
		!isActuallyRunning &&
		checkUnread({
			id: runInfo?.conv?.id,
			sessionId: s.sessionId,
			sessionFile: s.path,
			path: s.path,
		});

	const rawTitle = renameOverrides[s.path] ?? defaultTitle;
	const { cleanTitle, categoryTag } = categorizeTitle(
		rawTitle,
		{
			fork: Boolean(s.parentSessionPath || runInfo?.conv?.forkFrom || runInfo?.conv?.forked),
			scheduler: Boolean(runInfo?.conv?.elsewhere && runInfo.conv.owner?.startsWith("scheduler:")),
			tui: s.source === "tui",
		},
		t,
	);

	const sessionKey = normPath || normalizeSessionPathKey(s.sessionId) || s.path;
	const botId = runInfo?.conv?.botId;
	const botName = runInfo?.conv?.botName;
	// 状态角标**只由 `row-status` 排一次优先级**；渲染统一走 `RowStatusIndicator`。
	const statusKind: RowStatusKind | undefined = rowStatusOf({ ...rowFacts, unread: isUnread });
	const statusTitle =
		statusKind === "question"
			? cliPhase === "waiting_approval"
				? t("nativeCliSession.waitingApproval")
				: t("nativeCliSession.waitingInput") || t("waitingQuestionBadge")
			: statusKind === "error"
				? (rowErrorTitle(rowFacts) ?? t("nativeCliSession.error"))
				: undefined;

	return (
		<div
			className="lp-row"
			data-session-key={sessionKey}
			data-row-kind="history"
			onMouseLeave={() => setConfirmDel((k) => (k === `sess:${s.path}` ? null : k))}
			onContextMenu={(e) => openSessionMenu(e, { id: s.path, kind: "history", label: rawTitle, pinned: s.pinned })}
		>
			<RowMain
				editing={renaming === s.path}
				className={`session-item lp-tree-session-item ${active ? "active" : ""} ${switching ? "switching" : ""}${isActuallyRunning ? " is-running" : ""}${isUnread ? " is-unread" : ""}`}
				title={s.path}
				disabled={switching}
				aria-current={active ? "true" : undefined}
				data-lp-nav=""
				onClick={() => {
					// 只挡「正在改这一行」，不是「任意一行在改名就全网不响应」：
					// 以前拿全局 `renaming` 当模式位，改一个名字期间所有历史行都点不动（死点击）。
					if (renaming === s.path || switching) return;
					clearConversationUnread(s.path);
					if (s.sessionId) clearConversationUnread(s.sessionId);
					if (runInfo?.conv?.id) clearConversationUnread(runInfo.conv.id);
					if (runInfo?.conv?.id && !runInfo.conv.elsewhere) {
						if (!active)
							panelSend({
								type: "switch_conversation",
								id: runInfo.conv.id,
								...(runInfo.conv.engine ? { engine: runInfo.conv.engine } : {}),
							});
						return;
					}
					if (!active)
						panelSend({
							type: "switch_session",
							path: s.path,
							...(s.engine ? { engine: s.engine } : {}),
						});
				}}
			>
				<div className="conv-main-col">
					<div className="conv-title-row">
						{active && <span className="conv-current-badge">{t("current")}</span>}
						{isCli ? (
							<EngineGlyph
								engine={s.nativeCli?.preset ?? runInfo?.conv?.nativeCli?.config?.preset ?? s.engine}
								className={`native-cli-conversation-icon${isCliRunning ? " is-running" : isCliWaiting ? " is-waiting" : isCliExited ? " is-exited" : ""}`}
								title={
									cliPhase
										? `${t("nativeCli")} (${t(`nativeCliSession.${cliPhase === "waiting_input" ? "waitingInput" : cliPhase === "waiting_approval" ? "waitingApproval" : cliPhase}`) || cliPhase})`
										: t("nativeCli")
								}
								ariaLabel={t("nativeCli")}
							/>
						) : (
							<EngineGlyph engine={s.engine} />
						)}
						{renaming === s.path ? (
							<input
								autoFocus
								className="session-rename-input"
								value={renameDraft}
								placeholder={t("renameSessionPlaceholder")}
								onClick={(e) => e.stopPropagation()}
								onChange={(e) => setRenameDraft(e.target.value)}
								onKeyDown={(e) => {
									e.stopPropagation();
									if (e.key === "Enter" && !e.nativeEvent.isComposing) {
										commitRename(s.path, { type: "rename_session", path: s.path }, s.path, rawTitle);
									} else if (e.key === "Escape") {
										cancelRename();
									}
								}}
								onBlur={() => commitRename(s.path, { type: "rename_session", path: s.path }, s.path, rawTitle)}
							/>
						) : (
							<span className="conv-title-text" title={rawTitle}>
								{cleanTitle}
							</span>
						)}
						{isCli && <span className="lp-cli-badge">CLI</span>}
						<span className="conv-meta-zone">
							<RowStatusIndicator kind={statusKind} time={s.modified} title={statusTitle} />
						</span>
					</div>
					{(s.pinned || runInfo?.conv?.isEphemeral || categoryTag || Boolean(botId)) && (
						<div className="conv-tags-row">
							{s.pinned && (
								<span className="pin-badge" title={t("pinnedConversation")}>
									<HostIcon name="pin" />
								</span>
							)}
							{runInfo?.conv?.isEphemeral && (
								<span className="ephemeral-badge" title={t("newChatEphemeralTip")}>
									{t("newChatEphemeral")}
								</span>
							)}
							{categoryTag && (
								<span className={`category-badge-pill ${categoryTag.key}`}>
									{categoryTag.key === "fork" && (
										<>
											<HostIcon name="fork" />{" "}
										</>
									)}
									{categoryTag.label}
								</span>
							)}
							{botId && (
								<span className="category-badge-pill bot" title={t("botChatWith", { name: botName ?? botId })}>
									<HostIcon name="bot" />
									<span className="category-badge-pill-text">{botName ?? t("lpBadgeBot")}</span>
								</span>
							)}
						</div>
					)}
				</div>
			</RowMain>
			{confirmDel !== `sess:${s.path}` && (
				<button
					type="button"
					className="lp-del lp-rename"
					title={t("renameSession")}
					onClick={(e) => {
						e.stopPropagation();
						setConfirmDel(null);
						setRenameDraft(s.name ?? "");
						setRenaming(s.path);
					}}
				>
					<FiEdit2 />
				</button>
			)}
			{/* 删除只在「真的没人在跑」时给：`completionPending`（排队/收尾）也算在跑。 */}
			{!(isStreaming || rowFacts.completionPending) &&
				delButton(`sess:${s.path}`, t("deleteSession"), t("deleteSessionConfirm"), () => {
					panelSend({
						type: "delete_session",
						path: s.path,
						...(s.engine ? { engine: s.engine } : {}),
					});
				})}
			{renderInlineEntries(historyRowEntries, "lp-slot-sessions")}
		</div>
	);
}
