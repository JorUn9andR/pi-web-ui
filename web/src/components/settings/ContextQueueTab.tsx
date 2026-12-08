import { useEffect, useState } from "react";
import { FiPlus, FiX } from "react-icons/fi";
import { useT } from "../../i18n";
import { formatTokenDraft, parseTokenInput } from "../../token-input";
import type { UiSettingsState } from "../../types";
import { HintTip } from "../HintTip";
import { FieldRow } from "./FieldRow";
import { ToggleRow } from "./ToggleRow";

type ContextSlice = Pick<
	UiSettingsState,
	"softCapTokens" | "softCapByModel" | "retryMaxAttempts" | "steeringMode" | "followUpMode" | "parallelReminderEnabled"
>;

/** 智能体控制：上下文压缩预算、模型重试与队列投递策略。 */
export function ContextQueueTab({
	settings,
	onPatch,
}: {
	settings: ContextSlice;
	onPatch: (patch: Partial<ContextSlice>) => void;
}) {
	const t = useT();
	const [retryDraft, setRetryDraft] = useState<string>(String(settings.retryMaxAttempts ?? 6));
	useEffect(() => {
		setRetryDraft(String(settings.retryMaxAttempts ?? 6));
	}, [settings.retryMaxAttempts]);

	const [softCapDraft, setSoftCapDraft] = useState<string>(
		settings.softCapTokens && settings.softCapTokens > 0 ? formatTokenDraft(settings.softCapTokens) : "",
	);
	useEffect(() => {
		setSoftCapDraft(
			settings.softCapTokens && settings.softCapTokens > 0 ? formatTokenDraft(settings.softCapTokens) : "",
		);
	}, [settings.softCapTokens]);

	const [newCapModel, setNewCapModel] = useState<string>("");
	const [newCapTokens, setNewCapTokens] = useState<string>("");

	return (
		<>
			<div className="set-section">
				<div className="set-section-title">上下文预算与压缩</div>
				<FieldRow label={t("softCapTokens")} tip={t("softCapHint")} htmlFor="soft-cap-max">
					<input
						id="soft-cap-max"
						className="set-input"
						type="text"
						placeholder={t("softCapOff")}
						value={softCapDraft}
						onChange={(e) => setSoftCapDraft(e.target.value)}
						onBlur={() => {
							const n = parseTokenInput(softCapDraft);
							setSoftCapDraft(formatTokenDraft(n));
							if (n !== (settings.softCapTokens ?? 0)) onPatch({ softCapTokens: n });
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
						}}
					/>
				</FieldRow>
				<div className="set-section-title" style={{ marginTop: 14 }}>
					{t("softCapByModel")}
					<HintTip text={t("softCapByModelHint")} />
				</div>
				<div className="set-preset-save">
					<input
						className="set-input"
						placeholder={t("softCapModelId")}
						value={newCapModel}
						maxLength={200}
						onChange={(e) => setNewCapModel(e.target.value)}
					/>
					<input
						className="set-input"
						type="text"
						placeholder={t("softCapTokens")}
						value={newCapTokens}
						onChange={(e) => setNewCapTokens(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && newCapModel.trim() && parseTokenInput(newCapTokens) > 0) {
								const n = parseTokenInput(newCapTokens);
								onPatch({ softCapByModel: { ...settings.softCapByModel, [newCapModel.trim()]: n } });
								setNewCapModel("");
								setNewCapTokens("");
							}
						}}
					/>
					<button
						type="button"
						className="set-save-btn"
						disabled={!newCapModel.trim() || parseTokenInput(newCapTokens) <= 0}
						onClick={() => {
							const id = newCapModel.trim();
							const n = parseTokenInput(newCapTokens);
							if (!id || n <= 0) return;
							onPatch({ softCapByModel: { ...settings.softCapByModel, [id]: n } });
							setNewCapModel("");
							setNewCapTokens("");
						}}
					>
						<FiPlus /> {t("softCapAdd")}
					</button>
				</div>
				<div className="set-list">
					{Object.entries(settings.softCapByModel).map(([model, cap]) => (
						<div className="set-row" key={model}>
							<span className="set-row-name">{model}</span>
							<input
								className="set-input"
								type="text"
								defaultValue={formatTokenDraft(cap)}
								key={`${model}:${cap}`}
								onBlur={(e) => {
									const n = parseTokenInput(e.target.value);
									e.target.value = formatTokenDraft(n);
									const next = { ...settings.softCapByModel };
									if (n > 0) next[model] = n;
									else delete next[model];
									onPatch({ softCapByModel: next });
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") (e.target as HTMLInputElement).blur();
								}}
							/>
							<button
								type="button"
								className="chip"
								title={t("softCapRemove")}
								onClick={() => {
									const next = { ...settings.softCapByModel };
									delete next[model];
									onPatch({ softCapByModel: next });
								}}
							>
								<FiX /> {t("softCapRemove")}
							</button>
						</div>
					))}
				</div>
			</div>

			<div className="set-section">
				<div className="set-section-title">模型重试与投递队列</div>
				<FieldRow label={t("modelRetryAttempts")} tip={t("modelRetryHint")} htmlFor="model-retry-max">
					<input
						id="model-retry-max"
						className="set-input"
						type="number"
						min={0}
						max={100}
						step={1}
						value={retryDraft}
						onChange={(e) => setRetryDraft(e.target.value)}
						onBlur={() => {
							const n = Math.min(100, Math.max(0, Math.floor(Number(retryDraft) || 0)));
							setRetryDraft(String(n));
							if (n !== settings.retryMaxAttempts) onPatch({ retryMaxAttempts: n });
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
						}}
					/>
				</FieldRow>
				<ToggleRow
					title={t("steeringDeliverAll")}
					tip={t("steeringDeliverAllDesc")}
					enabled={settings.steeringMode !== "one-at-a-time"}
					onToggle={() =>
						onPatch({ steeringMode: settings.steeringMode === "one-at-a-time" ? "all" : "one-at-a-time" })
					}
				/>
				<ToggleRow
					title={t("followUpDeliverAll")}
					tip={t("followUpDeliverAllDesc")}
					enabled={settings.followUpMode !== "one-at-a-time"}
					onToggle={() =>
						onPatch({ followUpMode: settings.followUpMode === "one-at-a-time" ? "all" : "one-at-a-time" })
					}
				/>
				<ToggleRow
					title={t("parallelReminderEnabled")}
					tip={`${t("parallelReminderEnabledDesc")}\n${t("parallelReminderOffHint")}`}
					enabled={settings.parallelReminderEnabled ?? true}
					onToggle={() => onPatch({ parallelReminderEnabled: !(settings.parallelReminderEnabled ?? true) })}
				/>
			</div>
		</>
	);
}
