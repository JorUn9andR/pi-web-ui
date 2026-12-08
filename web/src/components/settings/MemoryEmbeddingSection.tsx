import { useEffect, useState } from "react";
import { FiDatabase, FiRotateCcw, FiSave } from "react-icons/fi";
import { requestJson } from "../../api-client";
import { useT } from "../../i18n";
import { FieldRow } from "./FieldRow";
import { HintTip } from "../HintTip";
import { ToggleRow } from "./ToggleRow";

interface MemoryEmbeddingPublicConfig {
	enabled: boolean;
	autoInject: boolean;
	baseUrl: string;
	model: string;
	hasApiKey: boolean;
	apiKeyMasked: string;
	updatedAt: number;
}

export function MemoryEmbeddingSection() {
	const t = useT();
	const [enabled, setEnabled] = useState(false);
	const [autoInject, setAutoInject] = useState(false);
	const [baseUrl, setBaseUrl] = useState("");
	const [model, setModel] = useState("");
	const [apiKey, setApiKey] = useState("");
	const [hasApiKey, setHasApiKey] = useState(false);
	const [apiKeyMasked, setApiKeyMasked] = useState("");
	const [saving, setSaving] = useState(false);
	const [status, setStatus] = useState<"" | "saved" | "failed">("");
	const [errorMsg, setErrorMsg] = useState("");

	useEffect(() => {
		let alive = true;
		void requestJson<{ ok: boolean; config: MemoryEmbeddingPublicConfig }>("/api/memory/config")
			.then((res) => {
				if (!alive || !res.config) return;
				setEnabled(res.config.enabled);
				setAutoInject(res.config.autoInject === true);
				setBaseUrl(res.config.baseUrl);
				setModel(res.config.model);
				setHasApiKey(res.config.hasApiKey);
				setApiKeyMasked(res.config.apiKeyMasked);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, []);

	const toggleAutoInject = async (): Promise<void> => {
		const next = !autoInject;
		setAutoInject(next);
		setStatus("");
		setErrorMsg("");
		try {
			const res = await requestJson<{ ok: boolean; config: MemoryEmbeddingPublicConfig }>("/api/memory/config", {
				method: "PUT",
				body: { autoInject: next },
			});
			if (res.config) setAutoInject(res.config.autoInject === true);
			setStatus("saved");
		} catch (err) {
			setAutoInject(!next);
			setStatus("failed");
			setErrorMsg(err instanceof Error ? err.message : String(err));
		}
	};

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
					baseUrl,
					model,
					...(clearKey ? { clearApiKey: true } : apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
				},
			});
			if (res.config) {
				setEnabled(res.config.enabled);
				setAutoInject(res.config.autoInject === true);
				setBaseUrl(res.config.baseUrl);
				setModel(res.config.model);
				setHasApiKey(res.config.hasApiKey);
				setApiKeyMasked(res.config.apiKeyMasked);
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

	return (
		<div className="set-section" style={{ marginTop: 20 }}>
			<div className="set-section-title">
				<FiDatabase className="set-section-icon" />
				{t("settingsMemoryEmbedding")}
				<HintTip text={t("settingsMemoryEmbeddingDesc")} />
			</div>
			<ToggleRow
				title={t("settingsMemoryAutoInject")}
				tip={t("settingsMemoryAutoInjectHint")}
				enabled={autoInject}
				onToggle={() => void toggleAutoInject()}
			/>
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
			<div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
				<button type="button" className="set-save-btn" disabled={saving} onClick={() => void save(false)}>
					<FiSave /> {saving ? t("saving") : t("settingsMemoryEmbeddingSave")}
				</button>
				{hasApiKey && (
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
