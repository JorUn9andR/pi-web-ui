import { copyText } from "../clipboard";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
	FiCode,
	FiCopy,
	FiDownload,
	FiEye,
	FiFolder,
	FiFolderPlus,
	FiPlus,
	FiRefreshCw,
	FiSave,
	FiSearch,
	FiTrash2,
	FiX,
} from "react-icons/fi";
import { requestJson } from "../api-client";
import { useT } from "../i18n";
import { useOverlayZIndex } from "../overlay-stack";
import "./memory-explorer.css";

interface MemoryDocMeta {
	scope: string;
	path: string;
	name: string;
	title?: string;
	tags: string[];
	mtimeMs: number;
	sizeBytes: number;
	vectorSynced: boolean;
}

interface MemoryTreeFolder {
	name: string;
	path: string;
	folders: MemoryTreeFolder[];
	docs: MemoryDocMeta[];
}

interface MemorySearchHit {
	scope: string;
	path: string;
	heading: string;
	startLine: number;
	endLine: number;
	snippet: string;
	score: number;
}

interface MemoryIndexStats {
	docs: number;
	chunks: number;
	embeddedChunks: number;
	embedder: { id: string; model: string } | null;
}

interface SlashCommand {
	cmd: string;
	label: string;
	apply: (line: string) => string;
}

const SLASH_COMMANDS: SlashCommand[] = [
	{ cmd: "/h1", label: "H1", apply: (l) => `# ${l.replace(/\/[a-z0-9]*$/i, "").trim()}` },
	{ cmd: "/h2", label: "H2", apply: (l) => `## ${l.replace(/\/[a-z0-9]*$/i, "").trim()}` },
	{ cmd: "/h3", label: "H3", apply: (l) => `### ${l.replace(/\/[a-z0-9]*$/i, "").trim()}` },
	{ cmd: "/todo", label: "Todo", apply: (l) => `- [ ] ${l.replace(/\/[a-z0-9]*$/i, "").trim()}` },
	{ cmd: "/list", label: "List", apply: (l) => `- ${l.replace(/\/[a-z0-9]*$/i, "").trim()}` },
	{ cmd: "/quote", label: "Quote", apply: (l) => `> ${l.replace(/\/[a-z0-9]*$/i, "").trim()}` },
	{ cmd: "/bold", label: "Bold", apply: (l) => `${l.replace(/\/[a-z0-9]*$/i, "").trim()} **text**`.trim() },
	{ cmd: "/link", label: "Link", apply: (l) => `${l.replace(/\/[a-z0-9]*$/i, "").trim()} [title](url)`.trim() },
	{ cmd: "/code", label: "Code", apply: () => "```\n\n```" },
	{ cmd: "/hr", label: "Divider", apply: () => "---" },
];

export interface MemoryExplorerModalProps {
	onClose: () => void;
}

