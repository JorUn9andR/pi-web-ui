import { useState } from "react";
import {
	FiCheck,
	FiChevronDown,
	FiChevronUp,
	FiCircle,
	FiEdit3,
	FiEye,
	FiPlus,
	FiRefreshCw,
	FiTrash2,
} from "react-icons/fi";
import { appSend } from "../../app-globals";
import { isZhLocale, useI18n, useT } from "../../i18n";
import type { UiApprovalRule } from "../../types";
import { randomUuid } from "../../uuid";
import { HintTip } from "../HintTip";
import { ApprovalRuleEditorModal } from "./ApprovalRuleEditorModal";

/** 设置页「工具审批规则」Tab：无框极简列表，整行点击开关，图标原地折叠详情。 */
export function ApprovalRulesTab({ approvalRules }: { approvalRules?: UiApprovalRule[] }) {
	const t = useT();
	const { locale } = useI18n();
	const rules = approvalRules ?? [];

	const [openRuleId, setOpenRuleId] = useState<string | null>(null);
	const [ruleDraft, setRuleDraft] = useState<UiApprovalRule | null>(null);
	const [ruleIsNew, setRuleIsNew] = useState(false);
	const [confirmRuleDelete, setConfirmRuleDelete] = useState<string | null>(null);
	const [confirmRuleReset, setConfirmRuleReset] = useState<string | null>(null);

	return (
		<div className="prompt-d-page">
			<div className="prompt-d-top">
				<div className="prompt-d-top-left">
					<h3 className="prompt-d-title">{t("settingsApprovalRules")}</h3>
					<span className="prompt-d-meta">{rules.length}</span>
					<HintTip text={t("settingsApprovalRulesDesc")} />
				</div>
				<div className="prompt-d-top-icons">
					<button
						type="button"
						className="prompt-d-ico"
						title={t("approvalRuleNew")}
						onClick={() => {
							setRuleDraft({
								id: `custom.${randomUuid().slice(0, 8)}`,
								enabled: true,
								tools: ["bash"],
								field: "command",
								match: "regex",
								value: "",
								action: "ask",
								label: "",
								labelEn: "",
								reason: "",
								reasonEn: "",
							});
							setRuleIsNew(true);
						}}
					>
						<FiPlus />
					</button>
				</div>
			</div>

			{ruleDraft && (
				<ApprovalRuleEditorModal
					draft={ruleDraft}
					isNew={ruleIsNew}
					onChange={setRuleDraft}
					onClose={() => setRuleDraft(null)}
					onSave={(rule) => {
						appSend({ type: "save_approval_rule", rule });
						setRuleDraft(null);
					}}
					onReset={(id) => appSend({ type: "reset_builtin_approval_rule", id })}
					onDelete={(id) => appSend({ type: "delete_approval_rule", id })}
				/>
			)}

			{rules.length === 0 ? (
				<p className="set-hint">{t("approvalRuleEmpty")}</p>
			) : (
				<div className="prompt-d-list">
					{rules.map((rule, idx) => {
						const isBuiltin = rule.builtin === true;
						const open = openRuleId === rule.id;
						const label = isZhLocale(locale) ? rule.label : rule.labelEn || rule.label;
						const reason = isZhLocale(locale) ? rule.reason : rule.reasonEn || rule.reason;
						const actionText =
							rule.action === "deny"
								? t("approvalRuleActionDeny")
								: rule.action === "allow"
									? t("approvalRuleActionAllow")
									: t("approvalRuleActionAsk");
						const actionColor =
							rule.action === "deny" ? "var(--red)" : rule.action === "allow" ? "var(--green)" : "var(--amber)";
						const summary = [
							rule.tools.join(", "),
							rule.match !== "outside_workspace" ? rule.value : t("approvalRuleMatchOutsideWs"),
						]
							.filter(Boolean)
							.join(" · ");

						return (
							<div className={`prompt-d-item${rule.enabled ? "" : " off"}${open ? " expanded" : ""}`} key={rule.id}>
								<div
									className="prompt-d-row"
									role="switch"
									aria-checked={rule.enabled}
									tabIndex={0}
									title={rule.enabled ? t("settingsEnabled") : t("settingsDisabled")}
									onClick={() =>
										appSend({
											type: "save_approval_rule",
											rule: { ...rule, enabled: !rule.enabled },
										})
									}
									onKeyDown={(e) => {
										if (e.key === "Enter" || e.key === " ") {
											e.preventDefault();
											appSend({
												type: "save_approval_rule",
												rule: { ...rule, enabled: !rule.enabled },
											});
										}
									}}
								>
									<span className="prompt-d-state">{rule.enabled ? <FiCheck /> : <FiCircle />}</span>
									<span className="prompt-d-main">
										<span className="prompt-d-flag" style={{ color: actionColor }}>
											{actionText}
										</span>
										<span className="prompt-d-name">{label}</span>
										<span className="prompt-d-desc">{summary}</span>
									</span>
									<span className="prompt-d-row-actions" onClick={(e) => e.stopPropagation()}>
										{!isBuiltin && (
											<span className="prompt-d-reorder">
												<button
													type="button"
													className="prompt-d-ico"
													disabled={idx === 0}
													title={t("approvalRuleMoveUp")}
													onClick={() => {
														const list = [...rules];
														const temp = list[idx - 1];
														list[idx - 1] = list[idx];
														list[idx] = temp;
														appSend({ type: "save_approval_rules", rules: list });
													}}
												>
													<FiChevronUp />
												</button>
												<button
													type="button"
													className="prompt-d-ico"
													disabled={idx === rules.length - 1}
													title={t("approvalRuleMoveDown")}
													onClick={() => {
														const list = [...rules];
														const temp = list[idx + 1];
														list[idx + 1] = list[idx];
														list[idx] = temp;
														appSend({ type: "save_approval_rules", rules: list });
													}}
												>
													<FiChevronDown />
												</button>
											</span>
										)}
										{isBuiltin &&
											(confirmRuleReset === rule.id ? (
												<button
													type="button"
													className="set-uninstall confirm"
													onClick={() => {
														appSend({ type: "reset_builtin_approval_rule", id: rule.id });
														setConfirmRuleReset(null);
													}}
												>
													{t("uninstallConfirm")}
												</button>
											) : (
												<button
													type="button"
													className="prompt-d-ico"
													title={t("approvalRuleReset")}
													onClick={() => setConfirmRuleReset(rule.id)}
												>
													<FiRefreshCw />
												</button>
											))}
										<button
											type="button"
											className="prompt-d-ico"
											title={t("approvalRuleEdit")}
											onClick={() => {
												setRuleDraft({ ...rule, tools: [...rule.tools] });
												setRuleIsNew(false);
											}}
										>
											<FiEdit3 />
										</button>
										{!isBuiltin &&
											(confirmRuleDelete === rule.id ? (
												<button
													type="button"
													className="set-uninstall confirm"
													onClick={() => {
														appSend({ type: "delete_approval_rule", id: rule.id });
														setConfirmRuleDelete(null);
													}}
												>
													{t("uninstallConfirm")}
												</button>
											) : (
												<button
													type="button"
													className="prompt-d-ico danger"
													title={t("approvalRuleDelete")}
													onClick={() => setConfirmRuleDelete(rule.id)}
												>
													<FiTrash2 />
												</button>
											))}
										<button
											type="button"
											className={`prompt-d-ico${open ? " active" : ""}`}
											aria-expanded={open}
											title={label}
											onClick={() => setOpenRuleId(open ? null : rule.id)}
										>
											<FiEye />
										</button>
									</span>
								</div>
								{open && (
									<div className="prompt-d-fold">
										<pre className="prompt-d-content">
											{[
												`[${rule.field} · ${rule.match}] ${rule.match !== "outside_workspace" ? rule.value : t("approvalRuleMatchOutsideWs")}`,
												`tools: ${rule.tools.join(", ")}`,
												reason ? `reason: ${reason}` : "",
											]
												.filter(Boolean)
												.join("\n")}
										</pre>
									</div>
								)}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}
