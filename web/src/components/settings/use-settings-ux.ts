import { useEffect, useMemo, useState } from "react";
import { currentThemeScheme, THEME_CHANGE_EVENT } from "../../theme";
import type { UiSettingsState } from "../../types";
import { SETTINGS_INDEX, type SettingsChangeRecord } from "./settings-index";
import type { ResolvedSearchHit } from "./SettingsSearchPalette";
import type { SettingsTab } from "./types";

/** 集中管理设置面板的细粒度搜索、定位高亮、最近修改记录与亮暗外观隔离状态。 */
export function useSettingsUx({
	settings,
	tabs,
	groupLabels,
	t,
	bodyRef,
	tabSearchQuery,
	setTabSearchQuery,
	onSelectTab,
	onSendPatch,
}: {
	settings: UiSettingsState;
	tabs: Array<{ id: SettingsTab; label: string }>;
	groupLabels: Record<string, string>;
	t: (key: never) => string;
	bodyRef: React.RefObject<HTMLDivElement | null>;
	tabSearchQuery: string;
	setTabSearchQuery: (q: string) => void;
	onSelectTab: (tab: SettingsTab) => void;
	onSendPatch: (patch: Record<string, unknown>) => void;
}) {
	const [viewRecent, setViewRecent] = useState(false);
	const [recentLogs, setRecentLogs] = useState<SettingsChangeRecord[]>([]);
	const [searchPaletteOpen, setSearchPaletteOpen] = useState(false);
	const [searchActiveIdx, setSearchActiveIdx] = useState(0);

	/**
	 * 设置面板的亮/暗完全跟随应用主题（`<html data-theme-scheme>`，由 useTheme 单源写入）。
	 * 这里不再持有自己的 override：以前那个只在内存里、换主题不跟、关掉就丢，
	 * 既记不住又和主题打架；要换亮暗就换主题。
	 */
	const [currentScheme, setCurrentScheme] = useState<"dark" | "light">(currentThemeScheme);
	useEffect(() => {
		const sync = () => setCurrentScheme(currentThemeScheme());
		window.addEventListener(THEME_CHANGE_EVENT, sync);
		// 属性变化（主题清单到位 / 换主题）不一定伴随自定义事件，再观察一次更稳
		const observer = new MutationObserver(sync);
		observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme-scheme"] });
		sync();
		return () => {
			window.removeEventListener(THEME_CHANGE_EVENT, sync);
			observer.disconnect();
		};
	}, []);

	const tabLabelMap = useMemo(() => Object.fromEntries(tabs.map((tb) => [tb.id, tb.label])), [tabs]);
	const availableTabIds = useMemo(() => new Set(tabs.map((tb) => tb.id)), [tabs]);

	const searchHits = useMemo<ResolvedSearchHit[]>(() => {
		const q = tabSearchQuery.trim().toLowerCase();
		if (!q) return [];
		const hits: ResolvedSearchHit[] = [];
		for (const entry of SETTINGS_INDEX) {
			if (!availableTabIds.has(entry.tab)) continue;
			const label = t(entry.labelKey as never);
			const desc = entry.descKey ? t(entry.descKey as never) : "";
			const tabName = tabLabelMap[entry.tab] ?? entry.tab;
			const grpName = groupLabels[entry.groupKey] ?? "";
			const hay = `${label} ${desc} ${entry.keywords.join(" ")} ${tabName} ${grpName}`.toLowerCase();
			if (hay.includes(q)) {
				hits.push({ entry, label, desc, path: `${grpName} / ${tabName}` });
			}
		}
		return hits;
	}, [tabSearchQuery, availableTabIds, t, tabLabelMap, groupLabels]);

	const locateRowByLabel = (targetTab: SettingsTab, labelText: string) => {
		setViewRecent(false);
		setSearchPaletteOpen(false);
		onSelectTab(targetTab);
		setTimeout(() => {
			const body = bodyRef.current;
			if (!body) return;
			const rows = Array.from(body.querySelectorAll<HTMLElement>(".set-row"));
			const match = rows.find((el) => el.textContent?.includes(labelText));
			if (match) {
				match.scrollIntoView({ behavior: "smooth", block: "center" });
				match.classList.add("locate-pulse");
				setTimeout(() => match.classList.remove("locate-pulse"), 1800);
			}
		}, 60);
	};

	const recordAndSendPatch = (activeTab: SettingsTab, patch: Record<string, unknown>) => {
		const entries = Object.entries(patch);
		if (entries.length > 0) {
			const now = Date.now();
			const newRecords: SettingsChangeRecord[] = entries.map(([key, newValue]) => {
				const oldValue = (settings as unknown as Record<string, unknown>)[key];
				const idxHit = SETTINGS_INDEX.find((e) => e.id === key);
				const label = idxHit ? t(idxHit.labelKey as never) : key;
				return { id: `${key}-${now}`, key, label, tab: activeTab, oldValue, newValue, timestamp: now };
			});
			setRecentLogs((prev) => [...newRecords, ...prev].slice(0, 30));
		}
		onSendPatch(patch);
	};

	const undoRecord = (id: string) => {
		const rec = recentLogs.find((r) => r.id === id);
		if (!rec) return;
		onSendPatch({ [rec.key]: rec.oldValue });
		setRecentLogs((prev) => prev.filter((r) => r.id !== id));
	};

	const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>, fallbackTab?: SettingsTab) => {
		if (e.key === "Escape") {
			if (searchPaletteOpen || tabSearchQuery) {
				e.preventDefault();
				e.stopPropagation();
				setSearchPaletteOpen(false);
				setTabSearchQuery("");
			}
		} else if (e.key === "ArrowDown" && searchHits.length > 0) {
			e.preventDefault();
			setSearchPaletteOpen(true);
			setSearchActiveIdx((prev) => (prev + 1) % searchHits.length);
		} else if (e.key === "ArrowUp" && searchHits.length > 0) {
			e.preventDefault();
			setSearchPaletteOpen(true);
			setSearchActiveIdx((prev) => (prev - 1 + searchHits.length) % searchHits.length);
		} else if (e.key === "Enter") {
			if (searchHits.length > 0) {
				e.preventDefault();
				const hit = searchHits[searchActiveIdx] ?? searchHits[0];
				locateRowByLabel(hit.entry.tab, hit.label);
			} else if (fallbackTab) {
				e.preventDefault();
				setViewRecent(false);
				onSelectTab(fallbackTab);
			}
		}
	};

	return {
		viewRecent,
		setViewRecent,
		recentLogs,
		clearRecentLogs: () => setRecentLogs([]),
		currentScheme,
		searchPaletteOpen,
		setSearchPaletteOpen,
		searchActiveIdx,
		setSearchActiveIdx,
		tabLabelMap,
		searchHits,
		locateRowByLabel,
		recordAndSendPatch,
		undoRecord,
		handleSearchKeyDown,
	};
}
