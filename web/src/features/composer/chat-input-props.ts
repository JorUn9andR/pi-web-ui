import type {
	FileSearchResult,
	GoalStatus,
	ModelInfo,
	ProviderKeyInfo,
	ProviderStatus,
	SlashCommandInfo,
	UiAgentPreset,
	UiMessage,
	UiState,
} from "../../types";
import type { DshPermissionOption } from "../../types";
import type { DraftAttachmentRef } from "../../composer-draft";
import type { RecapContext } from "../../recap";
import type { ComposerAttachmentItem } from "./ComposerAttachmentChips";
import type { DshPresetInfo } from "../../components/DshPresetBar";

/**
 * `ChatInput` 的对外契约（从组件文件搬出：输入框本体已经够长，props 只是它与宿主的接口）。
 * 引用者只需要这一个类型，不需要把整个输入框组件拉进自己的模块图。
 */
export interface ChatInputProps {
	groupDevices?: readonly import("../../device-group-messages").GroupDevice[];
	groupReady?: boolean;
	groupPrimaryBotName?: string;
	groupConversationError?: string;
	groupConversations?: readonly import("../../device-group-messages").GroupBotConversation[];
	onGroupSend?: (
		text: string,
		targets: string[],
		conversationId?: string,
		options?: { planOnly?: boolean },
	) => Promise<boolean>;
	onAbort?: () => void;
	composerLeading?: import("../../ui-slots").UiSlotEntry[];
	composerActions?: import("../../ui-slots").UiSlotEntry[];
	onUiAction?: (item: import("../../ui-slots").UiSlotEntry, value?: string) => void;
	streaming: boolean;
	messages: UiMessage[];
	slashCommands: SlashCommandInfo[];
	modelState: {
		model: UiState["model"];
		thinkingLevel: UiState["thinkingLevel"];
		availableThinkingLevels: UiState["availableThinkingLevels"];
	} | null;
	models: ModelInfo[];
	modelsLoading: boolean;
	/** 待发附件：与 chips 渲染共用同一份形状（`ComposerAttachmentItem` 是唯一事实源）。 */
	attachments: ComposerAttachmentItem[];
	onRemoveAttachment: (path: string) => void;
	/** 进行中的上传（图片解码 / 文件读盘）：由附件行原地显示，禁另起一行（见 `ComposerAttachmentChips`）。 */
	pendingUploads?: import("./ComposerAttachmentChips").ComposerPendingUpload[];
	onAnnotateImage?: (attachment: ComposerAttachmentItem, dataUrl: string) => void | Promise<void>;
	onAddImageFiles: (files: File[]) => void;
	onAddLocalFiles: (files: File[]) => void;
	onAddPathAttachment?: (a: {
		path: string;
		name: string;
		mode?: "inline" | "reference" | "lines" | "page" | "canvas";
		isDir?: boolean;
		lines?: { start: number; end: number };
		silent?: boolean;
	}) => void;
	fileSearch?: { reqId: number; ok: boolean; results: FileSearchResult[] } | null;
	onSearchFiles?: (reqId: number, query: string) => void;
	onNotice: (level: "info" | "warning" | "error", text: string) => void;
	onSent: () => void;
	onManageModels: () => void;
	recallDrafts?: { text: string; seq: number }[];
	providerKeys: Record<string, ProviderKeyInfo[]>;
	providers?: ProviderStatus[];
	/** 必有（可为 null）：`null` = 还没设默认模型，模型菜单仍要能 ☆ 指定第一台；不要传 undefined。 */
	defaultModel: string | null;
	quickPhrases: string[];
	quickPhrasesEnabled: boolean;
	composerCompleteEnabled?: boolean;
	composerCompleteMinChars?: number;
	composerCompleteAutoContinue?: boolean;
	dshPermCurrent?: string | null;
	claudePermCurrent?: string | null;
	claudePermModes?: string[];
	dshPermOptions?: DshPermissionOption[];
	dshPermDefault?: string;
	dshPreset?: DshPresetInfo | null;
	dshPresets?: UiAgentPreset[];
	dshPresetDefault?: string;
	dshBlank?: boolean;
	conversationId?: string;
	planMode?: boolean;
	sessionDraft?: { text: string; attachments?: DraftAttachmentRef[]; ts: number } | null;
	sessionId?: string;
	preserveDraftAcrossConversations?: boolean;
	goal?: GoalStatus | null;
	goalModeEnabled?: boolean;
	botDraftPrompt?: string;
	botDraftDefaultPrompt?: string;
	activeBotId?: string | null;
	/** 会话 recap 的上下文；群组房间等没有真实会话的输入框不传，就不渲染。 */
	recapContext?: RecapContext;
}
