import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 守卫：每个下发 `conversations` 的引擎都必须在推送里裁定左栏行归属（`rowKind`）。
 *
 * 客户端只读 `rowKind`（缺失时才退回旧的启发式兼容分支）。新引擎漏了就只显示半张列表，
 * 或同一条会话出现两行——所以这里按源码结构盯住调用点，而不是等 UI 报错。
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENGINES = [
	"server/universal/universal-session.ts", // claude / codex 底座
];

describe("左栏行归属由引擎裁定", () => {
	it.each(ENGINES)("%s 在 conversations 推送里带 rowKind", (file) => {
		const source = readFileSync(join(root, file), "utf8");
		expect(source.includes('type: "conversations"'), `${file} 没有 conversations 推送`).toBe(true);
		expect(source.includes("conversationRowKind("), `${file} 没有用 conversationRowKind 裁定 rowKind`).toBe(true);
		expect(source.includes("rowKind:"), `${file} 的对话摘要缺 rowKind`).toBe(true);
	});

	it("客户端的兼容分支也走同一个 conversationRowKind（不另写启发式）", () => {
		const panel = readFileSync(join(root, "web/src/features/sidebar/project-tree.ts"), "utf8");
		// 有 `rowKind` 就听引擎的。
		expect(panel.includes('c.rowKind !== "history"')).toBe(true);
		// 缺失时只允许给单源补一个输入（「手上到底有没有这条历史行」），归属仍由同一个函数裁定。
		expect(panel.includes("conversationRowKind({")).toBe(true);
		expect(panel.includes("hasHistoryRow: source.hasDiskRow(c)")).toBe(true);
		expect(panel.includes("diskIndex.has(c)")).toBe(true);
		// 客户端再也不许按字段自己猜：以前 `legacyOwnsRow` 里那一支会把「有 sessionFile」直接判给历史行，
		// 历史帧没到时整行消失。
		expect(panel.includes("legacyOwnsRow")).toBe(false);
		expect(panel.includes("c.pinned || c.nativeCli")).toBe(false);
	});
});
