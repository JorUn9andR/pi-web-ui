import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useOverlayZIndex } from "../../overlay-stack";

interface TipData {
	text: string;
	risk?: "warn" | "danger";
	recover?: string;
}

/** 零延迟跟随鼠标的设置细节悬浮提示，通过 Portal 挂载到 body 避免被弹窗裁剪或触发横向滚动条。 */
export function CursorTooltip({
	containerRef,
	appearance,
}: {
	containerRef: React.RefObject<HTMLElement | null>;
	appearance: "dark" | "light";
}) {
	const [tip, setTip] = useState<TipData | null>(null);
	const tipRef = useRef<HTMLDivElement>(null);
	const posRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
	const zIndex = useOverlayZIndex(!!tip);

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;

		const positionAt = (clientX: number, clientY: number) => {
			const el = tipRef.current;
			if (!el) return;
			const rect = el.getBoundingClientRect();
			const w = rect.width || 260;
			const h = rect.height || 60;
			const nx = Math.max(10, Math.min(clientX + 14, window.innerWidth - w - 14));
			const ny = Math.max(10, Math.min(clientY + 16, window.innerHeight - h - 14));
			el.style.transform = `translate3d(${nx}px, ${ny}px, 0)`;
		};

		const handleMove = (e: MouseEvent) => {
			const target = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-tip-text]");
			if (!target) {
				setTip((prev) => (prev ? null : prev));
				return;
			}
			const text = target.dataset.tipText || "";
			if (!text) {
				setTip((prev) => (prev ? null : prev));
				return;
			}
			posRef.current = { x: e.clientX, y: e.clientY };
			const risk = target.dataset.tipRisk as "warn" | "danger" | undefined;
			const recover = target.dataset.tipRecover;
			setTip((prev) => {
				if (prev && prev.text === text && prev.risk === risk && prev.recover === recover) return prev;
				return { text, risk, recover };
			});
			positionAt(e.clientX, e.clientY);
		};

		const handleLeave = () => setTip(null);
		const handleScroll = () => setTip(null);

		container.addEventListener("mousemove", handleMove);
		container.addEventListener("mouseleave", handleLeave);
		container.addEventListener("scroll", handleScroll, true);
		return () => {
			container.removeEventListener("mousemove", handleMove);
			container.removeEventListener("mouseleave", handleLeave);
			container.removeEventListener("scroll", handleScroll, true);
		};
	}, [containerRef]);

	useEffect(() => {
		if (!tip || !tipRef.current) return;
		const el = tipRef.current;
		const rect = el.getBoundingClientRect();
		const nx = Math.max(10, Math.min(posRef.current.x + 14, window.innerWidth - (rect.width || 260) - 14));
		const ny = Math.max(10, Math.min(posRef.current.y + 16, window.innerHeight - (rect.height || 60) - 14));
		el.style.transform = `translate3d(${nx}px, ${ny}px, 0)`;
	}, [tip]);

	if (!tip || typeof document === "undefined") return null;

	return createPortal(
		<div ref={tipRef} data-appearance={appearance} className="settings-cursor-tip" style={{ zIndex }} role="tooltip">
			<div className="settings-cursor-tip-text">{tip.text}</div>
			{tip.recover && (
				<div className={`settings-cursor-tip-risk${tip.risk === "danger" ? " is-danger" : ""}`}>{tip.recover}</div>
			)}
		</div>,
		document.body,
	);
}
