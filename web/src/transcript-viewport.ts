/**
 * 输入框量一次身高，正文要不要跟着动。
 *
 * 输入框只知道自己的几何，不知道用户是不是正在上面翻历史；「贴底」的唯一权威是消息区
 * （`use-chat-scroll` 的 `stickRef` / `escapedRef`）。所以这里只传递一个事实（我刚量了一次身高），
 * 判定与 `scrollTop` 写入都留在消息区：不贴底就一个像素都不许动。
 *
 * 为什么不是「长高了多少，就补多少」：量身高要把 `textarea` 临时打回 `height:auto`，
 * 那一刻输入框会比最终矮一截（≈5px），消息区可视区随之变高 → 浏览器把贴底的 `scrollTop`
 * 夹回去几像素。这次夹带**不会自己回来**（只在贴底时发生，判定仍是贴底），所以每敲一个字
 * 都会掉一点；只有「贴底就重新贴底」才能把它抹平。
 *
 * 历史教训（issue #1152）：原来这里无条件「保持贴底」——用户翻着历史打字时，正文被一行一行
 * 往上拽，回头删字又被拽回来，看起来就是「正文跳来跳去」。
 */

type ComposerResizeSink = () => void;

let activeSink: ComposerResizeSink | null = null;

/** 消息区挂载时登记（同一时刻只有当前会话那一个）；换会话 / 卸载时自动摘掉旧登记。 */
export function registerTranscriptViewportSink(fn: ComposerResizeSink): () => void {
	activeSink = fn;
	return () => {
		if (activeSink === fn) activeSink = null;
	};
}

/** 输入框刚量过身高（含 `height:auto` 那一下瞬时塌缩）。没有挂载的消息区时静默跳过。 */
export function noteComposerResize(): void {
	activeSink?.();
}
