import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
} from "react";
import { FiCpu, FiEye, FiRefreshCw, FiSearch, FiSettings, FiZap } from "react-icons/fi";
import type { ModelInfo, ProviderKeyInfo } from "../types";
import { DropdownItem } from "./Dropdown";
import { useT } from "../i18n";
import { bareModelId } from "../model-key";
import { fetchModelUsage, loadModelUsage, sortByUsage } from "../model-usage";
import { appSend } from "../app-globals";

export function matchesModelId(m: ModelInfo, currentModelId?: string | null): boolean {
	if (!currentModelId) return false;
	return (
		currentModelId === m.id ||
		`${m.provider}/${m.id}` === currentModelId ||
		(currentModelId.includes("/") && currentModelId.split("/")[1] === m.id)
	);
}

/** 服务商显示名：优先用 providers 表里的 name（models.json 的 name / 内置名），回退到 provider id。 */
export function providerLabel(
	provider: string,
	providers?: ReadonlyArray<{ id: string; name?: string | null }> | null,
): string {
	const name = provider ? providers?.find((p) => p.id === provider)?.name?.trim() : "";
	return name || provider;
}

/**
 * 「设为 / 取消全局默认模型」的唯一出口：模型菜单都从这里发消息，别在各处手抄一遍。
 * @returns 是否投递成功（未连上后端时为 false）
 */
export function toggleModelDefault(model: Pick<ModelInfo, "id">, isDefault: boolean): boolean {
	return isDefault
		? appSend({ type: "clear_default_model" })
		: appSend({ type: "set_default_model", modelId: model.id });
}

export interface CurrentModelRef {
	modelName: string;
	modelId: string;
	provider: string;
	providerLabel: string;
	keyName: string | null;
}

/** 解析「本会话正在使用的模型」：模型名 + 服务商显示名 + 激活密钥，供菜单顶部摘要使用。 */
export function resolveCurrentModelRef(
	currentModelId: string | null | undefined,
	models: ModelInfo[],
	providers?: ReadonlyArray<{ id: string; name?: string | null }> | null,
	providerKeys?: Record<string, ProviderKeyInfo[]>,
): CurrentModelRef | null {
	const ref = currentModelId?.trim();
	if (!ref) return null;
	const splitAt = ref.indexOf("/");
	const rawProvider = splitAt > 0 ? ref.slice(0, splitAt) : "";
	const rawModelId = splitAt > 0 ? ref.slice(splitAt + 1) : ref;
	const hit =
		models.find((m) => m.id === ref) ??
		models.find((m) => `${m.provider}/${bareModelId(m.id)}` === ref) ??
		models.find((m) => m.provider === rawProvider && bareModelId(m.id) === rawModelId) ??
		null;
	const provider = hit?.provider || rawProvider;
	const keys = provider ? providerKeys?.[provider] : undefined;
	return {
		modelName: hit?.name || rawModelId,
		modelId: hit ? bareModelId(hit.id) : rawModelId,
		provider,
		providerLabel: providerLabel(provider, providers),
		keyName: keys && keys.length > 1 ? (keys.find((k) => k.active)?.name ?? null) : null,
	};
}

export interface UniversalModelPickerProps {
	models: ModelInfo[];
	modelsLoading?: boolean;
	providerKeys?: Record<string, ProviderKeyInfo[]>;
	providers?: ReadonlyArray<{ id: string; name?: string | null }>;
	/**
	 * 全局默认模型（"provider/id"）。两个值含义不同，不能混：
	 * - `undefined`：这个选择器不管默认模型（Bot 模型、目标评审模型等），不显示 ☆；
	 * - `null`：还没有默认模型 —— 仍然要显示 ☆，否则「没有任何默认模型时无法指定默认模型」。
	 */
	defaultModel?: string | null;
	currentModelId?: string | null;
	active: boolean;
	onEnsureModels: () => void;
	loading?: boolean;
	onRefresh: () => void;
	onManageModels?: () => void;
	onPickModel: (m: ModelInfo, key: ProviderKeyInfo | null) => void;
	onToggleDefault?: (m: ModelInfo, isDefault: boolean) => void;
	isRowActive?: (m: ModelInfo, key: ProviderKeyInfo | null) => boolean;
	extraTopRow?: ReactNode;
	listRef?: RefObject<HTMLDivElement | null>;
	autoFocusSearch?: boolean;
	hideTitle?: boolean;
	bodyStyle?: CSSProperties;
	scrollStyle?: CSSProperties;
}

