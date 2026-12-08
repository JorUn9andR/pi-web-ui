import type { SettingsTab } from "./types";
import type { SettingsGroupKey } from "./use-settings-nav";

export interface SettingIndexEntry {
	id: string;
	tab: SettingsTab;
	groupKey: SettingsGroupKey;
	labelKey: string;
	descKey?: string;
	matchText?: string;
	keywords: string[];
	risk?: "warn" | "danger";
	recoverHint?: string;
}

/**
 * 方案 C（工程心智 5 域）细粒度设置项元数据索引：支撑跨页签搜索、命中高亮、路径展示、风险与恢复提示。
 */
export const SETTINGS_INDEX: SettingIndexEntry[] = [
	// 1. 智能体控制 (agent)
	{
		id: "modelsManage",
		tab: "models",
		groupKey: "agent",
		labelKey: "settingsModelsAndProviders",
		keywords: ["provider", "api", "key"],
	},
	{
		id: "systemPrompt",
		tab: "prompt",
		groupKey: "agent",
		labelKey: "settingsSystemPrompt",
		keywords: ["prompt", "soul"],
	},
	{
		id: "softCapTokens",
		tab: "context",
		groupKey: "agent",
		labelKey: "softCapTokens",
		descKey: "softCapHint",
		keywords: ["token", "softcap"],
	},
	{
		id: "modelRetryAttempts",
		tab: "context",
		groupKey: "agent",
		labelKey: "modelRetryAttempts",
		descKey: "modelRetryHint",
		keywords: ["retry"],
	},
	{
		id: "steeringDeliverAll",
		tab: "context",
		groupKey: "agent",
		labelKey: "steeringDeliverAll",
		descKey: "steeringDeliverAllDesc",
		keywords: ["steering"],
	},
	{
		id: "followUpDeliverAll",
		tab: "context",
		groupKey: "agent",
		labelKey: "followUpDeliverAll",
		descKey: "followUpDeliverAllDesc",
		keywords: ["followup"],
	},
	{
		id: "parallelReminderEnabled",
		tab: "context",
		groupKey: "agent",
		labelKey: "parallelReminderEnabled",
		descKey: "parallelReminderEnabledDesc",
		keywords: ["parallel"],
	},
	{
		id: "goalModeEnabled",
		tab: "review",
		groupKey: "agent",
		labelKey: "goalModeEnabled",
		keywords: ["goal"],
	},
	{
		id: "delegateMode",
		tab: "review",
		groupKey: "agent",
		labelKey: "delegateMode",
		keywords: ["delegate"],
		risk: "warn",
	},
	{
		id: "subagentTemplates",
		tab: "subagent-templates",
		groupKey: "agent",
		labelKey: "settingsSubagentTemplates",
		keywords: ["subagent"],
	},
	// 2. 安全与工具 (safety)
	{
		id: "toolApprovalEnabled",
		tab: "tools",
		groupKey: "safety",
		labelKey: "toolApprovalEnabled",
		descKey: "toolApprovalEnabledDesc",
		keywords: ["approval"],
		risk: "warn",
	},
	{
		id: "approvalRules",
		tab: "approval-rules",
		groupKey: "safety",
		labelKey: "settingsApprovalRules",
		keywords: [],
		risk: "warn",
	},
	{
		id: "readDirEnabled",
		tab: "tools",
		groupKey: "safety",
		labelKey: "readDirEnabled",
		descKey: "readDirEnabledDesc",
		keywords: ["read"],
	},
	{
		id: "toolLazyLoading",
		tab: "tools",
		groupKey: "safety",
		labelKey: "toolLazyLoading",
		descKey: "toolLazyLoadingDesc",
		keywords: ["lazy"],
	},
	{
		id: "internalMcpEnabled",
		tab: "tools",
		groupKey: "safety",
		labelKey: "internalMcpEnabled",
		descKey: "internalMcpEnabledDesc",
		keywords: ["mcp"],
	},
	{
		id: "terminalBashTakeover",
		tab: "tools",
		groupKey: "safety",
		labelKey: "terminalBashTakeover",
		descKey: "terminalBashTakeoverDesc",
		keywords: ["bash", "pty"],
	},
	{
		id: "toolWatchdogTimeout",
		tab: "tools",
		groupKey: "safety",
		labelKey: "toolWatchdogTimeout",
		descKey: "toolWatchdogTimeoutDesc",
		keywords: ["timeout"],
	},
	{
		id: "questionPresentation",
		tab: "tools",
		groupKey: "safety",
		labelKey: "questionPresentation",
		descKey: "questionPresentationDesc",
		keywords: [],
	},
	// 3. 交互与输入 (interaction)
	{
		id: "quietMode",
		tab: "display",
		groupKey: "interaction",
		labelKey: "quietMode",
		descKey: "quietModeDesc",
		keywords: ["quiet"],
	},
	{
		id: "sendKeyMode",
		tab: "display",
		groupKey: "interaction",
		labelKey: "sendKeyMode",
		descKey: "sendKeyModeDesc",
		keywords: ["enter", "ctrl", "cmd"],
	},
	{
		id: "thinkingWrap",
		tab: "display",
		groupKey: "interaction",
		labelKey: "thinkingWrap",
		descKey: "thinkingWrapDesc",
		keywords: ["thinking"],
	},
	{
		id: "toolsWrap",
		tab: "display",
		groupKey: "interaction",
		labelKey: "toolsWrap",
		descKey: "toolsWrapDesc",
		keywords: ["tools"],
	},
	{
		id: "keepRecent",
		tab: "display",
		groupKey: "interaction",
		labelKey: "keepRecent",
		descKey: "keepRecentDesc",
		keywords: ["recent"],
	},
	{
		id: "retainFinishedConversations",
		tab: "display",
		groupKey: "interaction",
		labelKey: "retainFinishedConversations",
		descKey: "retainFinishedConversationsDesc",
		keywords: [],
	},
	{
		id: "preserveDraftAcrossConversations",
		tab: "display",
		groupKey: "interaction",
		labelKey: "preserveDraftAcrossConversations",
		descKey: "preserveDraftAcrossConversationsDesc",
		keywords: ["draft"],
	},
	{
		id: "quickPhrasesEnabled",
		tab: "quick",
		groupKey: "interaction",
		labelKey: "quickPhrasesEnabled",
		keywords: ["complete"],
	},
	{
		id: "composerCompleteEnabled",
		tab: "quick",
		groupKey: "interaction",
		labelKey: "composerCompleteEnabled",
		keywords: ["autocomplete"],
	},
	{
		id: "quickAsk",
		tab: "quick-ask",
		groupKey: "interaction",
		labelKey: "quickAskSettingsTitle",
		keywords: [],
	},
	{
		id: "promptHistory",
		tab: "quick",
		groupKey: "interaction",
		labelKey: "settingsPromptHistory",
		keywords: ["prompt"],
		risk: "danger",
	},
	// 4. 外观与声音 (appearance)
	{
		id: "uiLayout",
		tab: "layout",
		groupKey: "appearance",
		labelKey: "uiLayoutTitle",
		keywords: [],
	},
	{
		id: "uiScaleTitle",
		tab: "layout",
		groupKey: "appearance",
		labelKey: "uiScaleTitle",
		descKey: "uiScaleDesc",
		keywords: ["scale", "font"],
	},
	{
		id: "wideChat",
		tab: "layout",
		groupKey: "appearance",
		labelKey: "wideChat",
		descKey: "wideChatDesc",
		keywords: ["wide"],
	},
	{
		id: "hideModelRow",
		tab: "layout",
		groupKey: "appearance",
		labelKey: "hideModelRow",
		descKey: "hideModelRowDesc",
		keywords: [],
	},
	{
		id: "soundVoice",
		tab: "sound",
		groupKey: "appearance",
		labelKey: "settingsSoundVoice",
		keywords: ["tts"],
	},
	// 5. 扩展与运维 (ops)
	{
		id: "skills",
		tab: "skills",
		groupKey: "ops",
		labelKey: "settingsSkills",
		keywords: ["skills"],
	},
	{
		id: "mcp",
		tab: "mcp",
		groupKey: "ops",
		labelKey: "settingsMcp",
		keywords: ["mcp", "oauth"],
	},
	{
		id: "plugins",
		tab: "plugins",
		groupKey: "ops",
		labelKey: "settingsExtensions",
		keywords: ["plugins"],
	},
	{
		id: "visionBridgeEnabled",
		tab: "vision",
		groupKey: "ops",
		labelKey: "visionBridgeEnabled",
		keywords: ["vision"],
	},
	{
		id: "scheduler",
		tab: "scheduler",
		groupKey: "ops",
		labelKey: "settingsScheduler",
		keywords: ["cron"],
	},
	{
		id: "deviceCollab",
		tab: "device-collab",
		groupKey: "ops",
		labelKey: "settingsDeviceCollab",
		keywords: [],
	},
	{
		id: "devNoCache",
		tab: "system-ops",
		groupKey: "ops",
		labelKey: "devNoCache",
		descKey: "devNoCacheDesc",
		keywords: ["cache"],
	},
];

export interface SettingsChangeRecord {
	id: string;
	key: string;
	label: string;
	tab: SettingsTab;
	oldValue: unknown;
	newValue: unknown;
	timestamp: number;
}
