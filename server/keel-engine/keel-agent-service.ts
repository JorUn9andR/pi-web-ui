import { DEFAULT_KEEL_CAPABILITIES } from "../engine-capabilities.js";
import type { ClientStateStore } from "../client-state.js";
import type { BackgroundTaskService } from "../background-task-service.js";
import { EngineSeatService } from "../universal/engine-seat-service.js";
import { KeelAgentDriver, type KeelExternalTool } from "./keel-driver.js";

/**
 * 独立 `keel` 引擎的 EngineService 实现（一等原生能力，零依赖旧 `pi` 引擎的 `packages/keel/`）。
 * 通过 `pluginToolsProvider` 自动挂载宿主 `mcp.json` 与插件工具，并直连设置页全部工具/上下文/提示词/审批配置。
 */
export class KeelAgentService extends EngineSeatService {
	constructor(opts: {
		cwd: string;
		dataDir: string;
		agentDir?: string;
		stateStore?: ClientStateStore;
		backgroundTasks?: BackgroundTaskService;
		internalMcpUrl?: () => string | null;
	}) {
		let serviceRef: KeelAgentService | null = null;
		super({
			cwd: opts.cwd,
			dataDir: opts.dataDir,
			agentDir: opts.agentDir,
			stateStore: opts.stateStore,
			backgroundTasks: opts.backgroundTasks,
			internalMcpUrl: opts.internalMcpUrl,
			engine: "keel",
			createDriver: (cwd: string) =>
				new KeelAgentDriver(cwd, {
					dataDir: opts.dataDir,
					agentDir: opts.agentDir,
					getExternalTools: (targetCwd) => (serviceRef?.pluginToolsProvider?.(targetCwd) ?? []) as KeelExternalTool[],
					getSettings: () => opts.stateStore?.getSettings("__default__"),
				}),
			capabilities: DEFAULT_KEEL_CAPABILITIES,
		});
		serviceRef = this;
	}
}
