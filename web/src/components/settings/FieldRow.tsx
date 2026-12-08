import type { ReactNode } from "react";
import { useT } from "../../i18n";

/** 设置项行布局：单行简洁标题（细节通过鼠标跟随提示展示）+ 右侧控件。 */
export function FieldRow({
	label,
	tip,
	risk,
	recover,
	htmlFor,
	children,
}: {
	label: string;
	tip?: string;
	risk?: "warn" | "danger";
	recover?: string;
	htmlFor?: string;
	children: ReactNode;
}) {
	const t = useT();
	return (
		<div
			className="set-row set-field-row"
			data-tip-text={tip || undefined}
			data-tip-risk={risk}
			data-tip-recover={recover}
		>
			<label className="set-row-name" htmlFor={htmlFor}>
				<span>{label}</span>
				{risk && (
					<span className={`settings-risk-tag${risk === "danger" ? " is-danger" : ""}`}>
						{risk === "danger" ? t("settingsRiskDanger") : t("settingsRiskWarn")}
					</span>
				)}
			</label>
			{children}
		</div>
	);
}
