import type { MouseEvent, ReactNode } from "react";
import { useT } from "../../i18n";

/** 设置项开关行：整行高亮（开）/ 整行虚化（关），细节通过跟随悬浮提示展示。 */
export function ToggleRow({
	title,
	subtitle,
	tip,
	risk,
	recover,
	enabled,
	onToggle,
	action,
	disabled,
	onInfoClick,
	infoTitle,
}: {
	title: ReactNode;
	subtitle?: string;
	tip?: string;
	risk?: "warn" | "danger";
	recover?: string;
	enabled: boolean;
	onToggle: () => void;
	action?: ReactNode;
	disabled?: boolean;
	onInfoClick?: () => void;
	infoTitle?: string;
}) {
	const t = useT();
	const tipText = [subtitle, tip].filter(Boolean).join(" · ");

	const handleRowClick = (e: MouseEvent<HTMLDivElement>) => {
		if (disabled) return;
		const target = e.target as HTMLElement | null;
		if (target?.closest("button, a, input, select, textarea, label")) return;
		onToggle();
	};

	return (
		<div
			className={`set-row is-toggle ${enabled ? "is-on" : "is-off"}${disabled ? " is-disabled" : ""}`}
			data-tip-text={tipText || undefined}
			data-tip-risk={risk}
			data-tip-recover={recover}
			onClick={handleRowClick}
		>
			<div
				className={`set-row-info${onInfoClick ? " clickable" : ""}`}
				onClick={
					onInfoClick
						? (e) => {
								e.stopPropagation();
								onInfoClick();
							}
						: undefined
				}
				title={infoTitle}
				style={onInfoClick ? { cursor: "pointer" } : undefined}
			>
				<div className="set-row-name">
					<span>{title}</span>
					{risk && (
						<span className={`settings-risk-tag${risk === "danger" ? " is-danger" : ""}`}>
							{risk === "danger" ? t("settingsRiskDanger") : t("settingsRiskWarn")}
						</span>
					)}
				</div>
			</div>
			{action}
			<button
				type="button"
				className={`set-switch ${enabled ? "on" : ""}`}
				role="switch"
				aria-label={typeof title === "string" ? title : undefined}
				aria-checked={enabled}
				disabled={disabled}
				title={enabled ? t("settingsEnabled") : t("settingsDisabled")}
				onClick={(e) => {
					e.stopPropagation();
					if (!disabled) onToggle();
				}}
			>
				<span className="set-switch-knob" />
				<span className="set-switch-state">{enabled ? t("settingsEnabled") : t("settingsDisabled")}</span>
			</button>
		</div>
	);
}
