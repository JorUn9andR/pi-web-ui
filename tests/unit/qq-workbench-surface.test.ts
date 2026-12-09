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
