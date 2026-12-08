import { useT } from "../../i18n";
import type { SettingsChangeRecord } from "./settings-index";
import type { SettingsTab } from "./types";

function formatValue(val: unknown, t: (key: never) => string): string {
	if (typeof val === "boolean") return val ? t("settingsValueOn" as never) : t("settingsValueOff" as never);
	if (val === undefined || val === null || val === "") return t("settingsValueDefault" as never);
	if (typeof val === "object") return JSON.stringify(val);
	return String(val);
}

function formatAge(ts: number, t: (key: never) => string): string {
	const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
	if (diffSec < 60) return t("settingsJustNow" as never);
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m`;
	return `${Math.floor(diffMin / 60)}h`;
}

/** 独立「最近修改」视图：避免放在各分组顶部导致选项发生位移。 */
export function RecentChangesTab({
	records,
	tabLabels,
	onLocate,
	onUndo,
	onClear,
}: {
	records: SettingsChangeRecord[];
	tabLabels: Record<string, string>;
	onLocate: (tab: SettingsTab, label: string) => void;
	onUndo: (id: string) => void;
	onClear: () => void;
}) {
	const t = useT();
	return (
		<div className="set-section settings-recent-view">
			<div
				className="set-section-title"
				style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}
			>
				<span>最近修改记录 ({records.length})</span>
				{records.length > 0 && (
					<button type="button" className="settings-text-link" onClick={onClear}>
						清空记录
					</button>
				)}
			</div>
			{records.length === 0 ? (
				<div className="set-empty">本次会话暂无设置变更；修改任意开关或参数后会记录在此。</div>
			) : (
				<div className="set-list-flat">
					{records.map((rec) => (
						<div key={rec.id} className="set-row settings-recent-row">
							<div className="set-row-info">
								<div className="set-row-name">
									<span>{rec.label}</span>
									<span className="settings-recent-path">{tabLabels[rec.tab] ?? rec.tab}</span>
									<span className="settings-recent-diff">
										{formatValue(rec.oldValue, t as never)} → {formatValue(rec.newValue, t as never)}
									</span>
									<span className="settings-recent-time">{formatAge(rec.timestamp, t as never)}</span>
								</div>
							</div>
							<div className="settings-recent-actions">
								<button type="button" className="settings-text-link" onClick={() => onLocate(rec.tab, rec.label)}>
									定位
								</button>
								<button type="button" className="settings-text-link" onClick={() => onUndo(rec.id)}>
									撤销
								</button>
							</div>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
