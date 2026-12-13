/**
 * 「交接给其它引擎」的接线：右键菜单只负责给锚点，悬浮菜单与二次确认都在 `HandoffMenu` 里。
 *
 * 为什么单独成钩子：LeftPanel 有棘轮上限（`tests/unit/frontend-arch-guard.test.ts`），
 * 装配只许往下拆。这里同时收着状态、发送与渲染，宿主侧只剩一行调用。
 */
import { useCallback, useState, type JSX } from "react";
import { HandoffMenu, type HandoffRequest } from "../components/HandoffMenu";

type HandoffAnchor = { x: number; y: number };
type HandoffTarget = { conversationId: string; title: string; anchor: HandoffAnchor };

export function useHandoffMenu(input: {
	conversations: readonly { id: string; title: string }[];
	panelSend: (message: { type: "handoff_conversation"; id: string; engine: string; detailed?: boolean }) => void;
	currentEngine: string | undefined;
}): { open: (conversationId: string, anchor: HandoffAnchor) => void; element: JSX.Element | null } {
	const { conversations, panelSend, currentEngine } = input;
	const [target, setTarget] = useState<HandoffTarget | null>(null);
	// 语言跟随页面根节点（宿主在 `documentElement.lang` 上切），组件不自己猜。
	const lang = typeof document !== "undefined" && document.documentElement.lang === "en" ? "en" : "zh";

	const open = useCallback(
		(conversationId: string, anchor: HandoffAnchor) => {
			const title = conversations.find((conv) => conv.id === conversationId)?.title ?? "";
			setTarget({ conversationId, title, anchor });
		},
		[conversations],
	);

	const send = useCallback(
		(request: HandoffRequest) => {
			panelSend({
				type: "handoff_conversation",
				id: request.conversationId,
				engine: request.engine,
				detailed: request.detailed,
			});
		},
		[panelSend],
	);

	const element = target ? (
		<HandoffMenu
			anchor={target.anchor}
			conversationId={target.conversationId}
			conversationTitle={target.title}
			currentEngine={currentEngine ?? ""}
			lang={lang}
			onSend={send}
			onClose={() => setTarget(null)}
		/>
	) : null;

	return { open, element };
}
