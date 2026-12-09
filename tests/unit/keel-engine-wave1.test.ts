import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { PiAiTransport, type CoreMessage } from "../../keel-engine/src/index.js";
import { KeelAgentDriver } from "../../server/keel-engine/index.js";

describe("keel-engine Wave 1 full parity: grep/find, multimodal, approval UI, ask_user, fork, slash commands", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "keel-engine-w1-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	function createFauxTransport() {
		const faux = fauxProvider({ provider: "faux-w1", models: [{ id: "m1", name: "Faux W1" }] });
		const models = createModels();
		models.setProvider(faux.provider);
		return { faux, transport: new PiAiTransport({ models }) };
	}

	it("runs grep and find tools while skipping node_modules", async () => {
		mkdirSync(join(workspace, "src"), { recursive: true });
		mkdirSync(join(workspace, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(workspace, "src", "app.ts"), "export const magicToken = 'keel-42';\n", "utf8");
		writeFileSync(join(workspace, "node_modules", "pkg", "ignored.ts"), "magicToken\n", "utf8");

		const { faux, transport } = createFauxTransport();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("find", { pattern: "*.ts" }, { id: "f1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("grep", { pattern: "magicToken" }, { id: "g1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Found it in src/app.ts"),
		]);

		const driver = new KeelAgentDriver(workspace, { dataDir: workspace, transport });
		await driver.setModel("faux-w1/m1");

		const toolOutputs: Record<string, string> = {};
		await driver.sendPrompt("locate magicToken", undefined, {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: (callId, res) => {
				toolOutputs[callId] = res.output ?? res.error ?? "";
			},
			onTurnComplete: () => {},
			onError: (e) => {
				throw new Error(String(e));
			},
		});

		expect(toolOutputs.f1).toContain("src/app.ts");
		expect(toolOutputs.f1).not.toContain("node_modules");
		expect(toolOutputs.g1).toContain("src/app.ts:1:");
		expect(toolOutputs.g1).not.toContain("node_modules");

		await driver.dispose();
	});

	it("forwards multimodal image + text attachments to ModelTransport", async () => {
		const { faux, transport } = createFauxTransport();
		faux.setResponses([fauxAssistantMessage("I see the screenshot.")]);

		const seenMessages: CoreMessage[][] = [];
		const origStream = transport.stream.bind(transport);
		transport.stream = (req) => {
			seenMessages.push([...req.messages]);
			return origStream(req);
		};

		const driver = new KeelAgentDriver(workspace, { dataDir: workspace, transport });
		await driver.setModel("faux-w1/m1");

		await driver.sendPrompt(
			"What is in this image?",
			[
				{
					path: "shot.png",
					mimeType: "image/png",
					imageData: "data:image/png;base64,iVBORw0KGgo=",
				},
			],
			{
				onTextDelta: () => {},
				onThinkingDelta: () => {},
				onToolStart: () => {},
				onToolEnd: () => {},
				onTurnComplete: () => {},
				onError: (e) => {
					throw new Error(String(e));
				},
			},
		);

		const firstUser = seenMessages[0]?.[0];
		expect(firstUser?.role).toBe("user");
		expect(Array.isArray(firstUser?.content)).toBe(true);
		const blocks = firstUser?.content as readonly { type: string; data?: string; mimeType?: string }[];
		expect(blocks.some((b) => b.type === "image" && b.mimeType === "image/png" && b.data === "iVBORw0KGgo=")).toBe(
			true,
		);

		await driver.dispose();
	});

	it("routes approval popup with edit/deny and native ask_user_question through AgentEventSink", async () => {
		const { faux, transport } = createFauxTransport();
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("ask_user_question", { questions: [{ id: "q1", question: "Target filename?" }] }, { id: "a1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("write", { path: "orig.txt", content: "initial" }, { id: "w1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done with edited filename!"),
		]);

		const driver = new KeelAgentDriver(workspace, { dataDir: workspace, transport });
		await driver.setModel("faux-w1/m1");

		const toolEnds: Record<string, string> = {};
		await driver.sendPrompt("ask and write", undefined, {
			supportsApproval: true,
			onApprovalRequest: (requestId, toolName) => {
				expect(toolName).toBe("write");
				// Edit the path via WebUI approval dialog!
				void driver.respondApproval(requestId, "edit", { path: "approved.txt", content: "edited-by-user" });
			},
			onAskUserQuestions: async (questions) => {
				expect(questions[0]?.question).toBe("Target filename?");
				return [{ id: "q1", selected: ["approved.txt"] }];
			},
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: (callId, res) => {
				toolEnds[callId] = res.output ?? res.error ?? "";
			},
			onTurnComplete: () => {},
			onError: (e) => {
				throw new Error(String(e));
			},
		});

		expect(toolEnds.a1).toContain("approved.txt");
		expect(readFileSync(join(workspace, "approved.txt"), "utf8")).toBe("edited-by-user");

		await driver.dispose();
	});

	it("supports forkSession and /compact + /keel-plugins slash commands", async () => {
		const { faux, transport } = createFauxTransport();
		faux.setResponses([fauxAssistantMessage("Turn 1 answer"), fauxAssistantMessage("Compacted summary text")]);

		const driver = new KeelAgentDriver(workspace, { dataDir: workspace, transport });
		await driver.setModel("faux-w1/m1");
		const sid = await driver.createSession();

		await driver.sendPrompt("Turn 1", undefined, {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: () => {},
			onTurnComplete: () => {},
			onError: (e) => {
				throw new Error(String(e));
			},
		});

		const forkedId = await driver.forkSession(sid);
		expect(forkedId).toBeTruthy();
		expect(forkedId).not.toBe(sid);

		const notices: string[] = [];
		const handledCompact = await driver.execSlashCommand("compact", "", {
			emitNotice: (_lvl, text) => notices.push(text),
		});
		expect(handledCompact).toBe(true);
		expect(notices[0]).toContain("已压缩");

		let dumpOutput = "";
		const handledPlugins = await driver.execSlashCommand("keel-plugins", "", {
			sink: {
				onTextDelta: (d) => {
					dumpOutput += d;
				},
				onThinkingDelta: () => {},
				onToolStart: () => {},
				onToolEnd: () => {},
				onTurnComplete: () => {},
				onError: () => {},
			},
		});
		expect(handledPlugins).toBe(true);
		expect(dumpOutput).toContain("plugin-fs-tools");
		expect(dumpOutput).toContain("plugin-approval");
		expect(dumpOutput).toContain("plugin-ask-user");

		await driver.dispose();
	});
});
