import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	MemoryService,
	disposeSharedMemoryService,
	getSharedMemoryService,
	l2Normalize,
	workspaceScopeForCwd,
	type EmbeddingProvider,
	type MemoryCaller,
} from "../../server/memory/index.js";
import { createMemoryToolDefinitions, makeMemoryTool } from "../../server/memory/tools.js";
import { createBotMemory } from "../../server/device-center/bot-memory.js";
import { makeBotMemoryTool } from "../../server/bot-memory-tool.js";

function createFakeEmbedder(): { provider: EmbeddingProvider; calls: string[][] } {
	const calls: string[][] = [];
	const embedText = (text: string): Float32Array => {
		const lower = text.toLowerCase();
		// 4 维语义空间：[饮食/coffee, 代码/typescript, 部署/pm2, 通用/other]
		const v = [
			lower.includes("coffee") || lower.includes("咖啡") || lower.includes("拿铁") ? 1 : 0.05,
			lower.includes("typescript") || lower.includes("vitest") || lower.includes("代码") ? 1 : 0.05,
			lower.includes("pm2") || lower.includes("deploy") || lower.includes("部署") ? 1 : 0.05,
			0.1,
		];
		return l2Normalize(v);
	};

	return {
		calls,
		provider: {
			id: "fake-test",
			model: "fake-v1",
			async embed(texts) {
				calls.push([...texts]);
				return texts.map(embedText);
			},
		},
	};
}

const ADMIN: MemoryCaller = { kind: "server", id: "test" };

