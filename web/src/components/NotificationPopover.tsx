import { useState, type MouseEvent } from "react";
import { FiBell, FiCheck, FiClock, FiMessageSquare, FiPackage, FiTrash2, FiX } from "react-icons/fi";
import { LuBot } from "react-icons/lu";
import { Dropdown } from "./Dropdown";
import type { ViewName } from "./BarItem";
import type { ChatState } from "../use-chat";
import { appSend } from "../app-globals";
import { useT } from "../i18n";
import {
	clearNotifications,
	deleteNotification,
	markAllNotificationsRead,
	markNotificationRead,
	useNotifications,
	type NotificationItem,
	type NotificationSourceKind,
} from "../notification-state";
import "./notification-popover.css";

interface NotificationPopoverProps {
	chat: ChatState;
	onViewChange: (view: ViewName, opts?: { skipAutoCreate?: boolean }) => void;
	onOpenMemory?: () => void;
	onOpenSettings: () => void;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
}

function sourceIcon(kind: NotificationSourceKind) {
	switch (kind) {
		case "scheduler":
			return <FiClock size={14} />;
		case "bot":
			return <LuBot size={14} />;
		case "plugin":
		case "channel":
			return <FiPackage size={14} />;
		case "agent":
			return <FiMessageSquare size={14} />;
		default:
			return <FiBell size={14} />;
	}
}

function formatRelativeTime(ts: number, t: ReturnType<typeof useT>): string {
	const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
	if (diffSec < 60) return t("notifJustNow");
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return t("notifMinsAgo", { count: mins });
	const hours = Math.floor(mins / 60);
	if (hours < 24) return t("notifHoursAgo", { count: hours });
	const days = Math.floor(hours / 24);
	return t("notifDaysAgo", { count: days });
}

export function NotificationPopover({
	chat,
	onViewChange,
	onOpenMemory,
	onOpenSettings,
	open: controlledOpen,
	onOpenChange,
}: NotificationPopoverProps) {
	const t = useT();
	const [internalOpen, setInternalOpen] = useState(false);
	const open = controlledOpen ?? internalOpen;
	const setOpen = onOpenChange ?? setInternalOpen;
	const { items, unreadCount } = useNotifications();

	const handleNavigate = (item: NotificationItem): void => {
		if (!item.read) void markNotificationRead(item.id);
		setOpen(false);
		const target = item.target;
		if (!target) return;
		switch (target.kind) {
			case "conversation": {
				onViewChange("chat", { skipAutoCreate: true });
				if (target.taskId) {
					appSend({
						type: "open_scheduled_conversation",
						taskId: target.taskId,
						...(target.conversationId ? { conversationId: target.conversationId } : {}),
						...(target.sessionFile ? { sessionFile: target.sessionFile } : {}),
					});
					return;
				}
				const alive = target.conversationId ? chat.conversations.some((c) => c.id === target.conversationId) : false;
				if (alive && target.conversationId) {
					appSend({ type: "switch_conversation", id: target.conversationId });
				} else if (target.sessionFile) {
					appSend({ type: "switch_session", path: target.sessionFile });
				} else if (target.conversationId) {
					appSend({ type: "switch_conversation", id: target.conversationId });
				}
				return;
			}
			case "bot": {
				onViewChange("chat", { skipAutoCreate: true });
				appSend({ type: "open_bot_chat", botId: target.botId });
				return;
			}
			case "view": {
				if (target.view === "chat" || target.view === "canvas" || target.view === "devices") {
					onViewChange(target.view);
				} else {
					onViewChange("chat", { skipAutoCreate: true });
				}
				return;
			}
			case "memory": {
				onOpenMemory?.();
				return;
			}
			case "settings": {
				onOpenSettings();
				return;
			}
			case "url": {
				try {
					const parsed = new URL(target.url);
					if (parsed.protocol === "http:" || parsed.protocol === "https:") {
						window.open(parsed.toString(), "_blank", "noopener,noreferrer");
					}
				} catch {}
				return;
			}
		}
	};

	const handleDelete = (e: MouseEvent, id: string): void => {
		e.stopPropagation();
		void deleteNotification(id);
	};

	const badgeText = unreadCount > 99 ? "99+" : String(unreadCount);

	return (
		<Dropdown
			open={open}
			onOpenChange={setOpen}
			portal
			align="right"
			caret={false}
			tip={t("notificationsTip")}
			triggerClassName="chip notif-trigger"
			menuClassName="notif-popover"
			trigger={
				<>
					<FiBell />
					<span className="chip-sub">{t("notificationsTitle")}</span>
					{unreadCount > 0 && (
						<span className="notif-badge" data-testid="notification-badge">
							{badgeText}
						</span>
					)}
				</>
			}
		>
			<div className="notif-head">
				<div className="notif-head-title">
					<span>{t("notificationsTitle")}</span>
					{unreadCount > 0 && <span className="notif-head-count">({unreadCount})</span>}
				</div>
				<div className="notif-head-actions">
					<button
						type="button"
						className="notif-head-btn"
						disabled={unreadCount === 0}
						onClick={() => void markAllNotificationsRead()}
					>
						<FiCheck size={12} />
						<span>{t("notificationsMarkAllRead")}</span>
					</button>
					<button
						type="button"
						className="notif-head-btn"
						disabled={items.length === 0}
						onClick={() => void clearNotifications()}
					>
						<FiTrash2 size={12} />
						<span>{t("notificationsClear")}</span>
					</button>
				</div>
			</div>
			<div className="notif-list">
				{items.length === 0 ? (
					<div className="notif-empty">
						<FiBell size={22} />
						<span>{t("notificationsEmpty")}</span>
					</div>
				) : (
					items.map((item) => (
						<div
							key={item.id}
							role="button"
							tabIndex={0}
							className={`notif-item${item.read ? "" : " unread"}`}
							onClick={() => handleNavigate(item)}
							onKeyDown={(e) => {
								if (e.key === "Enter" || e.key === " ") {
									e.preventDefault();
									handleNavigate(item);
								}
							}}
						>
							<div className={`notif-item-icon level-${item.level}`}>
								{sourceIcon(item.sourceKind)}
								{!item.read && <span className="notif-unread-dot" />}
							</div>
							<div className="notif-item-main">
								<div className="notif-item-meta">
									<span className="notif-item-source">{item.sourceName || item.sourceKind}</span>
									<span className="notif-item-time">{formatRelativeTime(item.createdAt, t)}</span>
								</div>
								<div className="notif-item-title">{item.title}</div>
								{item.body && <div className="notif-item-body">{item.body}</div>}
							</div>
							<button
								type="button"
								className="notif-item-del"
								aria-label={t("notificationsDelete")}
								onClick={(e) => handleDelete(e, item.id)}
							>
								<FiX size={13} />
							</button>
						</div>
					))
				)}
			</div>
		</Dropdown>
	);
}
