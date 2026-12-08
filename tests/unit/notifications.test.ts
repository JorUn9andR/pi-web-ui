import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	NotificationService,
	disposeSharedNotificationService,
	getSharedNotificationService,
} from "../../server/notifications.js";

describe("global notification center", () => {
	let dataDir: string;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "keel-notif-"));
	});

	afterEach(() => {
		disposeSharedNotificationService(dataDir);
		rmSync(dataDir, { recursive: true, force: true });
	});

	it("persists notifications across restarts, tracks unread counts, and notifies subscribers", async () => {
		const svc = new NotificationService(dataDir);
		const snapshots: number[] = [];
		const off = svc.subscribe((snap) => snapshots.push(snap.unreadCount));

		const n1 = svc.push({
			title: "Daily Bilibili digest",
			body: "Learned 3 architecture patterns",
			level: "success",
			sourceKind: "bot",
			sourceId: "study-bot",
			sourceName: "Study Bot",
			target: { kind: "conversation", taskId: "t1", conversationId: "c1", sessionFile: "/tmp/s1.jsonl" },
		});
		const n2 = svc.push({
			title: "New QQ message",
			level: "info",
			sourceKind: "plugin",
			sourceId: "qq",
			sourceName: "QQ",
			target: { kind: "bot", botId: "qq-bot" },
		});
		await svc.flush();

		expect(svc.snapshot().unreadCount).toBe(2);
		expect(svc.snapshot().items[0].id).toBe(n2.id);
		expect(snapshots).toEqual([1, 2]);

		// 重启恢复：从 notifications.json 完整还原
		const reloaded = new NotificationService(dataDir);
		expect(reloaded.snapshot().items).toHaveLength(2);
		expect(reloaded.snapshot().unreadCount).toBe(2);
		expect(reloaded.snapshot().items[1].target).toEqual({
			kind: "conversation",
			taskId: "t1",
			conversationId: "c1",
			sessionFile: "/tmp/s1.jsonl",
		});

		// 单条已读 + 全部已读 + 删除 + 清空
		expect(reloaded.markRead(n1.id)).toBe(true);
		expect(reloaded.snapshot().unreadCount).toBe(1);
		expect(reloaded.markAllRead()).toBe(1);
		expect(reloaded.snapshot().unreadCount).toBe(0);
		expect(reloaded.remove(n1.id)).toBe(true);
		expect(reloaded.snapshot().items).toHaveLength(1);
		expect(reloaded.clear()).toBe(1);
		expect(reloaded.snapshot().items).toHaveLength(0);
		await reloaded.flush();
		off();
	});

	it("sanitizes unsafe URL targets and returns a shared singleton per dataDir", async () => {
		const a = getSharedNotificationService(dataDir);
		const b = getSharedNotificationService(dataDir);
		expect(a).toBe(b);

		const badUrl = a.push({
			title: "Bad link",
			target: { kind: "url", url: "javascript:alert(1)" },
		});
		expect(badUrl.target).toBeUndefined();

		const goodUrl = a.push({
			title: "Docs",
			target: { kind: "url", url: "https://example.com/report" },
		});
		expect(goodUrl.target).toEqual({ kind: "url", url: "https://example.com/report" });
		await a.flush();
	});
});
