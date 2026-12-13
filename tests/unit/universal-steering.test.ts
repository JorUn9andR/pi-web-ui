import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UniversalSession, UniversalSessionStore } from "../../server/universal/index.js";
import {
	BaseAgentDriver,
	type AgentCapabilities,
	type AgentEventSink,
	type SteerOutcome,
} from "../../server/universal/driver-base.js";
import type { PromptAttachment, ServerMessage, UiMessage } from "../../server/protocol.js";
import { foldSnapshotFrames } from "../helpers/snapshot-frames.js";

/** A driver whose first turn stays open until the test settles it. */
class ControllableSteerDriver extends BaseAgentDriver {
	readonly id = "controllable-steer";
	readonly name = "Controllable Steer";
	readonly capabilities: AgentCapabilities = {
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
		supportsSteering: true,
	};

	sink?: AgentEventSink;
	steerCalls: string[] = [];
	steerOutcome: SteerOutcome = "injected";
	sendCount = 0;
	abortCount = 0;
	/** 测试里也可能直接替换 `sendPrompt`，所以这个钩子不是私有的。 */
	finish?: () => void;

	async createSession(): Promise<string> {
		return "cs-1";
	}

	async resumeSession(_sessionId: string): Promise<void> {}

	async sendPrompt(_prompt: string, _attachments: PromptAttachment[] | undefined, sink: AgentEventSink): Promise<void> {
		this.sendCount += 1;
		this.sink = sink;
		if (this.sendCount === 1) sink.onTextDelta("before");
		await new Promise<void>((resolve) => {
			this.finish = resolve;
		});
	}

	/** 让测试在 `steer()` 进行中插入动作（模拟 RPC 期间这一轮收口）。 */
	beforeSteerReturns?: () => void;

	override async steer(prompt: string): Promise<SteerOutcome> {
		this.steerCalls.push(prompt);
		// 真实驱动（ACP）在报 `unsupported` 时会把能力位落成 false；这里同样单向降级，
		// 好让测试盯住「能力位只有驱动一个写者」这条约束。
		if (this.steerOutcome === "unsupported") this.steeringUnsupported = true;
		this.beforeSteerReturns?.();
		return this.steerOutcome;
	}

	steeringUnsupported = false;

	override getEngineCapabilities() {
		const base = super.getEngineCapabilities();
		return this.steeringUnsupported ? { ...base, steer: false } : base;
	}

	complete(text?: string): void {
		if (text) this.sink?.onTextDelta(text);
		this.sink?.onTurnComplete();
		this.finish?.();
	}

	async abort(): Promise<void> {
		this.abortCount += 1;
		this.finish?.();
	}

	dispose(): void {}
}

