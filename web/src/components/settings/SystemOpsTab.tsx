import { useT } from "../../i18n";
import type { UiSettingsState } from "../../types";
import { AuthSessionSection } from "../AuthSessionSection";
import { FieldRow } from "./FieldRow";
import { FileManagerSection } from "./FileManagerSection";
import { ToggleRow } from "./ToggleRow";

type SystemOpsSlice = Pick<
	UiSettingsState,
	"chatUploadMaxMb" | "workspaceUploadMaxMb" | "folderUploadMaxMb" | "devNoCache" | "autoReload"
>;

/** 扩展与运维：上传大小限制、开发调试开关、文件管理器与登录会话。 */
export function SystemOpsTab({
	settings,
	onPatch,
}: {
	settings: SystemOpsSlice;
	onPatch: (patch: Partial<SystemOpsSlice>) => void;
}) {
	const t = useT();
	return (
		<>
			<div className="set-section">
				<div className="set-section-title">上传限制与开发调试</div>
				{(
					[
						["chatUploadMaxMb", 20],
						["workspaceUploadMaxMb", 100],
						["folderUploadMaxMb", 32],
					] as const
				).map(([key, fallback]) => (
					<FieldRow key={key} label={t(key)} tip={t("uploadMaxMbHint")} htmlFor={key}>
						<input
							id={key}
							className="set-input"
							type="number"
							min={1}
							max={100}
							step={1}
							value={settings[key] ?? fallback}
							onChange={(e) => {
								const n = e.target.valueAsNumber;
								if (Number.isInteger(n) && n >= 1 && n <= 100) onPatch({ [key]: n });
							}}
						/>
					</FieldRow>
				))}
				<ToggleRow
					title={t("devNoCache")}
					tip={t("devNoCacheDesc")}
					enabled={settings.devNoCache ?? true}
					onToggle={() => onPatch({ devNoCache: !(settings.devNoCache ?? true) })}
				/>
				<ToggleRow
					title={t("autoReload")}
					tip={t("autoReloadDesc")}
					enabled={settings.autoReload ?? true}
					onToggle={() => onPatch({ autoReload: !(settings.autoReload ?? true) })}
				/>
			</div>

			<AuthSessionSection />
			<FileManagerSection />
		</>
	);
}
