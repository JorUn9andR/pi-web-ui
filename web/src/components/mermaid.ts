/// <reference lib="dom" />

/** 宿主内建的 mermaid 围栏语言：插件不得认领（见 `plugin-fence.ts` 的宿主围栏清单）。 */
export const MERMAID_FENCE_LANGUAGE = "mermaid";

export function childrenText(children: unknown): string {
	if (typeof children === "string") return children;
	if (Array.isArray(children)) return children.map(childrenText).join("");
	if (children && typeof children === "object" && "props" in children) {
		const props = (children as { props?: { children?: unknown } }).props;
		return childrenText(props?.children);
	}
	return "";
}

export function singleCodeChild(children: unknown): { props?: { className?: unknown } } | null {
	const child = Array.isArray(children) ? children[0] : children;
	if (!child || typeof child !== "object" || !("props" in child)) return null;
	return child as { props?: { className?: unknown } };
}

export function preserveMermaidSvgWidth(svg: string): string {
	const match = svg.match(/<svg\b([^>]*)>/i);
	if (!match) return svg;
	const attrs = match[1];
	const viewBox = attrs.match(/\bviewBox=(['"])([^'"]+)\1/i)?.[2];
	if (!viewBox) return svg;
	const values = viewBox
		.trim()
		.split(/[\s,]+/)
		.map(Number);
	const width = values.length === 4 ? values[2] : Number.NaN;
	if (!Number.isFinite(width) || width <= 0) return svg;

	const existingStyle = attrs.match(/\sstyle=(['"])(.*?)\1/i)?.[2] ?? "";
	const cleanStyle = existingStyle.replace(/(?:^|;)\s*(?:max-)?width\s*:[^;]*/gi, "").replace(/^\s*;|;\s*$/g, "");
	const sizedAttrs = attrs.replace(/\swidth=(['"])[^'"]*\1/i, "").replace(/\sstyle=(['"])(.*?)\1/i, "");
	const style = cleanStyle ? `${cleanStyle}; max-width:none` : "max-width:none";
	return svg.replace(match[0], `<svg${sizedAttrs} width="${width}" style="${style}">`);
}

export function fenceLanguage(children: unknown): string | null {
	const code = singleCodeChild(children);
	const className = code?.props?.className;
	if (typeof className !== "string") return null;
	const m = className.match(/(?:^|\s)language-([A-Za-z0-9_+-]+)(?:\s|$)/);
	return m ? m[1] : null;
}

/* ------------------------------------------------------------------ */
/* 行内预览器的取景数学（纯函数：缩放 / 平移 / 适配都不碰 DOM，便于单测）  */
/* ------------------------------------------------------------------ */

/** 图表的自然尺寸（SVG viewBox 的坐标系）。 */
export interface DiagramSize {
	width: number;
	height: number;
}

/** 取景：把自然尺寸的内容缩放 `scale` 倍后，左上角落在视口坐标 `(x, y)`。 */
export interface DiagramView {
	scale: number;
	x: number;
	y: number;
}

export const DIAGRAM_MIN_SCALE = 0.1;
export const DIAGRAM_MAX_SCALE = 8;

/** 离散档位：按钮缩放走档位（可预期），滚轮/捏合走连续比例。 */
export const DIAGRAM_ZOOM_STEPS = [
	0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8,
] as const;

export function clampDiagramScale(scale: number): number {
	if (!Number.isFinite(scale) || scale <= 0) return 1;
	return Math.min(DIAGRAM_MAX_SCALE, Math.max(DIAGRAM_MIN_SCALE, scale));
}

/** 从 mermaid 产出的 `<svg>` 取自然尺寸：viewBox 优先，其次取数值化的 width/height 属性。 */
export function parseMermaidSvgSize(svg: string): DiagramSize | null {
	const match = svg.match(/<svg\b([^>]*)>/i);
	if (!match) return null;
	const attrs = match[1];
	const viewBox = attrs.match(/\bviewBox=(['"])([^'"]+)\1/i)?.[2];
	if (viewBox) {
		const values = viewBox
			.trim()
			.split(/[\s,]+/)
			.map(Number);
		if (values.length === 4 && values[2] > 0 && values[3] > 0) {
			return { width: values[2], height: values[3] };
		}
	}
	const width = Number.parseFloat(attrs.match(/\swidth=(['"])([\d.]+)\1/i)?.[2] ?? "");
	const height = Number.parseFloat(attrs.match(/\sheight=(['"])([\d.]+)\1/i)?.[2] ?? "");
	if (width > 0 && height > 0) return { width, height };
	return null;
}

function isPositiveSize(size: DiagramSize | null | undefined): size is DiagramSize {
	return !!size && Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0;
}

/** 用户要求的缩放倍数夹到 [min, max]，并把 0/NaN 变成 1。 */
function boundedScale(scale: number, maxScale: number): number {
	return Math.min(Math.max(scale, DIAGRAM_MIN_SCALE), Math.max(DIAGRAM_MIN_SCALE, maxScale));
}

/**
 * 适配取景：把整张图装进视口并居中。
 *
 * `maxScale` 决定「小图最多放大到几倍」：内联卡片用 1（保持自然尺寸），全屏用 2（看起来才够大）。
 */
export function fitDiagramView(natural: DiagramSize, box: DiagramSize, maxScale = 1): DiagramView {
	if (!isPositiveSize(natural)) return { scale: 1, x: 0, y: 0 };
	if (!isPositiveSize(box)) return { scale: Math.min(1, maxScale), x: 0, y: 0 };
	const raw = Math.min(box.width / natural.width, box.height / natural.height);
	const scale = boundedScale(Math.min(raw, maxScale), maxScale);
	return centerDiagramView(scale, natural, box);
}

/** 内容在视口里居中放置（内容比视口大时贴左上角，交给 `clampDiagramView` 夹取）。 */
function centerDiagramView(scale: number, natural: DiagramSize, box: DiagramSize): DiagramView {
	return {
		scale,
		x: (box.width - natural.width * scale) / 2,
		y: (box.height - natural.height * scale) / 2,
	};
}

/**
 * 夹取取景：缩放落回合法区间；内容比视口大时不允许拖出视口（最多贴边），
 * 比视口小时始终居中 —— 拖到一半松手留白是最典型的「图跑丢了」体验。
 */
export function clampDiagramView(view: DiagramView, natural: DiagramSize, box: DiagramSize): DiagramView {
	const scale = clampDiagramScale(view.scale);
	const width = natural.width * scale;
	const height = natural.height * scale;
	const x =
		!isPositiveSize(box) || width <= box.width
			? ((box.width || 0) - width) / 2
			: Math.min(0, Math.max(box.width - width, view.x));
	const y =
		!isPositiveSize(box) || height <= box.height
			? ((box.height || 0) - height) / 2
			: Math.min(0, Math.max(box.height - height, view.y));
	return { scale, x, y };
}

/** 以视口坐标 `anchor` 为不动点缩放（滚轮 / 捏合的中心就是鼠标或双指中点）。 */
export function zoomDiagramAt(
	view: DiagramView,
	natural: DiagramSize,
	box: DiagramSize,
	nextScale: number,
	anchor: { x: number; y: number },
): DiagramView {
	const scale = clampDiagramScale(nextScale);
	const from = view.scale > 0 ? view.scale : 1;
	const ratio = scale / from;
	return clampDiagramView(
		{
			scale,
			x: anchor.x - (anchor.x - view.x) * ratio,
			y: anchor.y - (anchor.y - view.y) * ratio,
		},
		natural,
		box,
	);
}

/**
 * 滚轮增量归一成像素。
 *
 * `deltaMode` 三家不一样：0=像素（Chromium），1=行（Firefox），2=页（老式）。
 * 不归一的话 Firefox 一格只有 3「行」，按 0.0022 的指数映射几乎缩不动。
 */
export function normalizeWheelDelta(deltaY: number, deltaMode = 0): number {
	if (!Number.isFinite(deltaY)) return 0;
	if (deltaMode === 1) return deltaY * 16;
	if (deltaMode === 2) return deltaY * 400;
	return deltaY;
}

/** 滚轮增量 → 缩放倍数：指数映射，向上滚（负 delta）放大，手感均匀。 */
export function wheelZoomFactor(deltaY: number, deltaMode = 0): number {
	return Math.exp(-normalizeWheelDelta(deltaY, deltaMode) * 0.0022);
}

/** 按档位走一档（`direction` = 1 放大 / -1 缩小）；当前值不在档位上时取相邻档。 */
export function stepDiagramScale(scale: number, direction: 1 | -1): number {
	const current = clampDiagramScale(scale);
	if (direction > 0) {
		return DIAGRAM_ZOOM_STEPS.find((step) => step > current + 1e-6) ?? DIAGRAM_MAX_SCALE;
	}
	for (let i = DIAGRAM_ZOOM_STEPS.length - 1; i >= 0; i--) {
		if (DIAGRAM_ZOOM_STEPS[i] < current - 1e-6) return DIAGRAM_ZOOM_STEPS[i];
	}
	return DIAGRAM_MIN_SCALE;
}

/** 百分比显示（四舍五入到整数）。 */
export function diagramScalePercent(scale: number): number {
	return Math.round(clampDiagramScale(scale) * 100);
}
