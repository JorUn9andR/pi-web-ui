import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryService, type MemoryCaller } from "../../server/memory/index.js";
import {
	MEMORY_ALIAS_MAX_CHARS,
	memoryAliasesPath,
	readMemoryAliases,
	setMemoryAlias,
} from "../../server/memory/aliases.js";

/**
 * 记忆显示别名：只改面板上「它叫什么」，**不参与定位**。
 *
 * 这里守四条：
 *   1. 写入后能读回、能从树上拿到、`.aliases.json` 不会被当成记忆文档；
 *   2. 空串 = 清除（回退原名），不是写一条空别名；
 *   3. 路径越界/隐藏文件被拒（别名键不许成为第二个写盘入口）；
 *   4. 认不出版本就拒写、原文件一字不动（versioned-doc 的红线）。
 */

const ADMIN: MemoryCaller = { kind: "server", id: "test" };
const BOT_ID = "d785cb08-57c2-44a2-b144-1da5774dec9c";

describe("memory display aliases", () => {
	let dataDir: string;
	let service: MemoryService | undefined;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "keel-memory-alias-"));
	});

	afterEach(() => {
		service?.close();
		service = undefined;
		rmSync(dataDir, { recursive: true, force: true });
	});

	it("给文件夹与文章分别起别名，出现在树上且不影响文档本身", async () => {
		service = new MemoryService({ dataDir, embedder: null });
		await service.write({ scope: `bot/${BOT_ID}`, path: "MEMORY.md", content: "# 常驻\n- 用中文回答" }, ADMIN);

		const before = await service.read({ scope: `bot/${BOT_ID}`, path: "MEMORY.md" }, ADMIN);
		expect(before.content).toContain("用中文回答");

		const map = await service.setAlias({ kind: "folder", path: `bot/${BOT_ID}`, alias: "Mac" }, ADMIN);
		expect(map[`bot/${BOT_ID}`]).toBe("Mac");
		const withDoc = await service.setAlias({ kind: "doc", path: `bot/${BOT_ID}/MEMORY.md`, alias: "常驻记忆" }, ADMIN);
		expect(withDoc[`bot/${BOT_ID}/MEMORY.md`]).toBe("常驻记忆");

		const tree = await service.treeAll(ADMIN);
		expect(tree.aliases[`bot/${BOT_ID}`]).toBe("Mac");
		const botFolder = tree.folders.find((f) => f.name === "bot");
		const botNode = botFolder?.folders.find((f) => f.name === BOT_ID);
		// 别名只改显示：节点上的路径与名字仍是 uuid / MEMORY
		expect(botNode?.path).toBe(`bot/${BOT_ID}`);
		expect(botNode?.docs.map((d) => d.name)).toEqual(["MEMORY"]);
		expect(botNode?.docs[0]?.path).toBe("MEMORY.md");

		// 文档内容一个字节都没被别名改过
		const after = await service.read({ scope: `bot/${BOT_ID}`, path: "MEMORY.md" }, ADMIN);
		expect(after.content).toBe(before.content);
	});

	it("别名文件不会被当成记忆文档出现在树里", async () => {
		service = new MemoryService({ dataDir, embedder: null });
		await service.write({ scope: "global", path: "MEMORY.md", content: "# G" }, ADMIN);
		await service.setAlias({ kind: "folder", path: "global", alias: "全局" }, ADMIN);

		const tree = await service.treeAll(ADMIN);
		const names: string[] = [];
		const walk = (folders: typeof tree.folders, docs: typeof tree.docs): void => {
			names.push(...folders.map((f) => f.name), ...docs.map((d) => d.name));
			for (const folder of folders) walk(folder.folders, folder.docs);
		};
		walk(tree.folders, tree.docs);
		expect(names.some((name) => name.includes(".aliases"))).toBe(false);
		expect(await service.listScopes(ADMIN)).toEqual(["global"]);
	});

	it("空串清除别名，回落到原名", async () => {
		service = new MemoryService({ dataDir, embedder: null });
		await service.setAlias({ kind: "folder", path: "global", alias: "全局" }, ADMIN);
		const cleared = await service.setAlias({ kind: "folder", path: "global", alias: "   " }, ADMIN);
		expect("global" in cleared).toBe(false);
		expect(readMemoryAliases(dataDir)).toEqual({});
	});

	it("别名被裁成单行短标签（换行/超长都不落盘）", async () => {
		service = new MemoryService({ dataDir, embedder: null });
		const map = await service.setAlias(
			{ kind: "folder", path: "global", alias: `A\nB\t${"x".repeat(MEMORY_ALIAS_MAX_CHARS * 2)}` },
			ADMIN,
		);
		const alias = map.global ?? "";
		expect(alias).not.toMatch(/[\n\t]/);
		expect(alias.length).toBeLessThanOrEqual(MEMORY_ALIAS_MAX_CHARS);
	});

	it("越界路径与隐藏文件被拒（别名键不许成为第二个写盘入口）", async () => {
		service = new MemoryService({ dataDir, embedder: null });
		// 路由按错误文案分 400/500：这些必须命中 `handleMemoryError` 的 400 分支，别退化成 500。
		const clientError = /Invalid|cannot be empty|escapes scope|must be relative/i;
		const escape = await service.setAlias({ kind: "folder", path: "../escape", alias: "x" }, ADMIN).catch((e) => e);
		expect(clientError.test(String(escape?.message))).toBe(true);
		await expect(service.setAlias({ kind: "folder", path: "../escape", alias: "x" }, ADMIN)).rejects.toThrow(
			/escapes scope|Invalid/,
		);
		await expect(service.setAlias({ kind: "doc", path: ".hidden/note.md", alias: "x" }, ADMIN)).rejects.toThrow(
			/Invalid/,
		);
		await expect(service.setAlias({ kind: "folder", path: "", alias: "x" }, ADMIN)).rejects.toThrow(/cannot be empty/);
	});

	it("调用方的 scope 权限同样管住别名", async () => {
		service = new MemoryService({ dataDir, embedder: null });
		const botCaller: MemoryCaller = { kind: "bot", id: BOT_ID, allowedScopes: [`bot/${BOT_ID}`] };
		await expect(service.setAlias({ kind: "folder", path: "global", alias: "全局" }, botCaller)).rejects.toThrow(
			/not authorized/,
		);
		await expect(service.setAlias({ kind: "folder", path: `bot/${BOT_ID}`, alias: "Mac" }, botCaller)).resolves.toEqual(
			{ [`bot/${BOT_ID}`]: "Mac" },
		);
		// 无权限的 scope 的别名也不在它的视图里
		await service.setAlias({ kind: "folder", path: "global", alias: "全局" }, ADMIN);
		expect(Object.keys(service.listAliases(botCaller))).toEqual([`bot/${BOT_ID}`]);
	});

	it("版本认不出就拒写，原文件一字不动", async () => {
		service = new MemoryService({ dataDir, embedder: null });
		await service.write({ scope: "global", path: "MEMORY.md", content: "# G" }, ADMIN);
		const file = memoryAliasesPath(dataDir);
		const foreign = JSON.stringify({ version: 99, aliases: { global: "未来版本" } }, null, 2);
		writeFileSync(file, foreign, "utf8");

		expect(readMemoryAliases(dataDir)).toEqual({});
		await expect(setMemoryAlias(dataDir, { kind: "folder", path: "global", alias: "全局" })).rejects.toThrow(
			/无法使用/,
		);
		expect(readFileSync(file, "utf8")).toBe(foreign);
	});
});
