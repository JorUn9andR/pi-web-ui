import { describe, expect, it, vi } from "vitest";
import activate, { QqBotBridge, seedQrOwnerWhitelist } from "../../plugins/qq/index.mjs";

/**
 * 两个根因的回归守卫：
 *  1. 扫码绑定成功后「一句话都进不来」——空白名单 = 拒绝所有发送者（安全默认），
 *     但扫码本身就是「绑定我自己」，必须把扫码者写进白名单，并且被拦的人要能看见、能一键放行。
 *  2. 「对话 id 重启就变」——`conversationId` 只是本进程运行时的句柄，稳定身份是会话文件
 *     `sessionId`；必须落盘并在下一轮回传给宿主（宿主据此续开同一段对话）。
 */

function memoryStorage() {
	const map = new Map<string, unknown>();
	return {
		map,
		storage: {
			get: async (key: string) => map.get(key),
			set: async (key: string, value: unknown) => {
				map.set(key, value);
			},
		},
	};
}

/** 宿主回的会话身份：sessionId 是磁盘上的会话文件，重启也在。 */
const receipt = (acct: string, sessionId: string) => ({
	conversationId: `c-${acct}`,
	clientId: `plugin:qq:${acct}`,
	sessionId,
	runId: `run-${acct}`,
});

describe("QQ 扫码绑定 → 白名单", () => {
	it("把扫码者的 openid 写进白名单，且不重复叠加", () => {
		const first = seedQrOwnerWhitelist({ appId: "1" }, "owner-openid");
		expect(first.allowedUsers).toEqual(["owner-openid"]);
		const again = seedQrOwnerWhitelist(first, "owner-openid");
		expect(again.allowedUsers).toEqual(["owner-openid"]);
		const withOthers = seedQrOwnerWhitelist({ allowedUsers: ["a"] }, "b");
		expect(withOthers.allowedUsers).toEqual(["a", "b"]);
	});

	it("SDK 没给 openid 时不动配置（不编造白名单）", () => {
		expect(seedQrOwnerWhitelist({ appId: "1" }, "")).toEqual({ appId: "1" });
		expect(seedQrOwnerWhitelist({ appId: "1" }, undefined)).toEqual({ appId: "1" });
	});
});

describe("QQ 被拦发送者可见 / 可放行", () => {
	const bridge = () =>
		new QqBotBridge({
			host: { chat: vi.fn(), broadcast: vi.fn() },
			getConfig: () => ({ appId: "1905849155" }),
		});

	it("空白名单时记下发送者并广播状态（不是静默吞消息）", () => {
		const b = bridge();
		b.noteBlockedSender("user-openid-1");
		b.noteBlockedSender("user-openid-1");
		b.noteBlockedSender("user-openid-2");
		expect(b.getStatus().blockedSenders.map((item: { id: string }) => item.id)).toEqual([
			"user-openid-2",
			"user-openid-1",
		]);
		expect((b.host as any).broadcast).toHaveBeenCalledWith({
			type: "bot_status",
			status: expect.objectContaining({ blockedSenders: expect.any(Array) }),
		});
	});

	it("放行后从被拦列表移除", () => {
		const b = bridge();
		b.noteBlockedSender("u1");
		b.clearBlockedSender("u1");
		expect(b.getStatus().blockedSenders).toEqual([]);
	});

	it("工作台 allow_sender：只动白名单、落盘，且不需要重启连接", async () => {
		let clientHandler: ((msg: any, reply: (payload: any) => void) => Promise<void>) | null = null;
		const { map, storage } = memoryStorage();
		const host = {
			storage,
			secrets: { getAll: async () => ({}) },
			onClientMessage: (fn: any) => {
				clientHandler = fn;
			},
			registerTool: vi.fn(),
		};
		await activate(host as any);
		expect(clientHandler).not.toBeNull();

		let replyData: any = null;
		await clientHandler!({ type: "allow_sender", authorId: "new-openid" }, (res: any) => {
			replyData = res;
		});
		expect(replyData).toMatchObject({ type: "allow_sender_done", success: true, authorId: "new-openid" });
		expect(replyData.allowedUsers).toContain("new-openid");
		expect((map.get("config") as any).allowedUsers).toContain("new-openid");
	});
});

