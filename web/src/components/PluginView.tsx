import { useEffect, useRef } from "react";
import { makePluginContext, preparePluginMountContainer, type LoadedPluginView } from "../plugin-loader";
import { useI18n } from "../i18n";
import { pluginDisplayName } from "../plugin-name";
import { appSend } from "../app-globals";

interface PluginViewProps {
	entry: LoadedPluginView;
	/** 挂载面：工作区面板 or 宿主弹窗（弹窗面由宿主出遮罩/叠层，插件只画面板） */
	surface?: "view" | "modal";
}

export function PluginView({ entry, surface }: PluginViewProps) {
	const ref = useRef<HTMLDivElement>(null);
	const { t, locale } = useI18n();
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const isIsolated = Boolean(entry.info.isolated || entry.module.isolated || entry.module.shadow);
		const { container, cleanup: containerCleanup } = preparePluginMountContainer(el, { isolated: isIsolated });
		let cleanup: void | (() => void);
		try {
			cleanup = entry.module.mount(
				container,
				makePluginContext(entry.info.id, (msg) => appSend(msg), surface ? { surface } : undefined),
			);
		} catch (err) {
			console.error(`[plugin:${entry.info.id}] mount failed:`, err);
			container.textContent = t("pluginMountFailed", { name: pluginDisplayName(entry.info, locale) });
		}
		return () => {
			if (typeof cleanup === "function") {
				try {
					cleanup();
				} catch (err) {
					console.error(`[plugin:${entry.info.id}] cleanup failed:`, err);
				}
			}
			containerCleanup();
		};
	}, [entry, surface]);
	return <div className="plugin-view" ref={ref} />;
}
