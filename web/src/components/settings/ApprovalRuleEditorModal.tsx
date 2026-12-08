import { useEffect, useMemo, useState } from "react";
import { FiAlertCircle, FiCheckCircle, FiShield, FiX } from "react-icons/fi";
import { isZhLocale, useI18n, useT } from "../../i18n";
import { useOverlayZIndex } from "../../overlay-stack";
import { useEscapeKey } from "../../shortcut-stack";
import type { UiApprovalRule } from "../../types";

const TOOL_PRESETS = ["bash", "write", "edit", "read", "phone", "*"] as const;

export interface ApprovalRuleEditorModalProps {
	draft: UiApprovalRule;
	isNew: boolean;
	onChange: (next: UiApprovalRule) => void;
	onClose: () => void;
	onSave: (rule: UiApprovalRule) => void;
	onReset?: (id: string) => void;
	onDelete?: (id: string) => void;
}

export function ApprovalRuleEditorModal({
	draft,
	isNew,
	onChange,
	onClose,
	onSave,
	onReset,
	onDelete,
}: ApprovalRuleEditorModalProps) {
	const t = useT();
	const { locale } = useI18n();
	const overlayZIndex = useOverlayZIndex(true);

	const [toolInput, setToolInput] = useState("");
	const [langTab, setLangTab] = useState<"zh" | "en">(() => (isZhLocale(locale) ? "zh" : "en"));
	const [error, setError] = useState<string | null>(null);
	const [confirmDanger, setConfirmDanger] = useState(false);

	useEffect(() => {
		setConfirmDanger(false);
		setError(null);
		setToolInput("");
	}, [draft.id]);

	useEscapeKey(onClose, true);

	const regexStatus = useMemo(() => {
		if (draft.match === "outside_workspace") {
			return { ok: true as const, msg: "" };
		}
		if (!draft.value.trim()) {
			return { ok: false as const, msg: t("approvalRulePatternEmpty") };
		}
		if (draft.match === "regex") {
			try {
				new RegExp(draft.value);
				return { ok: true as const, msg: t("approvalRuleRegexValid") };
			} catch (err) {
				return { ok: false as const, msg: t("approvalRuleRegexInvalid", { msg: (err as Error).message }) };
			}
		}
		return { ok: true as const, msg: "" };
	}, [draft.match, draft.value, t]);

	const hasEnContent = Boolean((draft.labelEn ?? "").trim() || (draft.reasonEn ?? "").trim());
	const hasZhContent = Boolean((draft.label ?? "").trim() || (draft.reason ?? "").trim());

	const addTool = (raw: string) => {
		const cleaned = raw
			.split(",")
			.map((x) => x.trim().toLowerCase())
			.filter(Boolean);
		if (cleaned.length === 0) return;
		if (cleaned.includes("*")) {
			onChange({ ...draft, tools: ["*"] });
			return;
		}
		const base = draft.tools.filter((x) => x !== "*");
		const merged = Array.from(new Set([...base, ...cleaned]));
		onChange({ ...draft, tools: merged.length > 0 ? merged : ["*"] });
	};

	const removeTool = (tool: string) => {
		const next = draft.tools.filter((x) => x !== tool);
		onChange({ ...draft, tools: next.length > 0 ? next : ["*"] });
	};

	const togglePresetTool = (preset: string) => {
		if (preset === "*") {
			onChange({ ...draft, tools: ["*"] });
			return;
		}
		if (draft.tools.includes(preset)) {
			removeTool(preset);
		} else {
			const base = draft.tools.filter((x) => x !== "*");
			onChange({ ...draft, tools: [...base, preset] });
		}
	};

	const commitToolInput = () => {
		if (!toolInput.trim()) return;
		addTool(toolInput);
		setToolInput("");
	};

	const handleSave = () => {
		let nextDraft = draft;
		if (toolInput.trim()) {
			const cleaned = toolInput
				.split(",")
				.map((x) => x.trim().toLowerCase())
				.filter(Boolean);
			if (cleaned.length > 0) {
				const tools = cleaned.includes("*")
					? ["*"]
					: Array.from(new Set([...draft.tools.filter((x) => x !== "*"), ...cleaned]));
				nextDraft = { ...draft, tools: tools.length > 0 ? tools : ["*"] };
				onChange(nextDraft);
			}
			setToolInput("");
		}

		if (!nextDraft.label.trim()) {
			setError(t("approvalRuleLabelRequired"));
			setLangTab("zh");
			return;
		}
		if (nextDraft.match === "regex") {
			try {
				new RegExp(nextDraft.value);
			} catch (err) {
				setError(t("approvalRuleRegexInvalid", { msg: (err as Error).message }));
				return;
			}
		}
		setError(null);
		onSave(nextDraft);
	};

	const titleName = isZhLocale(locale) ? draft.label : draft.labelEn || draft.label;
	const isBuiltin = draft.builtin === true;

	return (
		<div className="modal-backdrop ar-modal-backdrop" style={{ zIndex: overlayZIndex }} onClick={onClose}>
			<div
				className="modal ar-modal"
				role="dialog"
				aria-modal="true"
				aria-label={isNew ? t("approvalRuleNew") : t("approvalRuleEdit")}
				onClick={(e) => e.stopPropagation()}
			>
				<div className="ar-modal-head">
					<div className="ar-modal-head-left">
						<span className="ar-modal-icon" aria-hidden="true">
							<FiShield />
						</span>
						<div className="ar-modal-title-wrap">
							<h2 className="ar-modal-title">
								{isNew ? t("approvalRuleNew") : `${t("approvalRuleEdit")}${titleName ? ` · ${titleName}` : ""}`}
							</h2>
							<div className="ar-modal-sub">
								<span>{draft.id}</span>
								{isBuiltin && <span className="ar-builtin-tag">{t("approvalRuleBuiltin")}</span>}
							</div>
						</div>
					</div>
					<div className="ar-modal-head-right">
						<button
							type="button"
							role="switch"
							aria-checked={draft.enabled}
							className={`ar-switch${draft.enabled ? " on" : ""}`}
							onClick={() => onChange({ ...draft, enabled: !draft.enabled })}
						>
							<span className="ar-switch-track" aria-hidden="true" />
							<span>{draft.enabled ? t("settingsEnabled") : t("settingsDisabled")}</span>
						</button>
						<button type="button" className="ar-close-btn" aria-label={t("close")} onClick={onClose}>
							<FiX />
						</button>
					</div>
				</div>

				<div className="ar-modal-body">
					{/* 01 · 命中动作 */}
					<div className="ar-section">
						<div className="ar-section-kicker">{t("approvalRuleSectionAction")}</div>
						<div className="ar-action-seg" role="radiogroup" aria-label={t("approvalRuleActionLabel")}>
							{(
								[
									{ id: "ask", label: t("approvalRuleActionAsk") },
									{ id: "deny", label: t("approvalRuleActionDeny") },
									{ id: "allow", label: t("approvalRuleActionAllow") },
								] as const
							).map((opt) => (
								<button
									key={opt.id}
									type="button"
									role="radio"
									aria-checked={draft.action === opt.id}
									className={`ar-action-opt ${opt.id}${draft.action === opt.id ? " active" : ""}`}
									onClick={() => onChange({ ...draft, action: opt.id })}
								>
									<span className="ar-action-dot" aria-hidden="true" />
									<span>{opt.label}</span>
								</button>
							))}
						</div>
					</div>

					<div className="ar-divider" />

					{/* 02 · 触发条件 */}
					<div className="ar-section">
						<div className="ar-section-kicker">{t("approvalRuleSectionCondition")}</div>

						<div className="ar-field">
							<div className="ar-field-head">
								<label className="ar-field-label" htmlFor="ar-tool-input">
									{t("approvalRuleTools")}
								</label>
								<span className="ar-field-hint">{t("approvalRuleToolsTip")}</span>
							</div>
							<div className="ar-tool-box">
								{draft.tools.map((tool) => (
									<span key={tool} className="ar-tool-chip">
										<span>{tool}</span>
										<button
											type="button"
											className="ar-tool-chip-rm"
											aria-label={`${t("approvalRuleDelete")} ${tool}`}
											onClick={() => removeTool(tool)}
										>
											<FiX />
										</button>
									</span>
								))}
								<input
									id="ar-tool-input"
									className="ar-tool-inline-input"
									value={toolInput}
									placeholder={t("approvalRuleToolsInputPlaceholder")}
									onChange={(e) => setToolInput(e.target.value)}
									onBlur={commitToolInput}
									onKeyDown={(e) => {
										if (e.key === "Enter" || e.key === ",") {
											e.preventDefault();
											commitToolInput();
										} else if (e.key === "Backspace" && !toolInput && draft.tools.length > 1) {
											removeTool(draft.tools[draft.tools.length - 1]);
										}
									}}
								/>
							</div>
							<div className="ar-tool-presets">
								<span className="ar-field-hint">{t("approvalRuleToolsCommon")}</span>
								{TOOL_PRESETS.map((preset) => (
									<button
										key={preset}
										type="button"
										className={`ar-tool-preset${draft.tools.includes(preset) ? " selected" : ""}`}
										onClick={() => togglePresetTool(preset)}
									>
										{preset === "*" ? t("approvalRuleToolsAll") : preset}
									</button>
								))}
							</div>
						</div>

						<div className="ar-grid-2">
							<div className="ar-field">
								<label className="ar-field-label" htmlFor="ar-field-select">
									{t("approvalRuleField")}
								</label>
								<select
									id="ar-field-select"
									className="ar-select"
									value={draft.field}
									onChange={(e) =>
										onChange({
											...draft,
											field: e.target.value as "command" | "path" | "params",
										})
									}
								>
									<option value="command">{t("approvalRuleFieldCommand")}</option>
									<option value="path">{t("approvalRuleFieldPath")}</option>
									<option value="params">{t("approvalRuleFieldParams")}</option>
								</select>
							</div>
							<div className="ar-field">
								<label className="ar-field-label" htmlFor="ar-match-select">
									{t("approvalRuleMatch")}
								</label>
								<select
									id="ar-match-select"
									className="ar-select"
									value={draft.match}
									onChange={(e) =>
										onChange({
											...draft,
											match: e.target.value as "regex" | "glob" | "contains" | "prefix" | "outside_workspace",
										})
									}
								>
									<option value="regex">{t("approvalRuleMatchRegex")}</option>
									<option value="glob">{t("approvalRuleMatchGlob")}</option>
									<option value="contains">{t("approvalRuleMatchContains")}</option>
									<option value="prefix">{t("approvalRuleMatchPrefix")}</option>
									<option value="outside_workspace">{t("approvalRuleMatchOutsideWs")}</option>
								</select>
							</div>
						</div>

						{draft.match === "outside_workspace" ? (
							<div className="ar-auto-box">{t("approvalRuleOutsideWsAutoHint")}</div>
						) : (
							<div className="ar-field">
								<div className="ar-field-head">
									<label className="ar-field-label" htmlFor="ar-value-input">
										{t("approvalRuleValue")}
									</label>
									{regexStatus.msg && (
										<span className={`ar-regex-status ${regexStatus.ok ? "ok" : "err"}`}>
											{regexStatus.ok ? <FiCheckCircle /> : <FiAlertCircle />}
											<span>{regexStatus.msg}</span>
										</span>
									)}
								</div>
								<input
									id="ar-value-input"
									className="ar-input mono"
									value={draft.value}
									placeholder={t("approvalRuleValuePlaceholder")}
									onChange={(e) => {
										setError(null);
										onChange({ ...draft, value: e.target.value });
									}}
								/>
							</div>
						)}
					</div>

					<div className="ar-divider" />

					{/* 03 · 名称与拦截说明 */}
					<div className="ar-section">
						<div className="ar-section-kicker-row">
							<span className="ar-section-kicker">{t("approvalRuleSectionDetails")}</span>
							<div className="ar-lang-tabs" role="tablist">
								<button
									type="button"
									role="tab"
									aria-selected={langTab === "zh"}
									className={`ar-lang-tab${langTab === "zh" ? " active" : ""}`}
									onClick={() => setLangTab("zh")}
								>
									<span>{t("approvalRuleLangZh")}</span>
									{hasZhContent && <span className="ar-lang-dot" aria-hidden="true" />}
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={langTab === "en"}
									className={`ar-lang-tab${langTab === "en" ? " active" : ""}`}
									onClick={() => setLangTab("en")}
								>
									<span>{t("approvalRuleLangEn")}</span>
									{hasEnContent && <span className="ar-lang-dot" aria-hidden="true" />}
								</button>
							</div>
						</div>

						{langTab === "zh" ? (
							<>
								<div className="ar-field">
									<label className="ar-field-label" htmlFor="ar-label-zh">
										{t("approvalRuleNameShort")} <span className="ar-req">*</span>
									</label>
									<input
										id="ar-label-zh"
										className="ar-input"
										value={draft.label}
										placeholder={t("approvalRuleLabelPlaceholder")}
										onChange={(e) => {
											setError(null);
											onChange({ ...draft, label: e.target.value });
										}}
									/>
								</div>
								<div className="ar-field">
									<label className="ar-field-label" htmlFor="ar-reason-zh">
										{t("approvalRuleReasonShort")}
									</label>
									<textarea
										id="ar-reason-zh"
										className="ar-textarea"
										rows={2}
										value={draft.reason ?? ""}
										placeholder={t("approvalRuleReasonPlaceholder")}
										onChange={(e) => onChange({ ...draft, reason: e.target.value })}
									/>
								</div>
							</>
						) : (
							<>
								<div className="ar-field">
									<label className="ar-field-label" htmlFor="ar-label-en">
										{t("approvalRuleLabelEn")}
									</label>
									<input
										id="ar-label-en"
										className="ar-input"
										value={draft.labelEn ?? ""}
										placeholder="e.g. Block dangerous Docker commands"
										onChange={(e) => onChange({ ...draft, labelEn: e.target.value })}
									/>
								</div>
								<div className="ar-field">
									<label className="ar-field-label" htmlFor="ar-reason-en">
										{t("approvalRuleReasonEn")}
									</label>
									<textarea
										id="ar-reason-en"
										className="ar-textarea"
										rows={2}
										value={draft.reasonEn ?? ""}
										placeholder="e.g. Detected docker image/container removal"
										onChange={(e) => onChange({ ...draft, reasonEn: e.target.value })}
									/>
								</div>
							</>
						)}
					</div>

					{error && (
						<div className="ar-error" role="alert">
							<FiAlertCircle />
							<span>{error}</span>
						</div>
					)}
				</div>

				<div className="ar-modal-footer">
					<div className="ar-modal-footer-left">
						{!isNew && isBuiltin && onReset && (
							<button
								type="button"
								className={`ar-ghost-danger${confirmDanger ? " confirm" : ""}`}
								onClick={() => {
									if (confirmDanger) {
										onReset(draft.id);
										onClose();
									} else {
										setConfirmDanger(true);
									}
								}}
							>
								{confirmDanger ? t("uninstallConfirm") : t("approvalRuleReset")}
							</button>
						)}
						{!isNew && !isBuiltin && onDelete && (
							<button
								type="button"
								className={`ar-ghost-danger${confirmDanger ? " confirm" : ""}`}
								onClick={() => {
									if (confirmDanger) {
										onDelete(draft.id);
										onClose();
									} else {
										setConfirmDanger(true);
									}
								}}
							>
								{confirmDanger ? t("uninstallConfirm") : t("approvalRuleDelete")}
							</button>
						)}
					</div>
					<div className="ar-modal-footer-right">
						<button type="button" className="btn" onClick={onClose}>
							{t("cancel")}
						</button>
						<button type="button" className="btn btn-primary" onClick={handleSave}>
							{t("save")}
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}
