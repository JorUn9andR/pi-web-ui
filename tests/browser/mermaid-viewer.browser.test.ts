import { describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { createElement } from "react";
import "../../web/src/styles.css";
import { Markdown } from "../../web/src/components/Markdown.js";
import { LanguageProvider } from "../../web/src/i18n.js";

const DIAGRAM = ["```mermaid", "graph LR", "  A[开始] --> B[校验] --> C[执行] --> D[收尾] --> E[归档]", "```"].join(
	"\n",
);

function diagramText(code = DIAGRAM) {
	return ["说明", "", code, "", "结尾"].join("\n");
}

function transformOf(container: ParentNode): string {
	const svgLayer = container.querySelector<HTMLElement>(".mermaid-svg");
	return svgLayer?.style.transform ?? "";
}

function scaleOf(container: ParentNode): number {
	const match = transformOf(container).match(/scale\(([\d.]+)\)/);
	return match ? Number.parseFloat(match[1]) : 0;
}

async function renderDiagram(options: { width?: number } = {}) {
	const screen = await render(
		createElement(
			LanguageProvider,
			null,
			createElement(
				"div",
				{ style: { width: `${options.width ?? 420}px`, padding: "10px" } },
				createElement(Markdown, { text: diagramText() }),
			),
		),
	);
	const root = screen.container;
	await vi.waitFor(
		() => {
			expect(root.querySelector(".mermaid-svg svg")).toBeTruthy();
		},
		{ timeout: 45_000 },
	);
	const viewport = root.querySelector<HTMLElement>(".mermaid-canvas-viewport");
	expect(viewport).toBeTruthy();
	return { screen, root, viewport: viewport as HTMLElement };
}

function percentOf(root: ParentNode): number {
	const text = root.querySelector(".mermaid-zoom")?.textContent ?? "";
	return Number.parseInt(text, 10);
}

describe("内置 mermaid 预览器（真实浏览器）", () => {
	it("渲染出自适应图表，并提供缩放 / 适配 / 源码 / 全屏入口", async () => {
		await page.viewport(900, 700);
		const { root } = await renderDiagram();

		expect(root.querySelector(".mermaid-block")).toBeTruthy();
		// 小图按自然尺寸收着长（不放大），卡片也不会吃掉整屏高度。
		const viewportBox = root.querySelector<HTMLElement>(".mermaid-canvas-viewport")!.getBoundingClientRect();
		expect(viewportBox.height).toBeGreaterThan(60);
		expect(viewportBox.height).toBeLessThanOrEqual(420);

		for (const name of ["缩小", "原始尺寸", "放大", "适应窗口", "查看源码", "复制", "全屏"]) {
			await expect.element(page.getByRole("button", { name, exact: true })).toBeVisible();
		}
		expect(percentOf(root)).toBeGreaterThan(0);

		// 源码面板按需展开
		await page.getByRole("button", { name: "查看源码", exact: true }).click();
		await vi.waitFor(() => {
			const source = root.querySelector(".mermaid-source code")?.textContent ?? "";
			expect(source).toContain("A[开始] --> B[校验]");
		});
	});

	it("按钮缩放改变变换矩阵；放大到溢出后可以拖动平移", async () => {
		await page.viewport(900, 700);
		const { root, viewport } = await renderDiagram({ width: 380 });
		const fitted = percentOf(root);

		await page.getByRole("button", { name: "放大", exact: true }).click();
		await page.getByRole("button", { name: "放大", exact: true }).click();
		const zoomed = percentOf(root);
		const scale = scaleOf(root);
		expect(zoomed).toBeGreaterThan(fitted);
		expect(Math.abs(scale - zoomed / 100)).toBeLessThan(0.02);

		// 放大到溢出才需要平移：先确认这时确实比取景框宽，拖动才有意义。
		const naturalWidth = Number.parseFloat(root.querySelector<HTMLElement>(".mermaid-svg")!.style.width || "0");
		expect(naturalWidth * scale).toBeGreaterThan(viewport.getBoundingClientRect().width);

		const before = transformOf(root);
		const box = viewport.getBoundingClientRect();
		const start = { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
		await userEvent.pointer([
			{ coords: start },
			"[MouseLeft>]",
			{ coords: { x: start.x - 60, y: start.y - 20 } },
			"[/MouseLeft]",
		]);
		await vi.waitFor(() => expect(transformOf(root)).not.toBe(before));

		// 内联卡片里普通滚轮不抢（聊天要能滚）：百分比原样不动
		const beforeWheel = percentOf(root);
		await page.elementLocator(viewport).wheel({ delta: { x: 0, y: -160 } });
		expect(percentOf(root)).toBe(beforeWheel);

		// 「适应窗口」回到自适应（取景状态由预览器自己的单源 math 决定，不靠 CSS 缩放）
		await page.getByRole("button", { name: "适应窗口", exact: true }).click();
		expect(percentOf(root)).toBeLessThan(zoomed);
	});

	it("全屏在通用弹窗里打开同一张图，Esc 关闭", async () => {
		await page.viewport(1200, 800);
		const { root } = await renderDiagram();
		const inlineTransform = transformOf(root);

		await page.getByRole("button", { name: "全屏", exact: true }).click();
		await expect.element(page.getByRole("dialog", { name: "Mermaid 图表" })).toBeVisible();

		const panel = document.querySelector<HTMLElement>(".modal.mermaid-modal");
		expect(panel).toBeTruthy();
		const canvas = panel!.querySelector<HTMLElement>(".mermaid-canvas-viewport");
		expect(canvas).toBeTruthy();
		// 全屏按自己的视口重新取景（更大的框、允许把图放大），不复用内联卡片的百分比。
		expect(transformOf(panel!)).not.toBe(inlineTransform);

		// 全屏里普通滚轮直接缩放（页面已锁滚动，不需要 Ctrl/⌘）
		const beforeWheel = percentOf(panel!);
		const beforeTransform = transformOf(panel!);
		await page.elementLocator(canvas as HTMLElement).wheel({ delta: { x: 0, y: -120 } });
		await vi.waitFor(() => expect(transformOf(panel!)).not.toBe(beforeTransform));
		expect(percentOf(panel!)).toBeGreaterThan(beforeWheel);

		await userEvent.keyboard("{Escape}");
		await expect.element(page.getByRole("dialog", { name: "Mermaid 图表" })).not.toBeInTheDocument();
	});
});
