import { useMemo } from "react";
import {
	FiBox,
	FiClock,
	FiCpu,
	FiEye,
	FiFileText,
	FiHelpCircle,
	FiMessageSquare,
	FiMonitor,
	FiPackage,
	FiSend,
	FiServer,
	FiShare2,
	FiShield,
	FiSliders,
	FiTool,
	FiUsers,
	FiVolume2,
	FiZap,
} from "react-icons/fi";
import { useT } from "../../i18n";
import type { UiSettingsState } from "../../types";
import { groupTabs } from "../settings-mobile/mobile-ia";
import type { MobileSettingsGroup } from "../settings-mobile/SettingsMobileHome";
import type { SettingsModalProps, SettingsTab } from "./types";

export type SettingsGroupKey = "agent" | "safety" | "interaction" | "appearance" | "ops";

export const TAB_GROUPS: Record<string, SettingsGroupKey> = {
	models: "agent",
	prompt: "agent",
	context: "agent",
	review: "agent",
	"subagent-templates": "agent",
	presets: "agent",
	bots: "agent",

	tools: "safety",
	"approval-rules": "safety",
	question: "safety",

	display: "interaction",
	quick: "interaction",
	"quick-ask": "interaction",

	layout: "appearance",
	sound: "appearance",

	skills: "ops",
	mcp: "ops",
	plugins: "ops",
	vision: "ops",
	scheduler: "ops",
	"device-collab": "ops",
	desktop: "ops",
	"system-ops": "ops",
};

export const GROUP_KEYS: SettingsGroupKey[] = ["agent", "safety", "interaction", "appearance", "ops"];

export interface SettingsTabDef {
	id: SettingsTab;
	icon: React.ReactNode;
	label: string;
	count?: number;
	dot?: boolean;
	hint?: string;
}

