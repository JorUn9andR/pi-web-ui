import { useEffect, useState } from "react";
import { FiDatabase, FiDownload, FiRotateCcw, FiSave } from "react-icons/fi";
import { requestJson } from "../../api-client";
import { useT } from "../../i18n";
import { FieldRow } from "./FieldRow";
import { ToggleRow } from "./ToggleRow";

interface MemoryEmbeddingPublicConfig {
	enabled: boolean;
	autoInject: boolean;
	provider: "openai" | "local";
	baseUrl: string;
	model: string;
	hasApiKey: boolean;
	apiKeyMasked: string;
	localModel: string;
	hfMirror: boolean;
	localRuntimeReady: boolean;
	updatedAt: number;
}

const REMOTE_PRESETS = [
	{ label: "Ollama (bge-m3)", baseUrl: "http://127.0.0.1:11434/v1", model: "bge-m3" },
	{ label: "OpenAI (3-small)", baseUrl: "https://api.openai.com/v1", model: "text-embedding-3-small" },
	{ label: "SiliconFlow (bge-m3)", baseUrl: "https://api.siliconflow.cn/v1", model: "BAAI/bge-m3" },
] as const;

const LOCAL_MODEL_PRESETS = [
	{ label: "bge-small-zh (~25MB)", model: "Xenova/bge-small-zh-v1.5" },
	{ label: "MiniLM-L6 (~23MB)", model: "Xenova/all-MiniLM-L6-v2" },
	{ label: "multilingual-e5 (~118MB)", model: "Xenova/multilingual-e5-small" },
] as const;

