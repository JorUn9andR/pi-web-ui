import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEscapeKey } from "../shortcut-stack";
import { useOverlayZIndex } from "../overlay-stack";
import {
	FiArrowRight,
	FiArrowUp,
	FiBookmark,
	FiCheck,
	FiFolder,
	FiFolderPlus,
	FiHardDrive,
	FiHome,
	FiMonitor,
	FiTag,
	FiX,
} from "react-icons/fi";
import { useT } from "../i18n";
import { requestJson } from "../api-client";
import { appSend, useAppField, useEngineCapabilities } from "../app-globals";
import { TipButton } from "./HintTip.js";
import { isRemoteWorkspaceUri } from "../remote-ssh-client";
import {
	browseQuery,
	isValidProjectName,
	joinProjectPath,
	MACHINE_ROOT,
	parentOf,
	PROJECT_PICKER_TAB_KEY,
	readStoredProjectPickerTab,
} from "../features/directory-browser/directory-path-utils";
import { useRemoteSshBrowser } from "../features/directory-browser/use-remote-ssh-browser";
import { RemoteSshBrowserTab } from "../features/directory-browser/RemoteSshBrowserTab";
import { DirectoryBrowserTabs } from "../features/directory-browser/DirectoryBrowserTabs";

export { browseQuery, isValidProjectName, joinProjectPath, MACHINE_ROOT, parentOf };

interface DirectoryBrowserProps {
	portalContainer?: HTMLElement;
	localOnly?: boolean;
	initialTab?: "local" | "remote";
	currentCwd: string;
	pathCompletions?: { name: string; path: string; type: "dir" | "file" }[];
	workspaceRoots?: string[];
	onClose: () => void;
	onSelectDirectory: (path: string, name?: string) => void;
	mode?: "folder" | "project";
	onCreateProject?: (path: string, name?: string) => void;
	className?: string;
	backdropClassName?: string;
	role?: string;
	ariaLabel?: string;
}