/** 计算设置弹窗的导航页签、搜索过滤结果与移动端分组结构。 */
export function useSettingsNav({
	engine,
	isPi,
	isClaude,
	isCodex,
	inDesktopShell,
	hasManageModels,
	settings,
	chat,
	disabledToolsCount,
	hasPluginUpdate,
	tabSearchQuery,
}: {
	engine: string;
	isPi: boolean;
	isClaude: boolean;
	isCodex: boolean;
	inDesktopShell: boolean;
	hasManageModels: boolean;
	settings: UiSettingsState;
	chat: SettingsModalProps["chat"];
	disabledToolsCount: number;
	hasPluginUpdate: boolean;
	tabSearchQuery: string;
}) {
	const t = useT();

	const tabs: SettingsTabDef[] = [
		...(hasManageModels
			? [
					{
						id: "models" as const,
						icon: <FiCpu />,
						label: t("settingsModelsAndProviders"),
					},
				]
			: []),
		...(isPi ? [{ id: "prompt" as const, icon: <FiFileText />, label: t("settingsSystemPrompt") }] : []),
		...(isPi ? [{ id: "context" as const, icon: <FiSliders />, label: t("settingsTabContextQueue") }] : []),
		{ id: "display", icon: <FiMessageSquare />, label: t("settingsMessageDisplay") },
		{ id: "quick", icon: <FiSend />, label: t("quickPhrasesAndComplete"), count: settings.quickPhrases.length },
		{ id: "quick-ask" as const, icon: <FiMessageSquare />, label: t("quickAskSettingsTitle") },
		...(isPi
			? [
					{
						id: "scheduler" as const,
						icon: <FiClock />,
						label: t("settingsScheduler"),
						count: chat.schedulerTasks.length || undefined,
					},
				]
			: []),
		...(!isPi ? [{ id: "question" as const, icon: <FiHelpCircle />, label: t("settingsQuestionnaire") }] : []),
		{
			id: "tools" as const,
			icon: <FiTool />,
			label: isPi ? t("settingsTools") : t("toolBridgeTitle"),
			count: disabledToolsCount + (isPi ? (settings.disabledMarkers?.length ?? 0) : 0) || undefined,
		},
		...(isPi
			? [
					{
						id: "approval-rules" as const,
						icon: <FiShield />,
						label: t("settingsApprovalRules"),
						count: (settings.approvalRules ?? []).length || undefined,
					},
				]
			: []),
		{ id: "sound", icon: <FiVolume2 />, label: t("settingsSoundVoice") },
		...(isPi
			? [{ id: "skills" as const, icon: <FiCpu />, label: t("settingsSkills"), count: settings.skills.length }]
			: []),
		...(isPi
			? [
					{
						id: "mcp" as const,
						icon: <FiServer />,
						label: t("settingsMcp"),
						count: (settings.mcpServers ?? []).length || undefined,
						dot: (settings.mcpServers ?? []).some((s) => s.status === "error"),
					},
				]
			: []),
		{
			id: "plugins",
			icon: <FiBox />,
			label: t("settingsExtensions"),
			count: chat.plugins.length + settings.extensions.length,
			dot: hasPluginUpdate,
		},
		{ id: "layout", icon: <FiSliders />, label: t("uiLayoutTitle") },
		...(isClaude || isCodex
			? []
			: [{ id: "review" as const, icon: <FiZap />, label: t("settingsReview"), count: settings.reviewSkills.length }]),
		...(isPi ? [{ id: "vision" as const, icon: <FiEye />, label: t("settingsVisionBridge") }] : []),
		...(isPi
			? [
					{
						id: "presets" as const,
						icon: <FiSliders />,
						label: t("settingsPresets"),
						count: settings.presets.filter((p) => p.scope !== "prompt").length || undefined,
					},
				]
			: []),
		...(isPi
			? [
					{
						id: "subagent-templates" as const,
						icon: <FiUsers />,
						label: t("settingsSubagentTemplates"),
						count: settings.subagentTemplates.length,
					},
				]
			: []),
		...(isPi
			? [
					{
						id: "device-collab" as const,
						icon: <FiShare2 />,
						label: t("settingsDeviceCollab"),
						hint: t("settingsDeviceCollabHint"),
					},
				]
			: []),
		...(inDesktopShell
			? [
					{
						id: "desktop" as const,
						icon: <FiMonitor />,
						label: t("settingsDesktopApp"),
						hint: t("settingsStartupModeHint"),
					},
				]
			: []),
		{
			id: "system-ops" as const,
			icon: <FiServer />,
			label: t("settingsTabSystemOps"),
		},
	];

	const tabKeywords = useMemo<Record<string, string[]>>(() => {
		const split = (value: string) =>
			value
				.split(/[,，]/)
				.map((word) => word.trim())
				.filter(Boolean);
		return {
			models: split(t("settingsSearchKeywordsModels")),
			prompt: split(t("settingsSearchKeywordsPrompt")),
			"quick-ask": split(t("settingsSearchKeywordsQuickAsk")),
			scheduler: split(t("settingsSearchKeywordsScheduler")),
			tools: split(t("settingsSearchKeywordsTools")),
			"approval-rules": split(t("settingsSearchKeywordsApprovalRules")),
			question: split(t("settingsSearchKeywordsQuestion")),
			display: split(t("settingsSearchKeywordsDisplay")),
			sound: split(t("settingsSearchKeywordsSound")),
			quick: split(t("settingsSearchKeywordsQuick")),
			skills: split(t("settingsSearchKeywordsSkills")),
			plugins: split(t("settingsSearchKeywordsPlugins")),
			mcp: split(t("settingsSearchKeywordsMcp")),
			layout: split(t("settingsSearchKeywordsLayout")),
			review: split(t("settingsSearchKeywordsReview")),
			vision: split(t("settingsSearchKeywordsVision")),
			presets: split(t("settingsSearchKeywordsPresets")),
			"subagent-templates": split(t("settingsSearchKeywordsSubagentTemplates")),
			"device-collab": split(t("settingsSearchKeywordsDeviceCollab")),
		};
	}, [t]);

	const GROUP_LABELS: Record<SettingsGroupKey, string> = {
		agent: t("settingsGroupAgent"),
		safety: t("settingsGroupSafety"),
		interaction: t("settingsGroupInteraction"),
		appearance: t("settingsGroupAppearance"),
		ops: t("settingsGroupOps"),
	};

	const filteredTabs = useMemo(() => {
		const q = tabSearchQuery.trim().toLowerCase();
		if (!q) return tabs;
		return tabs.filter((item) => {
			if (item.label.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)) return true;
			const kw = tabKeywords[item.id];
			if (kw && kw.some((k) => k.toLowerCase().includes(q) || q.includes(k.toLowerCase()))) return true;
			return false;
		});
	}, [tabs, tabKeywords, tabSearchQuery]);

	const mobileTabOf = (tb: SettingsTabDef) => ({
		id: tb.id,
		icon: tb.icon,
		label: tb.label,
		count: tb.count,
		dot: tb.dot,
		value: tb.id === "models" ? engine : undefined,
	});
	const mobileGroups: MobileSettingsGroup[] = groupTabs(tabs, (id) => TAB_GROUPS[id] ?? "interaction", GROUP_KEYS).map(
		(group) => ({
			key: group.key,
			label: GROUP_LABELS[group.key as keyof typeof GROUP_LABELS] ?? "",
			tabs: group.tabs.map(mobileTabOf),
		}),
	);
	const mobileResults = filteredTabs.map((tb) => ({
		...mobileTabOf(tb),
		group: GROUP_LABELS[(TAB_GROUPS[tb.id] ?? "interaction") as keyof typeof GROUP_LABELS] ?? "",
	}));

	return {
		tabs,
		filteredTabs,
		mobileGroups,
		mobileResults,
		groupLabels: GROUP_LABELS,
	};
}
