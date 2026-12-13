import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UniversalSessionStore, UniversalSession, MockAgentDriver } from "../../server/universal/index.js";
import type { ServerMessage } from "../../server/protocol.js";

/**
 * 通用引擎（claude / codex / …）的桌面部：插件命令写下的 statuses / widgets 必须**按会话归属**，
 * 且寿命只跟那条对话走（issue #1130 的同一条契约，core 引擎由 `SessionRegistry.onClosed` 驱动）。
 *
 * 这里守三件事：
 * - 命令跑在哪条对话上，条目就属于哪条对话（切会话时面板清空、切回来又在）；
 * - 换活动会话 / 推会话列表会重投影（`emitConversations → webUi.refresh()`）；
 * - 对话被关掉时才真的回收（`dismissConversation → releaseConversation`，含 id 已消失）。
 */
describe("通用引擎：插件命令的桌面部按会话归属、寿命跟对话走", () => {
	let tempDir: string;
	let store: UniversalSessionStore;
	let session: UniversalSession;
	let outbox: ServerMessage[];

	const lastStatuses = () => {
		for (let i = outbox.length - 1; i >= 0; i--) {
			const msg = outbox[i];
			if (msg.type === "statuses") return msg.statuses;
		}
		return undefined;
	};

	beforeEach(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-universal-ui-scope-"));
		store = new UniversalSessionStore(tempDir);
		outbox = [];
		const driverFactory = (cwd: string) => new MockAgentDriver(cwd);
		session = new UniversalSession({
			clientId: "test-ui-scope-client",
			cwd: tempDir,
			dataDir: tempDir,
			agentDir: tempDir,
			send: (msg) => outbox.push(msg),
			store,
			driver: driverFactory(tempDir),
			driverFactory,
			lang: "zh",
			pluginCommandsProvider: () => [
				{
					name: "test-ui-scope",
					description: "写一条状态与一块面板",
					run: async (_args, ctx) => {
						const ui = (ctx as any).uiContext;
						ui.setStatus("quota", "5h 19%");
						ui.setWidget("panel", ["line-1"]);
						return "";
					},
				},
			],
		});
		await session.newChat();
		outbox.length = 0;
	});

	afterEach(() => {
		session.dispose();
		if (existsSync(tempDir)) {
			try {
				rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
			} catch {}
		}
	});

	async function runScopeCommand(): Promise<void> {
		await (session as unknown as { slash: { exec: (name: string, args: string) => Promise<boolean> } }).slash.exec(
			"test-ui-scope",
			"",
		);
	}

	it("命令写下的条目属于跑它的那条对话：切走清空、切回又在", async () => {
		const first = session.activeConversationId();
		await runScopeCommand();
		expect(lastStatuses()).toEqual([{ key: "quota", text: "5h 19%" }]);
		expect(session.webUi.snapshot()).toEqual([{ key: "panel", lines: ["line-1"] }]);

		await session.newChat();
		const second = session.activeConversationId();
		expect(second).not.toBe(first);
		// 切到新对话：面板必须清空（否则挂着上一个会话的清单 = #952）
		expect(lastStatuses()).toEqual([]);
		expect(session.webUi.snapshot()).toEqual([]);

		await session.switchConversation(first);
		expect(lastStatuses()).toEqual([{ key: "quota", text: "5h 19%" }]);
		expect(session.webUi.snapshot()).toEqual([{ key: "panel", lines: ["line-1"] }]);
	});

	it("对话关掉才回收条目（dismiss → release），别的对话不受牵连", async () => {
		const first = session.activeConversationId();
		await runScopeCommand();
		await session.newChat();
		const second = session.activeConversationId();
		await runScopeCommand(); // 新对话也写一条

		await session.dismissConversation(first, false, true);
		// 当前这一屏是 second，条目还在；first 的那份已经收掉
		expect(lastStatuses()).toEqual([{ key: "quota", text: "5h 19%" }]);
		expect(session.webUi.snapshot()).toEqual([{ key: "panel", lines: ["line-1"] }]);

		// first 已不在内存：再关一次是空转，不能把 second 的条目带走
		await session.dismissConversation(first, false, true);
		expect(session.webUi.statusSnapshot()).toEqual([{ key: "quota", text: "5h 19%" }]);

		await session.dismissConversation(second, false, true);
		expect(session.webUi.statusSnapshot()).toEqual([]);
		expect(session.webUi.snapshot()).toEqual([]);
	});

	it("attachSink（重连）把当前这一屏的条目补一遍基线", async () => {
		await runScopeCommand();
		outbox.length = 0;
		const frames: ServerMessage[] = [];
		session.attachSink((msg) => frames.push(msg));
		expect(frames.find((m) => m.type === "statuses")).toEqual({
			type: "statuses",
			statuses: [{ key: "quota", text: "5h 19%" }],
		});
		expect(frames.find((m) => m.type === "widgets")).toEqual({
			type: "widgets",
			widgets: [{ key: "panel", lines: ["line-1"] }],
		});
	});
});
