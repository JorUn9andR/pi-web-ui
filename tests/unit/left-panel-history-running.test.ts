import { describe, expect, it } from "vitest";
import type { ConversationSummary, SessionSummary } from "../../server/protocol.js";
import { buildRunningInfoBySession, type RowConv } from "../../web/src/features/sidebar/project-tree.js";
import { rowIsActive, rowStatusOf } from "../../web/src/features/sidebar/row-status.js";
import { normalizeSessionPathKey } from "../../web/src/path-key.js";

/**
 * 历史会话行怎么从「运行中对话」拿到运行态。
 *
 * 这里**必须import真实实现**（`buildRunningInfoBySession`）：以前这个用例文件把
 * 索引构建逻辑又抄了一份，于是它守的是副本——真实实现改了（比如把 `completionPending`
 * 折进 `isStreaming`）它也照样绿，而左栏两族行显示不同角标的问题一个都没挡住。
 */

const conv = (input: Partial<ConversationSummary> & { id: string }): RowConv => ({
	title: input.id,
	cwd: "C:/proj",
	messageCount: 1,
	isStreaming: false,
	isSubagent: false,
	...input,
});

const lookup = (index: ReturnType<typeof buildRunningInfoBySession>, session: SessionSummary) => index.get(session);

describe("历史会话行的运行态来源", () => {
	it("跨平台路径能准确匹配（Windows 反斜杠 vs Linux 正斜杠与盘符大小写）", () => {
		const sessionFileWin = "C:\\Users\\admin\\.pi-web-ui\\sessions\\session-1.jsonl";
		const sessionFilePosix = "c:/users/admin/.pi-web-ui/sessions/session-1.jsonl";
		const index = buildRunningInfoBySession([conv({ id: "c1", isStreaming: true, sessionFile: sessionFileWin })]);

		const matched = lookup(index, { path: sessionFilePosix, firstMessage: "hi", messageCount: 5, modified: 1 });
		expect(matched).toBeDefined();
		expect(matched?.isStreaming).toBe(true);
		expect(matched?.conv.id).toBe("c1");
	});

	it("后代子代理在输出时，父会话的历史行能感知到进行中", () => {
		const mainFile = "C:/sessions/main.jsonl";
		const index = buildRunningInfoBySession([
			conv({ id: "c-root", sessionFile: mainFile }),
			conv({ id: "c-sub-1", isSubagent: true, parentId: "c-root", isStreaming: true }),
		]);

		expect(lookup(index, { path: mainFile, firstMessage: "", messageCount: 1, modified: 1 })?.isStreaming).toBe(true);
	});

	it("后代子代理有问卷提问时，父会话的历史行感知到 hasQuestion", () => {
		const mainFile = "C:/sessions/main.jsonl";
		const index = buildRunningInfoBySession([
			conv({ id: "c-root", sessionFile: mainFile }),
			conv({ id: "c-sub-1", isSubagent: true, parentId: "c-root", hasQuestion: true }),
		]);

		expect(lookup(index, { path: mainFile, firstMessage: "", messageCount: 1, modified: 1 })?.hasQuestion).toBe(true);
	});

	it("「排队/收尾中」是独立事实，不折进 isStreaming（否则历史行显示转圈、运行行显示脉冲）", () => {
		const mainFile = "C:/sessions/main.jsonl";
		const index = buildRunningInfoBySession([conv({ id: "c1", completionPending: true, sessionFile: mainFile })]);
		const info = lookup(index, { path: mainFile, firstMessage: "", messageCount: 1, modified: 1 });

		expect(info?.isStreaming).toBe(false);
		expect(info?.completionPending).toBe(true);
		// 同一份事实在两族行里必须给出同一个角标。
		const facts = { streaming: info?.isStreaming, completionPending: info?.completionPending };
		expect(rowStatusOf(facts)).toBe("running");
		expect(rowIsActive(facts)).toBe(true);
	});

	it("同一份转录在运行/历史两种表示下身份一致（路径归一化只有一份）", () => {
		const file = "C:/Sessions/Main.JSONL";
		const index = buildRunningInfoBySession([conv({ id: "c1", sessionFile: file })]);
		expect(index.has({ path: "c:/sessions/main.jsonl" })).toBe(true);
		expect(normalizeSessionPathKey(file)).toBe("c:/sessions/main.jsonl");
	});
});
