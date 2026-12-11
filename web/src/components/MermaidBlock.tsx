import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { FiCheck, FiCode, FiCopy, FiDownload, FiMaximize2, FiMinimize, FiZoomIn, FiZoomOut } from "react-icons/fi";
import { useT } from "../i18n";
import { useCopyFeedback } from "../use-copy-feedback";
import { THEME_CHANGE_EVENT } from "../theme";
import { downloadDiagramSvg, renderMermaidDiagram, type MermaidRender } from "../mermaid-render";
import {
	clampDiagramView,
	diagramScalePercent,
	fitDiagramView,
	stepDiagramScale,
	wheelZoomFactor,
	zoomDiagramAt,
	type DiagramSize,
	type DiagramView,
} from "./mermaid";
import { Modal } from "./Modal";
import { CopyButton } from "./copy-button";

/** 内联卡片的取景框上限：再高就把聊天挤没了，剩下的交给全屏。 */
const INLINE_MAX_HEIGHT = 420;
const INLINE_MIN_HEIGHT = 132;
/** 全屏允许把小图放大到 2 倍（SVG 放大不糊，没必要死守 1:1）。 */
const OVERLAY_MAX_SCALE = 2;

/** ```mermaid 围栏的内建渲染器：懒加载引擎 → SVG → 可平移/缩放的预览卡片。 */
export function MermaidBlock({ code }: { code: string }) {
	const t = useT();
	const [render, setRender] = useState<MermaidRender | null>(null);
	const [error, setError] = useState("");
	const [expanded, setExpanded] = useState(false);
	const requestSeq = useRef(0);

	useEffect(() => {
		const request = ++requestSeq.current;
		setRender(null);
		setError("");
		renderMermaidDiagram(code)
			.then((next) => {
				if (request === requestSeq.current) setRender(next);
			})
			.catch((err: unknown) => {
				if (request === requestSeq.current) setError(err instanceof Error ? err.message : String(err));
			});
	}, [code]);

	// 主题换了要重画：SVG 里的颜色是渲染时从 CSS 变量解析出来的死值，不重画就永远停在旧主题。
	// 重画期间保留旧图，避免每次换主题整段消息闪一下；一次换主题可能连发几个事件，合并成一帧。
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | null = null;
		const onThemeChange = () => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = null;
				const request = ++requestSeq.current;
				renderMermaidDiagram(code)
					.then((next) => {
						if (request === requestSeq.current) setRender(next);
					})
					.catch((err: unknown) => {
						console.error("[mermaid] theme re-render failed:", err); // developer log, not UI text
					});
			}, 120);
		};
		window.addEventListener(THEME_CHANGE_EVENT, onThemeChange);
		return () => {
			if (timer) clearTimeout(timer);
			window.removeEventListener(THEME_CHANGE_EVENT, onThemeChange);
		};
	}, [code]);

	if (error) {
		return (
			<div className="mermaid-block mermaid-block-error">
				<div className="mermaid-note">{t("mermaidRenderFailed")}</div>
				<div className="codeblock">
					<CopyButton text={code} />
					<pre>
						<code>{code}</code>
					</pre>
				</div>
			</div>
		);
	}

	if (!render) {
		return (
			<div className="mermaid-block mermaid-block-loading">
				<div className="mermaid-note">{t("mermaidRendering")}</div>
			</div>
		);
	}

	return (
		<div
			className="mermaid-block"
			data-mermaid-dark={render.dark ? "true" : undefined}
			role="group"
			aria-label={t("mermaidDiagram")}
		>
			<MermaidCanvas code={code} render={render} onExpand={() => setExpanded(true)} />
			{expanded && (
				<Modal
					open
					onClose={() => setExpanded(false)}
					className={render.dark ? "mermaid-modal mermaid-modal-dark" : "mermaid-modal"}
					title={t("mermaidDiagram")}
				>
					<MermaidCanvas code={code} render={render} overlay />
				</Modal>
			)}
		</div>
	);
}