export function DirectoryBrowser({
	currentCwd,
	pathCompletions: propPathCompletions,
	workspaceRoots: propWorkspaceRoots,
	onClose,
	onSelectDirectory,
	mode = "folder",
	onCreateProject,
	className,
	backdropClassName,
	role,
	ariaLabel,
	localOnly = false,
	initialTab,
	portalContainer,
}: DirectoryBrowserProps) {
	const t = useT();
	const capabilities = useEngineCapabilities();
	const supportsRemoteSsh = capabilities.remoteSsh && !localOnly;
	const homeDir = useAppField("homeDir");
	const desktopDir = useAppField("desktopDir");
	const storePathCompletions = useAppField("pathCompletions");
	const storeWorkspaceRoots = useAppField("workspaceRoots");
	const pathCompletions =
		propPathCompletions && propPathCompletions.length > 0 ? propPathCompletions : (storePathCompletions ?? []);
	const workspaceRoots =
		propWorkspaceRoots && propWorkspaceRoots.length > 0 ? propWorkspaceRoots : (storeWorkspaceRoots ?? []);

	// 目录选择器会从别的浮层里打开（定时任务编辑弹窗、设置里的 Bot 编辑、画布节点抽屉）：
	// 它必须按「后打开 = 更高」入叠栈，不能靠写死的 z-index 猜。否则从写死 350 的弹窗里点开它，
	// 选择器会落在弹窗遮罩底下——表现就是「点文件夹图标没反应」。
	const overlayZIndex = useOverlayZIndex();
	const [activeTab, setActiveTabState] = useState<"local" | "remote">(() => {
		if (!supportsRemoteSsh) return "local";
		if (initialTab === "local" || initialTab === "remote") return initialTab;
		const stored = readStoredProjectPickerTab();
		if (stored) return stored;
		return isRemoteWorkspaceUri(currentCwd) ? "remote" : "local";
	});
	const [projectNameDraft, setProjectNameDraft] = useState("");
	const customProjectName = mode === "project" ? projectNameDraft.trim() || undefined : undefined;

	const setActiveTab = (tab: "local" | "remote") => {
		setActiveTabState(tab);
		try {
			localStorage.setItem(PROJECT_PICKER_TAB_KEY, tab);
		} catch {
			// ignore quota / privacy-mode failures
		}
	};

	useEffect(() => {
		if (!supportsRemoteSsh && activeTab === "remote") {
			setActiveTab("local");
		}
	}, [supportsRemoteSsh, activeTab]);

	const [browsePath, setBrowsePath] = useState("");
	const [draft, setDraft] = useState("");
	const [showNew, setShowNew] = useState(false);
	const [newName, setNewName] = useState("");
	const [localError, setLocalError] = useState<string | null>(null);
	const [creatingNew, setCreatingNew] = useState(false);
	const [highlightedPath, setHighlightedPath] = useState<string | null>(null);
	const [compIndex, setCompIndex] = useState(-1);
	const inputRef = useRef<HTMLInputElement>(null);
	const newInputRef = useRef<HTMLInputElement>(null);
	const highlightedRef = useRef<HTMLDivElement | null>(null);

	const ssh = useRemoteSshBrowser({
		activeTab,
		currentCwd,
		mode,
		customProjectName,
		onSelectDirectory,
		onCreateProject,
		onClose,
	});

	const dirs = pathCompletions.filter((c) => c.type === "dir");
	const normComparePath = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

	useEffect(() => {
		if (highlightedPath && dirs.some((d) => normComparePath(d.path) === normComparePath(highlightedPath))) {
			highlightedRef.current?.scrollIntoView({ block: "nearest" });
		}
	}, [dirs, highlightedPath]);

	useEffect(() => {
		if (!isRemoteWorkspaceUri(currentCwd)) {
			const norm = (currentCwd || "").replace(/\\/g, "/") || MACHINE_ROOT;
			setBrowsePath(norm);
			setDraft(norm);
		}
		setShowNew(false);
		setNewName("");
		setLocalError(null);
		setCompIndex(-1);
	}, [currentCwd]);

	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			inputRef.current?.focus();
		});
		return () => cancelAnimationFrame(frame);
	}, [activeTab]);

	useEscapeKey(() => {
		if (showNew || ssh.showRemoteNew) {
			setShowNew(false);
			setNewName("");
			setLocalError(null);
			ssh.setShowRemoteNew(false);
			ssh.setRemoteNewName("");
			ssh.setRemoteCreateError(null);
		} else {
			onClose();
		}
	});

	useEffect(() => {
		if (activeTab !== "local") return;
		const timer = setTimeout(() => {
			appSend({ type: "complete_path", path: browseQuery(browsePath) });
		}, 60);
		return () => clearTimeout(timer);
	}, [browsePath, activeTab]);

	useEffect(() => {
		if (activeTab !== "local" || draft === browsePath) return;
		const timer = setTimeout(() => {
			appSend({ type: "complete_path", path: draft });
		}, 150);
		return () => clearTimeout(timer);
	}, [draft, browsePath, activeTab]);

	const commitLocal = (path: string) => {
		const trimmed = path.trim();
		if (!trimmed || trimmed === MACHINE_ROOT) return;
		onSelectDirectory(trimmed, customProjectName);
	};

	const goQuickJump = (target: string) => {
		setBrowsePath(target);
		setDraft(target);
		setCompIndex(-1);
		setLocalError(null);
	};

	const handleCreateLocal = async () => {
		const trimmed = newName.trim();
		if (!trimmed || browsePath === MACHINE_ROOT || creatingNew) return;

		if (mode === "project" && !isValidProjectName(trimmed)) {
			setLocalError(t("invalidProjectName"));
			return;
		}
		const fullPath = mode === "project" ? joinProjectPath(browsePath, trimmed) : `${browseQuery(browsePath)}${trimmed}`;
		setCreatingNew(true);
		setLocalError(null);
		try {
			const lang = typeof document !== "undefined" ? document.documentElement.lang || "zh" : "zh";
			const res = await requestJson<{ ok: true; path: string; name: string }>("/api/fs/mkdir", {
				body: { path: fullPath, cwd: browsePath, lang },
			});
			const createdPath = (res.path || fullPath).replace(/\\/g, "/");
			setShowNew(false);
			setNewName("");
			setLocalError(null);
			setHighlightedPath(createdPath);
			setDraft(createdPath);
			appSend({ type: "complete_path", path: browseQuery(browsePath) });
		} catch (err) {
			setLocalError(err instanceof Error ? err.message : String(err));
		} finally {
			setCreatingNew(false);
		}
	};

	const onLocalKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Escape") {
			e.stopPropagation();
			if (showNew) {
				setShowNew(false);
				setNewName("");
				setLocalError(null);
			} else {
				onClose();
			}
		} else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
			commitLocal(draft);
		} else if (e.key === "Tab") {
			if (dirs.length === 0) return;
			e.preventDefault();
			const idx = compIndex >= 0 ? (compIndex + 1) % dirs.length : 0;
			setCompIndex(idx);
			setDraft(dirs[idx].path);
			setBrowsePath(dirs[idx].path);
		}
	};

	const upPath = parentOf(browsePath);
	const norm = (p: string) => {
		const f = p.replace(/\\/g, "/").replace(/\/+$/, "");
		return /^[A-Za-z]:/.test(f) ? f.toLowerCase() : f;
	};
	const cur = norm(browsePath);
	const canAddRoot =
		Boolean(browsePath) &&
		browsePath !== MACHINE_ROOT &&
		cur !== norm(currentCwd) &&
		!workspaceRoots.some((r) => norm(r) === cur);

	return createPortal(
		<>
			<div
				className={`status-cwd-backdrop ${backdropClassName ?? ""}`.trim()}
				style={{ zIndex: overlayZIndex - 1 }}
				onClick={onClose}
				onPointerDown={(e) => e.stopPropagation()}
				onMouseDown={(e) => e.stopPropagation()}
			/>
			<div
				className={`cwd-picker ${className ?? ""}`.trim()}
				style={{ zIndex: overlayZIndex }}
				role={role}
				aria-label={ariaLabel}
				onPointerDown={(e) => e.stopPropagation()}
				onMouseDown={(e) => e.stopPropagation()}
				onWheel={(e) => e.stopPropagation()}
			>
				<DirectoryBrowserTabs
					supportsRemoteSsh={supportsRemoteSsh}
					activeTab={activeTab}
					onSelect={setActiveTab}
					onClose={onClose}
				/>

				{activeTab === "local" && (
					<>
						<div className="cwd-picker-head">
							<span className="cwd-picker-title" title={browsePath === MACHINE_ROOT ? t("computer") : browsePath}>
								{browsePath === MACHINE_ROOT ? <FiHardDrive /> : <FiFolder />}
								<span>{browsePath === MACHINE_ROOT ? t("computer") : browsePath}</span>
							</span>
						</div>
						<div className="cwd-toolbar" role="toolbar" aria-label={t("projectPickerTitle")}>
							<TipButton
								className={`cwd-jump ${browsePath === MACHINE_ROOT ? "active" : ""}`}
								tip={t("computer")}
								onClick={() => goQuickJump(MACHINE_ROOT)}
							>
								<FiHardDrive />
							</TipButton>
							{homeDir !== "" && (
								<TipButton
									className={`cwd-jump ${norm(browsePath) === norm(homeDir) ? "active" : ""}`}
									tip={`${t("homeDir")} ${homeDir}`}
									onClick={() => goQuickJump(homeDir)}
								>
									<FiHome />
								</TipButton>
							)}
							{desktopDir !== "" && (
								<TipButton
									className={`cwd-jump ${norm(browsePath) === norm(desktopDir) ? "active" : ""}`}
									tip={`${t("desktopDir")} ${desktopDir}`}
									onClick={() => goQuickJump(desktopDir)}
								>
									<FiMonitor />
								</TipButton>
							)}
							<span className="cwd-toolbar-sep" aria-hidden="true" />
							<TipButton
								className="cwd-jump tool-up"
								tip={upPath ? `${t("cwdGoUp")} · ${upPath}` : `${t("cwdGoUp")} · ${t("directoryBrowser.alreadyAtTop")}`}
								aria-disabled={!upPath}
								onClick={() => {
									if (upPath) goQuickJump(upPath);
								}}
							>
								<FiArrowUp />
							</TipButton>
							<TipButton
								className="cwd-jump tool-root"
								tip={
									canAddRoot
										? t("addWorkspaceRootHint")
										: browsePath === MACHINE_ROOT
											? `${t("addWorkspaceRoot")} · ${t("directoryBrowser.thisPcNotDirectory")}`
											: cur === norm(currentCwd)
												? `${t("addWorkspaceRoot")} · ${t("directoryBrowser.alreadyCurrentProject")}`
												: `${t("addWorkspaceRoot")} · ${t("directoryBrowser.alreadyWorkspaceRoot")}`
								}
								aria-disabled={!canAddRoot}
								onClick={() => {
									if (!canAddRoot) return;
									appSend({ type: "set_workspace_roots", roots: [...workspaceRoots, browsePath] });
								}}
							>
								<FiBookmark />
							</TipButton>
							<TipButton
								className={`cwd-jump tool-new ${showNew ? "active" : ""}`}
								tip={
									browsePath === MACHINE_ROOT
										? `${t("cwdNewFolder")} · ${t("directoryBrowser.cannotCreateHere")}`
										: showNew
											? t("cwdCancel")
											: t("cwdNewFolder")
								}
								aria-disabled={browsePath === MACHINE_ROOT}
								onClick={() => {
									if (browsePath === MACHINE_ROOT) return;
									if (showNew) {
										setShowNew(false);
										setNewName("");
										setLocalError(null);
									} else {
										setNewName("");
										setLocalError(null);
										setShowNew(true);
									}
								}}
							>
								<FiFolderPlus />
							</TipButton>
							<span className="cwd-toolbar-spacer" />
							<TipButton
								className="cwd-jump primary tool-pick"
								tip={
									browsePath === MACHINE_ROOT
										? `${t("cwdPickCurrent")} · ${t("directoryBrowser.thisPcCannotBeWorkspace")}`
										: `${t("cwdPickCurrent")} · ${browsePath}`
								}
								aria-disabled={browsePath === MACHINE_ROOT}
								onClick={() => commitLocal(browsePath)}
							>
								<FiCheck />
							</TipButton>
						</div>
						<div className="cwd-picker-row">
							<input
								ref={inputRef}
								className="status-cwd-input cwd-picker-input"
								value={draft}
								placeholder={t("enterPath")}
								spellCheck={false}
								onChange={(e) => {
									setDraft(e.target.value);
									setCompIndex(-1);
								}}
								onKeyDown={onLocalKeyDown}
							/>
							{draft.trim() !== "" && draft !== browsePath && (
								<TipButton
									className="cwd-jump tool-enter"
									tip={`${t("cwdEnter")} · ${draft.trim()}`}
									onClick={() => {
										setBrowsePath(draft.trim());
										setCompIndex(-1);
									}}
								>
									<FiArrowRight />
								</TipButton>
							)}
						</div>
						{mode === "project" && (
							<div className="cwd-picker-row cwd-project-name-row">
								<FiTag className="cwd-project-name-icon" aria-hidden="true" />
								<input
									className="status-cwd-input cwd-picker-input"
									value={projectNameDraft}
									placeholder={t("projectNamePlaceholder")}
									spellCheck={false}
									onChange={(e) => setProjectNameDraft(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === "Enter" && !e.nativeEvent.isComposing) {
											e.preventDefault();
											commitLocal(draft.trim() || browsePath);
										}
									}}
								/>
							</div>
						)}
						<div className="cwd-list">
							{upPath && (
								<div key=".." className="cwd-item">
									<button
										type="button"
										className="cwd-enter"
										title={`${t("cwdGoUp")} · ${upPath}`}
										onClick={() => goQuickJump(upPath)}
									>
										<FiFolder />
										<span className="cwd-name">..</span>
									</button>
								</div>
							)}
							{dirs.length === 0 && !upPath && <div className="cwd-empty">{t("cwdEmpty")}</div>}
							{dirs.map((d) => {
								const isHi = Boolean(highlightedPath) && normComparePath(d.path) === normComparePath(highlightedPath!);
								return (
									<div
										key={d.path}
										ref={isHi ? highlightedRef : undefined}
										className={`cwd-item${isHi ? " highlighted" : ""}`}
									>
										<button
											type="button"
											className="cwd-enter"
											title={`${t("cwdEnter")} ${d.path}`}
											onClick={() => {
												setBrowsePath(d.path);
												setDraft(d.path);
												setHighlightedPath(null);
												setCompIndex(-1);
											}}
										>
											<FiFolder />
											<span className="cwd-name">{d.name}</span>
										</button>
										<TipButton
											className="cwd-jump tool-choose"
											tip={`${t("cwdChoose")} · ${d.path}`}
											onClick={() => commitLocal(d.path)}
										>
											<FiCheck />
										</TipButton>
									</div>
								);
							})}
						</div>
						{showNew && (
							<div className="cwd-picker-foot">
								<div className="cwd-newrow">
									<input
										ref={newInputRef}
										value={newName}
										autoFocus
										spellCheck={false}
										placeholder={t("cwdNewName")}
										onChange={(e) => {
											setNewName(e.target.value);
											if (localError) setLocalError(null);
										}}
										onKeyDown={(e) => {
											if (e.key === "Enter" && !e.nativeEvent.isComposing) {
												e.preventDefault();
												handleCreateLocal();
											} else if (e.key === "Escape") {
												e.stopPropagation();
												setShowNew(false);
												setNewName("");
												setLocalError(null);
											}
										}}
									/>
									<TipButton className="cwd-jump primary" tip={t("cwdCreate")} onClick={handleCreateLocal}>
										<FiCheck />
									</TipButton>
									<TipButton
										className="cwd-jump"
										tip={t("cwdCancel")}
										onClick={() => {
											setShowNew(false);
											setNewName("");
											setLocalError(null);
										}}
									>
										<FiX />
									</TipButton>
								</div>
								{localError && (
									<div
										className="project-picker-error"
										style={{ color: "var(--red)", fontSize: "var(--fs-11)", marginTop: "4px" }}
									>
										{localError}
									</div>
								)}
							</div>
						)}
					</>
				)}

				{activeTab === "remote" && (
					<RemoteSshBrowserTab
						mode={mode}
						projectNameDraft={projectNameDraft}
						setProjectNameDraft={setProjectNameDraft}
						ssh={ssh}
					/>
				)}
			</div>
		</>,
		portalContainer ?? document.body,
	);
}
