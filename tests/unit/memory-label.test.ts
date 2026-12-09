/**
 * 记忆面板的显示标签规则：别名 > Bot 名（仅 `bot/<id>` 那一级）> 原名。
 *
 * 这条规则是"人一眼认出这是哪个 Bot 的记忆"的唯一判据，所以单独钉住：
 * 越靠前的来源越具体，任何一级缺失都只是回落，不会让面板变成一片空白或 uuid。
 */
import { describe, expect, it } from "vitest";
import { botIdOfMemoryPath, memoryNodeLabel, memoryPathLabels, splitMemoryScopePath } from "../../web/src/memory-label";

const BOT_ID = "d785cb08-57c2-44a2-b144-1da5774dec9c";

const sources = (aliases: Record<string, string> = {}, botNames: Record<string, string> = {}) => ({
	aliases,
	botNames,
});

describe("memory display labels", () => {
	it("bot/<id> 这一级默认显示 Bot 名，而不是 uuid", () => {
		const label = memoryNodeLabel(
			{ kind: "folder", path: `bot/${BOT_ID}`, name: BOT_ID },
			sources({}, { [BOT_ID]: "Mac" }),
		);
		expect(label).toBe("Mac");
	});

	it("手填别名压过 Bot 名（同一个 Bot 可以按用途另起叫法）", () => {
		const label = memoryNodeLabel(
			{ kind: "folder", path: `bot/${BOT_ID}`, name: BOT_ID },
			sources({ [`bot/${BOT_ID}`]: "发布机器人" }, { [BOT_ID]: "Mac" }),
		);
		expect(label).toBe("发布机器人");
	});

	it("Bot 名缺失时回落到 id；`bot` 命名空间与它下面的子目录仍用原名", () => {
		expect(memoryNodeLabel({ kind: "folder", path: `bot/${BOT_ID}`, name: BOT_ID }, sources())).toBe(BOT_ID);
		expect(memoryNodeLabel({ kind: "folder", path: "bot", name: "bot" }, sources({}, { [BOT_ID]: "Mac" }))).toBe("bot");
		expect(
			memoryNodeLabel({ kind: "folder", path: `bot/${BOT_ID}/facts`, name: "facts" }, sources({}, { [BOT_ID]: "Mac" })),
		).toBe("facts");
	});

	it("文章别名按路径精确命中，不影响同目录其它文章", () => {
		const aliases = { [`bot/${BOT_ID}/MEMORY.md`]: "常驻记忆" };
		expect(memoryNodeLabel({ kind: "doc", path: `bot/${BOT_ID}/MEMORY.md`, name: "MEMORY" }, sources(aliases))).toBe(
			"常驻记忆",
		);
		expect(memoryNodeLabel({ kind: "doc", path: `bot/${BOT_ID}/facts/env.md`, name: "env" }, sources(aliases))).toBe(
			"env",
		);
	});

	it("非 Bot scope 只认别名与原名（global 不会被 Bot 名污染）", () => {
		expect(memoryNodeLabel({ kind: "folder", path: "global", name: "global" }, sources({}, { [BOT_ID]: "Mac" }))).toBe(
			"global",
		);
		expect(memoryNodeLabel({ kind: "folder", path: "workspace/app-1a2b3c", name: "app-1a2b3c" }, sources())).toBe(
			"app-1a2b3c",
		);
	});

	it("面包屑逐级套用同一规则，叶子带 .md 去掉后缀", () => {
		const parts = memoryPathLabels(
			{ path: `bot/${BOT_ID}/facts/env.md`, kind: "doc" },
			sources({ [`bot/${BOT_ID}`]: "Mac" }, { [BOT_ID]: "不该用到的名字" }),
		);
		expect(parts.map((p) => p.label)).toEqual(["bot", "Mac", "facts", "env"]);
		expect(parts.map((p) => p.path)).toEqual([
			"bot",
			`bot/${BOT_ID}`,
			`bot/${BOT_ID}/facts`,
			`bot/${BOT_ID}/facts/env.md`,
		]);
	});

	it("botIdOfMemoryPath 只认 bot 命名空间下的两段以上", () => {
		expect(botIdOfMemoryPath(`bot/${BOT_ID}`)).toBe(BOT_ID);
		expect(botIdOfMemoryPath(`bot/${BOT_ID}/MEMORY.md`)).toBe(BOT_ID);
		expect(botIdOfMemoryPath("bot")).toBeNull();
		expect(botIdOfMemoryPath("global/MEMORY.md")).toBeNull();
		expect(botIdOfMemoryPath("")).toBeNull();
	});

	it("splitMemoryScopePath 与 Bot 命名空间同一条规则（新建文档输入框）", () => {
		expect(splitMemoryScopePath("note")).toEqual({ scope: "global", path: "note.md" });
		expect(splitMemoryScopePath("global/note.md")).toEqual({ scope: "global", path: "note.md" });
		expect(splitMemoryScopePath(`bot/${BOT_ID}`)).toEqual({ scope: "bot", path: `${BOT_ID}.md` });
		expect(splitMemoryScopePath(`bot/${BOT_ID}/note`)).toEqual({ scope: `bot/${BOT_ID}`, path: "note.md" });
		expect(splitMemoryScopePath(`bot/${BOT_ID}/facts/env.md`)).toEqual({
			scope: `bot/${BOT_ID}`,
			path: "facts/env.md",
		});
		expect(splitMemoryScopePath("workspace/app-1a2b3c/notes/today.md")).toEqual({
			scope: "workspace/app-1a2b3c",
			path: "notes/today.md",
		});
		expect(splitMemoryScopePath("   ")).toBeNull();
	});
});
