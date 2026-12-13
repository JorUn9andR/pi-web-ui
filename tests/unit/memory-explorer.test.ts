// @vitest-environment jsdom
/**
 * 记忆面板（人侧）的三件事：
 *   1. 定位：`initialPath` = 某个 Bot 的记忆时，展开到它并打开它的文档，而不是随便打开全库第一篇；
 *   2. 认人：`bot/<uuid>` 这一级显示 Bot 名，别名压过 Bot 名，缺省回落到原名；
 *   3. 别名只改显示：保存走 `PUT /api/memory/alias`，正文文档一个字节都不动。
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryExplorerModal } from "../../web/src/components/MemoryExplorerModal";

const BOT_ID = "d785cb08-57c2-44a2-b144-1da5774dec9c";
const OTHER_BOT_ID = "2634d10e-3994-4f1f-85bd-9da109f09fe0";

const TREE = {
	ok: true,
	folders: [
		{
			name: "bot",
			path: "bot",
			folders: [
				{
					name: BOT_ID,
					path: `bot/${BOT_ID}`,
					folders: [],
					docs: [
						{
							scope: `bot/${BOT_ID}`,
							path: "MEMORY.md",
							name: "MEMORY",
							tags: [],
							mtimeMs: 1,
							sizeBytes: 10,
							vectorSynced: false,
						},
					],
				},
				{ name: OTHER_BOT_ID, path: `bot/${OTHER_BOT_ID}`, folders: [], docs: [] },
			],
			docs: [],
		},
	],
	docs: [],
	aliases: {} as Record<string, string>,
};

const DOC = { ok: true, doc: { content: "# 常驻\n- 用中文回答" } };
const DOCS: Record<string, string> = {
	[`bot/${BOT_ID}/MEMORY.md`]: "# 常驻\n- 用中文回答",
};

const response = (data: unknown, status = 200) =>
	({ ok: status < 400, status, json: async () => data }) as unknown as Response;

let root: Root | undefined;
let host: HTMLDivElement;

function stubApi() {
	const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
		const target = String(url);
		if (target.includes("/api/memory/tree")) return response(TREE);
		if (target.includes("/api/memory/stats"))
			return response({ ok: true, stats: { docs: 1, chunks: 1, embeddedChunks: 0 } });
		if (target.includes("/api/device-center/local-bots")) {
			return response({
				bots: [
					{ id: BOT_ID, name: "Mac" },
					{ id: OTHER_BOT_ID, name: "Mac-piwebui" },
				],
			});
		}
		if (target.includes("/api/memory/alias")) {
			const body = JSON.parse(String(init?.body ?? "{}")) as { path: string; alias: string };
			const aliases: Record<string, string> = {};
			if (body.alias) aliases[body.path] = body.alias;
			return response({ ok: true, aliases });
		}
		if (target.includes("/api/memory/doc")) {
			const scope = new URL(target, "http://localhost").searchParams.get("scope") ?? "";
			const path = new URL(target, "http://localhost").searchParams.get("path") ?? "";
			return response({ ok: true, doc: { content: DOCS[`${scope}/${path}`] ?? "" } });
		}
		return response({ ok: true });
	});
	vi.stubGlobal("fetch", fetcher);
	return fetcher;
}

async function render(initialPath?: string) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root!.render(createElement(MemoryExplorerModal, { onClose: () => {}, ...(initialPath ? { initialPath } : {}) })),
	);
	for (let i = 0; i < 30 && host.querySelectorAll("[data-mem-path]").length === 0; i++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
	for (let i = 0; i < 10; i++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

const rowText = (path: string) => host.querySelector<HTMLElement>(`[data-mem-path="${path}"]`)?.textContent ?? "";
const row = (path: string) => host.querySelector<HTMLElement>(`[data-mem-path="${path}"]`)!;
const typeInto = async (input: HTMLInputElement, value: string) => {
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
};

afterEach(() => {
	vi.unstubAllGlobals();
	act(() => root?.unmount());
	root = undefined;
	host?.remove();
});

describe("记忆面板：定位与显示名", () => {
	it("bot/<id> 显示 Bot 名，不是 uuid", async () => {
		stubApi();
		await render(`bot/${BOT_ID}`);
		expect(rowText(`bot/${BOT_ID}`)).toContain("Mac");
		expect(rowText(`bot/${BOT_ID}`)).not.toContain(BOT_ID);
		// 命名空间本身仍显示原名
		expect(rowText("bot")).toContain("bot");
	});

	it("给定位目标时打开它自己的文档，而不是全库第一篇", async () => {
		const fetcher = stubApi();
		await render(`bot/${BOT_ID}`);
		const docCalls = fetcher.mock.calls
			.map(([url]) => String(url))
			.filter((url) => url.includes("/api/memory/doc"))
			.map((url) => new URL(url, "http://localhost").searchParams);
		expect(docCalls).toHaveLength(1);
		expect(docCalls[0].get("scope")).toBe(`bot/${BOT_ID}`);
		expect(docCalls[0].get("path")).toBe("MEMORY.md");
		// 打开的是这个 Bot 的记忆：正文渲染进编辑器，面包屑用 Bot 名
		expect(host.querySelector(".doc-container")?.textContent).toContain("用中文回答");
		expect(host.querySelector(".crumb")?.textContent).toContain("Mac");
	});

	it("空记忆目录的 Bot 也能进来（不抢着打开别人的文档）", async () => {
		const fetcher = stubApi();
		await render(`bot/${OTHER_BOT_ID}`);
		expect(
			fetcher.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/api/memory/doc")),
		).toHaveLength(0);
		expect(rowText(`bot/${OTHER_BOT_ID}`)).toContain("Mac-piwebui");
		// 结构化记忆条目入口仍在（Bot 行不再直连它）
		expect(host.textContent).toContain("Memory entries");
	});

	it("右键「设置别名」：改名只发 alias 请求，不改正文，标签立刻换", async () => {
		const fetcher = stubApi();
		await render(`bot/${BOT_ID}`);

		await act(async () => {
			row(`bot/${BOT_ID}`)
				.querySelector(".folder-row")!
				.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
		});
		const aliasItem = [...host.querySelectorAll<HTMLButtonElement>(".ctx-item")].find((btn) =>
			btn.textContent?.includes("Set alias"),
		)!;
		expect(aliasItem).toBeTruthy();
		await act(async () => aliasItem.click());

		const input = row(`bot/${BOT_ID}`).querySelector<HTMLInputElement>(".alias-input")!;
		await typeInto(input, "发布机器人");
		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});

		const aliasCall = fetcher.mock.calls.find(([url]) => String(url).includes("/api/memory/alias"))!;
		expect(JSON.parse(String(aliasCall[1]!.body))).toEqual({
			kind: "folder",
			path: `bot/${BOT_ID}`,
			alias: "发布机器人",
		});
		// 别名压过 Bot 名
		expect(rowText(`bot/${BOT_ID}`)).toContain("发布机器人");
		// 正文没有被别名请求碰过
		const writes = fetcher.mock.calls.filter(
			([url, init]) => String(url).includes("/api/memory/doc") && init?.method === "PUT",
		);
		expect(writes).toHaveLength(0);
	});

	it("别名留空 = 清除，回落到 Bot 名", async () => {
		stubApi();
		await render(`bot/${BOT_ID}`);
		await act(async () => {
			row(`bot/${BOT_ID}`)
				.querySelector(".folder-row")!
				.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
		});
		await act(async () =>
			[...host.querySelectorAll<HTMLButtonElement>(".ctx-item")]
				.find((btn) => btn.textContent?.includes("Set alias"))!
				.click(),
		);
		const input = row(`bot/${BOT_ID}`).querySelector<HTMLInputElement>(".alias-input")!;
		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(rowText(`bot/${BOT_ID}`)).toContain("Mac");
	});
});
