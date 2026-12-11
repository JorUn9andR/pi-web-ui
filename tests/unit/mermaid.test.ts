import { describe, expect, it } from "vitest";
import { createElement, type ReactNode } from "react";
import {
	DIAGRAM_MAX_SCALE,
	DIAGRAM_MIN_SCALE,
	DIAGRAM_ZOOM_STEPS,
	MERMAID_FENCE_LANGUAGE,
	childrenText,
	clampDiagramScale,
	clampDiagramView,
	diagramScalePercent,
	fenceLanguage,
	fitDiagramView,
	parseMermaidSvgSize,
	preserveMermaidSvgWidth,
	singleCodeChild,
	normalizeWheelDelta,
	stepDiagramScale,
	wheelZoomFactor,
	zoomDiagramAt,
} from "../../web/src/components/mermaid.js";
import { hasFenceRenderer, syncFenceRenderers } from "../../web/src/plugin-fence.js";

function code(className: string | undefined, children: ReactNode) {
	return createElement("code", { className }, children);
}

describe("singleCodeChild", () => {
	it("直接 code 元素与数组包装都能取到", () => {
		const el = code("language-mermaid", "graph TD; a-->b;");
		expect(singleCodeChild(el)).toBe(el);
		expect(singleCodeChild([el])).toBe(el);
	});

	it("非元素 children 返回 null", () => {
		expect(singleCodeChild("text")).toBe(null);
		expect(singleCodeChild(null)).toBe(null);
	});
});

describe("preserveMermaidSvgWidth", () => {
	it("保留小图自然宽度而不是拉伸到容器宽度", () => {
		const svg = '<svg width="100%" style="max-width: 124px;" viewBox="0 0 124 174"></svg>';
		const result = preserveMermaidSvgWidth(svg);
		expect(result).toContain('width="124"');
		expect(result).toContain('style="max-width:none"');
		expect(result).not.toContain('width="100%"');
	});

	it("宽图使用 viewBox 像素宽度，使容器产生横向滚动", () => {
		const svg =
			'<svg width="100%" style="font-family: monospace; max-width: 2358.8125px;" viewBox="0 0 2358.8125 70"></svg>';
		const result = preserveMermaidSvgWidth(svg);
		expect(result).toContain('width="2358.8125"');
		expect(result).toContain("font-family: monospace");
		expect(result).toContain("max-width:none");
	});

	it("没有有效 viewBox 时保持 SVG 不变", () => {
		for (const svg of [
			'<svg width="100%"></svg>',
			'<svg viewBox="0 0 nope 70"></svg>',
			"<svg viewBox='0,0,-20,70'></svg>",
			"not svg",
		]) {
			expect(preserveMermaidSvgWidth(svg)).toBe(svg);
		}
	});
});

describe("childrenText", () => {
	it("展平 react-markdown children 为原始源码", () => {
		const el = code("language-mermaid", [
			"flowchart LR\n",
			createElement("span", { key: "1" }, "    A[Start] --> B[Done]"),
		]);
		expect(childrenText([el])).toBe("flowchart LR\n    A[Start] --> B[Done]");
		expect(childrenText("plain")).toBe("plain");
	});
});

describe("fenceLanguage", () => {
	it("提取 code className 的 language-* token", () => {
		expect(fenceLanguage([code("language-mermaid", "s")])).toBe("mermaid");
		expect(fenceLanguage([code("hljs language-plantuml", "s")])).toBe("plantuml");
		expect(fenceLanguage([code("language-cpp", "s")])).toBe("cpp");
	});

	it("无语言 token / 非 code child 时返回 null", () => {
		expect(fenceLanguage([code(undefined, "s")])).toBeNull();
		expect(fenceLanguage([code("plain", "s")])).toBeNull();
		expect(fenceLanguage([createElement("p", {}, "x")])).toBeNull();
		expect(fenceLanguage("string-child")).toBeNull();
	});

	it("提取完整语言名（mermaid2 是独立语言，不会截成 mermaid）", () => {
		expect(fenceLanguage([code("language-mermaid2", "s")])).toBe("mermaid2");
		expect(fenceLanguage([code("language-foo-bar", "s")])).toBe("foo-bar");
	});
});

