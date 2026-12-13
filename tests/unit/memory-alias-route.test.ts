/**
 * 记忆别名/目录树的 HTTP 契约（面板真正消费的那两个端点）。
 *
 * 单元层已经钉住存储与规则，这里只钉"接线"：树的回包里带 `aliases`、
 * 别名写入返回写后的整张表、越界路径必须 400（而不是 500 或静默成功）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryService, registerMemoryRoutes, type MemoryCaller } from "../../server/memory/index.js";

const ADMIN: MemoryCaller = { kind: "server", id: "test" };
const BOT_ID = "d785cb08-57c2-44a2-b144-1da5774dec9c";

describe("memory alias routes", () => {
	let dataDir: string;
	let service: MemoryService;
	let server: Server;
	let base: string;

	beforeEach(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "keel-memory-alias-route-"));
		service = new MemoryService({ dataDir, embedder: null });
		await service.write({ scope: `bot/${BOT_ID}`, path: "MEMORY.md", content: "# 常驻" }, ADMIN);

		const app = express();
		app.use(express.json());
		registerMemoryRoutes(app, service);
		server = await new Promise<Server>((resolve) => {
			const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
		});
		const address = server.address();
		base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		service.close();
		rmSync(dataDir, { recursive: true, force: true });
	});

	it("树回包带 aliases；写入别名后树里就有它", async () => {
		const before = (await (await fetch(`${base}/api/memory/tree?scope=*`)).json()) as {
			ok: boolean;
			aliases: Record<string, string>;
		};
		expect(before.ok).toBe(true);
		expect(before.aliases).toEqual({});

		const put = await fetch(`${base}/api/memory/alias`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ kind: "folder", path: `bot/${BOT_ID}`, alias: "Mac" }),
		});
		expect(put.status).toBe(200);
		expect(((await put.json()) as { aliases: Record<string, string> }).aliases).toEqual({ [`bot/${BOT_ID}`]: "Mac" });

		const after = (await (await fetch(`${base}/api/memory/tree?scope=*`)).json()) as {
			aliases: Record<string, string>;
		};
		expect(after.aliases[`bot/${BOT_ID}`]).toBe("Mac");
	});

	it("空别名 = 清除（回退原名），不会留下空串条目", async () => {
		await fetch(`${base}/api/memory/alias`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ kind: "doc", path: `bot/${BOT_ID}/MEMORY.md`, alias: "常驻记忆" }),
		});
		const cleared = await fetch(`${base}/api/memory/alias`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ kind: "doc", path: `bot/${BOT_ID}/MEMORY.md`, alias: "" }),
		});
		expect(cleared.status).toBe(200);
		expect(((await cleared.json()) as { aliases: Record<string, string> }).aliases).toEqual({});
	});

	it("越界路径 400，不落盘", async () => {
		const res = await fetch(`${base}/api/memory/alias`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ kind: "folder", path: "../../etc", alias: "x" }),
		});
		expect(res.status).toBe(400);
		const tree = (await (await fetch(`${base}/api/memory/tree?scope=*`)).json()) as { aliases: Record<string, string> };
		expect(tree.aliases).toEqual({});
	});
});