export function MemoryEmbeddingSection() {
	const t = useT();
	const [enabled, setEnabled] = useState(false);
	const [autoInject, setAutoInject] = useState(false);
	const [provider, setProvider] = useState<"openai" | "local">("openai");
	const [baseUrl, setBaseUrl] = useState("");
	const [model, setModel] = useState("");
	const [apiKey, setApiKey] = useState("");
	const [hasApiKey, setHasApiKey] = useState(false);
	const [apiKeyMasked, setApiKeyMasked] = useState("");
	const [localModel, setLocalModel] = useState("Xenova/bge-small-zh-v1.5");
	const [hfMirror, setHfMirror] = useState(true);
	const [localRuntimeReady, setLocalRuntimeReady] = useState(false);
	const [installing, setInstalling] = useState(false);
	const [saving, setSaving] = useState(false);
	const [status, setStatus] = useState<"" | "saved" | "failed">("");
	const [errorMsg, setErrorMsg] = useState("");

	const applyPublicConfig = (cfg: MemoryEmbeddingPublicConfig) => {
		setEnabled(cfg.enabled);
		setAutoInject(Boolean(cfg.autoInject));
		setProvider(cfg.provider);
		setBaseUrl(cfg.baseUrl);
		setModel(cfg.model);
		setHasApiKey(cfg.hasApiKey);
		setApiKeyMasked(cfg.apiKeyMasked);
		setLocalModel(cfg.localModel || "Xenova/bge-small-zh-v1.5");
		setHfMirror(cfg.hfMirror);
		setLocalRuntimeReady(cfg.localRuntimeReady);
	};

	useEffect(() => {
		let alive = true;
		void requestJson<{ ok: boolean; config: MemoryEmbeddingPublicConfig }>("/api/memory/config")
			.then((res) => {
				if (!alive || !res.config) return;
				applyPublicConfig(res.config);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, []);

	const save = async (clearKey = false): Promise<void> => {
		setSaving(true);
		setStatus("");
		setErrorMsg("");
		try {
			const res = await requestJson<{ ok: boolean; config: MemoryEmbeddingPublicConfig }>("/api/memory/config", {
				method: "PUT",
				body: {
					enabled,
					autoInject,
					provider,
					baseUrl,
					model,
					localModel,
					hfMirror,
					...(clearKey ? { clearApiKey: true } : apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
				},
			});
			if (res.config) {
				applyPublicConfig(res.config);
				setApiKey("");
			}
			setStatus("saved");
		} catch (err) {
			setStatus("failed");
			setErrorMsg(err instanceof Error ? err.message : String(err));
		} finally {
			setSaving(false);
		}
	};

	const installLocal = async (): Promise<void> => {
		setInstalling(true);
		setStatus("");
		setErrorMsg("");
		try {
			const res = await requestJson<{ ok: boolean; config: MemoryEmbeddingPublicConfig }>("/api/memory/install-local", {
				method: "POST",
			});
			if (res.config) applyPublicConfig(res.config);
			setStatus("saved");
		} catch (err) {
			setStatus("failed");
			setErrorMsg(err instanceof Error ? err.message : String(err));
		} finally {
			setInstalling(false);
		}
	};

	return (
		<div className="set-section" style={{ marginTop: 20 }}>
			<div className="set-section-title">
				<FiDatabase className="set-section-icon" />
				{t("settingsMemoryEmbedding")}
			</div>
			<p className="set-hint" style={{ margin: "10px 0" }}>
				{t("settingsMemoryEmbeddingDesc")}
			</p>
			<ToggleRow
				title={t("settingsMemoryEmbeddingEnable")}
				tip={t("settingsMemoryEmbeddingEnableHint")}
				enabled={enabled}
				onToggle={() => {
					setEnabled((prev) => !prev);
					setStatus("");
					setErrorMsg("");
				}}
			/>
			<ToggleRow
				title={t("settingsMemoryAutoInject")}
				tip={t("settingsMemoryAutoInjectHint")}
				enabled={autoInject}
				onToggle={() => {
					setAutoInject((prev) => !prev);
					setStatus("");
					setErrorMsg("");
				}}
			/>

			<FieldRow label={t("settingsMemoryEmbeddingProvider")}>
				<select
					className="set-input"
					style={{ flex: 1, minWidth: 0 }}
					value={provider}
					onChange={(e) => {
						setProvider(e.target.value === "local" ? "local" : "openai");
						setStatus("");
						setErrorMsg("");
					}}
				>
					<option value="openai">{t("settingsMemoryEmbeddingProviderApi")}</option>
					<option value="local">{t("settingsMemoryEmbeddingProviderLocal")}</option>
				</select>
			</FieldRow>

			{provider === "local" ? (
				<>
					<FieldRow label={t("settingsMemoryEmbeddingPresets")}>
						<div style={{ display: "flex", gap: 6, flexWrap: "wrap", flex: 1 }}>
							{LOCAL_MODEL_PRESETS.map((preset) => (
								<button
									key={preset.model}
									type="button"
									className="set-save-btn"
									style={{ padding: "4px 8px", fontSize: 12 }}
									onClick={() => {
										setLocalModel(preset.model);
										setStatus("");
									}}
								>
									{preset.label}
								</button>
							))}
						</div>
					</FieldRow>
					<FieldRow label={t("settingsMemoryEmbeddingModel")}>
						<input
							className="set-input"
							type="text"
							style={{ flex: 1, minWidth: 0 }}
							placeholder="Xenova/bge-small-zh-v1.5"
							value={localModel}
							onChange={(e) => {
								setLocalModel(e.target.value);
								setStatus("");
								setErrorMsg("");
							}}
						/>
					</FieldRow>
					<ToggleRow
						title={t("settingsMemoryEmbeddingHfMirror")}
						tip={t("settingsMemoryEmbeddingHfMirrorHint")}
						enabled={hfMirror}
						onToggle={() => {
							setHfMirror((prev) => !prev);
							setStatus("");
						}}
					/>
					<p className="set-hint" style={{ margin: "6px 0 10px" }}>
						{localRuntimeReady ? t("settingsMemoryEmbeddingLocalReady") : t("settingsMemoryEmbeddingLocalMissing")}
					</p>
				</>
			) : (
				<>
					<FieldRow label={t("settingsMemoryEmbeddingPresets")}>
						<div style={{ display: "flex", gap: 6, flexWrap: "wrap", flex: 1 }}>
							{REMOTE_PRESETS.map((preset) => (
								<button
									key={preset.label}
									type="button"
									className="set-save-btn"
									style={{ padding: "4px 8px", fontSize: 12 }}
									onClick={() => {
										setBaseUrl(preset.baseUrl);
										setModel(preset.model);
										setStatus("");
									}}
								>
									{preset.label}
								</button>
							))}
						</div>
					</FieldRow>
					<FieldRow label={t("settingsMemoryEmbeddingBaseUrl")}>
						<input
							className="set-input"
							type="text"
							style={{ flex: 1, minWidth: 0 }}
							placeholder="https://api.openai.com/v1"
							value={baseUrl}
							onChange={(e) => {
								setBaseUrl(e.target.value);
								setStatus("");
								setErrorMsg("");
							}}
						/>
					</FieldRow>
					<FieldRow label={t("settingsMemoryEmbeddingModel")}>
						<input
							className="set-input"
							type="text"
							style={{ flex: 1, minWidth: 0 }}
							placeholder="text-embedding-3-small / bge-m3"
							value={model}
							onChange={(e) => {
								setModel(e.target.value);
								setStatus("");
								setErrorMsg("");
							}}
						/>
					</FieldRow>
					<FieldRow label={t("settingsMemoryEmbeddingApiKey")} tip={t("settingsMemoryEmbeddingApiKeyHint")}>
						<input
							className="set-input"
							type="password"
							style={{ flex: 1, minWidth: 0 }}
							placeholder={hasApiKey ? `${t("apiKeySavedHint")} (${apiKeyMasked})` : "sk-…"}
							value={apiKey}
							onChange={(e) => {
								setApiKey(e.target.value);
								setStatus("");
								setErrorMsg("");
							}}
						/>
					</FieldRow>
				</>
			)}

			<div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
				<button type="button" className="set-save-btn" disabled={saving || installing} onClick={() => void save(false)}>
					<FiSave /> {saving ? t("saving") : t("settingsMemoryEmbeddingSave")}
				</button>
				{provider === "local" && !localRuntimeReady && (
					<button
						type="button"
						className="set-save-btn"
						disabled={saving || installing}
						onClick={() => void installLocal()}
					>
						<FiDownload />
						{installing ? t("settingsMemoryEmbeddingInstalling") : t("settingsMemoryEmbeddingInstallLocal")}
					</button>
				)}
				{provider === "openai" && hasApiKey && (
					<button type="button" className="set-save-btn" disabled={saving} onClick={() => void save(true)}>
						<FiRotateCcw /> {t("settingsMemoryEmbeddingClearKey")}
					</button>
				)}
			</div>
			{status === "saved" && <p className="set-hint">{t("settingsMemoryEmbeddingSaved")}</p>}
			{status === "failed" && (
				<p className="set-hint" style={{ color: "var(--danger, #ef4444)" }}>
					{errorMsg || t("settingsMemoryEmbeddingFailed")}
				</p>
			)}
		</div>
	);
}