/** 图标按钮：文案只走悬浮提示（data-tip 立即出，避开原生 title 的延迟），无障碍名与提示同源。 */
function CanvasButton({
	tip,
	onClick,
	disabled,
	children,
}: {
	tip: string;
	onClick: () => void;
	disabled?: boolean;
	children: ReactNode;
}) {
	return (
		<button type="button" className="mermaid-btn" data-tip={tip} aria-label={tip} disabled={disabled} onClick={onClick}>
			{children}
		</button>
	);
}

/**
 * 图表取景框：拖动平移、Ctrl/⌘ + 滚轮（触屏为双指捏合）缩放、双击在「适应」与 100% 之间切换。
 *
 * 普通滚轮**不抢**：聊天里滚动页面时指针经常扫过图表，接管滚轮会让人一滑就缩放。
 */
function MermaidCanvas({
	code,
	render,
	overlay = false,
	onExpand,
}: {
	code: string;
	render: MermaidRender;
	overlay?: boolean;
	onExpand?: () => void;
}) {
	const t = useT();
	const [manual, setManual] = useState<DiagramView | null>(null);
	const [box, setBox] = useState<DiagramSize>({ width: 0, height: 0 });
	const [dragging, setDragging] = useState(false);
	const [sourceOpen, setSourceOpen] = useState(false);
	const { copied, copy } = useCopyFeedback({ duration: 1200 });

	const viewportRef = useRef<HTMLDivElement>(null);
	const viewRef = useRef<DiagramView>({ scale: 1, x: 0, y: 0 });
	const boxRef = useRef<DiagramSize>({ width: 0, height: 0 });
	const dragRef = useRef<{
		pointerId: number;
		startX: number;
		startY: number;
		originX: number;
		originY: number;
	} | null>(null);
	const pinchRef = useRef<{ distance: number; center: { x: number; y: number }; view: DiagramView } | null>(null);
	const pointersRef = useRef(new Map<number, { x: number; y: number }>());

	const natural = render.size;
	// 初始取景始终是「整图装进框里」：内联卡片的高度本身按内容收着长（见 inlineHeight），
	// 所以小图不会被放大，高图会自动缩到上限内 —— 打开就完整可见，想看清再放大。
	const maxFit = overlay ? OVERLAY_MAX_SCALE : 1;

	useLayoutEffect(() => {
		const el = viewportRef.current;
		if (!el) return;
		const measure = () => {
			const rect = el.getBoundingClientRect();
			const width = rect.width;
			const height = rect.height;
			setBox((prev) =>
				Math.abs(prev.width - width) < 0.5 && Math.abs(prev.height - height) < 0.5 ? prev : { width, height },
			);
		};
		measure();
		if (typeof ResizeObserver === "undefined") {
			window.addEventListener("resize", measure);
			return () => window.removeEventListener("resize", measure);
		}
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	// 内联卡片的高度按「宽度铺满时本该多高」收着长：小图不留一大块空白，高图封顶 420px。
	// 取景用 contain —— 封顶之后整张图仍然完整可见，不会被裁掉头尾。
	const widthFit = natural && box.width > 0 ? Math.min(box.width / natural.width, 1) : 1;
	const inlineHeight = natural
		? Math.min(INLINE_MAX_HEIGHT, Math.max(INLINE_MIN_HEIGHT, natural.height * widthFit))
		: INLINE_MIN_HEIGHT;

	const fit = useMemo(
		() => (natural && box.width > 0 ? fitDiagramView(natural, box, maxFit) : null),
		[natural, box, maxFit],
	);
	const view = useMemo(
		() => (manual && natural ? clampDiagramView(manual, natural, box) : (fit ?? { scale: 1, x: 0, y: 0 })),
		[manual, natural, box, fit],
	);
	viewRef.current = view;
	boxRef.current = box;

	const applyView = useCallback(
		(next: DiagramView) => {
			if (!natural) return;
			setManual(clampDiagramView(next, natural, boxRef.current));
		},
		[natural],
	);

	const zoomByStep = (direction: 1 | -1) => {
		if (!natural) return;
		const current = viewRef.current;
		const target = boxRef.current;
		applyView(
			zoomDiagramAt(current, natural, target, stepDiagramScale(current.scale, direction), {
				x: target.width / 2,
				y: target.height / 2,
			}),
		);
	};

	const resetToActualSize = () => {
		const target = boxRef.current;
		if (!natural) return;
		applyView(zoomDiagramAt(viewRef.current, natural, target, 1, { x: target.width / 2, y: target.height / 2 }));
	};

	// 滚轮缩放。React 的 onWheel 是被动监听（preventDefault 无效），必须自己挂。
	// 内联卡片只认 Ctrl/⌘+滚轮：聊天里滚动页面时指针常扫过图表，接管普通滚轮会让人一滑就缩放。
	// 全屏里页面本来就锁了滚动，普通滚轮直接缩放（看图时的默认期待）。
	useEffect(() => {
		const el = viewportRef.current;
		if (!el || !natural) return;
		const onWheel = (event: WheelEvent) => {
			if (!overlay && !(event.ctrlKey || event.metaKey)) return;
			event.preventDefault();
			const rect = el.getBoundingClientRect();
			const factor = wheelZoomFactor(event.deltaY, event.deltaMode);
			setManual(
				zoomDiagramAt(viewRef.current, natural, boxRef.current, viewRef.current.scale * factor, {
					x: event.clientX - rect.left,
					y: event.clientY - rect.top,
				}),
			);
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, [natural, overlay]);

	const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (!natural) return;
		if (event.pointerType === "mouse" && event.button !== 0) return;
		const el = event.currentTarget;
		el.setPointerCapture(event.pointerId);
		const pointers = pointersRef.current;
		pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

		if (pointers.size === 2) {
			const [a, b] = [...pointers.values()];
			const rect = el.getBoundingClientRect();
			pinchRef.current = {
				distance: Math.hypot(a.x - b.x, a.y - b.y),
				center: { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top },
				view: viewRef.current,
			};
			dragRef.current = null;
			setDragging(true);
			return;
		}

		const current = viewRef.current;
		dragRef.current = {
			pointerId: event.pointerId,
			startX: event.clientX,
			startY: event.clientY,
			originX: current.x,
			originY: current.y,
		};
		setDragging(true);
	};

	const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
		const pointers = pointersRef.current;
		if (!pointers.has(event.pointerId) || !natural) return;
		pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

		const pinch = pinchRef.current;
		if (pinch && pointers.size >= 2) {
			const [a, b] = [...pointers.values()];
			const distance = Math.hypot(a.x - b.x, a.y - b.y);
			if (pinch.distance > 0 && distance > 0) {
				setManual(
					zoomDiagramAt(
						pinch.view,
						natural,
						boxRef.current,
						pinch.view.scale * (distance / pinch.distance),
						pinch.center,
					),
				);
			}
			return;
		}

		const drag = dragRef.current;
		if (!drag || drag.pointerId !== event.pointerId) return;
		applyView({
			scale: viewRef.current.scale,
			x: drag.originX + (event.clientX - drag.startX),
			y: drag.originY + (event.clientY - drag.startY),
		});
	};

	const endPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
		const pointers = pointersRef.current;
		pointers.delete(event.pointerId);
		if (event.currentTarget.hasPointerCapture(event.pointerId)) {
			event.currentTarget.releasePointerCapture(event.pointerId);
		}
		if (pointers.size < 2) pinchRef.current = null;
		if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;

		if (pointers.size === 1) {
			// 双指里抬起一只：剩下的手指接着拖，不要跳一下。
			const [pointerId, point] = [...pointers.entries()][0];
			const current = viewRef.current;
			dragRef.current = {
				pointerId,
				startX: point.x,
				startY: point.y,
				originX: current.x,
				originY: current.y,
			};
		} else if (pointers.size === 0) {
			setDragging(false);
		}
	};

	// 双击在「适应窗口」与 1:1 之间来回；再双击回到自适应，不用去找按钮。
	const onDoubleClick = () => {
		if (!natural) return;
		if (Math.abs(viewRef.current.scale - 1) < 0.001) {
			setManual(null);
			return;
		}
		resetToActualSize();
	};

	const overflowing = natural
		? natural.width * view.scale > box.width + 0.5 || natural.height * view.scale > box.height + 0.5
		: false;
	const canManipulate = !!natural && box.width > 0;

	return (
		<div className="mermaid-canvas" data-mermaid-dark={render.dark ? "true" : undefined}>
			<div className="mermaid-toolbar">
				<CanvasButton tip={t("imageZoomOut")} onClick={() => zoomByStep(-1)} disabled={!canManipulate}>
					<FiZoomOut />
				</CanvasButton>
				<button
					type="button"
					className="mermaid-btn mermaid-zoom"
					data-tip={t("imageActualSize")}
					aria-label={t("imageActualSize")}
					disabled={!canManipulate}
					onClick={resetToActualSize}
				>
					{diagramScalePercent(view.scale)}%
				</button>
				<CanvasButton tip={t("imageZoomIn")} onClick={() => zoomByStep(1)} disabled={!canManipulate}>
					<FiZoomIn />
				</CanvasButton>
				<CanvasButton tip={t("imageFit")} onClick={() => setManual(null)} disabled={!canManipulate || manual === null}>
					<FiMinimize />
				</CanvasButton>
				<span className="mermaid-toolbar-gap" aria-hidden="true" />
				<CanvasButton
					tip={sourceOpen ? t("mermaidHideSource") : t("mermaidViewSource")}
					onClick={() => setSourceOpen((open) => !open)}
				>
					<FiCode />
				</CanvasButton>
				<CanvasButton tip={t("copy")} onClick={() => void copy(code)}>
					{copied ? <FiCheck /> : <FiCopy />}
				</CanvasButton>
				{overlay ? (
					<CanvasButton tip={t("mermaidDownloadSvg")} onClick={() => downloadDiagramSvg(render.svg)}>
						<FiDownload />
					</CanvasButton>
				) : (
					onExpand && (
						<CanvasButton tip={t("fullscreen")} onClick={onExpand}>
							<FiMaximize2 />
						</CanvasButton>
					)
				)}
			</div>

			<div
				ref={viewportRef}
				className="mermaid-canvas-viewport"
				data-dragging={dragging ? "true" : undefined}
				data-pannable={overflowing ? "true" : undefined}
				style={{
					height: overlay ? undefined : inlineHeight,
					// 没放大到溢出时竖直滑动留给页面滚动（手机上别把聊天滚不动）；
					// 放大之后才整体接管指针，拖动才跟手。
					touchAction: overflowing ? "none" : "pan-y",
				}}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={endPointer}
				onPointerCancel={endPointer}
				onDoubleClick={onDoubleClick}
			>
				<div
					className="mermaid-svg"
					style={
						natural
							? {
									width: natural.width,
									height: natural.height,
									transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
								}
							: undefined
					}
					// mermaid.render() 的产物是我们本地从纯文本源码生成的（securityLevel: strict 已净化形状/标签）。
					dangerouslySetInnerHTML={{ __html: render.svg }}
				/>
			</div>

			<div className="mermaid-foot">
				{natural && <span className="mermaid-hint">{t(overlay ? "mermaidZoomHint" : "mermaidPanHint")}</span>}
			</div>

			{sourceOpen && (
				<pre className="mermaid-source">
					<code>{code}</code>
				</pre>
			)}
		</div>
	);
}
