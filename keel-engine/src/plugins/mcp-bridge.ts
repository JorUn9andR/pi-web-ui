import type { PluginDef } from "../kernel/types.js";
import type { ToolExposure, ToolResult } from "../runtime/tool-registry.js";

export interface McpRemoteTool {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	readonly readOnly?: boolean;
	execute(args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>;
}

export interface McpServerDescriptor {
	readonly id: string;
	/** 默认 `"deferred"`（配合 `tool_search` 按需加载，避免大量 MCP 工具撑爆上下文）。 */
	readonly exposure?: ToolExposure;
	readonly tools: readonly McpRemoteTool[];
}

export interface McpBridgePluginOptions {
	readonly servers: readonly McpServerDescriptor[] | (() => Promise<readonly McpServerDescriptor[]>);
}

/**
 * 独立 MCP 桥接插件：
 * 将外部 MCP 服务器提供的工具注册进 `ToolRegistry`（命名空间 `mcp__<serverId>`），
 * 按服务器配置应用 `direct` / `deferred` / `codemode` / `hidden` 暴露策略，卸载时自动回收。
 */
export function createMcpBridgePlugin(options: McpBridgePluginOptions): PluginDef {
	return {
		id: "plugin-mcp-bridge",
		description: "Register external MCP server tools with exposure control",
		requires: ["tools"],
		async apply(ctx) {
			const servers = typeof options.servers === "function" ? await options.servers() : options.servers;
			ctx.inject(["tools"], (subCtx) => {
				const registry = subCtx.get("tools");
				for (const server of servers) {
					const exposure: ToolExposure = server.exposure ?? "deferred";
					const namespace = `mcp__${server.id}`;
					for (const remote of server.tools) {
						const fullName = remote.name.startsWith(`${namespace}__`) ? remote.name : `${namespace}__${remote.name}`;
						subCtx.effect(
							registry.register({
								name: fullName,
								namespace,
								description: remote.description,
								parameters: remote.parameters,
								readOnly: remote.readOnly,
								defaultExposure: exposure,
								execute: (args, execCtx) => remote.execute(args, execCtx.signal),
							}),
						);
					}
				}
			});
		},
	};
}
