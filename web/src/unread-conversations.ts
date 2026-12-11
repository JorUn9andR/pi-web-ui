import { useSyncExternalStore } from "react";

export interface UnreadConversationEntry {
	id: string;
	sessionId?: string;
	sessionFile?: string;
	path?: string;
	finishedAt: number;
}

const STORAGE_KEY = "pi.unread_conversations";
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;

function loadPersistedEntries(): UnreadConversationEntry[] {
	if (typeof window === "undefined" || !window.sessionStorage) return [];
	try {
		const raw = window.sessionStorage.getItem(STORAGE_KEY);
		if (!raw) return [];
		const list = JSON.parse(raw);
		if (!Array.isArray(list)) return [];
		const now = Date.now();
		return list.filter((item) => item && typeof item.id === "string" && now - (item.finishedAt || 0) < MAX_AGE_MS);
	} catch {
		return [];
	}
}

function persistEntries(entries: Iterable<UnreadConversationEntry>): void {
	if (typeof window === "undefined" || !window.sessionStorage) return;
	try {
		const arr = Array.from(entries);
		if (arr.length === 0) {
			window.sessionStorage.removeItem(STORAGE_KEY);
		} else {
			window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(arr));
		}
	} catch {}
}

/** 「这一行是不是未读」的唯一判据：`unreadStore` 与侧栏行都读它。 */
export function matchesUnreadKeys(
	keys: ReadonlySet<string> | undefined,
	probe: { id?: string; sessionId?: string; sessionFile?: string; path?: string },
): boolean {
	if (!keys || keys.size === 0) return false;
	for (const value of [probe.id, probe.sessionId, probe.sessionFile, probe.path]) {
		if (!value) continue;
		const raw = value.trim();
		if (raw && (keys.has(raw) || keys.has(raw.toLowerCase()))) return true;
	}
	return false;
}

/** 归一化后归属同一条会话的键：条目自带的四个键里任意一个命中即可。 */
function entryKeys(entry: UnreadConversationEntry): string[] {
	return [entry.id, entry.sessionId, entry.sessionFile, entry.path]
		.map((value) => value?.trim().toLowerCase())
		.filter((value): value is string => Boolean(value));
}

class UnreadStore {
	private entries = new Map<string, UnreadConversationEntry>();
	private keyToPrimaryId = new Map<string, string>();
	private cachedKeySet: ReadonlySet<string> = new Set();
	private listeners = new Set<() => void>();

	constructor() {
		const initial = loadPersistedEntries();
		if (initial.length > 0) {
			for (const entry of initial) {
				this.addEntryInternal(entry);
			}
			this.updateCachedKeySet();
		}
	}

	private normalizeKey(key?: string | null): string | null {
		if (!key) return null;
		const trimmed = key.trim();
		if (!trimmed) return null;
		return trimmed.toLowerCase();
	}

	private addEntryInternal(entry: UnreadConversationEntry): void {
		this.entries.set(entry.id, entry);
		const normId = this.normalizeKey(entry.id);
		if (normId) this.keyToPrimaryId.set(normId, entry.id);

		const normSid = this.normalizeKey(entry.sessionId);
		if (normSid) this.keyToPrimaryId.set(normSid, entry.id);

		const normFile = this.normalizeKey(entry.sessionFile);
		if (normFile) this.keyToPrimaryId.set(normFile, entry.id);

		const normPath = this.normalizeKey(entry.path);
		if (normPath) this.keyToPrimaryId.set(normPath, entry.id);
	}

	private updateCachedKeySet(): void {
		const set = new Set<string>();
		for (const [normKey] of this.keyToPrimaryId.entries()) {
			set.add(normKey);
		}
		for (const entry of this.entries.values()) {
			if (entry.id) set.add(entry.id);
			if (entry.sessionId) set.add(entry.sessionId);
			if (entry.sessionFile) set.add(entry.sessionFile);
			if (entry.path) set.add(entry.path);
		}
		this.cachedKeySet = set;
	}

	private notify(): void {
		this.updateCachedKeySet();
		persistEntries(this.entries.values());
		for (const l of this.listeners) {
			try {
				l();
			} catch {}
		}
	}

	public subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	public getSnapshot = (): ReadonlySet<string> => {
		return this.cachedKeySet;
	};

