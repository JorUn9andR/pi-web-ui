/**
 * 审批「编辑后执行」的诚实性：只有真能收回改后参数的引擎才给编辑入口。
 *
 * ACP 的 `session/request_permission` 只能回 optionId，没有 `updatedInput`；宿主曾经对
 * 所有引擎审批都开放编辑器——用户改完命令点「编辑后执行」，引擎按原参数跑。这里钉两件事：
 * 驱动声明的能力要如实进帧，也要如实进快照（刷新/重连后对话框不能把按钮变回来）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UniversalSessionStore, UniversalSession } from "../../server/universal/index.js";
import "../../server/markers/index.js";
import type { ServerMessage } from "../../server/protocol.js";

interface ApprovalSink {
	onApprovalRequest: (requestId: string, toolName: string, params: Record<string, unknown>) => void;
}

function makeDriver(supportsApprovalEdit?: boolean) {
	let captured: ApprovalSink | null = null;
	const driver = {
		id: "mock-engine",
		name: "Mock Engine",
		capabilities: { mcpTransport: "none" as const },
		...(supportsApprovalEdit === undefined ? {} : { supportsApprovalEdit }),
		createSession: async () => "sess-1",
		resumeSession: async () => {},
		getActiveSessionId: () => "sess-1",
		sendPrompt: async (_prompt: string, _attachments: unknown, sink: ApprovalSink) => {
			captured = sink;
		},
		abort: async () => {},
		dispose: () => {},
		respondApproval: vi.fn(async () => true),
	};
	return {
		driver,
		sink: () => {
			if (!captured) throw new Error("sink 还没被驱动捕获");
			return captured;
		},
	};
}

describe("审批的 argsEditable", () => {
	let dataDir: string;
	let cwd: string;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "pi-approval-edit-"));
		cwd = mkdtempSync(join(tmpdir(), "pi-approval-edit-cwd-"));
	});

	afterEach(() => {
		for (const dir of [dataDir, cwd]) {
			try {
				if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
			} catch {
				// Windows 上残留句柄会让清理抛 EPERM：临时目录留给 OS，用例结论不受影响
			}
		}
	});

	function build(clientId: string, supportsApprovalEdit?: boolean) {
		const { driver, sink } = makeDriver(supportsApprovalEdit);
		const sent: ServerMessage[] = [];
		const session = new UniversalSession({
			clientId,
			cwd,
			dataDir,
			store: new UniversalSessionStore(dataDir),
			driver: driver as never,
			send: (msg: ServerMessage) => sent.push(msg),
		});
		return { driver, sink, sent, session };
	}

	const pendingOf = (sent: ServerMessage[]) =>
		sent.filter(
			(m): m is Extract<ServerMessage, { type: "tool_approval_pending" }> => m.type === "tool_approval_pending",
		);
	const lastSnapshot = (sent: ServerMessage[]) =>
		sent.filter((m): m is Extract<ServerMessage, { type: "snapshot" }> => m.type === "snapshot").at(-1)?.state;

	it("能收回参数的引擎（pi 内核 / Claude Code）：帧与快照都给编辑入口", async () => {
		const { sink, sent, session } = build("client-edit", true);
		await session.prompt("跑个命令");
		sink().onApprovalRequest("req-1", "Bash", { command: "ls" });

		expect(pendingOf(sent)[0]).toMatchObject({ argsEditable: true });
		session.respondWithSnapshot((msg) => sent.push(msg), { force: true });
		expect(lastSnapshot(sent)?.pendingApprovals?.[0]).toMatchObject({ argsEditable: true });
		session.dispose();
	});

	it("只能回 optionId 的引擎（ACP）：帧显式 false，快照不带", async () => {
		const { sink, sent, session } = build("client-noedit");
		await session.prompt("跑个命令");
		sink().onApprovalRequest("req-2", "Bash", { command: "ls" });

		expect(pendingOf(sent)[0]).toMatchObject({ argsEditable: false });
		session.respondWithSnapshot((msg) => sent.push(msg), { force: true });
		expect(lastSnapshot(sent)?.pendingApprovals?.[0]?.argsEditable).not.toBe(true);
		session.dispose();
	});
});
