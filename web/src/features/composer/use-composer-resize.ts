import { useEffect, useRef, useState, type RefObject } from "react";
import { noteComposerResize } from "../../transcript-viewport";

export const COMPOSER_MIN_H = 40;
export const COMPOSER_H_KEY = "pi-web-ui:composer-height";

export function getComposerSafeMaxH(maxH: number): number {
	if (typeof window === "undefined") return maxH;
	return Math.max(160, Math.min(maxH, Math.floor(window.innerHeight * 0.42)));
}

export interface UseComposerResizeOptions {
	maxH: number;
	text: string;
	attachmentsCount: number;
	/** 进行中的上传也算带子里的一行（与附件同一行），行首次出现时同样要重测。 */
	pendingUploadsCount: number;
	quickPhrasesEnabled: boolean;
	quickPhrasesCount: number;
	taRef: RefObject<HTMLTextAreaElement | null>;
	composerRef: RefObject<HTMLDivElement | null>;
	attachRowRef: RefObject<HTMLDivElement | null>;
	quickRowRef: RefObject<HTMLDivElement | null>;
	/** 会话 recap 行；关闭功能时元素不存在，靠 `recapEnabled` 触发重测。 */
	recapRowRef: RefObject<HTMLDivElement | null>;
	recapEnabled: boolean;
}

export function useComposerResize({
	maxH,
	text,
	attachmentsCount,
	pendingUploadsCount,
	quickPhrasesEnabled,
	quickPhrasesCount,
	taRef,
	composerRef,
	attachRowRef,
	quickRowRef,
	recapRowRef,
	recapEnabled,
}: UseComposerResizeOptions) {
	const [composerH, setComposerH] = useState<number | null>(() => {
		try {
			const v = Number(localStorage.getItem(COMPOSER_H_KEY));
			if (Number.isFinite(v) && v > COMPOSER_MIN_H + 4) {
				return Math.min(v, maxH);
			}
		} catch {}
		return null;
	});
	const dragResizeRef = useRef<{ startY: number; startH: number; next: number | null } | null>(null);

	useEffect(() => {
		const ta = taRef.current;
		const box = composerRef.current;
		if (!ta || !box) return;

		const maxCap = getComposerSafeMaxH(maxH);
		ta.style.maxHeight = `${maxCap}px`;

		const isManualFixed = composerH != null && composerH > COMPOSER_MIN_H + 4;
		let h: number;

		ta.style.height = "auto";
		const naturalH = ta.scrollHeight;

		if (isManualFixed) {
			h = Math.min(composerH, maxCap);
		} else {
			h = Math.min(Math.max(naturalH, COMPOSER_MIN_H), maxCap);
		}

		ta.style.height = `${h}px`;
		ta.style.overflowY = naturalH > h ? "auto" : "hidden";

		// 这里只管「输入框多高」。长高把消息区挤矮是布局事实，但正文该不该跟着走不归输入框定：
		// 只报一声「刚量过身高」，由消息区按自己的贴底状态决定（贴底就重新贴底，否则一个像素不动）。
		// 输入框无权替用户宣告「他还在看底部」——向上翻着看历史打字时，那会一行一行把人拽走（issue #1152）。
		noteComposerResize();
	}, [text, composerH, maxH]);

	useEffect(() => {
		// 输入框上方的带子只有一个单源：recap / 附件 / 快捷短语，谁在就量谁，
		// 相邻间距 6px 与 CSS 的 margin-bottom 对齐（`--composer-strip` 由它算出来）。
		const rows = [recapRowRef.current, attachRowRef.current, quickRowRef.current].filter(
			(el): el is HTMLDivElement => el !== null,
		);
		const root = document.documentElement;
		if (rows.length === 0) {
			root.style.removeProperty("--quick-row-h");
			return;
		}
		const apply = () => {
			const total = rows.reduce((n, el) => n + el.offsetHeight, 0) + Math.max(0, rows.length - 1) * 6;
			root.style.setProperty("--quick-row-h", `${total}px`);
		};
		apply();
		const ro = new ResizeObserver(apply);
		for (const el of rows) ro.observe(el);
		return () => {
			ro.disconnect();
			root.style.removeProperty("--quick-row-h");
		};
	}, [attachmentsCount, pendingUploadsCount, quickPhrasesEnabled, quickPhrasesCount, recapEnabled]);

	return {
		composerH,
		setComposerH,
		dragResizeRef,
	};
}
