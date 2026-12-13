import { describe, expect, it } from "vitest";
import { rowErrorTitle, rowIsActive, rowStatusOf } from "../../web/src/features/sidebar/row-status.js";

/**
 * 左栏行状态判定单源（`web/src/features/sidebar/row-status.ts`）。
 *
 * 三族行（运行中对话 / 历史会话 / 跨端 elsewhere）只负责采集事实，
 * 优先级必须只排一次——否则同一份会话在两种表示下会拿到不同角标。
 */
describe("左栏行状态判定", () => {
	it("优先级：切换 → 问卷 → 输出 → 错误 → 运行 → 未读", () => {
		expect(rowStatusOf({ switching: true, question: true, streaming: true, error: "x", unread: true })).toBe(
			"switching",
		);
		expect(rowStatusOf({ question: true, streaming: true, error: "x", unread: true })).toBe("question");
		expect(rowStatusOf({ streaming: true, error: "x", unread: true })).toBe("streaming");
		expect(rowStatusOf({ error: "x", completionPending: true, unread: true })).toBe("error");
		expect(rowStatusOf({ completionPending: true, unread: true })).toBe("running");
		expect(rowStatusOf({ unread: true })).toBe("unread");
		expect(rowStatusOf({})).toBeUndefined();
	});

	it("「排队/收尾」算在动，角标是「运行」而不是「输出」；CLI 单轮在跑是「输出」", () => {
		expect(rowIsActive({ completionPending: true })).toBe(true);
		expect(rowStatusOf({ completionPending: true })).toBe("running");

		// CLI 在跑时终端在持续出字，与真正的 streaming 一致（两边历史上都是转圈）。
		expect(rowIsActive({ cliRunning: true })).toBe(true);
		expect(rowStatusOf({ cliRunning: true })).toBe("streaming");
	});

	it("在动的行不会同时挂未读（两种收尾态互斥）", () => {
		expect(rowIsActive({ question: true })).toBe(true);
		expect(rowIsActive({ streaming: true })).toBe(true);
		expect(rowIsActive({})).toBe(false);
	});

	it("错误摘要只取字符串：布尔 true 只是「有错」，title 交给本地化兜底", () => {
		expect(rowErrorTitle({ error: "  磁盘满了 " })).toBe("  磁盘满了 ");
		expect(rowErrorTitle({ error: true })).toBeUndefined();
		expect(rowErrorTitle({})).toBeUndefined();
	});
});
