// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * QQ 工作台的挂载面契约（issue: 每次刷新页面都自动弹出工作台）。
 *
 * 宿主会把**每个**插件的视图预先挂在隐藏的 `.view-pane` 里（切视图不丢状态），所以
 * `surface: "view"` 的 `mount()` 一调 `openModal()` 就等于「每次开页面都弹窗」。开弹窗
 * 只能由用户点击触发：顶栏条目的 `opens` 直连 `modal.dialog`，或视图页卡片上的按钮。
 */

const host = vi.hoisted(() => ({
	openModal: vi.fn<(id: string) => boolean>(() => true),
	closeModal: vi.fn(),
	setView: vi.fn(),
	locale: { current: () => "zh" },
}));

async function mountSurface(surface: "view" | "modal") {
	const mod = await import("../../plugins/qq/client/entry.mjs");
	const el = document.createElement("div");
	document.body.append(el);
	const cleanup = await mod.default.mount(el, { pluginId: "qq", surface });
	return { el, cleanup };
}

describe("QQ 工作台挂载面", () => {
	beforeEach(() => {
		vi.resetModules();
		host.openModal.mockClear();
		(globalThis as unknown as { window: { __piWebUiHost: typeof host } }).window.__piWebUiHost = host;
	});
	afterEach(() => {
		document.body.replaceChildren();
		delete (globalThis as unknown as { window?: { __piWebUiHost?: unknown } }).window?.__piWebUiHost;
	});

	it("surface=view 的 mount 不自己开弹窗，只留一张卡片", async () => {
		const { el, cleanup } = await mountSurface("view");
		expect(host.openModal).not.toHaveBeenCalled();
		expect(el.querySelector(".qq-panel")).toBeNull();
		const launcher = el.querySelector<HTMLElement>(".qq-launcher");
		expect(launcher).not.toBeNull();
		expect(launcher!.hidden).toBe(false);
		cleanup?.();
	});

	it("点卡片上的「打开工作台」才开弹窗（带插件命名空间的条目 id）", async () => {
		const { el, cleanup } = await mountSurface("view");
		el.querySelector<HTMLButtonElement>(".qq-btn-open")!.click();
		expect(host.openModal).toHaveBeenCalledTimes(1);
		expect(host.openModal).toHaveBeenCalledWith("qq:qq-workspace");
		cleanup?.();
	});

	it("宿主没有弹窗入口时，点按钮给出明确提示而不是静默失败", async () => {
		host.openModal.mockReturnValueOnce(false);
		const { el, cleanup } = await mountSurface("view");
		const hint = el.querySelector<HTMLElement>(".qq-launcher .qq-faint")!;
		const before = hint.textContent;
		el.querySelector<HTMLButtonElement>(".qq-btn-open")!.click();
		expect(hint.textContent).not.toBe(before);
		expect(hint.textContent).toBeTruthy();
		cleanup?.();
	});

	it("surface=modal 只画面板本体，不碰弹窗开关", async () => {
		const { el, cleanup } = await mountSurface("modal");
		expect(host.openModal).not.toHaveBeenCalled();
		expect(el.querySelector(".qq-panel")).not.toBeNull();
		expect(el.querySelector(".qq-launcher")).toBeNull();
		cleanup?.();
	});
});

/**
 * 「有对话记录时工作台跑偏」的回归守卫（issue：面板被切在左/右）。
 *
 * 根因是布局口径，不是数据：宿主给插件弹窗的是 **bare 外壳**（`.modal` 是 `width:auto`，
 * 收缩包裹、原本 `max-width:none`），只要里面有一个不肯收缩的块（行内 `min-width:200px`、
 * 长 openid / 长路径 nowrap），弹窗就会被撑到超过视口，居中之后两边被切。
 * 真实浏览器实测（920/700/560 视口）：旧口径在 560px 下弹窗宽 701px（超视口 141px）。
 *
 * 因此两件事都钉住：面板宽度必须按**视口**算（不依赖父级），行内容必须能收缩。
 */
describe("QQ 工作台布局不越界", () => {
	const readFile = (rel: string): string => {
		const { readFileSync } = require("node:fs") as typeof import("node:fs");
		const { join } = require("node:path") as typeof import("node:path");
		return readFileSync(join(__dirname, "../..", rel), "utf8");
	};

	it("面板宽度按视口算，不靠父级 shrink-to-fit", async () => {
		const { QQ_CSS } = (await import("../../plugins/qq/client/style.mjs")) as { QQ_CSS: string };
		expect(QQ_CSS, "面板宽度必须留出视口余量").toMatch(/width:\s*min\(880px,\s*calc\(100vw - 32px\)\)/);
		expect(QQ_CSS, "最大高度同理").toMatch(/max-height:\s*min\(760px,\s*calc\(100vh - 32px\)\)/);
	});

	it("最近对话行的伸缩约束住在 CSS 单源里，不再用行内 min-width 撑宽面板", async () => {
		const { QQ_CSS } = (await import("../../plugins/qq/client/style.mjs")) as { QQ_CSS: string };
		for (const selector of [".qq-recent-item", ".qq-recent-main", ".qq-recent-meta", ".qq-recent-text"]) {
			expect(QQ_CSS, `缺 ${selector} 的约束`).toContain(selector);
		}
		expect(QQ_CSS).toMatch(/\.qq-recent-main\s*\{[^}]*min-width:\s*0/);
		// 行内宽度下限会把 bare 弹窗顶宽（就是这次的 bug）：只查真正下发的 cssText，注释里提到不算
		const entry = readFile("plugins/qq/client/entry.mjs");
		expect(entry).not.toMatch(/cssText\s*=\s*"[^"]*min-width:\s*200px/);
		for (const cls of ["qq-recent-item", "qq-recent-main", "qq-recent-meta", "qq-recent-text"]) {
			expect(entry, `行上没有挂 ${cls}`).toContain(`"${cls}"`);
		}
	});

	it("宿主侧 bare 弹窗也留在视口内（防御：别的插件同样会踩）", () => {
		const css = readFile("web/src/styles/plugins-ui.css");
		const bare = /\.modal\.plugin-modal-bare\s*\{([\s\S]*?)\}/.exec(css)?.[1] ?? "";
		expect(bare).toMatch(/max-width:\s*calc\(100vw - 32px\)/);
		expect(bare).toMatch(/max-height:\s*calc\(100vh - 32px\)/);
	});
});
