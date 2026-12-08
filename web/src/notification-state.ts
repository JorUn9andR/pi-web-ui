import { useEffect, useState } from "react";
import { requestJson } from "./api-client";

export type NotificationLevel = "info" | "success" | "warning" | "error";
export type NotificationSourceKind = "scheduler" | "bot" | "agent" | "plugin" | "channel" | "system";

export type NotificationTarget =
	| {
			kind: "conversation";
			conversationId?: string;
			sessionFile?: string;
			taskId?: string;
			cwd?: string;
	  }
	| { kind: "bot"; botId: string }
	| { kind: "view"; view: "scheduler" | "devices" | "canvas" | "files" | "chat" }
	| { kind: "memory"; scope?: string; path?: string }
	| { kind: "settings"; tab?: string }
	| { kind: "url"; url: string };

export interface NotificationItem {
	id: string;
	title: string;
	body?: string;
	level: NotificationLevel;
	sourceKind: NotificationSourceKind;
	sourceId?: string;
	sourceName?: string;
	target?: NotificationTarget;
	read: boolean;
	createdAt: number;
}

export interface NotificationsState {
	items: NotificationItem[];
	unreadCount: number;
	loaded: boolean;
}

let state: NotificationsState = { items: [], unreadCount: 0, loaded: false };
const listeners = new Set<(next: NotificationsState) => void>();
let initialFetchInFlight: Promise<void> | null = null;

function emit(next: NotificationsState): void {
	state = next;
	for (const listener of listeners) {
		try {
			listener(state);
		} catch {}
	}
}

export function applyNotificationsPush(items: NotificationItem[], unreadCount?: number): void {
	const list = Array.isArray(items) ? items : [];
	const unread = typeof unreadCount === "number" ? unreadCount : list.reduce((n, it) => n + (it.read ? 0 : 1), 0);
	emit({ items: list, unreadCount: unread, loaded: true });
}

export async function refreshNotifications(): Promise<void> {
	try {
		const res = await requestJson<{ ok: boolean; items?: NotificationItem[]; unreadCount?: number }>(
			"/api/notifications",
		);
		if (res.ok && Array.isArray(res.items)) {
			applyNotificationsPush(res.items, res.unreadCount);
		}
	} catch {}
}

export async function markNotificationRead(id: string): Promise<void> {
	const nextItems = state.items.map((item) => (item.id === id ? { ...item, read: true } : item));
	applyNotificationsPush(nextItems);
	try {
		await requestJson(`/api/notifications/${encodeURIComponent(id)}/read`, { method: "POST" });
	} catch {}
}

export async function markAllNotificationsRead(): Promise<void> {
	const nextItems = state.items.map((item) => (item.read ? item : { ...item, read: true }));
	applyNotificationsPush(nextItems, 0);
	try {
		await requestJson("/api/notifications/read-all", { method: "POST" });
	} catch {}
}

export async function deleteNotification(id: string): Promise<void> {
	const nextItems = state.items.filter((item) => item.id !== id);
	applyNotificationsPush(nextItems);
	try {
		await requestJson(`/api/notifications/${encodeURIComponent(id)}`, { method: "DELETE" });
	} catch {}
}

export async function clearNotifications(): Promise<void> {
	applyNotificationsPush([], 0);
	try {
		await requestJson("/api/notifications", { method: "DELETE" });
	} catch {}
}

export function useNotifications(): NotificationsState {
	const [snap, setSnap] = useState<NotificationsState>(state);
	useEffect(() => {
		listeners.add(setSnap);
		setSnap(state);
		if (!state.loaded && !initialFetchInFlight) {
			initialFetchInFlight = refreshNotifications().finally(() => {
				initialFetchInFlight = null;
			});
		}
		return () => {
			listeners.delete(setSnap);
		};
	}, []);
	return snap;
}
