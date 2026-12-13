import { useCallback, useEffect, useRef, useState } from "react";

export const LS_COLLAPSE_PROJECTS = "pi-web-ui:lp-collapse-projects";
export const LS_COLLAPSE_CONVS = "pi-web-ui:lp-collapse-convs";
export const LS_COLLAPSE_SESSIONS = "pi-web-ui:lp-collapse-sessions";
export const LS_COLLAPSE_SUBAGENTS = "pi-web-ui:lp-collapse-subagents";
export const LS_COLLAPSE_PLUGIN_SECTIONS = "pi-web-ui:lp-collapse-plugin-sections";

/**
 * 值变了就落盘，**但首次渲染不写**（不把默认值固化成用户偏好）。
 * 写盘放在 effect 里而不是 setState updater 里：updater 必须是纯函数，StrictMode / 并发重放会调用两次。
 */
function usePersistOnChange<T>(value: T, write: (value: T) => void) {
	const writeRef = useRef(write);
	writeRef.current = write;
	const first = useRef(true);
	useEffect(() => {
		if (first.current) {
			first.current = false;
			return;
		}
		writeRef.current(value);
	}, [value]);
}

export function useCollapsedSubagents(): [Set<string>, (id: string) => void] {
	const [collapsed, setCollapsed] = useState<Set<string>>(() => {
		try {
			const raw = localStorage.getItem(LS_COLLAPSE_SUBAGENTS);
			if (raw) return new Set(JSON.parse(raw));
		} catch {}
		return new Set();
	});
	const toggle = useCallback((id: string) => {
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}, []);
	usePersistOnChange(collapsed, (next) => {
		try {
			localStorage.setItem(LS_COLLAPSE_SUBAGENTS, JSON.stringify([...next]));
		} catch {}
	});
	return [collapsed, toggle];
}

export function useCollapsed(key: string, defaultCollapsed = false): [boolean, () => void] {
	const [collapsed, setCollapsed] = useState(() => {
		try {
			const v = localStorage.getItem(key);
			if (v === "1") return true;
			if (v === "0") return false;
		} catch {}
		return defaultCollapsed;
	});
	const toggle = useCallback(() => setCollapsed((prev) => !prev), []);
	usePersistOnChange(collapsed, (next) => {
		try {
			localStorage.setItem(key, next ? "1" : "0");
		} catch {}
	});
	return [collapsed, toggle];
}

export function usePluginSectionCollapse(): [ReadonlySet<string>, (key: string) => void] {
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => {
		try {
			const raw = localStorage.getItem(LS_COLLAPSE_PLUGIN_SECTIONS);
			const arr: unknown = raw ? JSON.parse(raw) : [];
			return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : []);
		} catch {
			return new Set<string>();
		}
	});
	const toggle = useCallback((key: string) => {
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	}, []);
	usePersistOnChange(collapsed, (next) => {
		try {
			localStorage.setItem(LS_COLLAPSE_PLUGIN_SECTIONS, JSON.stringify([...next]));
		} catch {}
	});
	return [collapsed, toggle];
}