function textsOf(message: UiMessage): string {
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function transcript(state: { messages: readonly UiMessage[] }): string[] {
	return state.messages.map((message) => `${message.role}:${textsOf(message)}`);
}

describe("UniversalSession steering", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-steer-test-"));
	});

	afterEach(() => {
		try {
			rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
		} catch {}
	});

	function makeSession(driver: ControllableSteerDriver) {
		const sent: ServerMessage[] = [];
		const store = new UniversalSessionStore(tempDir);
		const session = new UniversalSession({
			clientId: "steer-client",
			cwd: tempDir,
			send: (message) => sent.push(message),
			store,
			driver,
		});
		return { session, sent };
	}

	it("injects the message and splits the assistant stretch around it", async () => {
		const driver = new ControllableSteerDriver(tempDir);
		const { session, sent } = makeSession(driver);

		const first = session.prompt("first");
		await vi.waitFor(() => expect(driver.sink).toBeDefined());
		await session.prompt("steer me");

		expect(driver.steerCalls).toEqual(["steer me"]);
		const midway = foldSnapshotFrames(sent);
		expect(midway).not.toBeNull();
		expect(transcript(midway!)).toEqual(["user:first", "assistant:before", "user:steer me"]);
		expect(midway!.streamingMessage).not.toBeNull();

		driver.complete("after");
		await first;

		expect(transcript(foldSnapshotFrames(sent)!)).toEqual([
			"user:first",
			"assistant:before",
			"user:steer me",
			"assistant:after",
		]);
	});

	it("falls back to abort+resend when the engine cannot take the steer", async () => {
		const driver = new ControllableSteerDriver(tempDir);
		driver.steerOutcome = "idle";
		const { session, sent } = makeSession(driver);

		const first = session.prompt("first");
		await vi.waitFor(() => expect(driver.sink).toBeDefined());
		const second = session.prompt("fallback text");
		await vi.waitFor(() => expect(driver.sendCount).toBe(2));

		expect(driver.steerCalls).toEqual(["fallback text"]);
		expect(driver.abortCount).toBe(1);
		driver.complete("done");
		await Promise.all([first, second]);

		expect(transcript(foldSnapshotFrames(sent)!)).toEqual([
			"user:first",
			"assistant:before",
			"user:fallback text",
			"assistant:done",
		]);
	});

	it("collapses the steer capability after an unsupported engine answer", async () => {
		const driver = new ControllableSteerDriver(tempDir);
		driver.steerOutcome = "unsupported";
		const { session, sent } = makeSession(driver);

		const first = session.prompt("first");
		await vi.waitFor(() => expect(driver.sink).toBeDefined());
		const second = session.prompt("fallback text");
		await vi.waitFor(() => expect(driver.sendCount).toBe(2));

		expect(foldSnapshotFrames(sent)!.engineCapabilities?.steer).toBe(false);
		driver.complete("done");
		await Promise.all([first, second]);
	});

	it("preemptive engines enqueue instead of injecting while a tool is in flight", async () => {
		const driver = new ControllableSteerDriver(tempDir);
		driver.capabilities.steerPreempts = true;
		const { session, sent } = makeSession(driver);

		const first = session.prompt("run a tool");
		await vi.waitFor(() => expect(driver.sink).toBeDefined());
		driver.sink?.onToolStart("call-1", "bash", { command: "sleep 5" });
		await vi.waitFor(() => expect(foldSnapshotFrames(sent)?.isStreaming).toBe(true));

		await session.prompt("steer while the tool runs");

		// 抢占式注入会中止生成周期，在飞工具就永远拿不到结果 ⇒ 必须改成插队。
		expect(driver.steerCalls).toEqual([]);
		expect(foldSnapshotFrames(sent)!.queue.steering).toEqual(["steer while the tool runs"]);

		driver.sink?.onToolEnd("call-1", { output: "ok" });
		driver.complete("done");
		await first;
	});

	it("non-preemptive engines still inject while a tool is in flight", async () => {
		const driver = new ControllableSteerDriver(tempDir);
		driver.capabilities.steerPreempts = false;
		const { session, sent } = makeSession(driver);

		const first = session.prompt("run a tool");
		await vi.waitFor(() => expect(driver.sink).toBeDefined());
		driver.sink?.onToolStart("call-1", "bash", { command: "sleep 5" });
		await vi.waitFor(() => expect(foldSnapshotFrames(sent)?.isStreaming).toBe(true));

		await session.prompt("steer mid-tool");
		expect(driver.steerCalls).toEqual(["steer mid-tool"]);

		driver.sink?.onToolEnd("call-1", { output: "ok" });
		driver.complete("done");
		await first;
	});

	it("splits the turn but keeps the orphan sweep covering every stretch", async () => {
		const driver = new ControllableSteerDriver(tempDir);
		const { session, sent } = makeSession(driver);

		const first = session.prompt("first");
		await vi.waitFor(() => expect(driver.sink).toBeDefined());
		// 第一段里发出一个永远没有结果的工具调用（模拟抢占式中断）。
		driver.sink?.onToolStart("call-1", "bash", { command: "sleep 99" });
		await session.prompt("steer me");
		driver.complete("after");
		await first;

		const messages = foldSnapshotFrames(sent)!.messages;
		const result = messages.find((m) => m.role === "toolResult" && m.toolCallId === "call-1");
		// 孤儿收口必须跨段：只看最后一段会漏掉第一段里那个没有结果的调用（#1113 的老形态）。
		expect(result?.isError).toBe(true);
	});

	it("does not push an empty assistant stretch when nobody said anything yet", async () => {
		const driver = new ControllableSteerDriver(tempDir);
		const silent = new ControllableSteerDriver(tempDir);
		// 这一段不先吐字：注入发生在首 token 之前。
		silent.sendPrompt = async function (this: typeof silent, _p, _a, sink) {
			this.sendCount += 1;
			this.sink = sink;
			await new Promise<void>((resolve) => {
				this.finish = resolve;
			});
		};
		const { session, sent } = makeSession(silent);

		const first = session.prompt("first");
		await vi.waitFor(() => expect(silent.sink).toBeDefined());
		await session.prompt("steer me");
		silent.complete("after");
		await first;

		const roles = foldSnapshotFrames(sent)!.messages.map((m) => m.role);
		expect(roles.filter((r) => r === "assistant")).toHaveLength(1);
		void driver;
	});

	it("keeps the injected message when the turn settles during the steer rpc", async () => {
		const driver = new ControllableSteerDriver(tempDir);
		const { session, sent } = makeSession(driver);

		const first = session.prompt("first");
		await vi.waitFor(() => expect(driver.sink).toBeDefined());
		// RPC 期间这一轮收口：内容必须落账，但不能凭空开一条永远等不到后续的流式消息。
		driver.beforeSteerReturns = () => driver.complete("settled");
		await session.prompt("steer me");
		await first;

		const state = foldSnapshotFrames(sent)!;
		expect(transcript(state)).toContain("user:steer me");
		expect(state.streamingMessage).toBeNull();
		expect(state.isStreaming).toBe(false);
	});

	it("enqueues a second rapid steer while the first steer rpc is still in flight", async () => {
		const driver = new ControllableSteerDriver(tempDir);
		let releaseFirstSteer!: () => void;
		const originalSteer = driver.steer.bind(driver);
		driver.steer = async (prompt) => {
			if (prompt === "first steer") {
				await new Promise<void>((resolve) => {
					releaseFirstSteer = resolve;
				});
			}
			return originalSteer(prompt);
		};
		const { session, sent } = makeSession(driver);

		const first = session.prompt("first");
		await vi.waitFor(() => expect(driver.sink).toBeDefined());

		const steerOne = session.prompt("first steer");
		await vi.waitFor(() => expect(releaseFirstSteer).toBeDefined());
		// 第一发注入还在飞时连发第二发：必须排队，不能并发重入第二发 steer RPC。
		await session.prompt("second steer");
		expect(driver.steerCalls).toEqual([]);
		expect(foldSnapshotFrames(sent)!.queue.steering).toEqual(["second steer"]);

		releaseFirstSteer();
		await steerOne;
		expect(driver.steerCalls).toEqual(["first steer"]);

		driver.complete("done");
		await first;
	});
});
