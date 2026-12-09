import { useEffect, useMemo, useRef, useState } from "react";
import {
	FiBookmark,
	FiCheck,
	FiChevronDown,
	FiChevronUp,
	FiCircle,
	FiCode,
	FiCpu,
	FiEdit3,
	FiEye,
	FiGitBranch,
	FiPlus,
	FiRotateCcw,
	FiShare2,
	FiTrash2,
} from "react-icons/fi";
import {
	collectTemplateTokens,
	DEFAULT_PROMPT_DISABLED,
	DEFAULT_PROMPT_TEMPLATE,
	effectiveTemplate,
	estimatePromptTokens,
	isLegacyPromptToken,
	isReadonlyPromptSource,
	overrideOf,
	PROMPT_TOKENS,
} from "../../../../server/prompt-composer.js";
import { appSend } from "../../app-globals";
import { useT } from "../../i18n";
import { reconcileOverrideDraft, releaseConfirmedDrafts } from "../../settings-sync";
import type { UiSettingsState } from "../../types";
import { CopyButton } from "../copy-button";
import { GlobalPromptFiles } from "../GlobalPromptFiles";
import { HintTip } from "../HintTip";
import type { PresetShareTab } from "../PresetShareModal";

export interface PromptTabPatch {
	promptMode?: "append" | "replace";
	customSystemPrompt?: string;
	promptTemplate?: string;
	promptOverrides?: Record<string, string>;
	promptDisabled?: string[];
	scmCommitMsgPromptMode?: "append" | "replace";
	scmCommitMsgPrompt?: string;
	planModePromptMode?: "append" | "replace";
	planModePrompt?: string;
	botDraftPrompt?: string;
}