describe("宿主内建围栏：插件不得抢走 mermaid", () => {
	const plugins = (ids: string[]) =>
		ids.map((id) => ({
			id,
			renderers: [id === "legacy-mermaid" ? MERMAID_FENCE_LANGUAGE : id],
		})) as unknown as Parameters<typeof syncFenceRenderers>[0];

	it("插件认领 mermaid 被忽略，其它语言照常登记", () => {
		syncFenceRenderers(plugins(["legacy-mermaid", "plantuml"]), 1);
		expect(hasFenceRenderer(MERMAID_FENCE_LANGUAGE)).toBe(false);
		expect(hasFenceRenderer("plantuml")).toBe(true);
	});
});

describe("parseMermaidSvgSize", () => {
	it("viewBox 优先", () => {
		expect(parseMermaidSvgSize('<svg width="100%" viewBox="0 0 2358.8125 70"></svg>')).toEqual({
			width: 2358.8125,
			height: 70,
		});
	});

	it("无 viewBox 时退回数值化的 width/height 属性", () => {
		expect(parseMermaidSvgSize('<svg width="124" height="174"></svg>')).toEqual({ width: 124, height: 174 });
	});

	it("取不到有效尺寸时返回 null", () => {
		for (const svg of ["not svg", '<svg width="100%"></svg>', '<svg viewBox="0 0 -20 70"></svg>']) {
			expect(parseMermaidSvgSize(svg)).toBeNull();
		}
	});
});

describe("图表取景", () => {
	const natural = { width: 400, height: 200 };
	const box = { width: 800, height: 300 };

	it("整图装进视口并居中，小图不放大", () => {
		expect(fitDiagramView(natural, box)).toEqual({ scale: 1, x: 200, y: 50 });
		expect(fitDiagramView(natural, { width: 200, height: 300 })).toMatchObject({ scale: 0.5, x: 0, y: 100 });
	});

	it("全屏允许把小图放大到上限", () => {
		expect(fitDiagramView(natural, box, 2).scale).toBe(1.5);
		expect(fitDiagramView({ width: 40, height: 20 }, box, 2).scale).toBe(2);
	});

	it("取景居中；内容溢出时不允许拖出视口", () => {
		expect(clampDiagramView({ scale: 2, x: 9999, y: -9999 }, natural, box)).toEqual({ scale: 2, x: 0, y: -100 });
		expect(clampDiagramView({ scale: 0.5, x: 9999, y: -9999 }, natural, box)).toEqual({
			scale: 0.5,
			x: 300,
			y: 100,
		});
	});

	it("以鼠标处为不动点缩放", () => {
		const start = { scale: 1, x: 100, y: 50 };
		const next = zoomDiagramAt(start, natural, box, 2, { x: 200, y: 150 });
		// 光标下的内容点不动：(200 - 100) / 1 === (200 - next.x) / 2
		expect(next.scale).toBe(2);
		expect(next.x).toBe(0);
		expect(next.y).toBeCloseTo(-50);
	});

	it("滚轮增量按 deltaMode 归一，向上滚放大", () => {
		expect(normalizeWheelDelta(100, 0)).toBe(100);
		expect(normalizeWheelDelta(3, 1)).toBe(48);
		expect(normalizeWheelDelta(1, 2)).toBe(400);
		expect(normalizeWheelDelta(Number.NaN)).toBe(0);
		expect(wheelZoomFactor(-100, 0)).toBeGreaterThan(1);
		expect(wheelZoomFactor(100, 0)).toBeLessThan(1);
		// Firefox 的一格（3 行）与 Chromium 的一格（100 像素）手感接近
		expect(Math.abs(wheelZoomFactor(3, 1) - wheelZoomFactor(48, 0))).toBeLessThan(1e-9);
	});

	it("档位缩放可预期，夹在上下限之间", () => {
		expect(stepDiagramScale(1, 1)).toBe(DIAGRAM_ZOOM_STEPS[DIAGRAM_ZOOM_STEPS.indexOf(1) + 1]);
		expect(stepDiagramScale(1, -1)).toBe(0.75);
		expect(stepDiagramScale(DIAGRAM_MAX_SCALE, 1)).toBe(DIAGRAM_MAX_SCALE);
		expect(stepDiagramScale(DIAGRAM_MIN_SCALE, -1)).toBe(DIAGRAM_MIN_SCALE);
		expect(clampDiagramScale(0)).toBe(1);
		expect(clampDiagramScale(99)).toBe(DIAGRAM_MAX_SCALE);
		expect(diagramScalePercent(0.625)).toBe(63);
	});
});