describe("QQ 聊天对象账本（重启不改对话身份）", () => {
	it("同一聊天对象第二轮带上落盘的 sessionId 续开同一段对话", async () => {
		const { storage } = memoryStorage();
		const chat = vi.fn(async (req: any) => receipt(req.accountId, `session-${req.accountId}.jsonl`));
		const make = () =>
			new QqBotBridge({
				host: { chat, storage, broadcast: vi.fn() },
				getConfig: () => ({ appId: "1905849155", allowAllSenders: true }),
			});

		const first = make();
		await first.loadPeers();
		await first.driveAuthor("peer-1", "hello", { userOpenid: "peer-1" });
		await first.savePeers();

		// 重启：新实例从磁盘回填同一份账本
		const second = make();
		await second.loadPeers();
		await second.driveAuthor("peer-1", "again", { userOpenid: "peer-1" });

		const secondReq = chat.mock.calls.at(-1)![0] as any;
		expect(secondReq.sessionId).toBe(`session-${secondReq.accountId}.jsonl`);
		// 账号/沙箱变了就不许续旧会话（换了机器人不能往旧 transcript 里写）。
		// 账本按「会话单元」存（单聊按人 / 群按群 / 频道按子频道），键由 conversationScope 单源给。
		const scopeKey = second.conversationScope({ userOpenid: "peer-1" }).key;
		expect(second.convSessionFor(scopeKey, { appId: "other" })).toBe("");
		expect(second.convSessionFor(scopeKey, { appId: "1905849155" })).toBe(secondReq.sessionId);
	});

	it("/new（resetAuthorSession）丢掉旧会话文件：重启后也不接回去", async () => {
		const { storage } = memoryStorage();
		const chat = vi.fn(async (req: any) => receipt(req.accountId, `session-${req.accountId}.jsonl`));
		const make = () =>
			new QqBotBridge({
				host: { chat, storage, broadcast: vi.fn() },
				getConfig: () => ({ appId: "1905849155", allowAllSenders: true }),
			});
		const cfg = { appId: "1905849155" };
		const target = { userOpenid: "peer-1" };

		const first = make();
		await first.loadPeers();
		await first.driveAuthor("peer-1", "hello", target);
		await first.savePeers();
		const resumed = `session-${chat.mock.calls.at(-1)![0].accountId}.jsonl`;
		expect(first.convSessionFor(first.conversationScope(target).key, cfg)).toBe(resumed);

		// 重启后账本回填，会话文件仍认（群里发 /new 的是新实例，手上没有在途任务）
		const second = make();
		await second.loadPeers();
		const scopeKey = second.conversationScope(target).key;
		expect(second.convSessionFor(scopeKey, cfg)).toBe(resumed);
		expect(await second.resetAuthorSession("peer-1", target, cfg)).toBe(true);
		await second.savePeers();
		expect(second.convSessionFor(scopeKey, cfg)).toBe("");

		// 再重启也不接回旧会话（已落盘的\u201c忘掉\u201d不能被子下次读回来）
		const third = make();
		await third.loadPeers();
		expect(third.convSessionFor(third.conversationScope(target).key, cfg)).toBe("");
	});

	it("最近对话也落盘（重启后工作台不是一片空白）", async () => {
		const { storage } = memoryStorage();
		const chat = vi.fn(async (req: any) => receipt(req.accountId, `session-${req.accountId}.jsonl`));
		const bridge = new QqBotBridge({
			host: { chat, storage, broadcast: vi.fn() },
			getConfig: () => ({ appId: "1905849155", allowAllSenders: true }),
		});
		await bridge.driveAuthor("peer-1", "hello", { userOpenid: "peer-1" });
		await bridge.savePeers();

		const restored = new QqBotBridge({
			host: { chat, storage, broadcast: vi.fn() },
			getConfig: () => ({ appId: "1905849155", allowAllSenders: true }),
		});
		await restored.loadPeers();
		const chats = restored.getRecentChats();
		expect(chats).toHaveLength(1);
		expect(chats[0].authorId).toBe("peer-1");
		expect(chats[0].sessionId).toBe(`session-${chat.mock.calls.at(-1)![0].accountId}.jsonl`);
	});
});
