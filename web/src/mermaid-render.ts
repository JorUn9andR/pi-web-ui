/// <reference lib="dom" />
/**
 * mermaid 引擎装配（内置图表渲染的唯一入口）。
 *
 * - **懒加载**：引擎 chunk 只在第一次真的遇到 ```mermaid 围栏时下载，日常聊天零开销；
 * - **主题即取即用**：主题变量在渲染那一刻从 CSS 自定义属性解析成具体颜色写进 SVG
 *   （SVG 里是死颜色，主题变了要重新渲染，见 `MermaidBlock` 的 THEME_CHANGE_EVENT 订阅）；
 * - **串行渲染**：mermaid 的 `initialize` / 临时容器是全局状态，并发渲染会互相踩，
 *   所以这里用一个队列，渲染永远一次一件。
 */
import { currentThemeScheme } from "./theme";
import { parseMermaidSvgSize, preserveMermaidSvgWidth, type DiagramSize } from "./components/mermaid";

export interface MermaidRender {
	/** 已改写成「自然宽度」的 SVG 源码（预览器自己负责缩放/平移）。 */
	svg: string;
	/** viewBox 声明的自然尺寸；取不到时为 null（预览器退化为纯静态展示）。 */
	size: DiagramSize | null;
	/** 渲染时用的亮/暗归属（决定卡片底色与 color-scheme）。 */
	dark: boolean;
}

type MermaidApi = (typeof import("mermaid"))["default"];

let engine: Promise<MermaidApi> | null = null;

function loadEngine(): Promise<MermaidApi> {
	engine ??= import("mermaid").then((mod) => mod.default);
	return engine;
}

function cssVar(name: string, fallback: string): string {
	return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function diagramFontSize(): number {
	const size = Number.parseFloat(cssVar("--mermaid-font-size", "12px"));
	return Number.isFinite(size) && size > 0 ? size : 12;
}

function themeVariables(dark: boolean, fontSize: number): Record<string, string> {
	return dark
		? {
				background: cssVar("--bg-elev2", "#1a1d26"),
				primaryColor: cssVar("--bg-elev", "#14161c"),
				primaryBorderColor: cssVar("--border", "#262a35"),
				lineColor: cssVar("--text-dim", "#9aa1b4"),
				textColor: cssVar("--text", "#e6e8ef"),
				primaryTextColor: cssVar("--text", "#e6e8ef"),
				nodeBorder: cssVar("--accent", "#8b5cf6"),
				labelBackground: cssVar("--bg", "#0d0e12"),
				fontFamily: cssVar("--mono", "monospace"),
				fontSize: `${fontSize}px`,
			}
		: {
				background: cssVar("--bg", "#ffffff"),
				primaryColor: cssVar("--bg-elev2", "#f6f8fa"),
				primaryBorderColor: cssVar("--border", "#d0d7de"),
				lineColor: cssVar("--text-dim", "#59636e"),
				textColor: cssVar("--text", "#1f2328"),
				primaryTextColor: cssVar("--text", "#1f2328"),
				nodeBorder: cssVar("--accent", "#0969da"),
				labelBackground: cssVar("--bg", "#ffffff"),
				fontFamily: cssVar("--mono", "monospace"),
				fontSize: `${fontSize}px`,
			};
}

let renderSeq = 0;
let renderQueue: Promise<unknown> = Promise.resolve();

/** 渲染一个 mermaid 围栏为 SVG（串行；失败原样抛出，调用方回退源码）。 */
export function renderMermaidDiagram(code: string): Promise<MermaidRender> {
	const job: Promise<MermaidRender> = renderQueue.then(async () => {
		const mermaid = await loadEngine();
		const dark = currentThemeScheme() === "dark";
		const fontSize = diagramFontSize();
		mermaid.initialize({
			startOnLoad: false,
			securityLevel: "strict",
			theme: dark ? "dark" : "base",
			fontSize,
			sequence: { actorFontSize: fontSize, messageFontSize: fontSize, noteFontSize: fontSize },
			gantt: { fontSize, sectionFontSize: fontSize },
			themeVariables: themeVariables(dark, fontSize),
		});

		const renderId = `mermaid-${++renderSeq}-${Date.now().toString(36)}`;
		// 离屏容器由我们自己负责回收：mermaid 成功/失败会删掉自己的临时节点，
		// 但组件已卸载时结果才回来的那一份不会，finally 兜住所有分支。
		const holder = document.createElement("div");
		holder.style.position = "absolute";
		holder.style.left = "-99999px";
		holder.style.width = "1000px";
		holder.dataset.mermaidRender = renderId;
		document.body.appendChild(holder);
		try {
			const { svg } = await mermaid.render(renderId, code, holder);
			const sized = preserveMermaidSvgWidth(svg);
			return { svg: sized, size: parseMermaidSvgSize(sized), dark };
		} finally {
			holder.remove();
		}
	});
	renderQueue = job.then(
		() => undefined,
		() => undefined,
	);
	return job;
}

/** 把渲染结果存成 .svg 文件（全屏预览的「下载」）。 */
export function downloadDiagramSvg(svg: string, name = "diagram.svg"): void {
	const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = name;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 5000);
}