export function UniversalModelPicker({
	models,
	modelsLoading = false,
	providerKeys = {},
	providers,
	defaultModel,
	currentModelId,
	active,
	onEnsureModels,
	loading = false,
	onRefresh,
	onManageModels,
	onPickModel,
	onToggleDefault,
	isRowActive,
	extraTopRow,
	listRef,
	autoFocusSearch = false,
	bodyStyle,
	scrollStyle,
}: UniversalModelPickerProps) {
	const t = useT();
	const [modelFilter, setModelFilter] = useState("");
	const [providerFilter, setProviderFilter] = useState<{ provider: string; keyName: string | null } | null>(null);
	const [onlyReasoning, setOnlyReasoning] = useState(false);
	const [onlyVision, setOnlyVision] = useState(false);
	const [usage, setUsage] = useState<Record<string, number>>({});
	const [showAllModels, setShowAllModels] = useState(false);
	const [highlightedIdx, setHighlightedIdx] = useState(0);
	const [hoveredId, setHoveredId] = useState<string | null>(null);
	const ensureRef = useRef(onEnsureModels);
	ensureRef.current = onEnsureModels;

	/** 列表滚动容器：内部选项"当前"定位 + 向外回填 listRef（调用方开窗时也会用到）。 */
	const innerListRef = useRef<HTMLDivElement | null>(null);
	const setListEl = useCallback(
		(el: HTMLDivElement | null) => {
			innerListRef.current = el;
			if (listRef) (listRef as { current: HTMLDivElement | null }).current = el;
		},
		[listRef],
	);

	const currentRef = useMemo(
		() => resolveCurrentModelRef(currentModelId, models, providers, providerKeys),
		[currentModelId, models, providers, providerKeys],
	);

	const focusCurrentRow = () => {
		setModelFilter("");
		setProviderFilter(null);
		setOnlyReasoning(false);
		setOnlyVision(false);
		requestAnimationFrame(() => {
			const el = innerListRef.current?.querySelector<HTMLElement>(".dd-item.active");
			if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
		});
	};

	useEffect(() => {
		if (!active) {
			setModelFilter("");
			setProviderFilter(null);
			setOnlyReasoning(false);
			setOnlyVision(false);
			setShowAllModels(false);
			setHighlightedIdx(0);
			setHoveredId(null);
			return;
		}
		let cancelled = false;
		setUsage(loadModelUsage());
		void fetchModelUsage().then((fresh) => {
			if (!cancelled) setUsage(fresh);
		});
		ensureRef.current();
		return () => {
			cancelled = true;
		};
	}, [active]);

	const enabledCount = useMemo(() => models.filter((m) => m.enabled !== false).length, [models]);
	const hasEnabledScope = models.some((m) => m.enabled === false);

	const visibleModels = useMemo(() => {
		if (!hasEnabledScope || showAllModels) return models;
		return models.filter((m) => m.enabled !== false || matchesModelId(m, currentModelId));
	}, [models, hasEnabledScope, showAllModels, currentModelId]);

	const filteredModels = useMemo(() => {
		const q = modelFilter.trim().toLowerCase();
		let base = visibleModels;
		if (providerFilter) {
			base = base.filter((m) => m.provider === providerFilter.provider);
		}
		if (onlyReasoning) {
			base = base.filter((m) => Boolean(m.reasoning));
		}
		if (onlyVision) {
			base = base.filter((m) => Boolean(m.vision));
		}
		if (!q) return sortByUsage(base, usage);
		return sortByUsage(
			base.filter(
				(m) =>
					m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q),
			),
			usage,
		);
	}, [visibleModels, modelFilter, providerFilter, onlyReasoning, onlyVision, usage]);

	const providerEntries = useMemo(() => {
		const counts = new Map<string, number>();
		for (const m of visibleModels) {
			counts.set(m.provider, (counts.get(m.provider) ?? 0) + 1);
		}
		const out: Array<{ provider: string; count: number; keyName: string | null }> = [];
		for (const [provider, count] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
			const keys = providerKeys[provider];
			if (keys && keys.length > 1) {
				for (const k of keys) {
					out.push({ provider, count, keyName: k.name });
				}
			} else {
				out.push({ provider, count, keyName: null });
			}
		}
		return out;
	}, [visibleModels, providerKeys]);

	const displayRows = useMemo(() => {
		const rows: Array<{ model: ModelInfo; key: ProviderKeyInfo | null; active: boolean }> = [];
		for (const m of filteredModels) {
			let key: ProviderKeyInfo | null = null;
			const keys = providerKeys[m.provider];
			if (keys && keys.length > 1) {
				key = keys.find((k) => k.active) ?? keys[0];
				if (providerFilter?.provider === m.provider && providerFilter.keyName) {
					const sel = keys.find((k) => k.name === providerFilter.keyName);
					if (sel) key = sel;
				}
			}
			const active = isRowActive ? isRowActive(m, key) : matchesModelId(m, currentModelId) && (!key || key.active);
			rows.push({ model: m, key, active });
		}
		return rows;
	}, [filteredModels, providerKeys, providerFilter, isRowActive, currentModelId]);

	const clampedHighlight = Math.min(highlightedIdx, Math.max(0, displayRows.length - 1));
	const hoveredRow =
		(hoveredId ? displayRows.find((r) => r.model.id === hoveredId) : null) ?? displayRows[clampedHighlight] ?? null;

	const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (displayRows.length === 0) return;
		if (e.key === "ArrowDown") {
			e.preventDefault();
			setHighlightedIdx((prev) => Math.min(displayRows.length - 1, prev + 1));
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			setHighlightedIdx((prev) => Math.max(0, prev - 1));
		} else if (e.key === "Enter") {
			const target = displayRows[clampedHighlight];
			if (target) {
				e.preventDefault();
				onPickModel(target.model, target.key);
			}
		}
	};

	const selectedProviderValue = providerFilter
		? providerFilter.keyName
			? `${providerFilter.provider}::${providerFilter.keyName}`
			: providerFilter.provider
		: "";

	/** 能力跟值分开看：没设默认（null）也得有 ☆；不传（undefined）才是「这本菜单不管默认模型」。 */
	const canToggleDefault = defaultModel !== undefined;
	const showCompactBar = Boolean(defaultModel) || hasEnabledScope || Boolean(currentRef);

	return (
		<>
			{showCompactBar && (
				<div className="dd-header dd-header-flex dd-model-topbar">
					{currentRef ? (
						<button type="button" className="dd-current-row" title={t("currentModelHint")} onClick={focusCurrentRow}>
							<span className="dd-current-tag">{t("currentModelLabel")}</span>
							<span className="dd-current-name">{currentRef.modelName}</span>
							<span className="dd-current-provider" title={currentRef.provider}>
								{currentRef.providerLabel}
							</span>
							{currentRef.keyName && <span className="dd-current-key">{currentRef.keyName}</span>}
						</button>
					) : (
						<span />
					)}
					<div className="dd-header-actions">
						{Boolean(defaultModel) && (
							<div className="dd-header-default" title={t("defaultModelLabel", { model: defaultModel ?? "" })}>
								<span className="dd-header-default-star">★</span>
								<span className="dd-header-default-name">
									{defaultModel!.includes("/") ? defaultModel!.split("/").slice(1).join("/") : defaultModel}
								</span>
								<button
									type="button"
									className="dd-header-default-clear"
									title={t("clearDefaultModel")}
									onClick={(e) => {
										e.stopPropagation();
										appSend({ type: "clear_default_model" });
									}}
								>
									✕
								</button>
							</div>
						)}
						{hasEnabledScope && (
							<button
								type="button"
								className={`dd-scope-toggle ${showAllModels ? "active" : ""}`}
								onClick={() => setShowAllModels((v) => !v)}
								title={
									showAllModels
										? t("showEnabledModelsTitle", { n: enabledCount })
										: t("showAllModelsTitle", { n: models.length })
								}
							>
								{showAllModels ? t("showEnabledModels", { n: enabledCount }) : t("showAllModels", { n: models.length })}
							</button>
						)}
					</div>
				</div>
			)}

			<div className="dd-search-row dd-model-toolbar">
				<div className="dd-model-search-box">
					<FiSearch />
					<input
						className="dd-search"
						type="text"
						autoFocus={autoFocusSearch}
						placeholder={t("searchModels")}
						value={modelFilter}
						onChange={(e) => {
							setModelFilter(e.target.value);
							setHighlightedIdx(0);
						}}
						onKeyDown={handleSearchKeyDown}
					/>
				</div>
				{providerEntries.length > 1 && (
					<select
						className="dd-provider-select"
						aria-label={t("providers")}
						value={selectedProviderValue}
						onChange={(e) => {
							const val = e.target.value;
							setHighlightedIdx(0);
							if (!val) {
								setProviderFilter(null);
								return;
							}
							const sep = val.indexOf("::");
							if (sep > 0) {
								setProviderFilter({ provider: val.slice(0, sep), keyName: val.slice(sep + 2) });
							} else {
								setProviderFilter({ provider: val, keyName: null });
							}
						}}
					>
						<option value="">
							{t("allProviders")} ({visibleModels.length})
						</option>
						{providerEntries.map((entry) => {
							const val = entry.keyName ? `${entry.provider}::${entry.keyName}` : entry.provider;
							const label = providerLabel(entry.provider, providers);
							return (
								<option key={val} value={val}>
									{entry.keyName ? `${label} · ${entry.keyName}` : label} ({entry.count})
								</option>
							);
						})}
					</select>
				)}
				<div className="dd-model-cap-filters">
					<button
						type="button"
						className={`dd-cap-filter-btn ${onlyReasoning ? "active" : ""}`}
						title={t("reasoning")}
						aria-label={t("reasoning")}
						aria-pressed={onlyReasoning}
						onClick={() => {
							setOnlyReasoning((v) => !v);
							setHighlightedIdx(0);
						}}
					>
						<FiCpu />
					</button>
					<button
						type="button"
						className={`dd-cap-filter-btn ${onlyVision ? "active" : ""}`}
						title={t("vision")}
						aria-label={t("vision")}
						aria-pressed={onlyVision}
						onClick={() => {
							setOnlyVision((v) => !v);
							setHighlightedIdx(0);
						}}
					>
						<FiEye />
					</button>
				</div>
				<div className="dd-model-toolbar-actions">
					<button
						type="button"
						className="dd-header-btn dd-refresh-btn"
						onClick={onRefresh}
						title={t("refreshModels")}
						aria-label={t("refreshModels")}
					>
						<FiRefreshCw className={loading || modelsLoading ? "spin" : ""} />
					</button>
					{onManageModels && (
						<button
							type="button"
							className="dd-header-btn dd-manage-btn"
							onClick={onManageModels}
							title={t("manageModels")}
							aria-label={t("manageModels")}
						>
							<FiSettings />
						</button>
					)}
				</div>
			</div>

			<div className="dd-model-body" style={bodyStyle}>
				<div className="dd-model-scroll" ref={setListEl} style={scrollStyle}>
					{(loading || modelsLoading) && <div className="dd-loading">{t("loading")}</div>}
					{models.length === 0 && !loading && !modelsLoading && <div className="dd-loading">{t("noModels")}</div>}
					{extraTopRow}
					{filteredModels.length === 0 && visibleModels.length > 0 && (
						<div className="dd-loading">
							<div>{t("noModelMatches")}</div>
							{hasEnabledScope && !showAllModels && (
								<button type="button" className="dd-scope-switch-link" onClick={() => setShowAllModels(true)}>
									{t("searchAllModelsHint", { n: models.length })}
								</button>
							)}
						</div>
					)}
					{displayRows.map((row, idx) => {
						const m = row.model;
						const isDefault = defaultModel !== undefined && defaultModel === m.id;
						const bare = bareModelId(m.id);
						const pLabel = providerLabel(m.provider, providers);
						const count = usage[m.id] ?? 0;
						const hoverTip = row.key ? `${pLabel} (${row.key.name}) · ${bare}` : `${pLabel} · ${bare}`;
						return (
							<DropdownItem
								key={row.key ? `${m.id}::${row.key.name}` : m.id}
								active={row.active}
								className={idx === clampedHighlight && !row.active ? "dd-item-highlighted" : undefined}
								title={hoverTip}
								onMouseEnter={() => {
									setHoveredId(m.id);
									setHighlightedIdx(idx);
								}}
								onClick={() => onPickModel(m, row.key)}
							>
								<span className="dd-model-row">
									<span className="dd-model-name">{m.name}</span>
									{row.active && <span className="dd-model-current">{t("currentModelBadge")}</span>}
								</span>
								<span className="dd-model-trailing">
									{count > 0 && (
										<span className="dd-model-usage" title={t("modelUsedCount", { n: count })}>
											<FiZap aria-hidden="true" />
											<span>{count}</span>
										</span>
									)}
									{(m.reasoning || m.vision) && (
										<span className="dd-model-badges">
											{m.reasoning && (
												<span className="dd-model-cap-icon" title={t("reasoning")} aria-label={t("reasoning")}>
													<FiCpu aria-hidden="true" />
												</span>
											)}
											{m.vision && (
												<span className="dd-model-cap-icon" title={t("vision")} aria-label={t("vision")}>
													<FiEye aria-hidden="true" />
												</span>
											)}
										</span>
									)}
									{canToggleDefault &&
										(onToggleDefault ? (
											<button
												type="button"
												className={`dd-star-btn ${isDefault ? "active" : ""}`}
												title={isDefault ? t("cancelDefaultTooltip") : t("setDefaultTooltip")}
												onClick={(e) => {
													e.stopPropagation();
													onToggleDefault(m, isDefault);
												}}
											>
												{isDefault ? "★" : "☆"}
											</button>
										) : (
											<span className={`dd-star-btn ${isDefault ? "active" : ""}`}>{isDefault ? "★" : "☆"}</span>
										))}
								</span>
							</DropdownItem>
						);
					})}
				</div>
			</div>

			{hoveredRow && (
				<div className="dd-model-hover-bar">
					<span className="dd-model-hover-provider">{providerLabel(hoveredRow.model.provider, providers)}</span>
					<span className="dd-model-hover-id" title={hoveredRow.model.id}>
						{bareModelId(hoveredRow.model.id)}
					</span>
					{hoveredRow.key && (
						<span className={`dd-model-key ${hoveredRow.key.active ? "active" : ""}`}>
							{hoveredRow.key.active ? "●" : "○"} {hoveredRow.key.name}
						</span>
					)}
				</div>
			)}
		</>
	);
}
