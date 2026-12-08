import { FiClock } from "react-icons/fi";
import type { SettingsTab } from "./types";
import type { SettingsTabDef } from "./use-settings-nav";
import { GROUP_KEYS, TAB_GROUPS } from "./use-settings-nav";

/** 设置面板左侧极简文字导航栏：含独立「最近修改」入口与功能域分组。 */
export function SettingsNavRail({
	railRef,
	tabSearchQuery,
	filteredTabs,
	tabs,
	activeTab,
	viewRecent,
	recentCount,
	groupLabels,
	emptyLabel,
	onSelectRecent,
	onSelectTab,
}: {
	railRef: React.RefObject<HTMLElement | null>;
	tabSearchQuery: string;
	filteredTabs: SettingsTabDef[];
	tabs: SettingsTabDef[];
	activeTab: SettingsTab;
	viewRecent: boolean;
	recentCount: number;
	groupLabels: Record<string, string>;
	emptyLabel: string;
	onSelectRecent: () => void;
	onSelectTab: (tab: SettingsTab) => void;
}) {
	const renderTabBtn = (tb: SettingsTabDef) => {
		const isActive = !viewRecent && activeTab === tb.id;
		return (
			<button
				key={tb.id}
				type="button"
				data-tab={tb.id}
				className={`settings-tab${isActive ? " active" : ""}`}
				aria-current={isActive ? "true" : undefined}
				title={tb.hint ?? tb.label}
				onClick={() => onSelectTab(tb.id)}
			>
				<span className="settings-tab-icon">{tb.icon}</span>
				<span className="settings-tab-label">{tb.label}</span>
				{tb.count !== undefined && <span className="set-count">{tb.count}</span>}
				{tb.dot && <span className="update-dot" style={{ marginLeft: 4 }} />}
			</button>
		);
	};

	const query = tabSearchQuery.trim().toLowerCase();
	const recentMatches = query.length > 0 && ("最近修改".includes(query) || "recent".includes(query));
	const recentBtn = (
		<button
			key="recent"
			type="button"
			data-tab="recent"
			className={`settings-tab${viewRecent ? " active" : ""}`}
			onClick={onSelectRecent}
		>
			<span className="settings-tab-icon">
				<FiClock />
			</span>
			<span className="settings-tab-label">最近修改</span>
			{recentCount > 0 && <span className="set-count">{recentCount}</span>}
		</button>
	);

	return (
		<nav className="settings-rail" ref={railRef}>
			{!query && <div className="settings-group">{recentBtn}</div>}
			{query ? (
				filteredTabs.length > 0 || recentMatches ? (
					<>
						{recentMatches && recentBtn}
						{filteredTabs.map(renderTabBtn)}
					</>
				) : (
					<div className="settings-search-empty">{emptyLabel}</div>
				)
			) : (
				GROUP_KEYS.map((grpKey) => {
					const grpTabs = tabs.filter((tb) => (TAB_GROUPS[tb.id] ?? "ui") === grpKey);
					if (grpTabs.length === 0) return null;
					return (
						<div key={grpKey} className="settings-group">
							<div className="settings-group-title">{groupLabels[grpKey]}</div>
							{grpTabs.map(renderTabBtn)}
						</div>
					);
				})
			)}
		</nav>
	);
}
