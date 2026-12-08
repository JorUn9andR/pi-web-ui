import { useCallback, useEffect, useRef, useState } from "react";
import { FiCheck, FiEye, FiFileText, FiFolder, FiPlus, FiRefreshCw, FiTrash2 } from "react-icons/fi";
import { requestJson } from "../api-client";
import { useT } from "../i18n";

type GlobalPromptAgent = "pi" | "claude" | "codex" | "cursor" | "windsurf" | "gemini" | "opencode" | "qwen" | "custom";
type GlobalPromptKind = "system" | "append" | "context" | "rules";

interface GlobalPromptFile {
	id: string;
	agent: GlobalPromptAgent;
	kind: GlobalPromptKind;
	path: string;
	label?: string;
	custom: boolean;
	exists: boolean;
	content: string;
	revision: string;
	truncated: boolean;
	error?: string;
}

interface GlobalPromptDirectory {
	id: string;
	agent: GlobalPromptAgent;
	kind: "rules";
	path: string;
	fileCount: number;
	error?: string;
}

interface GlobalPromptCatalog {
	files: GlobalPromptFile[];
	directories: GlobalPromptDirectory[];
	customStorageBlocked: boolean;
}

const AGENT_LABEL_KEYS = {
	pi: "globalPromptAgent_pi",
	claude: "globalPromptAgent_claude",
	codex: "globalPromptAgent_codex",
	cursor: "globalPromptAgent_cursor",
	windsurf: "globalPromptAgent_windsurf",
	gemini: "globalPromptAgent_gemini",
	opencode: "globalPromptAgent_opencode",
	qwen: "globalPromptAgent_qwen",
	custom: "globalPromptAgent_custom",
} as const;

const KIND_LABEL_KEYS = {
	system: "globalPromptKind_system",
	append: "globalPromptKind_append",
	context: "globalPromptKind_context",
	rules: "globalPromptKind_rules",
} as const;