	public markUnread(items: Array<{ id: string; sessionId?: string; sessionFile?: string; path?: string }>): void {
		const now = Date.now();
		// 7 天淘汰只在加载时做过一次：开机后一直开着不刷新的页面会无限累积。
		let changed = this.pruneExpired(now);
		for (const item of items) {
			if (!item.id) continue;
			const existing = this.entries.get(item.id);
			const entry: UnreadConversationEntry = {
				id: item.id,
				sessionId: item.sessionId || existing?.sessionId,
				sessionFile: item.sessionFile || existing?.sessionFile,
				path: item.path || existing?.path,
				finishedAt: now,
			};
			// 只有键集真的变了才需要重渲染；仅 `finishedAt` 刷新的情况不必惊动订阅者。
			const sameKeys =
				Boolean(existing) &&
				existing?.sessionId === entry.sessionId &&
				existing?.sessionFile === entry.sessionFile &&
				existing?.path === entry.path;
			this.addEntryInternal(entry);
			if (!sameKeys) changed = true;
		}
		if (changed) {
			this.notify();
		}
	}

	/**
	 * 按**任意一个键**清未读。一条会话可能同时存在两条记录（运行态 id 与历史 path 各一条），
	 * 而 `keyToPrimaryId` 只能记住后写入的那条：以前只删这一条后，前一条的映射已经被顶掉，
	 * 它从此没有任何清除入口（蓝点最长卡 7 天）。这里改成「清掉所有命中的记录后再重建映射」。
	 */
	public clearUnread(idOrKey?: string | null): void {
		if (!idOrKey) return;
		const normKey = this.normalizeKey(idOrKey);
		if (!normKey) return;

		const pruned = this.pruneExpired(Date.now());
		// 「清一条会话的未读」= 清掉这条会话的**所有表示**：运行态 id、历史 path、sessionId、
		// 转录路径经常分属多条记录（`markUnread` 按传入的 id 建账）。只清命中的那一条会把
		// 其他表示留在 `cachedKeySet` 里 —— 蓝点从此没有任何入口能清掉。
		const keys = new Set<string>([normKey]);
		const targets = new Set<string>();
		let grew = true;
		while (grew) {
			grew = false;
			for (const entry of this.entries.values()) {
				if (targets.has(entry.id)) continue;
				const own = entryKeys(entry);
				if (!own.some((key) => keys.has(key))) continue;
				targets.add(entry.id);
				for (const key of own) keys.add(key);
				grew = true;
			}
		}
		if (targets.size === 0) {
			if (pruned) this.notify();
			return;
		}
		for (const id of targets) this.entries.delete(id);
		this.rebuildKeyMap();
		this.notify();
	}

	private pruneExpired(now: number): boolean {
		let removed = false;
		for (const [id, entry] of this.entries) {
			if (now - (entry.finishedAt || 0) >= MAX_AGE_MS) {
				this.entries.delete(id);
				removed = true;
			}
		}
		if (removed) this.rebuildKeyMap();
		return removed;
	}

	private rebuildKeyMap(): void {
		this.keyToPrimaryId.clear();
		for (const entry of this.entries.values()) {
			this.addEntryInternal(entry);
		}
	}

	public clearAll(): void {
		if (this.entries.size === 0 && this.keyToPrimaryId.size === 0) return;
		this.entries.clear();
		this.keyToPrimaryId.clear();
		this.notify();
	}

	public isUnread(keys: { id?: string; sessionId?: string; sessionFile?: string; path?: string }): boolean {
		return matchesUnreadKeys(this.cachedKeySet, keys);
	}
}

export const unreadStore = new UnreadStore();

export function markConversationUnread(item: {
	id: string;
	sessionId?: string;
	sessionFile?: string;
	path?: string;
}): void {
	unreadStore.markUnread([item]);
}

export function markConversationsUnread(
	items: Array<{ id: string; sessionId?: string; sessionFile?: string; path?: string }>,
): void {
	unreadStore.markUnread(items);
}

export function clearConversationUnread(idOrKey?: string | null): void {
	unreadStore.clearUnread(idOrKey);
}

export function clearAllUnread(): void {
	unreadStore.clearAll();
}

export function isConversationUnread(keys: {
	id?: string;
	sessionId?: string;
	sessionFile?: string;
	path?: string;
}): boolean {
	return unreadStore.isUnread(keys);
}

export function useUnreadConversationKeys(): ReadonlySet<string> {
	return useSyncExternalStore(unreadStore.subscribe, unreadStore.getSnapshot, unreadStore.getSnapshot);
}
