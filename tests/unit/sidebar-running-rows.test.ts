/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import type { ConversationSummary, ElsewhereRunning } from "../../web/src/types.js";
import { buildRunningAll } from "../../web/src/features/sidebar/project-tree.js";

function conv(over: Partial<ConversationSummary> & { id: string }): ConversationSummary {
	return {
		title: over.id,
		cwd: "/repo/a",
		messageCount: 1,
		isStreaming: false,
		...over,
	} as ConversationSummary;
}

function elsewhere(over: Partial<ElsewhereRunning> & { title: string; cwd: string }): ElsewhereRunning {
	return { isStreaming: true, ...over } as ElsewhereRunning;
}

/**
 * 跨端行（`elsewhere`）与本地行的去重只认**跨端也成立**的身份（转录路径 / 由规范文件名推导的
 * sessionId）。这里守两件事：归一化（大小写 / 反斜杠）不能重复出行；旧客户端没有 `convId` 时
 * 仍然有「同项目同名」的兜底。
 */
describe("buildRunningAll · 跨端行去重", () => {
	it("同一份转录的路径大小写 / 反斜杠不同：只出一行", () => {
		const rows = buildRunningAll(
			[conv({ id: "c1", sessionFile: "/repo/a/2026-01-01_ab.jsonl" })],
			[elsewhere({ title: "别处", cwd: "/repo/a", sessionFile: "\\Repo\\A\\2026-01-01_ab.jsonl" })],
		);
		expect(rows.map((row) => row.id)).toEqual(["c1"]);
	});

	it("旧客户端没有 convId：同项目同名仍是兜底（保留既有行为）", () => {
		const rows = buildRunningAll(
			[conv({ id: "c1", title: "新对话", sessionFile: "/repo/a/one.jsonl" })],
			[elsewhere({ title: "新对话", cwd: "/repo/a", sessionFile: "/repo/a/two.jsonl" })],
		);
		expect(rows.map((row) => row.id)).toEqual(["c1"]);
	});

	it("不同转录、不同标题：两行都在", () => {
		const rows = buildRunningAll(
			[conv({ id: "c1", title: "本地", sessionFile: "/repo/a/one.jsonl" })],
			[elsewhere({ title: "别处", cwd: "/repo/a", sessionFile: "/repo/a/two.jsonl", owner: "dev-2", convId: "x1" })],
		);
		expect(rows.map((row) => row.id)).toEqual(["c1", "elsewhere:dev-2:x1"]);
	});

	it("有 convId 的行按持有方 + 编号去重（不同客户端的同号不合并）", () => {
		const rows = buildRunningAll(
			[],
			[
				elsewhere({ title: "A", cwd: "/repo/a", owner: "dev-1", convId: "c1" }),
				elsewhere({ title: "B", cwd: "/repo/a", owner: "dev-2", convId: "c1" }),
			],
		);
		expect(rows.map((row) => row.id)).toEqual(["elsewhere:dev-1:c1", "elsewhere:dev-2:c1"]);
	});
});
