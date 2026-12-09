import { randomUUID } from "node:crypto";
import type { PluginHost } from "../kernel/host.js";
import type { PluginDef } from "../kernel/types.js";
import { AgentSession } from "../runtime/session.js";
import { textResult } from "../runtime/tool-registry.js";
import { Transcript } from "../runtime/transcript.js";
import type { TurnEvent } from "../runtime/turn-loop.js";
import type { ModelRef } from "../transport/types.js";

export interface SubagentLifecycleCallbacks {
	onStart?(info: { sessionId: string; parentSessionId: string; title: string; task: string }): void;
	onEvent?(sessionId: string, event: TurnEvent): void;
	onEnd?(info: { sessionId: string; ok: boolean; summary: string }): void;
}

export interface SubagentPluginOptions {
	readonly getHost: () => PluginHost;
	readonly getModel: () => ModelRef;
	readonly getCwd?: () => string | undefined;
	readonly maxSteps?: number;
	readonly callbacks?: SubagentLifecycleCallbacks;
}

/**
 * 原生子代理插件（`spawn_subagent`）：
 * - 在同一微内核上派生独立隔离的子 `AgentSession`（内存转录 + 独立 AbortSignal + 默认禁止递归派生）；
 * - 支持只读调研模式（`readOnly: true`），并通过回调向宿主实时推送子代理流式事件。
 */
export function createSubagentPlugin(options: SubagentPluginOptions): PluginDef {
	return {
		id: "plugin-subagent",
		description: "Spawn isolated child AgentSession subagents",
		requires: ["tools", "transport", "promptComposer"],
		apply(ctx) {
			ctx.inject(["tools"], (subCtx) => {
				const tools = subCtx.get("tools");

				subCtx.effect(
					tools.register({
						name: "spawn_subagent",
						namespace: "core",
						description: "Delegate a focused subtask to an isolated subagent and return its final summary.",
						readOnly: false,
						parameters: {
							type: "object",
							properties: {
								title: { type: "string" },
								task: { type: "string" },
								readOnly: { type: "boolean" },
							},
							required: ["task"],
							additionalProperties: false,
						},
						async execute(args, execCtx) {
							const task = String(args.task ?? "").trim();
							if (!task) return textResult("spawn_subagent requires a non-empty task.", true);
							const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "Subagent";
							const readOnly = args.readOnly === true;

							const subId = `sub-${randomUUID()}`;
							const cwd = options.getCwd?.();
							const child = new AgentSession({
								id: subId,
								cwd,
								host: options.getHost(),
								model: options.getModel(),
								transcript: Transcript.inMemory({ sessionId: subId, cwd }),
								policy: {
									disabled: ["spawn_subagent", "ask_user_question"],
									...(readOnly ? { readOnlyOnly: true } : {}),
								},
								...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
							});

							options.callbacks?.onStart?.({
								sessionId: subId,
								parentSessionId: execCtx.sessionId,
								title,
								task,
							});

							const unsub = child.subscribe((ev) => {
								options.callbacks?.onEvent?.(subId, ev);
							});
							const onParentAbort = () => child.abort();
							execCtx.signal.addEventListener("abort", onParentAbort, { once: true });
							child.ctx.effect(() => {
								unsub();
								execCtx.signal.removeEventListener("abort", onParentAbort);
							});

							try {
								const res = await child.submit(task);
								const summary =
									res.finalMessage?.content
										.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
										.map((b) => b.text)
										.join("\n")
										.trim() || "(subagent returned empty output)";
								const ok = !res.aborted && res.finalMessage?.stopReason !== "error";
								options.callbacks?.onEnd?.({ sessionId: subId, ok, summary });
								return textResult(summary, !ok, { subagentSessionId: subId, steps: res.steps });
							} catch (error) {
								const msg = error instanceof Error ? error.message : String(error);
								options.callbacks?.onEnd?.({ sessionId: subId, ok: false, summary: msg });
								return textResult(`Subagent failed: ${msg}`, true, { subagentSessionId: subId });
							} finally {
								await child.dispose();
							}
						},
					}),
				);
			});
		},
	};
}
