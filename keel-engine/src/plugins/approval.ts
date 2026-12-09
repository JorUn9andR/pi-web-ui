import type { PluginDef } from "../kernel/types.js";
import { textResult, type ToolCallContext } from "../runtime/tool-registry.js";

export type ApprovalDecision =
	| "allow"
	| { readonly allow: true; readonly editedArgs?: Record<string, unknown> }
	| { readonly allow: false; readonly reason?: string };

export interface ApprovalPluginOptions {
	/** 判断一次工具调用是否需要审批（默认：所有非 readOnly 工具）。 */
	shouldGate?: (call: ToolCallContext) => boolean;
	/** 向宿主/策略请求审批决定（支持异步等待用户点击批准/拒绝）。 */
	decide: (call: ToolCallContext) => Promise<ApprovalDecision> | ApprovalDecision;
}

/**
 * 权限审批中间件插件：
 * 不需要给每个工具单独写包装函数，统一挂在 ToolRegistry 中间件洋葱链上，卸载自动撤除。
 */
export function createApprovalPlugin(options: ApprovalPluginOptions): PluginDef {
	const shouldGate = options.shouldGate ?? ((call) => call.tool.readOnly !== true);
	return {
		id: "plugin-approval",
		description: "Tool execution approval middleware",
		requires: ["tools"],
		apply(ctx) {
			ctx.inject(["tools"], (subCtx) => {
				const tools = subCtx.get("tools");
				subCtx.effect(
					tools.use(async (call, next) => {
						if (!shouldGate(call)) return next();
						const decision = await options.decide(call);
						if (decision === "allow") return next();
						if (decision.allow) {
							if (decision.editedArgs) call.args = decision.editedArgs;
							return next();
						}
						const reason = decision.reason?.trim() || "Denied by approval policy";
						return textResult(`Tool "${call.tool.name}" denied: ${reason}`, true);
					}),
				);
			});
		},
	};
}