function renderInlineMarkdown(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>')
		.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
		.replace(/\*(.*?)\*/g, "<em>$1</em>")
		.replace(/~~(.*?)~~/g, "<del>$1</del>")
		.replace(/`([^`]+)`/g, "<code>$1</code>");
}

function splitScopeAndRelPath(raw: string): { scope: string; path: string } | null {
	const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
	if (!cleaned) return null;
	const parts = cleaned.split("/").filter(Boolean);
	if (parts.length === 1) {
		const file = parts[0].toLowerCase().endsWith(".md") ? parts[0] : `${parts[0]}.md`;
		return { scope: "global", path: file };
	}
	const fileRaw = parts[parts.length - 1];
	const file = fileRaw.toLowerCase().endsWith(".md") ? fileRaw : `${fileRaw}.md`;
	const multiNs = new Set(["bot", "plugin", "workspace"]);
	if (multiNs.has(parts[0]) && parts.length >= 3) {
		return { scope: `${parts[0]}/${parts[1]}`, path: [...parts.slice(2, -1), file].join("/") };
	}
	return { scope: parts[0], path: [...parts.slice(1, -1), file].join("/") };
}

function findFirstDoc(folders: MemoryTreeFolder[], docs: MemoryDocMeta[]): MemoryDocMeta | null {
	if (docs.length > 0) return docs[0];
	for (const f of folders) {
		const hit = findFirstDoc(f.folders, f.docs);
		if (hit) return hit;
	}
	return null;
}

export function MemoryExplorerModal({ onClose }: MemoryExplorerModalProps) {
	const t = useT();
	const zIndex = useOverlayZIndex();

	const [treeFolders, setTreeFolders] = useState<MemoryTreeFolder[]>([]);
	const [treeDocs, setTreeDocs] = useState<MemoryDocMeta[]>([]);
	const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set());
	const [stats, setStats] = useState<MemoryIndexStats | null>(null);

	const [activeDoc, setActiveDoc] = useState<{ scope: string; path: string } | null>(null);
	const [content, setContent] = useState("");
	const [dirty, setDirty] = useState(false);
	const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
	const [saveNote, setSaveNote] = useState("");
	const [sourceMode, setSourceMode] = useState(false);
	const [activeLineIdx, setActiveLineIdx] = useState<number | null>(null);
	const [highlightRange, setHighlightRange] = useState<{ start: number; end: number } | null>(null);

	const [searchQuery, setSearchQuery] = useState("");
	const [searchHits, setSearchHits] = useState<MemorySearchHit[] | null>(null);
	const [searching, setSearching] = useState(false);

	const [newTargetFolder, setNewTargetFolder] = useState<string | null>(null);
	const [newMode, setNewMode] = useState<"doc" | "folder">("doc");
	const [newDocInput, setNewDocInput] = useState("");

	const [slashFilter, setSlashFilter] = useState<string | null>(null);
	const [slashIdx, setSlashIdx] = useState(0);
	const [slashPos, setSlashPos] = useState<{ left: number; top: number } | null>(null);

	const [ctxMenu, setCtxMenu] = useState<
		| { kind: "folder"; x: number; y: number; path: string }
		| { kind: "doc"; x: number; y: number; scope: string; path: string; name: string }
		| null
	>(null);

	const [pendingDelete, setPendingDelete] = useState<
		{ kind: "doc"; scope: string; path: string; label: string } | { kind: "folder"; path: string; label: string } | null
	>(null);

	const saveTimerRef = useRef<number | null>(null);
	const activeLineRef = useRef<HTMLTextAreaElement | null>(null);
	const autoOpenedRef = useRef(false);

	const openDoc = useCallback(async (targetScope: string, path: string, range?: { start: number; end: number }) => {
		try {
			const res = await requestJson<{ ok: boolean; doc: { content: string } }>(
				`/api/memory/doc?scope=${encodeURIComponent(targetScope)}&path=${encodeURIComponent(path)}`,
			);
			setActiveDoc({ scope: targetScope, path });
			setContent(res.doc?.content ?? "");
			setDirty(false);
			setSaveState("idle");
			setSaveNote("");
			setActiveLineIdx(null);
			setHighlightRange(range ?? null);
		} catch {
			// ignore
		}
	}, []);

	const loadTree = useCallback(async () => {
		try {
			const [treeRes, statsRes] = await Promise.all([
				requestJson<{ ok: boolean; folders: MemoryTreeFolder[]; docs: MemoryDocMeta[] }>("/api/memory/tree?scope=*"),
				requestJson<{ ok: boolean; stats: MemoryIndexStats }>("/api/memory/stats"),
			]);
			const folders = treeRes.folders ?? [];
			const docs = treeRes.docs ?? [];
			setTreeFolders(folders);
			setTreeDocs(docs);
			if (statsRes.stats) setStats(statsRes.stats);
			if (!autoOpenedRef.current) {
				autoOpenedRef.current = true;
				const first = findFirstDoc(folders, docs);
				if (first) void openDoc(first.scope, first.path);
			}
		} catch {
			setTreeFolders([]);
			setTreeDocs([]);
		}
	}, [openDoc]);

	useEffect(() => {
		void loadTree();
	}, [loadTree]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				if (pendingDelete) setPendingDelete(null);
				else if (ctxMenu) setCtxMenu(null);
				else onClose();
			}
		};
		const onClickAway = () => setCtxMenu(null);
		window.addEventListener("keydown", onKey);
		window.addEventListener("click", onClickAway);
		return () => {
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("click", onClickAway);
		};
	}, [onClose, ctxMenu]);

	const persistDoc = useCallback(
		async (targetScope: string, path: string, nextContent: string) => {
			setSaveState("saving");
			setSaveNote("");
			try {
				const res = await requestJson<{
					ok: boolean;
					vectorStatus: string;
					chunksEmbedded: number;
					chunksReused: number;
				}>("/api/memory/doc", {
					method: "PUT",
					body: { scope: targetScope, path, content: nextContent, mode: "overwrite" },
				});
				setDirty(false);
				setSaveState("saved");
				setSaveNote(
					res.vectorStatus === "synced"
						? `${t("memoryVectorSynced")} (+${res.chunksEmbedded} / ↺${res.chunksReused})`
						: t("memoryFtsOnly"),
				);
				void loadTree();
			} catch (err) {
				setSaveState("error");
				setSaveNote(err instanceof Error ? err.message : String(err));
			}
		},
		[loadTree, t],
	);

	const updateContent = useCallback(
		(nextContent: string) => {
			setContent(nextContent);
			setDirty(true);
			setSaveState("idle");
			if (!activeDoc) return;
			if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
			const target = activeDoc;
			saveTimerRef.current = window.setTimeout(() => {
				void persistDoc(target.scope, target.path, nextContent);
			}, 700);
		},
		[activeDoc, persistDoc],
	);

	useEffect(() => {
		return () => {
			if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
		};
	}, []);

	const handleCreateEntry = async () => {
		const raw = newDocInput.trim();
		if (!raw) return;
		const combined = newTargetFolder ? `${newTargetFolder}/${raw}` : raw;
		if (newMode === "folder") {
			await requestJson("/api/memory/folder", { method: "POST", body: { path: combined } });
			if (newTargetFolder) {
				setCollapsedFolders((prev) => {
					const next = new Set(prev);
					next.delete(newTargetFolder);
					return next;
				});
			}
			setNewTargetFolder(null);
			setNewDocInput("");
			await loadTree();
			return;
		}
		const parsed = splitScopeAndRelPath(combined);
		if (!parsed) return;
		const title = parsed.path.split("/").pop()?.replace(/\.md$/i, "") ?? "Note";
		const template = `---\ntitle: ${title}\ntags: []\n---\n\n# ${title}\n\n`;
		await persistDoc(parsed.scope, parsed.path, template);
		setNewTargetFolder(null);
		setNewDocInput("");
		await openDoc(parsed.scope, parsed.path);
	};

	const confirmAndDelete = async () => {
		if (!pendingDelete) return;
		const target = pendingDelete;
		setPendingDelete(null);
		if (target.kind === "doc") {
			await requestJson(
				`/api/memory/doc?scope=${encodeURIComponent(target.scope)}&path=${encodeURIComponent(target.path)}`,
				{
					method: "DELETE",
				},
			);
			if (activeDoc?.scope === target.scope && activeDoc?.path === target.path) {
				setActiveDoc(null);
				setContent("");
				setDirty(false);
			}
		} else {
			await requestJson(`/api/memory/folder?path=${encodeURIComponent(target.path)}`, { method: "DELETE" });
			if (activeDoc) {
				const full = `${activeDoc.scope}/${activeDoc.path}`;
				if (full === target.path || full.startsWith(`${target.path}/`)) {
					setActiveDoc(null);
					setContent("");
					setDirty(false);
				}
			}
		}
		await loadTree();
	};

	const handleCopySource = async (docScope?: string, path?: string) => {
		let text = content;
		if (docScope && path && (activeDoc?.scope !== docScope || activeDoc?.path !== path)) {
			const res = await requestJson<{ ok: boolean; doc: { content: string } }>(
				`/api/memory/doc?scope=${encodeURIComponent(docScope)}&path=${encodeURIComponent(path)}`,
			);
			text = res.doc?.content ?? "";
		}
		await copyText(text);
		setSaveState("saved");
		setSaveNote(t("copied"));
	};

	const handleExportDoc = async (docScope: string, path: string) => {
		let text = content;
		if (activeDoc?.scope !== docScope || activeDoc?.path !== path) {
			const res = await requestJson<{ ok: boolean; doc: { content: string } }>(
				`/api/memory/doc?scope=${encodeURIComponent(docScope)}&path=${encodeURIComponent(path)}`,
			);
			text = res.doc?.content ?? "";
		}
		const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = path.split("/").pop() || "memory.md";
		a.click();
		URL.revokeObjectURL(url);
	};

	const collectScopes = (folders: MemoryTreeFolder[]): string[] => {
		const set = new Set<string>(["global"]);
		const walk = (node: MemoryTreeFolder) => {
			for (const d of node.docs) set.add(d.scope);
			for (const sub of node.folders) walk(sub);
		};
		for (const f of folders) walk(f);
		return [...set];
	};

	const handleSearch = async () => {
		const q = searchQuery.trim();
		if (!q) {
			setSearchHits(null);
			return;
		}
		setSearching(true);
		try {
			const scopes = collectScopes(treeFolders);
			const res = await requestJson<{ ok: boolean; hits: MemorySearchHit[] }>("/api/memory/search", {
				method: "POST",
				body: { scopes, query: q, topK: 20, mode: "hybrid" },
			});
			setSearchHits(res.hits ?? []);
		} catch {
			setSearchHits([]);
		} finally {
			setSearching(false);
		}
	};

	const handleReindex = async () => {
		const scopes = collectScopes(treeFolders);
		await Promise.all(
			scopes.map((s) => requestJson("/api/memory/reindex", { method: "POST", body: { scope: s } }).catch(() => {})),
		);
		await loadTree();
	};

	const lines = useMemo(() => content.replace(/\r\n/g, "\n").split("\n"), [content]);

	const filteredSlash = useMemo(() => {
		if (slashFilter === null) return [];
		const q = slashFilter.toLowerCase();
		return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q) || c.label.toLowerCase().includes(q.slice(1)));
	}, [slashFilter]);

	useEffect(() => {
		if (activeLineIdx !== null && activeLineRef.current) {
			const el = activeLineRef.current;
			el.focus();
			el.style.height = "auto";
			el.style.height = `${Math.max(28, el.scrollHeight)}px`;
		}
	}, [activeLineIdx]);

	const syncSlashPosition = () => {
		const el = activeLineRef.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		setSlashPos({
			left: Math.min(rect.left, window.innerWidth - 270),
			top: Math.min(rect.bottom + 6, window.innerHeight - 270),
		});
	};

	const applyLineChange = (idx: number, nextLine: string) => {
		const nextLines = [...lines];
		nextLines[idx] = nextLine;
		updateContent(nextLines.join("\n"));

		const slashMatch = /(?:^|\s)(\/[a-z0-9]*)$/i.exec(nextLine);
		if (slashMatch) {
			setSlashFilter(slashMatch[1]);
			setSlashIdx(0);
			syncSlashPosition();
		} else {
			setSlashFilter(null);
		}
	};

	const toggleTodoLine = (idx: number) => {
		const line = lines[idx] ?? "";
		const next = line.includes("- [ ]")
			? line.replace("- [ ]", "- [x]")
			: line.replace("- [x]", "- [ ]").replace("- [X]", "- [ ]");
		if (next !== line) applyLineChange(idx, next);
	};

	const openContextMenu = (
		e: ReactMouseEvent,
		payload: { kind: "folder"; path: string } | { kind: "doc"; scope: string; path: string; name: string },
	) => {
		e.preventDefault();
		e.stopPropagation();
		setCtxMenu({
			...payload,
			x: Math.min(e.clientX, window.innerWidth - 170),
			y: Math.min(e.clientY, window.innerHeight - 160),
		});
	};

	const renderDocRow = (doc: MemoryDocMeta) => {
		const isActive = activeDoc?.scope === doc.scope && activeDoc?.path === doc.path;
		return (
			<div
				key={`${doc.scope}:${doc.path}`}
				className={`doc-row ${isActive ? "active" : ""}`}
				onClick={() => void openDoc(doc.scope, doc.path)}
				onContextMenu={(e) => openContextMenu(e, { kind: "doc", scope: doc.scope, path: doc.path, name: doc.name })}
			>
				<span title={`${doc.scope}/${doc.path}`}>{doc.name}</span>
				<button
					type="button"
					className="doc-del"
					title={t("delete")}
					onClick={(e) => {
						e.stopPropagation();
						setPendingDelete({ kind: "doc", scope: doc.scope, path: doc.path, label: `${doc.scope}/${doc.path}` });
					}}
				>
					<FiTrash2 size={12} />
				</button>
			</div>
		);
	};

	const renderFolder = (folder: MemoryTreeFolder) => {
		const isCollapsed = collapsedFolders.has(folder.path);
		return (
			<div key={folder.path}>
				<div
					className="folder-row"
					onClick={() =>
						setCollapsedFolders((prev) => {
							const next = new Set(prev);
							if (next.has(folder.path)) next.delete(folder.path);
							else next.add(folder.path);
							return next;
						})
					}
					onContextMenu={(e) => openContextMenu(e, { kind: "folder", path: folder.path })}
				>
					<div className="folder-left">
						<FiFolder size={13} />
						<span title={folder.path}>{folder.name}</span>
					</div>
					<button
						type="button"
						className="icon-btn folder-plus"
						title={t("memoryNewFolder")}
						onClick={(e) => {
							e.stopPropagation();
							setCollapsedFolders((prev) => {
								const next = new Set(prev);
								next.delete(folder.path);
								return next;
							});
							setNewMode("folder");
							setNewTargetFolder(folder.path);
							setNewDocInput("");
						}}
					>
						<FiFolderPlus size={12} />
					</button>
					<button
						type="button"
						className="icon-btn folder-plus"
						title={t("memoryNewDoc")}
						onClick={(e) => {
							e.stopPropagation();
							setCollapsedFolders((prev) => {
								const next = new Set(prev);
								next.delete(folder.path);
								return next;
							});
							setNewMode("doc");
							setNewTargetFolder(folder.path);
							setNewDocInput("");
						}}
					>
						<FiPlus size={13} />
					</button>
					<button
						type="button"
						className="icon-btn folder-plus"
						title={t("delete")}
						onClick={(e) => {
							e.stopPropagation();
							setPendingDelete({ kind: "folder", path: folder.path, label: folder.path });
						}}
					>
						<FiTrash2 size={12} />
					</button>
				</div>
				{!isCollapsed && (
					<div className="doc-list">
						{newTargetFolder === folder.path && (
							<input
								autoFocus
								className="inline-input"
								placeholder={newMode === "folder" ? "subfolder" : "note.md"}
								value={newDocInput}
								onChange={(e) => setNewDocInput(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") void handleCreateEntry();
									if (e.key === "Escape") {
										e.stopPropagation();
										setNewTargetFolder(null);
									}
								}}
								onBlur={() => setNewTargetFolder(null)}
							/>
						)}
						{folder.folders.map((sub) => renderFolder(sub))}
						{folder.docs.map((doc) => renderDocRow(doc))}
					</div>
				)}
			</div>
		);
	};

	const renderPreviewLine = (line: string, idx: number) => {
		const lineNum = idx + 1;
		const isHl = highlightRange && lineNum >= highlightRange.start && lineNum <= highlightRange.end;
		const trimmed = line.trim();
		const baseCls = `line-block ${!trimmed ? "empty-line" : ""} ${isHl ? "highlighted" : ""}`;

		if (trimmed === "---") {
			return (
				<div key={idx} className={baseCls} onClick={() => setActiveLineIdx(idx)}>
					<hr className="md-hr" />
				</div>
			);
		}
		const hMatch = /^(#{1,3})\s+(.+)$/.exec(line);
		if (hMatch) {
			const Tag = hMatch[1].length === 1 ? "h1" : hMatch[1].length === 2 ? "h2" : "h3";
			return (
				<div key={idx} className={baseCls} onClick={() => setActiveLineIdx(idx)}>
					<Tag dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(hMatch[2]) }} />
				</div>
			);
		}
		const todoMatch = /^-\s+\[([ xX])\]\s+(.*)$/.exec(line);
		if (todoMatch) {
			const checked = todoMatch[1].toLowerCase() === "x";
			return (
				<div key={idx} className={baseCls} onClick={() => setActiveLineIdx(idx)}>
					<div className="li-item">
						<span
							className={`todo-box ${checked ? "done" : ""}`}
							onClick={(e) => {
								e.stopPropagation();
								toggleTodoLine(idx);
							}}
						>
							{checked ? "✓" : ""}
						</span>
						<span
							className={checked ? "todo-done-text" : ""}
							dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(todoMatch[2]) }}
						/>
					</div>
				</div>
			);
		}
		const liMatch = /^-\s+(.*)$/.exec(line);
		if (liMatch) {
			return (
				<div key={idx} className={baseCls} onClick={() => setActiveLineIdx(idx)}>
					<div className="li-item">
						<span className="li-bullet">•</span>
						<span dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(liMatch[1]) }} />
					</div>
				</div>
			);
		}
		if (line.startsWith("> ")) {
			return (
				<div key={idx} className={baseCls} onClick={() => setActiveLineIdx(idx)}>
					<blockquote dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(line.slice(2)) }} />
				</div>
			);
		}
		return (
			<div key={idx} className={baseCls} onClick={() => setActiveLineIdx(idx)}>
				{trimmed ? <p dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(line) }} /> : null}
			</div>
		);
	};

	const renderPreviewBlocks = () => {
		const nodes: React.ReactNode[] = [];
		let i = 0;
		while (i < lines.length) {
			if (activeLineIdx === i) {
				const line = lines[i];
				nodes.push(
					<textarea
						key={i}
						ref={activeLineRef}
						className="line-editor"
						rows={1}
						value={line}
						onChange={(e) => applyLineChange(i, e.target.value)}
						onBlur={() => {
							window.setTimeout(() => {
								setActiveLineIdx((cur) => (cur === i ? null : cur));
								setSlashFilter(null);
							}, 120);
						}}
						onKeyDown={(e) => {
							if (slashFilter !== null && filteredSlash.length > 0) {
								if (e.key === "ArrowDown") {
									e.preventDefault();
									setSlashIdx((idx) => (idx + 1) % filteredSlash.length);
									return;
								}
								if (e.key === "ArrowUp") {
									e.preventDefault();
									setSlashIdx((idx) => (idx - 1 + filteredSlash.length) % filteredSlash.length);
									return;
								}
								if (e.key === "Enter") {
									e.preventDefault();
									const picked = filteredSlash[slashIdx] ?? filteredSlash[0];
									applyLineChange(i, picked.apply(line));
									setSlashFilter(null);
									return;
								}
							}
							if (e.key === "Enter" && !e.shiftKey) {
								e.preventDefault();
								const nextLines = [...lines];
								nextLines.splice(i + 1, 0, "");
								updateContent(nextLines.join("\n"));
								setActiveLineIdx(i + 1);
							} else if (e.key === "ArrowUp" && i > 0) {
								e.preventDefault();
								setActiveLineIdx(i - 1);
							} else if (e.key === "ArrowDown" && i < lines.length - 1) {
								e.preventDefault();
								setActiveLineIdx(i + 1);
							} else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
								e.preventDefault();
								if (activeDoc) void persistDoc(activeDoc.scope, activeDoc.path, content);
							}
						}}
					/>,
				);
				i++;
				continue;
			}

			// 折叠多行代码块为整块 <pre class="code-block">（未在编辑该块任何一行时）
			if (lines[i].trim().startsWith("```")) {
				let end = i + 1;
				while (end < lines.length && !lines[end].trim().startsWith("```")) end++;
				const editingInside = activeLineIdx !== null && activeLineIdx >= i && activeLineIdx <= end;
				if (!editingInside && end < lines.length) {
					const codeBody = lines.slice(i + 1, end).join("\n");
					const blockStart = i;
					nodes.push(
						<div key={`code-${i}`} className="line-block" onClick={() => setActiveLineIdx(blockStart + 1)}>
							<pre className="code-block">{codeBody}</pre>
						</div>,
					);
					i = end + 1;
					continue;
				}
			}

			nodes.push(renderPreviewLine(lines[i], i));
			i++;
		}
		return nodes;
	};

	const crumbParts = activeDoc ? [...activeDoc.scope.split("/"), ...activeDoc.path.split("/")] : [];

	return (
		<div className="mem-backdrop" style={{ zIndex }}>
			<div className="mem-folio">
				<aside className="sidebar">
					<div className="sb-head">
						<span className="sb-label">{t("memoryModalTitle")}</span>
						<div className="sb-actions">
							<button
								type="button"
								className="icon-btn"
								title={t("memoryNewFolder")}
								onClick={() => {
									setNewMode("folder");
									setNewTargetFolder("");
									setNewDocInput("");
								}}
							>
								<FiFolderPlus size={14} />
							</button>
							<button
								type="button"
								className="icon-btn"
								title={t("memoryNewDoc")}
								onClick={() => {
									setNewMode("doc");
									setNewTargetFolder("");
									setNewDocInput("");
								}}
							>
								<FiPlus size={15} />
							</button>
							<button
								type="button"
								className="icon-btn"
								title={t("memoryReindex")}
								onClick={() => void handleReindex()}
							>
								<FiRefreshCw size={13} />
							</button>
						</div>
					</div>

					<div className="sb-search">
						<input
							className="sb-search-input"
							placeholder={t("memorySearchPlaceholder")}
							value={searchQuery}
							onChange={(e) => {
								setSearchQuery(e.target.value);
								if (!e.target.value.trim()) setSearchHits(null);
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter") void handleSearch();
							}}
						/>
						<button type="button" className="icon-btn" onClick={() => void handleSearch()}>
							<FiSearch size={13} />
						</button>
					</div>

					<div className="tree">
						{newTargetFolder === "" && (
							<input
								autoFocus
								className="inline-input"
								placeholder={newMode === "folder" ? "bot/qq-helper" : "global/note.md"}
								value={newDocInput}
								onChange={(e) => setNewDocInput(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") void handleCreateEntry();
									if (e.key === "Escape") {
										e.stopPropagation();
										setNewTargetFolder(null);
									}
								}}
								onBlur={() => setNewTargetFolder(null)}
							/>
						)}

						{searchHits !== null ? (
							searching ? (
								<div className="empty-state">{t("gsSearching")}</div>
							) : searchHits.length === 0 ? (
								<div className="empty-state">{t("gsNoResults")}</div>
							) : (
								searchHits.map((hit, idx) => (
									<div
										key={`${hit.scope}:${hit.path}:${hit.startLine}:${idx}`}
										className="hit-card"
										onClick={() => void openDoc(hit.scope, hit.path, { start: hit.startLine, end: hit.endLine })}
									>
										<div className="hit-meta">
											<span>
												{hit.scope}/{hit.path}#L{hit.startLine}
											</span>
											<span>{hit.score}</span>
										</div>
										<div className="hit-snippet">{hit.snippet}</div>
									</div>
								))
							)
						) : treeFolders.length === 0 && treeDocs.length === 0 ? (
							<div className="empty-state">{t("memoryEmptyScope")}</div>
						) : (
							<>
								{treeFolders.map((f) => renderFolder(f))}
								{treeDocs.map((d) => renderDocRow(d))}
							</>
						)}
					</div>
				</aside>

				<section className="main">
					<header className="topbar">
						<div className="crumb">
							<span>{t("memoryModalTitle")}</span>
							{crumbParts.map((seg, i) => (
								<span key={`${seg}-${i}`} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
									<span>/</span>
									<span className={i === crumbParts.length - 1 ? "cur" : ""}>{seg}</span>
								</span>
							))}
						</div>

						<div className="top-actions">
							<span className={`save-dot ${saveState}`}>
								{saveState === "saving"
									? t("saving")
									: saveState === "saved"
										? saveNote || t("settingsMemoryEmbeddingSaved")
										: saveState === "error"
											? saveNote
											: dirty
												? "•"
												: t("memoryAutoSave")}
							</span>
							{stats && (
								<span className="stats-pill">
									{stats.docs} docs · {stats.embedder ? stats.embedder.model : t("memoryFtsOnly")}
								</span>
							)}
							{activeDoc && (
								<>
									<button
										type="button"
										className="top-btn"
										onClick={() => {
											setSourceMode((v) => !v);
											setActiveLineIdx(null);
										}}
									>
										{sourceMode ? <FiEye size={13} /> : <FiCode size={13} />}
										{sourceMode ? t("memoryLivePreview") : t("memorySourceMode")}
									</button>
									<button type="button" className="top-btn" onClick={() => void handleCopySource()}>
										<FiCopy size={13} />
										{t("memoryCopySource")}
									</button>
									<button
										type="button"
										className="top-btn"
										onClick={() => void handleExportDoc(activeDoc.scope, activeDoc.path)}
									>
										<FiDownload size={13} />
										{t("memoryExportMd")}
									</button>
									<button
										type="button"
										className="top-btn"
										onClick={() => void persistDoc(activeDoc.scope, activeDoc.path, content)}
									>
										<FiSave size={13} />
										{t("memorySaveNow")}
									</button>
									<button
										type="button"
										className="top-btn danger"
										title={t("delete")}
										onClick={() =>
											setPendingDelete({
												kind: "doc",
												scope: activeDoc.scope,
												path: activeDoc.path,
												label: `${activeDoc.scope}/${activeDoc.path}`,
											})
										}
									>
										<FiTrash2 size={13} />
									</button>
								</>
							)}
							<button type="button" className="icon-btn" onClick={onClose} title={t("close")}>
								<FiX size={16} />
							</button>
						</div>
					</header>

					<div
						className="canvas"
						onClick={(e) => {
							if (!activeDoc || sourceMode) return;
							if (e.target === e.currentTarget) {
								if (lines.length === 0 || lines[lines.length - 1].trim() !== "") {
									updateContent(`${content.replace(/\n$/, "")}\n`);
									setActiveLineIdx(lines.length);
								} else {
									setActiveLineIdx(lines.length - 1);
								}
							}
						}}
					>
						{activeDoc ? (
							<div className="doc-container">
								<div className="hint-bar">{t("memoryHintBar")}</div>
								{sourceMode ? (
									<textarea
										className="source-editor"
										value={content}
										onChange={(e) => updateContent(e.target.value)}
										onKeyDown={(e) => {
											if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
												e.preventDefault();
												void persistDoc(activeDoc.scope, activeDoc.path, content);
											}
										}}
									/>
								) : (
									renderPreviewBlocks()
								)}
							</div>
						) : (
							<div className="empty-state">
								<p>{t("memorySelectDocHint")}</p>
							</div>
						)}
					</div>
				</section>

				{slashFilter !== null && filteredSlash.length > 0 && slashPos && (
					<div className="slash-menu" style={{ left: slashPos.left, top: slashPos.top }}>
						{filteredSlash.map((item, i) => (
							<button
								key={item.cmd}
								type="button"
								className={`slash-item ${i === slashIdx ? "active" : ""}`}
								onMouseDown={(e) => {
									e.preventDefault();
									if (activeLineIdx !== null) {
										applyLineChange(activeLineIdx, item.apply(lines[activeLineIdx] ?? ""));
									}
									setSlashFilter(null);
								}}
							>
								<span className="slash-left">
									<span className="slash-badge">{item.cmd}</span>
									<span>{item.label}</span>
								</span>
							</button>
						))}
					</div>
				)}

				{ctxMenu && (
					<div className="ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }} onClick={(e) => e.stopPropagation()}>
						{ctxMenu.kind === "folder" ? (
							<>
								<button
									type="button"
									className="ctx-item"
									onClick={() => {
										setCollapsedFolders((prev) => {
											const next = new Set(prev);
											next.delete(ctxMenu.path);
											return next;
										});
										setNewMode("doc");
										setNewTargetFolder(ctxMenu.path);
										setNewDocInput("");
										setCtxMenu(null);
									}}
								>
									<FiPlus size={13} />
									{t("memoryNewDoc")}
								</button>
								<button
									type="button"
									className="ctx-item"
									onClick={() => {
										setCollapsedFolders((prev) => {
											const next = new Set(prev);
											next.delete(ctxMenu.path);
											return next;
										});
										setNewMode("folder");
										setNewTargetFolder(ctxMenu.path);
										setNewDocInput("");
										setCtxMenu(null);
									}}
								>
									<FiFolderPlus size={13} />
									{t("memoryNewFolder")}
								</button>
								<div className="ctx-sep" />
								<button
									type="button"
									className="ctx-item danger"
									onClick={() => {
										setPendingDelete({ kind: "folder", path: ctxMenu.path, label: ctxMenu.path });
										setCtxMenu(null);
									}}
								>
									<FiTrash2 size={13} />
									{t("delete")}
								</button>
							</>
						) : (
							<>
								<button
									type="button"
									className="ctx-item"
									onClick={() => {
										void handleCopySource(ctxMenu.scope, ctxMenu.path);
										setCtxMenu(null);
									}}
								>
									<FiCopy size={13} />
									{t("memoryCopySource")}
								</button>
								<button
									type="button"
									className="ctx-item"
									onClick={() => {
										void handleExportDoc(ctxMenu.scope, ctxMenu.path);
										setCtxMenu(null);
									}}
								>
									<FiDownload size={13} />
									{t("memoryExportMd")}
								</button>
								<div className="ctx-sep" />
								<button
									type="button"
									className="ctx-item danger"
									onClick={() => {
										setPendingDelete({
											kind: "doc",
											scope: ctxMenu.scope,
											path: ctxMenu.path,
											label: `${ctxMenu.scope}/${ctxMenu.path}`,
										});
										setCtxMenu(null);
									}}
								>
									<FiTrash2 size={13} />
									{t("delete")}
								</button>
							</>
						)}
					</div>
				)}

				{pendingDelete && (
					<div className="mem-confirm-backdrop" onClick={() => setPendingDelete(null)}>
						<div className="mem-confirm-card" onClick={(e) => e.stopPropagation()}>
							<p className="mem-confirm-msg">{t("memoryDeleteConfirm", { name: pendingDelete.label })}</p>
							<div className="mem-confirm-actions">
								<button type="button" className="mem-confirm-btn" onClick={() => setPendingDelete(null)}>
									{t("cancel")}
								</button>
								<button type="button" className="mem-confirm-btn danger" onClick={() => void confirmAndDelete()}>
									{t("delete")}
								</button>
							</div>
						</div>
					</div>
				)}
			</div>
		</div>
	);
}
