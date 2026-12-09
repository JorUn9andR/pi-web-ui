import { describe, expect, it } from "vitest";
import {
	clearManualCompaction,
	estimateContextStats,
	hasManualCompaction,
	peekManualCompaction,
	requestManualCompaction,
	takePendingCheckpoint,
} from "../../packages/keel/src/app/manual-compaction.js";

/**
 * 模型主动压缩的排队语义（`compact_context`）：
 * - 工具在回合中间只能**登记**（真压会 abort 当前轮）；
 * - 登记立刻关压缩门（`markQueuedCompaction`），门外不许再挤投递进来；
 * - 正文单源：`summary` 由压缩补丁在压缩时**取走**（`takePendingCheckpoint`），
 *   取走即请求已执行——所以「自动阈值压缩抢先」与「收口后手动压缩」永远只压一次。
 */
const conv = () => {
	const gates: unknown[] = [];
	return {
		gates,
		conv: {
			id: "c1",
			meta: { id: "c1", cwd: "/proj", clientId: "cli", title: "t", kind: "user" },
			setCompaction: (state: unknown) => {
				gates.push(state);
				return true;
			},
		} as never,
	};
};

describe("manual-compaction", () => {
	it("登记即关压缩门，读不消费、取走只成功一次", () => {
		const { conv: c, gates } = conv();
		expect(hasManualCompaction(c)).toBe(false);
		requestManualCompaction(c, { instructions: "keep this", focus: "f", summary: "## Goal\ns" });
		expect(hasManualCompaction(c)).toBe(true);
		expect(gates).toHaveLength(1);
		// 收口路径只读不取：正文要留给压缩补丁在压缩时消费，否则手动压缩会退化成再发一次摘要请求。
		expect(peekManualCompaction(c)).toMatchObject({ instructions: "keep this", focus: "f" });
		expect(peekManualCompaction(c)).toMatchObject({ instructions: "keep this" });
		expect(takePendingCheckpoint(c)).toBe("## Goal\ns");
		expect(takePendingCheckpoint(c)).toBeUndefined();
		expect(hasManualCompaction(c)).toBe(false);
	});

	it("没有正文时不消费请求：留给收口路径按普通压缩跑", () => {
		const { conv: c } = conv();
		requestManualCompaction(c, { instructions: "i", focus: "f" });
		expect(takePendingCheckpoint(c)).toBeUndefined();
		expect(hasManualCompaction(c)).toBe(true);
		clearManualCompaction(c);
	});

	it("收尾清掉没被消费的请求（压缩失败 / 无可压缩内容）", () => {
		const { conv: c } = conv();
		requestManualCompaction(c, { instructions: "i", focus: "f", summary: "## Goal\ns" });
		clearManualCompaction(c);
		expect(peekManualCompaction(c)).toBeUndefined();
		expect(clearManualCompaction(c)).toBeUndefined();
	});

	it("体量估算是字符/4，且只算文本块", () => {
		const stats = estimateContextStats([
			{ role: "user", content: "12345" },
			{ role: "assistant", content: [{ type: "text", text: "abcdefg" }, { type: "image" }] },
			{ role: "tool", content: [{ type: "text", text: "abc" }] },
		]);
		expect(stats.messageCount).toBe(3);
		expect(stats.estimatedTokens).toBe(Math.ceil((5 + 7 + 3) / 4));
	});
});