export function GlobalPromptFiles({ onApplied }: { onApplied: () => void }) {
	const t = useT();
	const [catalog, setCatalog] = useState<GlobalPromptCatalog | null>(null);
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const dirtyIdsRef = useRef(new Set<string>());
	const [openId, setOpenId] = useState<string | null>(null);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [showAddCustom, setShowAddCustom] = useState(false);
	const [loading, setLoading] = useState(true);
	const [savingId, setSavingId] = useState<string | null>(null);
	const [savedId, setSavedId] = useState<string | null>(null);
	const [error, setError] = useState("");
	const [customPath, setCustomPath] = useState("");
	const [customLabel, setCustomLabel] = useState("");
	const [addingCustom, setAddingCustom] = useState(false);

	const load = useCallback(async () => {
		setLoading(true);
		setError("");
		try {
			const next = await requestJson<GlobalPromptCatalog>("/api/global-prompts");
			setCatalog(next);
			setDrafts((previous) => {
				const merged: Record<string, string> = {};
				for (const file of next.files) {
					merged[file.id] = dirtyIdsRef.current.has(file.id) ? (previous[file.id] ?? file.content) : file.content;
				}
				return merged;
			});
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const save = async (file: GlobalPromptFile) => {
		if (savingId || file.truncated || file.error) return;
		setSavingId(file.id);
		setSavedId(null);
		setError("");
		try {
			const result = await requestJson<{ file: GlobalPromptFile }>("/api/global-prompts", {
				method: "PUT",
				body: {
					id: file.id,
					content: drafts[file.id] ?? file.content,
					expectedRevision: file.revision,
				},
			});
			setCatalog((previous) =>
				previous
					? { ...previous, files: previous.files.map((item) => (item.id === file.id ? result.file : item)) }
					: previous,
			);
			setDrafts((previous) => ({ ...previous, [file.id]: result.file.content }));
			dirtyIdsRef.current.delete(file.id);
			setSavedId(file.id);
			if (file.agent === "pi") onApplied();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSavingId(null);
		}
	};

	const addCustom = async () => {
		const path = customPath.trim();
		if (!path || addingCustom) return;
		setAddingCustom(true);
		setError("");
		try {
			const next = await requestJson<GlobalPromptCatalog>("/api/global-prompts/custom", {
				method: "POST",
				body: { path, ...(customLabel.trim() ? { label: customLabel.trim() } : {}) },
			});
			setCatalog(next);
			setDrafts((previous) => {
				const merged = { ...previous };
				for (const file of next.files) merged[file.id] ??= file.content;
				return merged;
			});
			setCustomPath("");
			setCustomLabel("");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setAddingCustom(false);
		}
	};

	const removeCustom = async (file: GlobalPromptFile) => {
		if (!window.confirm(t("globalPromptRemoveConfirm", { path: file.path }))) return;
		setError("");
		try {
			const next = await requestJson<GlobalPromptCatalog>(`/api/global-prompts/custom/${encodeURIComponent(file.id)}`, {
				method: "DELETE",
			});
			setCatalog(next);
			setDrafts((previous) => {
				const merged = { ...previous };
				delete merged[file.id];
				dirtyIdsRef.current.delete(file.id);
				return merged;
			});
			if (openId === file.id) setOpenId(null);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
	};

	return (
		<div className="prompt-d-files">
			<div className="prompt-d-files-bar">
				<span className="prompt-d-desc">{t("globalPromptFilesHint")}</span>
				<span className="prompt-d-files-actions">
					<button
						type="button"
						className={`prompt-d-ico${showAddCustom ? " active" : ""}`}
						title={t("globalPromptCustomAdd")}
						onClick={() => setShowAddCustom((v) => !v)}
					>
						<FiPlus />
					</button>
					<button
						type="button"
						className="prompt-d-ico"
						title={t("globalPromptRefresh")}
						onClick={() => void load()}
						disabled={loading}
					>
						<FiRefreshCw className={loading ? "spin" : ""} />
					</button>
				</span>
			</div>

			{error && <p className="global-prompts-error">{error}</p>}
			{catalog?.customStorageBlocked && <p className="global-prompts-error">{t("globalPromptCustomStorageBlocked")}</p>}

			{showAddCustom && (
				<form
					className="prompt-d-global-fold"
					onSubmit={(event) => {
						event.preventDefault();
						void addCustom();
					}}
				>
					<div className="prompt-d-global-head">
						<span>{t("globalPromptCustomAdd")}</span>
						<span className="prompt-d-desc">{t("globalPromptCustomAddHint")}</span>
					</div>
					<div className="prompt-d-tpl-save">
						<input
							className="prompt-d-tpl-input"
							value={customPath}
							placeholder={t("globalPromptCustomPath")}
							onChange={(event) => setCustomPath(event.target.value)}
						/>
						<input
							className="prompt-d-tpl-input"
							value={customLabel}
							placeholder={t("globalPromptCustomLabel")}
							onChange={(event) => setCustomLabel(event.target.value)}
						/>
						<button
							type="submit"
							className="prompt-d-ico"
							title={t("globalPromptAdd")}
							disabled={!customPath.trim() || addingCustom}
						>
							<FiPlus />
						</button>
					</div>
				</form>
			)}

			{loading && !catalog ? (
				<p className="set-empty">{t("globalPromptLoading")}</p>
			) : catalog && catalog.files.length === 0 ? (
				<p className="set-empty">{t("globalPromptEmpty")}</p>
			) : (
				<div className="prompt-d-list">
					{catalog?.directories.map((directory) => (
						<div className="prompt-d-item off" key={directory.id}>
							<div className="prompt-d-row" style={{ cursor: "default" }}>
								<span className="prompt-d-state">
									<FiFolder />
								</span>
								<span className="prompt-d-main">
									<span className="prompt-d-name">
										{t(AGENT_LABEL_KEYS[directory.agent])} · {t("globalPromptRulesDir")}
									</span>
									<span className="prompt-d-desc" title={directory.path}>
										{directory.path}
									</span>
								</span>
								<span className="prompt-d-tok">
									{directory.error
										? t("globalPromptDirUnavailable")
										: t("globalPromptRuleCount", { n: directory.fileCount })}
								</span>
							</div>
						</div>
					))}

					{catalog?.files.map((file) => {
						const open = openId === file.id;
						const editable = !file.truncated && !file.error;
						const isEditing = editingId === file.id && editable;
						const val = drafts[file.id] ?? file.content;

						return (
							<div className={`prompt-d-item${file.exists ? "" : " off"}${open ? " expanded" : ""}`} key={file.id}>
								<div
									className="prompt-d-row"
									onClick={() => {
										setOpenId(open ? null : file.id);
										setEditingId(null);
									}}
								>
									<span className="prompt-d-state">{file.exists ? <FiCheck /> : <FiFileText />}</span>
									<span className="prompt-d-main">
										<span className="prompt-d-name">
											{t(AGENT_LABEL_KEYS[file.agent])} · {t(KIND_LABEL_KEYS[file.kind])}
											{file.label ? ` · ${file.label}` : ""}
										</span>
										<span className="prompt-d-desc" title={file.path}>
											{file.path}
										</span>
									</span>
									{savedId === file.id ? (
										<span className="prompt-d-flag" style={{ color: "var(--green)" }}>
											{t("globalPromptSaved")}
										</span>
									) : !file.exists ? (
										<span className="prompt-d-tok">{t("globalPromptMissing")}</span>
									) : null}
									<span className="prompt-d-row-actions" onClick={(e) => e.stopPropagation()}>
										{file.custom && (
											<button
												type="button"
												className="prompt-d-ico danger"
												title={t("globalPromptRemove")}
												onClick={() => void removeCustom(file)}
											>
												<FiTrash2 />
											</button>
										)}
										<button
											type="button"
											className={`prompt-d-ico${open ? " active" : ""}`}
											aria-expanded={open}
											title={file.path}
											onClick={() => {
												setOpenId(open ? null : file.id);
												setEditingId(null);
											}}
										>
											<FiEye />
										</button>
									</span>
								</div>

								{open && (
									<div className="prompt-d-fold">
										{file.error && <p className="global-prompts-error">{file.error}</p>}
										{file.truncated && <p className="global-prompts-error">{t("globalPromptTruncated")}</p>}
										{isEditing ? (
											<textarea
												className="prompt-d-textarea"
												rows={Math.min(16, Math.max(6, val.split("\n").length + 1))}
												autoFocus
												value={val}
												placeholder={t("globalPromptEditorPlaceholder")}
												onChange={(event) => {
													dirtyIdsRef.current.add(file.id);
													if (savedId === file.id) setSavedId(null);
													setDrafts((previous) => ({ ...previous, [file.id]: event.target.value }));
												}}
												onBlur={() => {
													setEditingId(null);
													if (dirtyIdsRef.current.has(file.id)) {
														void save(file);
													}
												}}
												onKeyDown={(event) => {
													if (
														(event.metaKey || event.ctrlKey) &&
														(event.key.toLowerCase() === "s" || event.key === "Enter")
													) {
														event.preventDefault();
														event.currentTarget.blur();
													}
												}}
											/>
										) : (
											<pre
												className={`prompt-d-content${editable ? " editable" : ""}${val.trim() ? "" : " empty"}`}
												title={editable ? t("globalPromptEditorPlaceholder") : undefined}
												onClick={() => {
													if (editable) setEditingId(file.id);
												}}
											>
												{val.trim() ? val : t("globalPromptEditorPlaceholder")}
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
