import type { ReactNode } from "react";
import { hostEntryIcon } from "../../host-icon";
import type { UiSlotEntry } from "../../ui-slots";
import type { ChatState } from "../../use-chat";
import type { BarButtonDescriptor, BarItemProps, ViewName } from "./types";

export function resolvePluginBarButton(params: {
	entry: UiSlotEntry;
	bar: BarItemProps["bar"];
	chat: ChatState;
	view?: ViewName;
	plugins?: BarItemProps["plugins"];
	onViewChange?: BarItemProps["onViewChange"];
	onUiAction?: BarItemProps["onUiAction"];
}): BarButtonDescriptor {
	const { entry, bar, chat, view, plugins, onViewChange, onUiAction } = params;

	if (entry.kind === "view") {
		const target = entry.view ?? "";
		// 声明了 `opens` 的入口不是标签页：点击交给 onUiAction 去开弹窗，不切视图。
		const isModalLauncher = Boolean((entry.opens ?? "").trim());
		const isActive = !isModalLauncher && view === target;
		const pluginList = plugins ?? chat.plugins ?? [];
		const meta = pluginList.find((p) => `plugin:${p.id}` === entry.source);
		const isBroken = Boolean(meta?.error);
		// 图标元素自己带 `bar-item-icon`（与宿主条目同形）。多包一层 span 会被
		// `.chip > span:not(...plugin-icon-svg)` 之类「藏文字只留图标」的规则一起藏掉。
		const iconNode: ReactNode = hostEntryIcon(
			{ icon: entry.icon || meta?.icon, iconSvg: entry.iconSvg || meta?.iconSvg },
			"bar-item-icon",
		);

		return {
			iconNode,
			labelText: entry.label,
			badgeNode: null,
			isActive,
			isTab: !isModalLauncher,
			extraClasses: `${isModalLauncher ? "chip" : "plugin-tab"}${isBroken ? " broken" : ""}`,
			tipOverride: meta?.error ? `${entry.label}: ${meta.error}` : undefined,
			onClick: () => (isModalLauncher ? onUiAction?.(entry) : onViewChange?.(target as ViewName)),
		};
	}

	const iconNode: ReactNode = hostEntryIcon({ icon: entry.icon, iconSvg: entry.iconSvg }, "bar-item-icon");

	return {
		iconNode,
		labelText: entry.label,
		badgeNode: entry.badge ? <span className="bar-item-badge">{entry.badge}</span> : null,
		isActive: false,
		isTab: false,
		extraClasses: bar === "bottom" ? "status-item status-action chip" : "chip",
		onClick: () => onUiAction?.(entry),
	};
}
