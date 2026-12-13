import { FiX } from "react-icons/fi";
import { HostIcon } from "../../host-icon";
import { useT } from "../../i18n";

/**
 * 目录选择器的页签头（本地 / 远程 SSH）。
 *
 * 切出来不是为了「少几行」，而是这里是一整块独立语义：哪端支持远程、页签怎么切、关闭在哪，
 * 与下面的目录列表（本地 / 远程两个完全不同的浏览器）没有共享状态。留在主组件里只会让
 * 「选择目录」这条主流程被页签逻辑搅在一起。
 */
export function DirectoryBrowserTabs({
	supportsRemoteSsh,
	activeTab,
	onSelect,
	onClose,
}: {
	supportsRemoteSsh: boolean;
	activeTab: "local" | "remote";
	onSelect: (tab: "local" | "remote") => void;
	onClose: () => void;
}) {
	const t = useT();
	if (!supportsRemoteSsh) {
		return (
			<div className="cwd-mode-tabs cwd-mode-tabs-single">
				<div className="cwd-mode-tab active" style={{ cursor: "default" }}>
					<HostIcon name="laptop" /> {t("workspaceModeLocal")}
				</div>
				<button type="button" className="cwd-close" title={t("close")} aria-label={t("close")} onClick={onClose}>
					<FiX />
				</button>
			</div>
		);
	}
	return (
		<div className="cwd-mode-tabs">
			{(["local", "remote"] as const).map((mode) => (
				<button
					key={mode}
					type="button"
					className={`cwd-mode-tab ${activeTab === mode ? "active" : ""}`}
					onClick={() => onSelect(mode)}
				>
					<HostIcon name={mode === "local" ? "laptop" : "browser"} />{" "}
					{mode === "local" ? t("workspaceModeLocal") : t("workspaceModeRemote")}
				</button>
			))}
			<button type="button" className="cwd-close" title={t("close")} aria-label={t("close")} onClick={onClose}>
				<FiX />
			</button>
		</div>
	);
}
