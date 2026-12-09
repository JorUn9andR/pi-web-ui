import { describe, expect, it } from "vitest";
import type { UiQuestion } from "../../server/protocol.js";
import { claudeQuestionResponse } from "../../server/universal/drivers/claude-code.js";

const input = {
	questions: [
		{
			question: "Which one?",
			header: "Pick",
			options: [
				{ label: "A", description: "first" },
				{ label: "B", description: "second" },
			],
		},
	],
};

const questions: UiQuestion[] = [
	{
		id: "c1",
		question: "Which one?",
		options: [{ label: "A" }, { label: "B" }],
	},
];

describe("claudeQuestionResponse", () => {
	it("带附言的用户驳回改走 allow，附言作为答案回给模型", () => {
		const response = claudeQuestionResponse(input, questions, {
			cancelled: true,
			reason: "先别合并，改回主输入框方案",
			userNote: true,
		});

		expect(response).toEqual({
			behavior: "allow",
			updatedInput: {
				...input,
				answers: { "Which one?": "[User dismissed with note] 先别合并，改回主输入框方案" },
				annotations: { "Which one?": { notes: "先别合并，改回主输入框方案" } },
			},
		});
	});

	it("内部取消（无 userNote）仍走 deny，并保留理由", () => {
		expect(claudeQuestionResponse(input, questions, { cancelled: true, reason: "Turn ended" })).toEqual({
			behavior: "deny",
			message: "Turn ended",
		});
	});

	it("无附言的用户取消走 deny，不编理由", () => {
		expect(claudeQuestionResponse(input, questions, { cancelled: true })).toEqual({
			behavior: "deny",
			message: "User cancelled the question.",
		});
	});

	it("超时走 deny", () => {
		expect(claudeQuestionResponse(input, questions, { status: "timed_out", timed_out: true })).toEqual({
			behavior: "deny",
			message: "User cancelled the question.",
		});
	});

	it("正常回答仍走 allow，选中项与附注按原样回填", () => {
		expect(claudeQuestionResponse(input, questions, [{ id: "c1", selected: ["A"], custom: "补充" }])).toEqual({
			behavior: "allow",
			updatedInput: {
				...input,
				answers: { "Which one?": "A" },
				annotations: { "Which one?": { notes: "补充" } },
			},
		});
	});
});
