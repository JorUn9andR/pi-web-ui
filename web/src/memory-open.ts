/**
 * 记忆面板的「打开并定位」请求单源。
 *
 * 为什么要有它：面板的开关状态住在 `WorkspaceShell`，而想打开它的地方在别处（顶栏芯片、
 * Bot 行的记忆按钮、插件条目）。各自往 workspace 里塞一个 open 状态就会出现两份真相
 * （"打开了但没定位" / "定位了但没开"）。这里只留一个请求入口：谁要开面板，就说出要落到哪。
 */

type MemoryOpenListener = (path: string) => void;

const listeners = new Set<MemoryOpenListener>();

function normalizeTarget(path: string | undefined): string {
	return String(path ?? "")
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "");
}

/** 请求打开记忆面板；`path` 是相对 `<dataDir>/memory` 的路径（如 `bot/<id>`），空 = 不定位。 */
export function requestMemoryOpen(path = ""): void {
	const target = normalizeTarget(path);
	// 遍历快照：监听器里可能又有人订阅/退订，不该影响这一次派发。
	for (const listener of Array.from(listeners)) listener(target);
}

export function subscribeMemoryOpenRequest(listener: MemoryOpenListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