/** 设置页「提示词」Tab：系统提示词拼装、片段覆盖、预设模板、提交信息与计划模式提示词。 */
export function PromptTab({
	settings,
	serverSettings,
	onPatch,
	onJumpToModels,
	onOpenPresetShare,
}: {
	settings: UiSettingsState;
	serverSettings: UiSettingsState;
	onPatch: (patch: PromptTabPatch) => void;
	onJumpToModels: () => void;
	onOpenPresetShare: (target: { name: string; tab: PresetShareTab }) => void;
}) {
	const t = useT();
	const tt = (k: string) => t(k as Parameters<typeof t>[0]);

	const [promptTemplateDraft, setPromptTemplateDraft] = useState("");
	const promptTemplateDraftRef = useRef(promptTemplateDraft);
	promptTemplateDraftRef.current = promptTemplateDraft;
	const templateDebounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** 模板有未回执的本地修改：服务端快照不得覆盖（focus 只是其中一种情况） */
	const templateDirtyRef = useRef(false);
	/** 服务端已确认的模板值（未回执前不得被服务端快照覆盖） */
	const templateSentRef = useRef<string | null>(null);

	const [promptOverridesDraft, setPromptOverridesDraft] = useState<Record<string, string>>({});
	const promptOverridesDraftRef = useRef(promptOverridesDraft);
	promptOverridesDraftRef.current = promptOverridesDraft;
	/** 已改但未拿到服务端回执的 token：草稿重建时必须保留，否则“保存了又变回去” */
	const overridesDirtyRef = useRef<Set<string>>(new Set());
	const overrideCommitTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
	const templateFocus = useRef(false);
	const overrideFocus = useRef<string | null>(null);
	const [editingSource, setEditingSource] = useState<string | null>(null);
	const [openSource, setOpenSource] = useState<string | null>(null);
	const [activeTab, setActiveTab] = useState<"sources" | "files" | "modes">("sources");
	const [showTemplates, setShowTemplates] = useState(false);

	const [scmMsgDraft, setScmMsgDraft] = useState("");
	const [scmMsgMode, setScmMsgMode] = useState<"append" | "replace">("append");
	const scmMsgFocus = useRef(false);
	const [planModeDraft, setPlanModeDraft] = useState("");
	const [planModeMode, setPlanModeMode] = useState<"append" | "replace">("append");
	const planModeFocus = useRef(false);
	const [botDraftDraft, setBotDraftDraft] = useState("");
	const botDraftFocus = useRef(false);
	const [showFullPrompt, setShowFullPrompt] = useState(false);
	const [showToolsSchema, setShowToolsSchema] = useState(false);
	const [promptTemplateName, setPromptTemplateName] = useState("");

	const promptTokenEstimate = useMemo(
		() => estimatePromptTokens(settings.effectiveSystemPrompt ?? ""),
		[settings.effectiveSystemPrompt],
	);
	const toolsSchemaTokenEstimate = useMemo(
		() => estimatePromptTokens(settings.toolsSchema ?? ""),
		[settings.toolsSchema],
	);
	const totalContextTokenEstimate = promptTokenEstimate + toolsSchemaTokenEstimate;

	useEffect(() => {
		if (!templateDirtyRef.current) {
			setPromptTemplateDraft(settings.promptTemplate ?? "");
			promptTemplateDraftRef.current = settings.promptTemplate ?? "";
		}
		const keepTokens = new Set<string>(overridesDirtyRef.current);
		if (overrideFocus.current) keepTokens.add(overrideFocus.current);
		setPromptOverridesDraft((prev) => {
			const next = reconcileOverrideDraft(prev, settings.promptOverrides, keepTokens);
			promptOverridesDraftRef.current = next;
			return next;
		});
		setScmMsgMode(settings.scmCommitMsgPromptMode);
		if (!scmMsgFocus.current) {
			setScmMsgDraft(
				settings.scmCommitMsgPromptMode === "append" || settings.scmCommitMsgPrompt
					? settings.scmCommitMsgPrompt
					: settings.scmCommitMsgDefaultPrompt || "",
			);
		}
		setPlanModeMode(settings.planModePromptMode);
		if (!planModeFocus.current) {
			setPlanModeDraft(
				settings.planModePromptMode === "append" || settings.planModePrompt
					? settings.planModePrompt
					: settings.planModeDefaultPrompt || "",
			);
		}
		if (!botDraftFocus.current) {
			setBotDraftDraft(settings.botDraftPrompt ?? "");
		}
	}, [settings]);

	// 服务端回执到达：解除本地占用（用服务端快照比对，不能用叠加了本次补丁的 settings，否则永远算“已确认”）
	useEffect(() => {
		const released = releaseConfirmedDrafts(
			overridesDirtyRef.current,
			promptOverridesDraftRef.current,
			serverSettings.promptOverrides,
		);
		if (released.size !== overridesDirtyRef.current.size) overridesDirtyRef.current = released;
		if (templateDirtyRef.current && templateSentRef.current === (serverSettings.promptTemplate ?? "")) {
			templateDirtyRef.current = false;
		}
	}, [serverSettings]);

	const clearOverrideTimer = (token: string) => {
		const timer = overrideCommitTimers.current.get(token);
		if (timer) {
			clearTimeout(timer);
			overrideCommitTimers.current.delete(token);
		}
	};

	const commitOverride = (token: string) => {
		clearOverrideTimer(token);
		const val = promptOverridesDraftRef.current[token] ?? "";
		if (val === ((serverSettings.promptOverrides ?? {})[token] ?? "")) return;
		overridesDirtyRef.current.add(token);
		onPatch({ promptOverrides: { [token]: val } });
	};

	const scheduleOverrideCommit = (token: string) => {
		clearOverrideTimer(token);
		overrideCommitTimers.current.set(
			token,
			setTimeout(() => {
				overrideCommitTimers.current.delete(token);
				commitOverride(token);
			}, 800),
		);
	};

	const resetOverride = (token: string) => {
		if (overrideFocus.current === token) overrideFocus.current = null;
		clearOverrideTimer(token);
		overridesDirtyRef.current.delete(token);
		setEditingSource(null);
		setPromptOverridesDraft((p) => {
			const n = { ...p };
			delete n[token];
			promptOverridesDraftRef.current = n;
			return n;
		});
		if ((settings.promptOverrides ?? {})[token] !== undefined) {
			onPatch({ promptOverrides: { [token]: "" } });
		}
	};

	const seedFromDefault = (tk: string, def: string) => {
		overridesDirtyRef.current.add(tk);
		setPromptOverridesDraft((p) => {
			const next = { ...p, [tk]: def };
			promptOverridesDraftRef.current = next;
			return next;
		});
		setEditingSource(tk);
	};

	const resetAllPrompt = () => {
		if (templateDebounceTimer.current) {
			clearTimeout(templateDebounceTimer.current);
			templateDebounceTimer.current = null;
		}
		for (const token of overrideCommitTimers.current.keys()) clearOverrideTimer(token);
		templateFocus.current = false;
		overrideFocus.current = null;
		overridesDirtyRef.current.clear();
		templateDirtyRef.current = false;
		setPromptTemplateDraft(DEFAULT_PROMPT_TEMPLATE);
		promptTemplateDraftRef.current = DEFAULT_PROMPT_TEMPLATE;
		setPromptOverridesDraft({});
		promptOverridesDraftRef.current = {};
		const clearing: Record<string, string> = {};
		for (const tk of new Set([
			...Object.keys(serverSettings.promptOverrides ?? {}),
			...Object.keys(settings.promptOverrides ?? {}),
		])) {
			clearing[tk] = "";
		}
		onPatch({
			promptTemplate: DEFAULT_PROMPT_TEMPLATE,
			promptOverrides: clearing,
			promptDisabled: [...DEFAULT_PROMPT_DISABLED],
		});
	};

	const templateCustom = useMemo(() => {
		const raw = promptTemplateDraft.trim();
		if (!raw || raw === DEFAULT_PROMPT_TEMPLATE) return null;
		const all = collectTemplateTokens(raw);
		const toks = all.filter((tk) => (PROMPT_TOKENS as readonly string[]).includes(tk) && !isLegacyPromptToken(tk));
		const rest = raw.replace(/\{\{\s*[\w]+\s*\}\}/g, " ").trim();
		const unknown = all.some((tk) => !(PROMPT_TOKENS as readonly string[]).includes(tk) || isLegacyPromptToken(tk));
		return { toks, hasExtras: rest.length > 0 || unknown };
	}, [promptTemplateDraft]);

	const assemblyRows: readonly string[] = templateCustom ? templateCustom.toks : PROMPT_TOKENS;
	const sourceEnabled = (tk: string) =>
		templateCustom ? templateCustom.toks.includes(tk) : !(settings.promptDisabled ?? []).includes(tk);
	const offSourceChips = templateCustom ? PROMPT_TOKENS.filter((tk) => !templateCustom.toks.includes(tk)) : [];

	const setTemplateValue = (nextRaw: string) => {
		if (templateDebounceTimer.current) {
			clearTimeout(templateDebounceTimer.current);
			templateDebounceTimer.current = null;
		}
		const next = nextRaw === DEFAULT_PROMPT_TEMPLATE ? "" : nextRaw;
		setPromptTemplateDraft(next);
		promptTemplateDraftRef.current = next;
		if (next === (serverSettings.promptTemplate ?? "")) {
			templateDirtyRef.current = false;
			return;
		}
		templateDirtyRef.current = true;
		templateSentRef.current = next;
		onPatch({ promptTemplate: next });
	};

	const toggleSource = (tk: string, on: boolean) => {
		if (templateCustom) {
			const toks = templateCustom.toks.filter((x) => x !== tk);
			if (on) toks.push(tk);
			setTemplateValue(toks.map((k) => `{{${k}}}`).join("\n\n"));
			return;
		}
		const cur = new Set(settings.promptDisabled ?? []);
		if (on) cur.delete(tk);
		else cur.add(tk);
		onPatch({ promptDisabled: [...cur] });
	};

	const moveSource = (idx: number, dir: 1 | -1) => {
		const j = idx + dir;
		if (j < 0 || j >= assemblyRows.length) return;
		const list = [...assemblyRows];
		[list[idx], list[j]] = [list[j], list[idx]];
		if (templateCustom) {
			setTemplateValue(list.map((k) => `{{${k}}}`).join("\n\n"));
			return;
		}
		const dis = new Set(settings.promptDisabled ?? []);
		setTemplateValue(
			list
				.filter((k) => !dis.has(k))
				.map((k) => `{{${k}}}`)
				.join("\n\n"),
		);
	};

	const promptTemplates = useMemo(() => settings.presets.filter((p) => p.scope === "prompt"), [settings.presets]);

	const templateActive = (p: (typeof settings.presets)[number]) => {
		if (effectiveTemplate(p.promptTemplate) !== effectiveTemplate(serverSettings.promptTemplate)) return false;
		const normOv = (m: Record<string, string> | undefined) =>
			Object.entries(m ?? {})
				.filter(([, v]) => v.trim())
				.map(([k, v]) => `${k}=${v.trim()}`)
				.sort()
				.join("|");
		if (normOv(p.promptOverrides) !== normOv(serverSettings.promptOverrides)) return false;
		const normList = (l: string[] | undefined) => [...(l ?? [])].sort().join("|");
		return normList(p.promptDisabled) === normList(serverSettings.promptDisabled);
	};

	const templateMeta = (p: (typeof settings.presets)[number]) => {
		const toks = collectTemplateTokens(effectiveTemplate(p.promptTemplate));
		const est = toks.reduce(
			(n, tk) =>
				n + estimatePromptTokens(overrideOf(p.promptOverrides, tk) || settings.promptSourceDefaults?.[tk] || ""),
			0,
		);
		const ovs = Object.values(p.promptOverrides ?? {}).filter((v) => v.trim()).length;
		const off = (p.promptDisabled ?? []).length;
		return `≈${est.toLocaleString()} · ${t("promptTemplateMetaOv", { n: ovs })}${off ? ` · ${t("promptTemplateMetaOff", { n: off })}` : ""}`;
	};

	const savePromptTemplate = () => {
		const n = promptTemplateName.trim();
		if (!n) return;
		appSend({ type: "save_preset", name: n, groups: ["prompt"] });
		setPromptTemplateName("");
	};

	const flushAllDrafts = () => {
		if (templateDebounceTimer.current) {
			clearTimeout(templateDebounceTimer.current);
			templateDebounceTimer.current = null;
		}
		const curTpl = promptTemplateDraftRef.current;
		if (curTpl !== (serverSettings.promptTemplate ?? "")) {
			templateDirtyRef.current = true;
			templateSentRef.current = curTpl;
			onPatch({ promptTemplate: curTpl });
		}
		templateFocus.current = false;

		for (const token of overrideCommitTimers.current.keys()) clearOverrideTimer(token);
		const curOvs = promptOverridesDraftRef.current;
		const savedOvs = serverSettings.promptOverrides ?? {};
		const patchOvs: Record<string, string> = {};
		let hasOvsDiff = false;
		for (const tk of new Set([...Object.keys(curOvs), ...overridesDirtyRef.current])) {
			const val = curOvs[tk] ?? "";
			const def = settings.promptSourceDefaults?.[tk] ?? "";
			const effVal = val.trim() && val === def ? "" : val;
			if (effVal !== (savedOvs[tk] ?? "")) {
				patchOvs[tk] = effVal;
				hasOvsDiff = true;
			}
		}
		if (hasOvsDiff) {
			for (const tk of Object.keys(patchOvs)) overridesDirtyRef.current.add(tk);
			onPatch({ promptOverrides: patchOvs });
		}
		overrideFocus.current = null;
	};

	const flushRef = useRef(flushAllDrafts);
	flushRef.current = flushAllDrafts;
	useEffect(() => {
		return () => {
			flushRef.current();
		};
	}, []);

	const hasPromptCustom =
		(promptTemplateDraft.trim() && promptTemplateDraft.trim() !== DEFAULT_PROMPT_TEMPLATE) ||
		Object.values(promptOverridesDraft).some((v) => v.trim());

	const activeTemplateName = useMemo(
		() => promptTemplates.find((p) => templateActive(p))?.name ?? "",
		[promptTemplates, serverSettings],
	);

	return (
		<div className="prompt-d-page">
			{/* 极简顶部栏：标题 + Token 摘要 + 图标按钮 */}
			<div className="prompt-d-top">
				<div className="prompt-d-top-left">
					<h3 className="prompt-d-title">{t("settingsSystemPrompt")}</h3>
					{totalContextTokenEstimate > 0 && (
						<span className="prompt-d-meta">
							{promptTokenEstimate.toLocaleString()} + {toolsSchemaTokenEstimate.toLocaleString()} tok
						</span>
					)}
					<HintTip text={`${t("promptComposeHint")}\n${t("promptComposeDesc")}`} />
				</div>
				<div className="prompt-d-top-icons">
					<button
						type="button"
						className={`prompt-d-ico${showFullPrompt ? " active" : ""}`}
						aria-expanded={showFullPrompt}
						title={t("settingsViewPrompt")}
						onClick={() => {
							setShowFullPrompt((v) => !v);
							setShowToolsSchema(false);
						}}
					>
						<FiEye />
					</button>
					<button
						type="button"
						className={`prompt-d-ico${showToolsSchema ? " active" : ""}`}
						aria-expanded={showToolsSchema}
						title={t("settingsViewToolsSchema")}
						onClick={() => {
							setShowToolsSchema((v) => !v);
							setShowFullPrompt(false);
						}}
					>
						<FiCode />
					</button>
					<button
						type="button"
						className={`prompt-d-ico${showTemplates ? " active" : ""}`}
						aria-expanded={showTemplates}
						title={t("promptTemplateLibLabel")}
						onClick={() => setShowTemplates((v) => !v)}
					>
						<FiBookmark />
					</button>
					<button type="button" className="prompt-d-ico" title={t("settingsEngineSection")} onClick={onJumpToModels}>
						<FiCpu />
					</button>
				</div>
			</div>

			{/* 顶部原地折叠预览：完整提示词 / Tools Schema */}
			{showFullPrompt && (
				<div className="prompt-d-global-fold">
					<div className="prompt-d-global-head">
						<span>{t("settingsViewPrompt")}</span>
						<div className="prompt-d-global-actions">
							<CopyButton text={settings.effectiveSystemPrompt} />
						</div>
					</div>
					{settings.effectiveSystemPrompt ? (
						<pre className="prompt-d-content">{settings.effectiveSystemPrompt}</pre>
					) : (
						<p className="set-empty">{t("settingsViewPromptEmpty")}</p>
					)}
				</div>
			)}

			{showToolsSchema && (
				<div className="prompt-d-global-fold">
					<div className="prompt-d-global-head">
						<span>{t("settingsViewToolsSchema")}</span>
						<div className="prompt-d-global-actions">
							<CopyButton text={settings.toolsSchema} />
						</div>
					</div>
					{settings.toolsSchema ? (
						<pre className="prompt-d-content">{settings.toolsSchema}</pre>
					) : (
						<p className="set-empty">{t("settingsViewToolsSchemaEmpty")}</p>
					)}
				</div>
			)}

			{/* 模板库原地折叠区 */}
			{showTemplates && (
				<div className="prompt-d-global-fold">
					<div className="prompt-d-global-head">
						<span>
							{t("promptTemplateLibLabel")} ({promptTemplates.length})
						</span>
						<button
							type="button"
							className="prompt-d-link"
							onClick={() => onOpenPresetShare({ name: "", tab: "import" })}
						>
							{t("presetShareImportBtn")}
						</button>
					</div>
					{promptTemplates.length === 0 ? (
						<p className="set-hint">{t("promptTemplateEmpty")}</p>
					) : (
						<div className="prompt-d-tpl-list">
							{promptTemplates.map((p) => {
								const active = templateActive(p);
								return (
									<div className={`prompt-d-tpl-row${active ? " active" : ""}`} key={p.name}>
										<button
											type="button"
											className="prompt-d-tpl-main"
											onClick={() => !active && appSend({ type: "apply_preset", name: p.name })}
										>
											<span className="prompt-d-tpl-name">{p.name}</span>
											<span className="prompt-d-tpl-meta">{templateMeta(p)}</span>
										</button>
										<div className="prompt-d-row-actions">
											{active && <span className="prompt-d-flag">{t("promptTemplateActive")}</span>}
											<button
												type="button"
												className="prompt-d-ico"
												title={t("presetShare")}
												onClick={() => onOpenPresetShare({ name: p.name, tab: "export" })}
											>
												<FiShare2 />
											</button>
											<button
												type="button"
												className="prompt-d-ico danger"
												title={t("deletePreset")}
												onClick={() => appSend({ type: "delete_preset", name: p.name })}
											>
												<FiTrash2 />
											</button>
										</div>
									</div>
								);
							})}
						</div>
					)}
					<div className="prompt-d-tpl-save">
						<input
							className="prompt-d-tpl-input"
							placeholder={t("promptTemplateSaveNamePh")}
							value={promptTemplateName}
							onChange={(e) => setPromptTemplateName(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter") savePromptTemplate();
							}}
						/>
						<button
							type="button"
							className="prompt-d-ico"
							disabled={!promptTemplateName.trim()}
							title={t("promptTemplateSaveBtn")}
							onClick={savePromptTemplate}
						>
							<FiPlus />
						</button>
					</div>
				</div>
			)}

			{/* 极简文字导航 + 模板快捷选择 */}
			<div className="prompt-d-nav">
				<button
					type="button"
					className={`prompt-d-nav-btn${activeTab === "sources" ? " active" : ""}`}
					title={t("promptAssemblyLabel")}
					onClick={() => setActiveTab("sources")}
				>
					{t("promptNavMain")}
				</button>
				<button
					type="button"
					className={`prompt-d-nav-btn${activeTab === "files" ? " active" : ""}`}
					title={t("globalPromptFilesTitle")}
					onClick={() => setActiveTab("files")}
				>
					{t("promptNavGlobal")}
				</button>
				<button
					type="button"
					className={`prompt-d-nav-btn${activeTab === "modes" ? " active" : ""}`}
					title={`${t("scmCommitMsgSettingsTitle")} / ${t("planModePromptSettingsTitle")}`}
					onClick={() => setActiveTab("modes")}
				>
					{t("promptNavOther")}
				</button>
				<span className="prompt-d-nav-spacer" />
				{promptTemplates.length > 0 && (
					<select
						className="prompt-d-tpl-select"
						value={activeTemplateName}
						aria-label={t("promptTemplateLibLabel")}
						onChange={(e) => {
							if (e.target.value) appSend({ type: "apply_preset", name: e.target.value });
						}}
					>
						<option value="">{activeTemplateName || t("promptTemplateLibLabel")}</option>
						{promptTemplates.map((p) => (
							<option key={p.name} value={p.name}>
								{p.name}
							</option>
						))}
					</select>
				)}
			</div>

			{/* 视图 1：拼装来源（整行点击开关 · 预览图标原地折叠 · 点击内容直接变输入框） */}
			{activeTab === "sources" && (
				<>
					{templateCustom?.hasExtras && <p className="prompt-assembly-warn">{t("promptAssemblyLegacyWarn")}</p>}
					<div className="prompt-d-list" role="group" aria-label={t("promptSourcesLabel")}>
						{assemblyRows.map((tk, idx) => {
							const v = promptOverridesDraft[tk] ?? "";
							const def = settings.promptSourceDefaults?.[tk] ?? "";
							const on = sourceEnabled(tk);
							const open = openSource === tk;
							const edited = Boolean(v.trim());
							const readonly = isReadonlyPromptSource(tk);
							const effTokens = on ? estimatePromptTokens(v.trim() ? v : def) : 0;
							const displayVal = readonly ? (edited ? v : def) : v.trim() ? v : def;
							const isEditing = editingSource === tk && !readonly;

							return (
								<div
									className={`prompt-d-item${on ? "" : " off"}${edited && on ? " edited" : ""}${open ? " expanded" : ""}`}
									data-token={tk}
									key={tk}
								>
									<div className="prompt-d-row" onClick={() => toggleSource(tk, !on)}>
										<span className="prompt-d-state" title={t("promptToggleEnabled")}>
											{on ? <FiCheck /> : <FiCircle />}
										</span>
										<span className="prompt-d-main">
											<span className="prompt-d-name">{tt(`promptTok_${tk}`)}</span>
											<span className="prompt-d-desc">{tt(`promptTok_${tk}_desc`)}</span>
										</span>
										{edited && <span className="prompt-d-flag">{t("promptSecEdited")}</span>}
										<span className="prompt-d-tok">{on ? effTokens.toLocaleString() : "—"}</span>
										<span className="prompt-d-row-actions" onClick={(e) => e.stopPropagation()}>
											<span className="prompt-d-reorder">
												<button
													type="button"
													className="prompt-d-ico"
													disabled={idx === 0}
													title={t("promptMoveUp")}
													onClick={() => moveSource(idx, -1)}
												>
													<FiChevronUp />
												</button>
												<button
													type="button"
													className="prompt-d-ico"
													disabled={idx === assemblyRows.length - 1}
													title={t("promptMoveDown")}
													onClick={() => moveSource(idx, 1)}
												>
													<FiChevronDown />
												</button>
											</span>
											{edited && !readonly && (
												<button
													type="button"
													className="prompt-d-ico"
													title={t("promptResetSource")}
													onClick={() => resetOverride(tk)}
												>
													<FiRotateCcw />
												</button>
											)}
											<button
												type="button"
												className={`prompt-d-ico${open ? " active" : ""}`}
												aria-expanded={open}
												title={readonly ? t("promptReadonlyTitle") : tt(`promptSec_${tk}_edit`)}
												onClick={() => {
													const next = open ? null : tk;
													setOpenSource(next);
													setEditingSource(null);
												}}
											>
												<FiEye />
											</button>
										</span>
									</div>

									{open && (
										<div className="prompt-d-fold">
											{isEditing ? (
												<textarea
													className="prompt-d-textarea"
													rows={Math.min(14, Math.max(4, (v || def).split("\n").length + 1))}
													autoFocus
													placeholder={t("promptOverridePlaceholder")}
													value={v}
													onFocus={(e) => {
														overrideFocus.current = tk;
														const el = e.currentTarget;
														if (el.value && el.value === def) {
															el.setSelectionRange(el.value.length, el.value.length);
														}
													}}
													onBlur={() => {
														if (overrideFocus.current === tk) overrideFocus.current = null;
														setEditingSource(null);
														const val = promptOverridesDraftRef.current[tk] ?? "";
														if (val.trim() && val === def) {
															resetOverride(tk);
															return;
														}
														commitOverride(tk);
													}}
													onChange={(e) => {
														const val = e.target.value;
														overridesDirtyRef.current.add(tk);
														setPromptOverridesDraft((p) => {
															const next = { ...p, [tk]: val };
															promptOverridesDraftRef.current = next;
															return next;
														});
														scheduleOverrideCommit(tk);
													}}
													onKeyDown={(e) => {
														if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
															e.currentTarget.blur();
														}
													}}
												/>
											) : (
												<pre
													className={`prompt-d-content${readonly ? "" : " editable"}${displayVal.trim() ? "" : " empty"}`}
													title={readonly ? t("promptReadonlyTitle") : tt(`promptSec_${tk}_hint`)}
													onClick={() => {
														if (readonly) return;
														if (!v.trim() && def.trim()) {
															seedFromDefault(tk, def);
														} else {
															setEditingSource(tk);
														}
													}}
												>
													{displayVal.trim() ? displayVal : t("promptOverridePlaceholder")}
												</pre>
											)}
										</div>
									)}
								</div>
							);
						})}
					</div>

					{offSourceChips.length > 0 && (
						<div className="compose-toolbar">
							<span className="set-field-label set-muted">{t("promptAssemblyOff")}</span>
							{offSourceChips.map((tk) => (
								<button
									key={tk}
									type="button"
									className="token-chip"
									title={t("promptAssemblyAddHint")}
									onClick={() => toggleSource(tk, true)}
								>
									{tt(`promptTok_${tk}`)}
								</button>
							))}
						</div>
					)}

					<div className="prompt-d-foot">
						<button type="button" className="prompt-d-link" onClick={resetAllPrompt} disabled={!hasPromptCustom}>
							{t("promptResetAll")}
						</button>
					</div>
				</>
			)}

			{/* 视图 2：全局 Agent 指令文件 */}
			{activeTab === "files" && (
				<div className="prompt-d-subview">
					<GlobalPromptFiles onApplied={() => appSend({ type: "extensions_reload" })} />
				</div>
			)}

			{/* 视图 3：Git 提交信息 & 计划模式 */}
			{activeTab === "modes" && (
				<div className="prompt-d-list">
					{[
						{
							key: "mode_scm",
							icon: <FiGitBranch />,
							title: t("scmCommitMsgSettingsTitle"),
							desc: t("scmCommitMsgSettingsDesc"),
							mode: scmMsgMode as "append" | "replace" | undefined,
							setMode: setScmMsgMode as ((m: "append" | "replace") => void) | undefined,
							draft: scmMsgDraft,
							setDraft: setScmMsgDraft,
							def: settings.scmCommitMsgDefaultPrompt ?? "",
							placeholder: t("scmCommitMsgPromptPlaceholder"),
							focusRef: scmMsgFocus,
							commit: (m: "append" | "replace" | undefined, text: string) =>
								onPatch({ scmCommitMsgPromptMode: m, scmCommitMsgPrompt: text }),
						},
						{
							key: "mode_plan",
							icon: <FiEdit3 />,
							title: t("planModePromptSettingsTitle"),
							desc: t("planModePromptSettingsDesc"),
							mode: planModeMode as "append" | "replace" | undefined,
							setMode: setPlanModeMode as ((m: "append" | "replace") => void) | undefined,
							draft: planModeDraft,
							setDraft: setPlanModeDraft,
							def: settings.planModeDefaultPrompt ?? "",
							placeholder: t("planModePromptPlaceholder"),
							focusRef: planModeFocus,
							commit: (m: "append" | "replace" | undefined, text: string) =>
								onPatch({ planModePromptMode: m, planModePrompt: text }),
						},
						{
							key: "mode_bot_draft",
							icon: <FiCpu />,
							title: t("botDraftPrompt"),
							desc: t("botDraftSettingsDesc"),
							mode: undefined,
							setMode: undefined,
							draft: botDraftDraft,
							setDraft: setBotDraftDraft,
							def: settings.botDraftDefaultPrompt ?? "",
							placeholder: t("botDraftPromptPlaceholder"),
							focusRef: botDraftFocus,
							commit: (_m: "append" | "replace" | undefined, text: string) => {
								const next = text.trim() && text === (settings.botDraftDefaultPrompt ?? "") ? "" : text;
								if (next !== (settings.botDraftPrompt ?? "")) onPatch({ botDraftPrompt: next });
							},
						},
					].map((item) => {
						const open = openSource === item.key;
						const isEditing = editingSource === item.key;
						const shown = item.draft.trim() ? item.draft : item.def;
						const hasOverride = !item.mode && Boolean(item.draft.trim());
						return (
							<div className={`prompt-d-item${open ? " expanded" : ""}`} key={item.key}>
								<div
									className="prompt-d-row"
									onClick={() => {
										setOpenSource(open ? null : item.key);
										setEditingSource(null);
									}}
								>
									<span className="prompt-d-state">{item.icon}</span>
									<span className="prompt-d-main">
										<span className="prompt-d-name">{item.title}</span>
										<span className="prompt-d-desc">{item.desc}</span>
									</span>
									<span className="prompt-d-row-actions" onClick={(e) => e.stopPropagation()}>
										{item.mode && item.setMode && (
											<select
												className="prompt-d-tpl-select"
												value={item.mode}
												onChange={(e) => {
													const nextMode = e.target.value as "append" | "replace";
													item.setMode?.(nextMode);
													const text = nextMode === "replace" && item.def && item.draft === item.def ? "" : item.draft;
													item.commit(nextMode, text);
												}}
											>
												<option value="append">{t("promptModeAppend")}</option>
												<option value="replace">{t("promptModeReplace")}</option>
											</select>
										)}
										{hasOverride && (
											<button
												type="button"
												className="prompt-d-ico"
												title={t("botDraftPromptReset")}
												onClick={() => {
													item.setDraft("");
													setEditingSource(null);
													item.commit(undefined, "");
												}}
											>
												<FiRotateCcw />
											</button>
										)}
										<button
											type="button"
											className={`prompt-d-ico${open ? " active" : ""}`}
											aria-expanded={open}
											title={item.title}
											onClick={() => {
												setOpenSource(open ? null : item.key);
												setEditingSource(null);
											}}
										>
											<FiEye />
										</button>
									</span>
								</div>
								{open && (
									<div className="prompt-d-fold">
										{isEditing ? (
											<textarea
												className="prompt-d-textarea"
												rows={Math.min(14, Math.max(5, (item.draft || item.def).split("\n").length + 1))}
												autoFocus
												placeholder={item.placeholder}
												value={item.draft || item.def}
												onFocus={() => {
													item.focusRef.current = true;
												}}
												onBlur={() => {
													item.focusRef.current = false;
													setEditingSource(null);
													const text = item.mode === "replace" && item.def && item.draft === item.def ? "" : item.draft;
													item.commit(item.mode, text);
												}}
												onChange={(e) => item.setDraft(e.target.value)}
												onKeyDown={(e) => {
													if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
														e.currentTarget.blur();
													}
												}}
											/>
										) : (
											<pre
												className={`prompt-d-content editable${shown.trim() ? "" : " empty"}`}
												onClick={() => {
													if (!item.draft.trim() && item.def.trim()) item.setDraft(item.def);
													setEditingSource(item.key);
												}}
											>
												{shown.trim() ? shown : item.placeholder}
											</pre>
										)}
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
