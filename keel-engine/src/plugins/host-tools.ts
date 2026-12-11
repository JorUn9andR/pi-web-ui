/**
 * 宿主工具源（`ToolSource` 端口）：宿主提供的工具（WebUI 内置 / 插件 / 项目 MCP）进入 `ToolRegistry` 的唯一入口。
 *
 * 不变量：
 * - **幂等同步**：`sync(entries)` 用新清单替换旧注册，空清单 = 全部撤下（绝不"留旧值"）；
 * - **引擎原生优先**：与已注册工具同名的一律跳过——宿主侧 `INTERNAL_MCP_EXCLUDED_TOOLS` 是第一道，
 *   这里是兜底，重名直接 `register` 会抛错把整台 host 启动打回滚；
 * - **单一回收点**：插件 `apply` 时挂一个 effect，`sync` 只做增量，不在 effect 栈上按轮次叠加。
 *
 * 本模块只做注册与回收，不判断"该不该给"（那是宿主的工具桥选单）。
 */
import type { PluginContext, PluginDef } from "../kernel/types.js";
import type { ToolDef, ToolExecContext, ToolExposure, ToolResult } from "../runtime/tool-registry.js";

export interface HostToolEntry {
	readonly name: string;
	readonly description: string;
	readonly parameters?: Record<string, unknown>;
	readonly namespace?: string;
	readonly exposure?: ToolExposure;
	readonly promptGuideline?: string;
	run(args: Record<string, unknown>, ctx: ToolExecContext): Promise<ToolResult>;
}

export interface HostToolSource {
	/** 装进 Profile 的插件行（`id: "host-tools"`）。 */
	readonly plugin: PluginDef;
	/** 用新清单替换当前注册。host 尚未启动时是无操作——启动时按 `getEntries()` 重新读一次。 */
	sync(entries: readonly HostToolEntry[]): void;
}

function toToolDef(entry: HostToolEntry): ToolDef {
	return {
		name: entry.name,
		...(entry.namespace ? { namespace: entry.namespace } : {}),
		description: entry.description,
		parameters: entry.parameters ?? { type: "object", properties: {} },
		...(entry.exposure ? { defaultExposure: entry.exposure } : {}),
		...(entry.promptGuideline ? { promptGuideline: entry.promptGuideline } : {}),
		execute: (args, execCtx) => entry.run(args, execCtx),
	};
}

export function createHostToolSource(getEntries: () => readonly HostToolEntry[]): HostToolSource {
	let ctxRef: PluginContext | null = null;
	const registered = new Map<string, { entry: HostToolEntry; cleanup: () => void }>();

	const sync = (entries: readonly HostToolEntry[]): void => {
		const ctx = ctxRef;
		if (!ctx) return;
		const registry = ctx.get("tools");

		const next = new Map<string, HostToolEntry>();
		for (const entry of entries) {
			// 清单内重名按"先到先得"处理（调用方按 external → internal 排序）。
			if (!entry.name.trim() || next.has(entry.name)) continue;
			next.set(entry.name, entry);
		}

		for (const [name, row] of [...registered]) {
			if (next.get(name) === row.entry) continue;
			registered.delete(name);
			row.cleanup();
		}
		for (const [name, entry] of next) {
			if (registered.has(name) || registry.get(name)) continue;
			registered.set(name, { entry, cleanup: registry.register(toToolDef(entry)) });
		}
	};

	const plugin: PluginDef = {
		id: "host-tools",
		description: "Host-provided tools (web UI built-ins, plugins, project MCP) as a ToolSource",
		requires: ["tools"],
		apply(ctx) {
			ctxRef = ctx;
			ctx.effect(() => {
				for (const row of registered.values()) row.cleanup();
				registered.clear();
				ctxRef = null;
			});
			sync(getEntries());
		},
	};

	return { plugin, sync };
}
