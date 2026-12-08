import type { ReactNode } from "react";
import { useOverlayZIndex } from "../../overlay-stack";
import type { SettingIndexEntry } from "./settings-index";
import type { SettingsTab } from "./types";

export interface ResolvedSearchHit {
	entry: SettingIndexEntry;
	label: string;
	desc: string;
	path: string;
}

function highlightMatch(text: string, query: string): ReactNode {
	const q = query.trim();
	if (!q) return text;
	const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const parts = text.split(new RegExp(`(${escaped})`, "gi"));
	return parts.map((part, idx) =>
		part.toLowerCase() === q.toLowerCase() ? (
			<mark key={idx} className="settings-search-mark">
				{part}
			</mark>
		) : (
			part
		),
	);
}

/** 细粒度设置搜索浮层：展示所属分组路径、高亮命中关键词、支持键盘上下选择与点击定位。 */
export function SettingsSearchPalette({
	open,
	query,
	hits,
	activeIndex,
	onSelect,
	onHoverIndex,
}: {
	open: boolean;
	query: string;
	hits: ResolvedSearchHit[];
	activeIndex: number;
	onSelect: (tab: SettingsTab, label: string) => void;
	onHoverIndex: (idx: number) => void;
}) {
	const zIndex = useOverlayZIndex(open);
	if (!open || !query.trim()) return null;

	return (
		<div className="settings-search-palette" style={{ zIndex }} role="listbox">
			{hits.length === 0 ? (
				<div className="settings-search-palette-empty">未找到与「{query}」匹配的设置细节</div>
			) : (
				hits.map((hit, idx) => (
					<button
						key={hit.entry.id}
						type="button"
						role="option"
						aria-selected={idx === activeIndex}
						className={`settings-search-hit${idx === activeIndex ? " active" : ""}`}
						onMouseEnter={() => onHoverIndex(idx)}
						onClick={() => onSelect(hit.entry.tab, hit.label)}
					>
						<div className="settings-search-hit-path">{highlightMatch(hit.path, query)}</div>
						<div className="settings-search-hit-title">
							<span>{highlightMatch(hit.label, query)}</span>
							{hit.entry.risk === "danger" && <span className="settings-risk-tag is-danger">高风险</span>}
							{hit.entry.risk === "warn" && <span className="settings-risk-tag">注意</span>}
						</div>
						{hit.desc && <div className="settings-search-hit-desc">{highlightMatch(hit.desc, query)}</div>}
					</button>
				))
			)}
		</div>
	);
}
