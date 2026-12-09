import { describe, expect, it } from "vitest";
import type { UiMessage } from "../../server/protocol.js";
import { stripTransientRetryErrors, serializeMessage, TOOL_OUTPUT_CAP, truncate } from "../../server/serialize.js";

function assistantError(id: string): UiMessage {
	return { id, role: "assistant", content: [], stopReason: "error", errorMessage: "500 overloaded" };
}

function assistantText(id: string): UiMessage {
	return { id, role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop" };
}

function userText(id: string): UiMessage {
	return { id, role: "user", content: [{ type: "text", text: "q" }] };
}

describe("stripTransientRetryErrors", () => {
	it("未重试时原样返回（同一引用）", () => {
		const msgs = [userText("u"), assistantError("a")];
		expect(stripTransientRetryErrors(msgs, false)).toBe(msgs);
	});

	it("重试中去掉末尾连续的 error 气泡", () => {
		const msgs = [userText("u"), assistantText("a1"), assistantError("a2"), assistantError("a3")];
		const out = stripTransientRetryErrors(msgs, true);
		expect(out.map((m) => m.id)).toEqual(["u", "a1"]);
	});

	it("末尾不是 error 时不动", () => {
		const msgs = [assistantError("a1"), assistantText("a2")];
		const out = stripTransientRetryErrors(msgs, true);
		expect(out).toBe(msgs);
	});

	it("user/tool 消息截断剥离", () => {
		const tool: UiMessage = {
			id: "t-x",
			role: "toolResult",
			content: [{ type: "text", text: "boom" }],
			toolCallId: "x",
			isError: true,
		};
		const msgs = [assistantError("a1"), tool];
		expect(stripTransientRetryErrors(msgs, true)).toBe(msgs);
	});

	it("空数组安全", () => {
		expect(stripTransientRetryErrors([], true)).toEqual([]);
	});
});

describe("serializeMessage: toolResult 的 details", () => {
	const toolResult = (details?: unknown) =>
		({
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "present_files",
			content: [{ type: "text", text: "shown" }],
			details,
			isError: false,
			timestamp: 123,
		}) as unknown as Parameters<typeof serializeMessage>[0];

	it("details 原样下发（present_files 卡片的数据面）", () => {
		const details = { items: [{ path: "docs/a.png", abs: "E:/w/docs/a.png", kind: "image", size: 10 }] };
		expect(serializeMessage(toolResult(details), 0)?.details).toEqual(details);
	});

	it("没有 details 时不带该字段（老快照字节一致）", () => {
		expect(serializeMessage(toolResult(undefined), 0)).not.toHaveProperty("details");
	});

	it("超过体积闸门 → 整丢（不截断成不可解析的 JSON）", () => {
		const huge = { items: [{ excerpt: "x".repeat(70_000) }] };
		expect(serializeMessage(toolResult(huge), 0)?.details).toBeUndefined();
	});

	it("codemode calls 超过体积闸门时执行预算裁剪，保留首尾调用而非整包丢弃", () => {
		const manyCalls = Array.from({ length: 400 }, (_, i) => ({
			id: `call_${i}`,
			name: `tools.step_${i}`,
			args: JSON.stringify({ index: i, payload: "long_argument_string_".repeat(20) }),
			status: "ok" as const,
			durationMs: 12,
		}));
		const details = { calls: manyCalls, fullOutputPath: "/tmp/pi-codemode-out.txt" };
		const res = serializeMessage(toolResult(details), 0);
		expect(res?.details).toBeDefined();
		const pruned = res?.details as { calls?: unknown[]; fullOutputPath?: string };
		expect(pruned.fullOutputPath).toBe("/tmp/pi-codemode-out.txt");
		expect(Array.isArray(pruned.calls)).toBe(true);
		expect((pruned.calls ?? []).length).toBeLessThan(400);
		expect(JSON.stringify(res?.details).length).toBeLessThanOrEqual(64_000);
	});

	it("序列化不了的值（循环引用）也不炸", () => {
		const cyc: Record<string, unknown> = {};
		cyc.self = cyc;
		expect(serializeMessage(toolResult(cyc), 0)?.details).toBeUndefined();
	});
});

describe("serializeMessage: toolResult 的图片", () => {
	const toolResultWith = (content: unknown[]) =>
		({
			role: "toolResult",
			toolCallId: "tc-shot",
			toolName: "web_shot",
			content,
			isError: false,
			timestamp: 456,
		}) as unknown as Parameters<typeof serializeMessage>[0];

	it("图片块下发为 UiImageBlock（卡片直接显示），文字照常拼接", () => {
		const msg = serializeMessage(
			toolResultWith([
				{ type: "text", text: "shot of example.com" },
				{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
			]),
			0,
		);
		expect(msg?.content).toEqual([
			{ type: "text", text: "shot of example.com", truncated: false },
			{ type: "image", dataUrl: "data:image/png;base64,aGVsbG8=", mimeType: "image/png" },
		]);
	});

	it("兼容 legacy { source } 包裹形状", () => {
		const msg = serializeMessage(
			toolResultWith([{ type: "image", source: { type: "base64", data: "eA==", mediaType: "image/jpeg" } }]),
			0,
		);
		expect(msg?.content).toEqual([{ type: "image", dataUrl: "data:image/jpeg;base64,eA==", mimeType: "image/jpeg" }]);
	});

	it("纯图片结果不带空文本块", () => {
		const msg = serializeMessage(toolResultWith([{ type: "image", data: "eA==", mimeType: "image/png" }]), 0);
		expect(msg?.content).toHaveLength(1);
		expect(msg?.content[0]).toMatchObject({ type: "image" });
	});

	it("无图片时形状与旧版一致（单个文本块）", () => {
		const msg = serializeMessage(toolResultWith([{ type: "text", text: "ok" }]), 0);
		expect(msg?.content).toEqual([{ type: "text", text: "ok", truncated: false }]);
	});

	it("超大图片回落占位文本（不断半截 base64）", () => {
		const msg = serializeMessage(
			toolResultWith([{ type: "image", data: "x".repeat(3_000_000), mimeType: "image/png" }]),
			0,
		);
		expect(msg?.content).toEqual([{ type: "text", text: "[image result]", truncated: false }]);
	});

	it("图片超数时多余的回落占位文本", () => {
		const content = Array.from({ length: 10 }, () => ({ type: "image", data: "eA==", mimeType: "image/png" }));
		const msg = serializeMessage(toolResultWith(content), 0);
		const images = (msg?.content ?? []).filter((b) => b.type === "image");
		const texts = (msg?.content ?? []).filter((b) => b.type === "text");
		expect(images).toHaveLength(8);
		expect(texts.map((b) => (b as { text: string }).text).join("\n")).toBe("[image result]\n[image result]");
	});
});

describe("serializeMessage: toolResult 文本预算", () => {
	const serialize = (content: unknown[]) =>
		serializeMessage(
			{
				role: "toolResult",
				toolCallId: "budget",
				toolName: "test",
				content,
				isError: false,
				timestamp: 1,
			} as unknown as Parameters<typeof serializeMessage>[0],
			0,
		);
	const text = (value: string) => ({ type: "text", text: value });
	const image = { type: "image", data: "eA==", mimeType: "image/png" };
	const uiImage = { type: "image", dataUrl: "data:image/png;base64,eA==", mimeType: "image/png" };

	it.each([
		["无文本段", []],
		["单个空段", [""]],
		["多个空段", ["", "", ""]],
		["保留段内及段间换行", ["", "a\n", "", "\nb", ""]],
		["上限前一字符", ["x".repeat(TOOL_OUTPUT_CAP - 1)]],
		["恰好上限", ["x".repeat(TOOL_OUTPUT_CAP)]],
		["超限一字符", ["x".repeat(TOOL_OUTPUT_CAP + 1)]],
		["分隔符恰好填满预算", ["x".repeat(TOOL_OUTPUT_CAP - 1), ""]],
		["分隔符超过预算", ["x".repeat(TOOL_OUTPUT_CAP), ""]],
		["多个空段在预算边界", ["x".repeat(TOOL_OUTPUT_CAP - 1), "", "", ""]],
		["多块超限", ["a".repeat(TOOL_OUTPUT_CAP - 2), "bbbb", "c".repeat(TOOL_OUTPUT_CAP * 2), "tail"]],
		["UTF-16 截断保持一致", ["x".repeat(TOOL_OUTPUT_CAP - 2), "😀"]],
	] satisfies [string, string[]][])("%s 与原 join 后 truncate 一致", (_name, parts) => {
		expect(serialize(parts.map(text))?.content).toEqual([
			{ type: "text", ...truncate(parts.join("\n"), TOOL_OUTPUT_CAP) },
		]);
	});

	it("空文本与有效图片混合时，仅多个空段产生的换行生成文本块", () => {
		expect(serialize([text(""), image])?.content).toEqual([uiImage]);
		expect(serialize([text(""), image, text(""), text("")])?.content).toEqual([
			{ type: "text", text: "\n\n", truncated: false },
			uiImage,
		]);
	});

	it("无效图片和未知块继续贡献占位及换行", () => {
		expect(serialize([text(""), { type: "image" }, { type: "unknown" }, text(""), image])?.content).toEqual([
			{ type: "text", text: "\n[image result]\n[image result]\n", truncated: false },
			uiImage,
		]);
	});

	it("文本超限后仍处理后段图片、超大图片和超数图片", () => {
		const parts = ["a".repeat(TOOL_OUTPUT_CAP + 1), "b".repeat(TOOL_OUTPUT_CAP * 2)];
		const msg = serialize([
			...parts.map(text),
			{ type: "image", data: "x".repeat(2_000_001), mimeType: "image/png" },
			...Array.from({ length: 10 }, () => image),
			text("tail"),
		]);
		expect(msg?.content).toEqual([
			{
				type: "text",
				...truncate(
					[...parts, "[image result]", "[image result]", "[image result]", "tail"].join("\n"),
					TOOL_OUTPUT_CAP,
				),
			},
			...Array.from({ length: 8 }, () => uiImage),
		]);
	});

	it("图片占位跨越文本预算边界，后续有效图片仍下发", () => {
		const prefix = "x".repeat(TOOL_OUTPUT_CAP - 5);
		expect(serialize([text(prefix), { type: "image" }, image])?.content).toEqual([
			{ type: "text", ...truncate(`${prefix}\n[image result]`, TOOL_OUTPUT_CAP) },
			uiImage,
		]);
	});
});

describe("serializeMessage: system 消息不进快照", () => {
	it("system role 返回 null", () => {
		const sys = {
			role: "system",
			content: "",
			timestamp: 789,
		} as unknown as Parameters<typeof serializeMessage>[0];
		expect(serializeMessage(sys, 0)).toBeNull();
	});
});

describe("serializeMessage: assistant thinking 与 custom details 的体积闸门", () => {
	it("thinking 走 TEXT_CAP：超长思维链被截断并带 [truncated] 尾标", () => {
		const msg = serializeMessage(
			{
				role: "assistant",
				content: [{ type: "thinking", thinking: "x".repeat(200_001) }],
				timestamp: 1,
			} as unknown as Parameters<typeof serializeMessage>[0],
			0,
		);
		const block = msg?.content[0] as { type: string; thinking: string };
		expect(block.type).toBe("thinking");
		expect(block.thinking.startsWith("x".repeat(1000))).toBe(true);
		expect(block.thinking.length).toBeLessThan(200_100);
		expect(block.thinking.endsWith("[truncated]")).toBe(true);
	});

	it("thinking 未超限时原样下发", () => {
		const msg = serializeMessage(
			{
				role: "assistant",
				content: [{ type: "thinking", thinking: "短思维链" }],
				timestamp: 1,
			} as unknown as Parameters<typeof serializeMessage>[0],
			0,
		);
		expect(msg?.content[0]).toEqual({ type: "thinking", thinking: "短思维链" });
	});

	it("已结束消息中的空/空白 thinking 块会被过滤，避免对话结束后多出空思考胶囊", () => {
		const msg = serializeMessage(
			{
				role: "assistant",
				content: [
					{ type: "text", text: "需要我审一遍代码 / 合入吗？" },
					{ type: "thinking", thinking: "   \n" },
				],
				timestamp: 1,
			} as unknown as Parameters<typeof serializeMessage>[0],
			0,
		);
		expect(msg?.content).toEqual([{ type: "text", text: "需要我审一遍代码 / 合入吗？", truncated: false }]);
	});

	it("custom details 超 TOOL_DETAILS_CAP → 整丢（与 toolResult details 同一口径）", () => {
		const msg = serializeMessage(
			{
				role: "custom",
				customType: "my-widget",
				content: [{ type: "text", text: "hi" }],
				details: { blob: "x".repeat(70_000) },
				timestamp: 2,
			} as unknown as Parameters<typeof serializeMessage>[0],
			0,
		);
		expect(msg).not.toHaveProperty("details");
	});

	it("custom details 未超限原样下发；循环引用也不炸", () => {
		const cyc: Record<string, unknown> = {};
		cyc.self = cyc;
		const cycMsg = serializeMessage(
			{
				role: "custom",
				customType: "my-widget",
				content: [],
				details: cyc,
				timestamp: 3,
			} as unknown as Parameters<typeof serializeMessage>[0],
			0,
		);
		expect(cycMsg).not.toHaveProperty("details");
		const details = { fileName: "a.png" };
		const okMsg = serializeMessage(
			{
				role: "custom",
				customType: "attachment",
				content: [],
				details,
				timestamp: 4,
			} as unknown as Parameters<typeof serializeMessage>[0],
			0,
		);
		expect(okMsg?.details).toEqual(details);
	});
});
