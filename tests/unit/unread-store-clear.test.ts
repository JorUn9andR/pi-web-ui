import { beforeEach, describe, expect, it } from "vitest";
import {
	clearAllUnread,
	clearConversationUnread,
	isConversationUnread,
	markConversationsUnread,
} from "../../web/src/unread-conversations";

/**
 * 未读标记的清除必须按**任意一个键**生效：同一条会话在运行态与历史态各留一条记录是常态
 * （`id` 不同、`sessionFile`/`sessionId` 相同），只清「后写入的那条」会让另一条永久卡住。
 */
describe("未读记录的清除", () => {
	beforeEach(() => {
		clearAllUnread();
	});

	it("同一条会话的两条记录：按 sessionFile 清一次就都清掉", () => {
		markConversationsUnread([{ id: "conv-1", sessionId: "sess-a", sessionFile: "/data/a.jsonl" }]);
		markConversationsUnread([
			{ id: "/data/a.jsonl", sessionId: "sess-a", sessionFile: "/data/a.jsonl", path: "/data/a.jsonl" },
		]);
		expect(isConversationUnread({ sessionFile: "/data/a.jsonl" })).toBe(true);

		clearConversationUnread("/data/a.jsonl");

		expect(isConversationUnread({ sessionFile: "/data/a.jsonl" })).toBe(false);
		expect(isConversationUnread({ sessionId: "sess-a" })).toBe(false);
		expect(isConversationUnread({ id: "conv-1" })).toBe(false);
	});

	it("按对话 id 清也能清掉共享同一份转录的记录", () => {
		markConversationsUnread([{ id: "conv-2", sessionId: "sess-b", sessionFile: "/data/b.jsonl" }]);
		markConversationsUnread([{ id: "/data/b.jsonl", sessionId: "sess-b", path: "/data/b.jsonl" }]);

		clearConversationUnread("conv-2");

		expect(isConversationUnread({ sessionFile: "/data/b.jsonl" })).toBe(false);
	});

	it("重复标记同一行不会把自己从映射里顶掉", () => {
		const entry = { id: "conv-3", sessionId: "sess-c", sessionFile: "/data/c.jsonl" };
		markConversationsUnread([entry]);
		markConversationsUnread([entry]);
		expect(isConversationUnread({ sessionFile: "/data/c.jsonl" })).toBe(true);

		clearConversationUnread("/data/c.jsonl");
		expect(isConversationUnread({ sessionFile: "/data/c.jsonl" })).toBe(false);
	});
});
