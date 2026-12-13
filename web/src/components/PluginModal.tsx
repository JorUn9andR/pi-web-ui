import type { UiSlotEntry } from "../ui-slots";
import type { LoadedPluginView } from "../plugin-loader";
import { PluginView } from "./PluginView";
import { Modal } from "./Modal";
import { useT } from "../i18n";

interface PluginModalProps {
	entry: UiSlotEntry;
	pluginView?: LoadedPluginView;
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
	onClose: () => void;
}

/**
 * 插件弹窗：遮罩、叠层、Esc、滚动锁一律由宿主 `Modal` 出（唯一叠层单源）。
 *
 * `entry.chrome === "bare"` 时宿主只保留这层外壳，不画标题栏/关闭键，
 * 面板本体交给插件自绘（例如 QQ 工作台的毛玻璃卡）。插件仍然拿不到叠层号，
 * 也仍然走宿主的 Esc 与点遮罩关闭。
 */
export function PluginModal({ entry, pluginView, onUiAction, onClose }: PluginModalProps) {
	const t = useT();
	const label = entry.label || entry.id;
	const isView = entry.kind === "view";
	const bare = entry.chrome === "bare";

	if (bare) {
		return (
			<Modal
				className="plugin-modal plugin-modal-bare"
				backdropClassName="plugin-modal-bare-backdrop"
				onClose={onClose}
				showCloseButton={false}
				ariaLabel={label}
			>
				{isView ? (
					pluginView ? (
						<PluginView entry={pluginView} surface="modal" />
					) : (
						<div className="plugin-modal-loading">{t("loading")}</div>
					)
				) : (
					<button type="button" className="btn primary plugin-modal-action" onClick={() => onUiAction?.(entry)}>
						{entry.badge ?? label}
					</button>
				)}
			</Modal>
		);
	}

	return (
		<Modal className="plugin-modal" title={label} icon={entry.icon} onClose={onClose}>
			<div className="modal-body plugin-modal-body">
				{isView ? (
					pluginView ? (
						<PluginView entry={pluginView} surface="modal" />
					) : (
						<div className="plugin-modal-loading">{t("loading")}</div>
					)
				) : entry.kind === "divider" ? (
					<hr className="plugin-modal-divider" />
				) : (
					<button type="button" className="btn primary plugin-modal-action" onClick={() => onUiAction?.(entry)}>
						{entry.badge ?? label}
					</button>
				)}
			</div>
		</Modal>
	);
}
