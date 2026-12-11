export { PluginHost } from "./kernel/host.js";
export { resolveProfile, type ResolvedProfile } from "./kernel/profile.js";
export type {
	BailEventMap,
	CleanupFn,
	CoreEventMap,
	HostDump,
	PluginContext,
	PluginDef,
	ProfilePatch,
	ProfileRowDump,
	ServiceKey,
	ServiceMap,
	WaterfallEventMap,
} from "./kernel/types.js";

export {
	PiAiTransport,
	createDefaultPiAiModels,
	createPiAiTransportPlugin,
	type PiAiTransportOptions,
} from "./transport/pi-ai-transport.js";
export type {
	CoreAssistantMessage,
	CoreContentBlock,
	CoreMessage,
	CoreToolResultMessage,
	CoreUserMessage,
	ModelInfo,
	ModelRef,
	ModelTransport,
	StopReason,
	StreamChunk,
	StreamTurnRequest,
	ThinkingLevel,
	TokenUsage,
	ToolSchema,
} from "./transport/types.js";

export {
	MissingToolError,
	ToolRegistry,
	createToolRegistryPlugin,
	textResult,
	type ResolvedToolSet,
	type ToolCallContext,
	type ToolDef,
	type ToolExecContext,
	type ToolExposure,
	type ToolMiddleware,
	type ToolPolicy,
	type ToolResult,
} from "./runtime/tool-registry.js";
export {
	PromptComposer,
	createPromptComposerPlugin,
	type PromptComposeInput,
	type PromptSlot,
} from "./runtime/prompt-composer.js";
export {
	discoverPromptContextFiles,
	discoverSkillSummaries,
	formatContextFilesSection,
	formatSkillsSection,
	type ContextFileEntry,
	type DiscoveredPromptContext,
	type SkillSummaryEntry,
} from "./runtime/context-files.js";
export { runTurnLoop, type TurnEvent, type TurnLoopOptions, type TurnLoopResult } from "./runtime/turn-loop.js";
export { SessionMeter, type SessionUsageSnapshot, type TurnUsageSummary } from "./runtime/meter.js";
export {
	AgentSession,
	SessionRetiredError,
	type SessionContextSettings,
	type SessionOptions,
	type SessionPhase,
	type SubmitMode,
} from "./runtime/session.js";
export {
	TRANSCRIPT_SCHEMA_VERSION,
	Transcript,
	TranscriptHeldError,
	TranscriptLeaseRegistry,
	UnsupportedTranscriptVersionError,
	type TranscriptCompactionEntry,
	type TranscriptCustomEntry,
	type TranscriptEntry,
	type TranscriptHeader,
	type TranscriptLease,
	type TranscriptMessageEntry,
} from "./runtime/transcript.js";
export {
	DefaultCompactor,
	createCompactorPlugin,
	type CompactionInput,
	type CompactionOutput,
	type Compactor,
	type DefaultCompactorOptions,
} from "./runtime/compactor.js";

export { LocalExecutionBackend, createLocalBackendPlugin } from "./backends/local.js";
export type { DirEntry, ExecOptions, ExecResult, ExecutionBackend } from "./backends/types.js";

export { createFsToolsPlugin } from "./plugins/fs-tools.js";
export {
	createHostToolSource,
	type HostToolEntry,
	type HostToolSource,
} from "./plugins/host-tools.js";
export { createShellToolPlugin } from "./plugins/shell-tool.js";
export { createApprovalPlugin, type ApprovalDecision, type ApprovalPluginOptions } from "./plugins/approval.js";
export { createToolSearchPlugin, type ToolSearchPluginOptions } from "./plugins/tool-search.js";
export {
	createAskUserPlugin,
	type AskUserPluginOptions,
	type AskUserQuestionItem,
	type AskUserQuestionOption,
} from "./plugins/ask-user.js";
export {
	createMcpBridgePlugin,
	type McpBridgePluginOptions,
	type McpRemoteTool,
	type McpServerDescriptor,
} from "./plugins/mcp-bridge.js";
export { createCodemodePlugin, type CodemodePluginOptions } from "./plugins/codemode.js";
export {
	createSubagentPlugin,
	type SubagentLifecycleCallbacks,
	type SubagentPluginOptions,
} from "./plugins/subagent.js";

import type { PluginDef } from "./kernel/types.js";
import { createPiAiTransportPlugin, type PiAiTransportOptions } from "./transport/pi-ai-transport.js";
import { createToolRegistryPlugin } from "./runtime/tool-registry.js";
import { createPromptComposerPlugin } from "./runtime/prompt-composer.js";
import { createCompactorPlugin, type DefaultCompactorOptions } from "./runtime/compactor.js";
import { createLocalBackendPlugin } from "./backends/local.js";
import { createFsToolsPlugin } from "./plugins/fs-tools.js";
import { createShellToolPlugin } from "./plugins/shell-tool.js";

export interface DefaultKeelProfileOptions {
	readonly cwd: string;
	readonly baseSoul?: string;
	readonly transport?: PiAiTransportOptions;
	readonly compactor?: DefaultCompactorOptions;
}

/**
 * 标准默认 Profile（无特权入口：CLI / Web / 测试均使用同一套声明式插件列表，按需用 patch 替换或禁用）。
 */
export function createDefaultKeelPlugins(options: DefaultKeelProfileOptions): readonly PluginDef[] {
	return [
		createPiAiTransportPlugin(options.transport),
		createToolRegistryPlugin(),
		createPromptComposerPlugin(options.baseSoul),
		createCompactorPlugin(options.compactor),
		createLocalBackendPlugin(options.cwd),
		createFsToolsPlugin(),
		createShellToolPlugin(),
	];
}