describe("universal memory layer", () => {
	let dataDir: string;
	let service: MemoryService | undefined;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "keel-memory-"));
	});

	afterEach(() => {
		service?.close();
		service = undefined;
		rmSync(dataDir, { recursive: true, force: true });
	});

	it("writes, reads, patches sections, and incrementally re-embeds only changed chunks", async () => {
		const fake = createFakeEmbedder();
		service = new MemoryService({ dataDir, embedder: fake.provider });

		const w1 = await service.write(
			{
				scope: "bot/qq-helper",
				path: "profile.md",
				content:
					"---\ntitle: 用户档案\ntags: [pref, work]\n---\n\n## 饮品偏好\n\n每天早上喝冰美式 coffee。\n\n## 技术栈\n\n主力语言是 TypeScript 和 Node.js。\n",
			},
			ADMIN,
		);

		expect(w1.ok).toBe(true);
		expect(w1.vectorStatus).toBe("synced");
		expect(w1.chunksIndexed).toBe(2);
		expect(w1.chunksEmbedded).toBe(2);
		expect(w1.chunksReused).toBe(0);

		// 仅修改其中一个 section，另一个 section 应直接复用旧向量
		const w2 = await service.write(
			{
				scope: "bot/qq-helper",
				path: "profile.md",
				mode: "section",
				section: "饮品偏好",
				content: "最近改喝热拿铁（latte）。",
			},
			ADMIN,
		);

		expect(w2.chunksIndexed).toBe(2);
		expect(w2.chunksReused).toBe(1);
		expect(w2.chunksEmbedded).toBe(1);

		const doc = await service.read({ scope: "bot/qq-helper", path: "profile.md" }, ADMIN);
		expect(doc.frontmatter.title).toBe("用户档案");
		expect(doc.content).toContain("热拿铁");
		expect(doc.content).toContain("TypeScript");

		const tree = await service.tree("bot/qq-helper", ADMIN);
		expect(tree.docs).toHaveLength(1);
		expect(tree.docs[0].vectorSynced).toBe(true);
		expect(tree.docs[0].tags).toEqual(["pref", "work"]);
	});

	it("supports multi-scope hybrid vector search and FTS5 fallback", async () => {
		const fake = createFakeEmbedder();
		service = new MemoryService({ dataDir, embedder: fake.provider });

		await service.write(
			{
				scope: "global",
				path: "habits.md",
				content: "## 饮品\n\n下午喜欢喝冰拿铁咖啡。",
			},
			ADMIN,
		);
		await service.write(
			{
				scope: "workspace/keel",
				path: "deploy.md",
				content: "## 发布规范\n\n服务端统一使用 PM2 托管部署。",
			},
			ADMIN,
		);

		const res = await service.search(
			{
				scopes: ["global", "workspace/keel"],
				query: "怎么部署服务 pm2",
				topK: 2,
				mode: "hybrid",
			},
			ADMIN,
		);

		expect(res.modeUsed).toBe("hybrid");
		expect(res.hits.length).toBeGreaterThan(0);
		expect(res.hits[0].scope).toBe("workspace/keel");
		expect(res.hits[0].path).toBe("deploy.md");

		// 无 embedder 时自动降级为 FTS5，不报错
		service.setEmbedder(null);
		const ftsRes = await service.search({ scopes: ["global", "workspace/keel"], query: "拿铁", topK: 2 }, ADMIN);
		expect(ftsRes.modeUsed).toBe("fts");
		expect(ftsRes.hits[0].scope).toBe("global");
	});

	it("enforces scope boundaries, path traversal checks, and secret rejection", async () => {
		service = new MemoryService({ dataDir, embedder: null });

		await expect(service.write({ scope: "../etc", path: "a.md", content: "hi" }, ADMIN)).rejects.toThrow();

		await expect(service.write({ scope: "global", path: "../../escape.md", content: "hi" }, ADMIN)).rejects.toThrow();

		await expect(
			service.write({ scope: "global", path: "keys.md", content: "token: sk-1234567890abcdefghij12345" }, ADMIN),
		).rejects.toThrow(/secret/i);

		const restricted: MemoryCaller = {
			kind: "plugin",
			id: "qq",
			allowedScopes: ["plugin/qq", "global"],
		};
		await expect(service.write({ scope: "plugin/other", path: "a.md", content: "hi" }, restricted)).rejects.toThrow(
			/not authorized/i,
		);

		const ok = await service.write({ scope: "plugin/qq", path: "notes.md", content: "# hi\nhello" }, restricted);
		expect(ok.scope).toBe("plugin/qq");
	});

	it("auto-reindexes externally modified markdown files before search", async () => {
		const fake = createFakeEmbedder();
		service = new MemoryService({ dataDir, embedder: fake.provider });

		await service.write({ scope: "global", path: "ext.md", content: "## Init\n\ninitial text" }, ADMIN);

		// 模拟外部编辑器直接修改磁盘文件
		const diskPath = join(dataDir, "memory", "global", "ext.md");
		await writeFile(diskPath, "## Deploy\n\nexternal edit about PM2 deployment", "utf8");

		const res = await service.search({ scopes: ["global"], query: "PM2 deployment", topK: 2 }, ADMIN);
		expect(res.hits[0].snippet).toContain("PM2 deployment");
	});

	it("exposes AI Tool wrappers backed by the same MemoryService", async () => {
		const fake = createFakeEmbedder();
		service = new MemoryService({ dataDir, embedder: fake.provider });
		const tools = createMemoryToolDefinitions(service, {
			defaultScope: "bot/assistant",
			caller: { kind: "bot", id: "assistant", allowedScopes: ["bot/assistant", "global"] },
		});

		const byName = new Map(tools.map((t) => [t.name, t]));
		const writeTool = byName.get("memory_write")!;
		const searchTool = byName.get("memory_search")!;
		const readTool = byName.get("memory_read")!;
		const listTool = byName.get("memory_list")!;
		const deleteTool = byName.get("memory_delete")!;

		const wRes = await writeTool.execute(
			"c1",
			{
				path: "coding.md",
				content: "## Testing\n\nAlways run vitest and typecheck.",
			},
			undefined,
			undefined,
			{} as any,
		);
		expect((wRes.details as { ok: boolean }).ok).toBe(true);

		const lRes = await listTool.execute("c2", {}, undefined, undefined, {} as any);
		expect((lRes.details as { count: number }).count).toBe(1);

		const sRes = await searchTool.execute("c3", { query: "vitest" }, undefined, undefined, {} as any);
		expect(sRes.content[0]).toMatchObject({ type: "text" });
		expect((sRes.content[0] as { text: string }).text).toContain("coding.md");

		const rRes = await readTool.execute("c4", { path: "coding.md" }, undefined, undefined, {} as any);
		expect((rRes.content[0] as { text: string }).text).toContain("vitest");

		const dRes = await deleteTool.execute("c5", { path: "coding.md" }, undefined, undefined, {} as any);
		expect((dRes.details as { ok: boolean }).ok).toBe(true);
	});

	it("persists global embedding config in memory-config.json and hot-reloads embedder", async () => {
		service = new MemoryService({ dataDir });
		expect(service.getConfig().enabled).toBe(false);
		expect(service.stats().embedder).toBeNull();

		await expect(service.updateConfig({ enabled: true, baseUrl: "", model: "bge-m3" })).rejects.toThrow(
			/requires both/i,
		);

		const updated = await service.updateConfig({
			enabled: true,
			baseUrl: "http://127.0.0.1:11434/v1",
			model: "bge-m3",
			apiKey: "sk-test-secret-123456",
		});
		expect(updated.enabled).toBe(true);
		expect(updated.hasApiKey).toBe(true);
		expect(updated.apiKeyMasked).toBe("sk-t****3456");
		expect(service.stats().embedder).toEqual({ id: "openai-compatible", model: "bge-m3" });

		// 不传 apiKey 时保留旧 key；重新实例化 MemoryService 应自动从全局配置文件恢复
		const updated2 = await service.updateConfig({ model: "text-embedding-3-small" });
		expect(updated2.hasApiKey).toBe(true);
		service.close();

		service = new MemoryService({ dataDir });
		expect(service.getConfig().model).toBe("text-embedding-3-small");
		expect(service.stats().embedder).toEqual({ id: "openai-compatible", model: "text-embedding-3-small" });

		const cleared = await service.updateConfig({ clearApiKey: true, enabled: false });
		expect(cleared.hasApiKey).toBe(false);
		expect(service.stats().embedder).toBeNull();

		// 切到本地轻量模型配置：默认不触发下载，localRuntimeReady 反映本地运行时是否已按需安装
		const localCfg = await service.updateConfig({
			enabled: true,
			provider: "local",
			localModel: "Xenova/bge-small-zh-v1.5",
			hfMirror: true,
		});
		expect(localCfg.provider).toBe("local");
		expect(localCfg.localModel).toBe("Xenova/bge-small-zh-v1.5");
		expect(localCfg.hfMirror).toBe(true);
		expect(localCfg.localRuntimeReady).toBe(false);
		expect(service.stats().embedder).toEqual({ id: "local-transformers", model: "Xenova/bge-small-zh-v1.5" });
	});

	it("creates empty folders/scopes and returns them in treeAll", async () => {
		service = new MemoryService({ dataDir, embedder: null });

		await service.createFolder("bot/qq-helper/topics", ADMIN);
		await expect(service.createFolder("../escape", ADMIN)).rejects.toThrow();

		const tree = await service.treeAll(ADMIN);
		const botFolder = tree.folders.find((f) => f.name === "bot");
		expect(botFolder).toBeDefined();
		const qqFolder = botFolder?.folders.find((f) => f.name === "qq-helper");
		expect(qqFolder).toBeDefined();
		expect(qqFolder?.folders.some((f) => f.name === "topics")).toBe(true);

		await service.write({ scope: "bot/qq-helper", path: "topics/foo.md", content: "## Foo\nbar" }, ADMIN);
		await service.deleteFolder("bot/qq-helper/topics", ADMIN);
		const afterSubDelete = await service.search({ scopes: ["bot/qq-helper"], query: "Foo" }, ADMIN);
		expect(afterSubDelete.hits).toHaveLength(0);

		await service.deleteFolder("bot/qq-helper", ADMIN);
		const treeAfter = await service.treeAll(ADMIN);
		expect(treeAfter.folders.find((f) => f.name === "bot")?.folders.some((f) => f.name === "qq-helper")).toBe(false);
	});

	it("returns a single shared MemoryService instance per dataDir", () => {
		const a = getSharedMemoryService(dataDir);
		const b = getSharedMemoryService(dataDir);
		expect(a).toBe(b);
		disposeSharedMemoryService(dataDir);
		const c = getSharedMemoryService(dataDir);
		expect(c).not.toBe(a);
		disposeSharedMemoryService(dataDir);
	});

	it("supports unified single memory tool across workspace+global scopes and enforces readOnly for subagents", async () => {
		const fake = createFakeEmbedder();
		service = new MemoryService({ dataDir, embedder: fake.provider });
		const wsScope = workspaceScopeForCwd("/tmp/My Cool Repo");
		expect(wsScope).toMatch(/^workspace\/my-cool-repo-[0-9a-f]{6}$/);

		const tool = makeMemoryTool(service, {
			defaultScope: wsScope,
			defaultScopes: [wsScope, "global"],
			caller: { kind: "agent", id: "conv-1", allowedScopes: ["global", wsScope] },
		});
		expect(tool.name).toBe("memory");

		const wGlobal = await tool.execute(
			"u1",
			{ op: "write", scope: "global", path: "prefs.md", content: "## Drink\n\nI love oat latte coffee." },
			undefined,
			undefined,
			{} as any,
		);
		expect((wGlobal.details as { ok: boolean }).ok).toBe(true);

		const wWs = await tool.execute(
			"u2",
			{ op: "write", path: "arch.md", content: "## Stack\n\nTypeScript strict mode." },
			undefined,
			undefined,
			{} as any,
		);
		expect((wWs.details as { ok: boolean }).ok).toBe(true);

		// 默认联合检索同时命中 workspace 与 global
		const s1 = await tool.execute("u3", { op: "search", query: "latte coffee" }, undefined, undefined, {} as any);
		expect((s1.content[0] as { text: string }).text).toContain("global/prefs.md");

		const s2 = await tool.execute("u4", { op: "search", query: "TypeScript" }, undefined, undefined, {} as any);
		expect((s2.content[0] as { text: string }).text).toContain(`${wsScope}/arch.md`);

		// 子代理只读模式允许 search/read/list，但拒绝 write/delete
		const subTool = makeMemoryTool(service, {
			defaultScope: wsScope,
			defaultScopes: [wsScope, "global"],
			readOnly: true,
			caller: { kind: "agent", id: "sub-1", allowedScopes: ["global", wsScope] },
		});
		const subRead = await subTool.execute("s1", { op: "read", path: "arch.md" }, undefined, undefined, {} as any);
		expect((subRead.details as { ok: boolean }).ok).toBe(true);
		const subWrite = await subTool.execute(
			"s2",
			{ op: "write", path: "hack.md", content: "nope" },
			undefined,
			undefined,
			{} as any,
		);
		expect((subWrite.details as { ok: boolean }).ok).toBe(false);
		expect((subWrite.content[0] as { text: string }).text).toContain("read-only");
	});

	it("unifies Bot memory projections into MemoryService bot/<botId> and enables cross-global search/write", async () => {
		const shared = getSharedMemoryService(dataDir);
		try {
			await shared.write(
				{ scope: "global", path: "team.md", content: "## Deploy\n\nUse PM2 for all backend services." },
				ADMIN,
			);

			const botRoot = join(dataDir, "bot-agents", "ops-bot", "memory");
			const botMem = createBotMemory({ root: botRoot });
			await botMem.write({
				scope: "env",
				text: "Production server IP is 192.168.1.101",
				source: { type: "user", id: "u1", at: Date.now() },
			});

			// 写入 Bot 记忆后应自动同步投影到全局 MemoryService 的 bot/ops-bot scope
			const botDocs = await shared.list("bot/ops-bot", ADMIN);
			expect(botDocs.some((d) => d.path === "facts/env.md")).toBe(true);

			// Bot 的 memory 工具应能联合检索 global 记忆，并支持直接操作 scope="global"
			const botTool = makeBotMemoryTool({ root: botRoot, botId: "ops-bot" });
			const searchRes = await botTool.execute(
				"b1",
				{ op: "search", query: "PM2 backend" },
				undefined,
				undefined,
				{} as any,
			);
			const details = searchRes.details as { universalHits?: Array<{ scope: string; path: string }> };
			expect(details.universalHits?.some((h) => h.scope === "global" && h.path === "team.md")).toBe(true);

			const readGlobal = await botTool.execute(
				"b2",
				{ op: "read", scope: "global", path: "team.md" },
				undefined,
				undefined,
				{} as any,
			);
			expect((readGlobal.details as { content?: string }).content).toContain("PM2");
		} finally {
			disposeSharedMemoryService(dataDir);
		}
	});

	it("keeps autoInject disabled by default and injects bounded global + workspace MEMORY.md when enabled", async () => {
		service = new MemoryService({ dataDir, embedder: null });
		const cwd = "/tmp/auto-inject-demo";
		const wsScope = workspaceScopeForCwd(cwd);

		await service.write(
			{ scope: "global", path: "MEMORY.md", content: "- User prefers concise Chinese replies." },
			ADMIN,
		);
		await service.write({ scope: wsScope, path: "MEMORY.md", content: "- Run vitest before every commit." }, ADMIN);

		// 默认关闭：返回空串
		expect(service.getConfig().autoInject).toBe(false);
		expect(service.buildAutoInjectBlockSync(cwd)).toBe("");

		// 开启 autoInject（无需配置 Embedding 即可独立开启）
		const updated = await service.updateConfig({ autoInject: true });
		expect(updated.autoInject).toBe(true);

		const block = service.buildAutoInjectBlockSync(cwd);
		expect(block).toContain("global/MEMORY.md");
		expect(block).toContain("concise Chinese replies");
		expect(block).toContain(`${wsScope}/MEMORY.md`);
		expect(block).toContain("Run vitest before every commit");
		expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(2048);

		// 超出预算时严格截断
		const small = service.buildAutoInjectBlockSync(cwd, 160);
		expect(Buffer.byteLength(small, "utf8")).toBeLessThanOrEqual(160);
		expect(small).toContain("(truncated)");
	});

	it("accepts common write text aliases (content/text/value/fact/note) without bloating tool schema", async () => {
		service = new MemoryService({ dataDir, embedder: null });
		const universalTool = makeMemoryTool(service, {
			defaultScope: "global",
			caller: { kind: "agent", id: "conv-alias", allowedScopes: ["global"] },
		});
		const botTool = makeBotMemoryTool({
			root: join(dataDir, "bot-agents", "bot-alias", "memory"),
			botId: "bot-alias",
			universal: { service, botScope: "bot/bot-alias", allowedScopes: ["bot/bot-alias", "global"] },
		});

		// schema 不把所有别名键塞进提示词
		const universalProps = Object.keys(
			(universalTool.parameters as { properties: Record<string, unknown> }).properties,
		);
		expect(universalProps).not.toContain("value");
		expect(universalProps).not.toContain("fact");
		const botProps = Object.keys((botTool.parameters as { properties: Record<string, unknown> }).properties);
		expect(botProps).not.toContain("value");
		expect(botProps).not.toContain("fact");

		const uRes = await universalTool.execute(
			"call-u-text",
			{ op: "write", scope: "global", path: "notes.md", text: "via text key" } as never,
			undefined,
			undefined,
			undefined as never,
		);
		expect((uRes.details as { ok: boolean }).ok).toBe(true);

		const bContentRes = await botTool.execute(
			"call-b-content",
			{ op: "write", scope: "env", content: "Node >= 22.19" } as never,
			undefined,
			undefined,
			undefined as never,
		);
		expect((bContentRes.details as { entry: { summary: string } }).entry.summary).toContain("Node >= 22.19");

		const bFactRes = await botTool.execute(
			"call-b-fact",
			{ op: "write", scope: "env", fact: "Port 8000 is portal" } as never,
			undefined,
			undefined,
			undefined as never,
		);
		expect((bFactRes.details as { entry: { summary: string } }).entry.summary).toContain("Port 8000 is portal");

		const bUniversalRes = await botTool.execute(
			"call-b-uni-note",
			{ op: "write", scope: "global", path: "alias.md", note: "via note key" } as never,
			undefined,
			undefined,
			undefined as never,
		);
		expect((bUniversalRes.details as { op: string; path: string }).path).toBe("alias.md");
	});
});
