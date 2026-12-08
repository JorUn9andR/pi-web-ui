import { useEffect, useState } from "react";
import { FiCheck, FiCircle } from "react-icons/fi";
import { useT } from "../../i18n";
import { clearPromptHistory, loadPromptHistorySettings, savePromptHistorySettings } from "../../prompt-history";

/** 设置页「输入历史」子视图：无框极简列表，管理本地历史条数、字符上限与清空确认。 */
export function PromptHistoryTab({ phCount, onRefreshCount }: { phCount: number; onRefreshCount: () => void }) {
	const t = useT();
	const [phSettings, setPhSettings] = useState(() => loadPromptHistorySettings());
	const [phClearConfirm, setPhClearConfirm] = useState(false);

	useEffect(() => {
		if (!phClearConfirm) return;
		const id = window.setTimeout(() => setPhClearConfirm(false), 3000);
		return () => window.clearTimeout(id);
	}, [phClearConfirm]);

	return (
		<>
			<div className="prompt-d-list">
				<div className="prompt-d-item">
					<div className="prompt-d-row" style={{ cursor: "default" }}>
						<span className="prompt-d-main">
							<span className="prompt-d-name">{t("promptHistoryMax")}</span>
							<span className="prompt-d-desc">{t("promptHistoryMaxHint")}</span>
						</span>
						<input
							id="ph-max"
							className="prompt-d-tpl-input"
							style={{ flex: "none", width: 64, textAlign: "center" }}
							type="number"
							min={1}
							max={500}
							step={1}
							value={String(phSettings.maxEntries)}
							onChange={(e) => {
								const v = Math.floor(Number(e.target.value) || 0);
								setPhSettings({ ...phSettings, maxEntries: v });
							}}
							onBlur={() => {
								const norm = { ...phSettings };
								if (!Number.isFinite(norm.maxEntries) || norm.maxEntries < 1) norm.maxEntries = 1;
								if (norm.maxEntries > 500) norm.maxEntries = 500;
								norm.maxEntries = Math.floor(norm.maxEntries);
								setPhSettings(norm);
								savePromptHistorySettings(norm);
								onRefreshCount();
							}}
						/>
					</div>
				</div>

				<div className={`prompt-d-item${phSettings.charLimitEnabled ? "" : " off"}`}>
					<div
						className="prompt-d-row"
						role="switch"
						aria-checked={phSettings.charLimitEnabled}
						tabIndex={0}
						onClick={() => {
							const next = { ...phSettings, charLimitEnabled: !phSettings.charLimitEnabled };
							setPhSettings(next);
							savePromptHistorySettings(next);
							onRefreshCount();
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								const next = { ...phSettings, charLimitEnabled: !phSettings.charLimitEnabled };
								setPhSettings(next);
								savePromptHistorySettings(next);
								onRefreshCount();
							}
						}}
					>
						<span className="prompt-d-state">{phSettings.charLimitEnabled ? <FiCheck /> : <FiCircle />}</span>
						<span className="prompt-d-main">
							<span className="prompt-d-name">{t("promptHistoryCharLimit")}</span>
							<span className="prompt-d-desc">{t("promptHistoryCharLimitHint")}</span>
						</span>
						{phSettings.charLimitEnabled && (
							<input
								id="ph-char-limit"
								className="prompt-d-tpl-input"
								style={{ flex: "none", width: 76, textAlign: "center" }}
								type="number"
								min={100}
								max={20000}
								step={100}
								placeholder={t("promptHistoryCharLimitPlaceholder")}
								value={String(phSettings.charLimit)}
								onClick={(e) => e.stopPropagation()}
								onChange={(e) => {
									const v = Math.floor(Number(e.target.value) || 0);
									setPhSettings({ ...phSettings, charLimit: v });
								}}
								onBlur={() => {
									let v = Math.floor(Number(phSettings.charLimit) || 0);
									if (!Number.isFinite(v) || v < 100) v = 100;
									if (v > 20000) v = 20000;
									const norm = { ...phSettings, charLimit: v };
									setPhSettings(norm);
									savePromptHistorySettings(norm);
									onRefreshCount();
								}}
							/>
						)}
					</div>
				</div>
			</div>

			<div className="prompt-d-foot" style={{ justifyContent: "space-between", alignItems: "center" }}>
				<span className="prompt-d-desc">
					{phCount === 0 ? t("promptHistoryEmpty") : t("promptHistoryCount", { n: String(phCount) })}
				</span>
				<button
					type="button"
					className="prompt-d-link"
					style={phClearConfirm ? { color: "var(--red)" } : undefined}
					disabled={phCount === 0}
					title={phCount === 0 ? t("promptHistoryEmpty") : t("promptHistoryClear")}
					onClick={() => {
						if (!phClearConfirm) {
							setPhClearConfirm(true);
							return;
						}
						clearPromptHistory();
						setPhClearConfirm(false);
						onRefreshCount();
					}}
				>
					{phClearConfirm ? t("promptHistoryClearConfirm") : t("promptHistoryClear")}
				</button>
			</div>
		</>
	);
}
