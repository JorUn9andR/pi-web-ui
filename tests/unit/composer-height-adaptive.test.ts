import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHAT_INPUT_SRC = readFileSync(join(ROOT, "web/src/components/ChatInput.tsx"), "utf8");
const RESIZE_SRC = readFileSync(join(ROOT, "web/src/features/composer/use-composer-resize.ts"), "utf8");
const CHAT_SCROLL_SRC = readFileSync(join(ROOT, "web/src/components/use-chat-scroll.ts"), "utf8");
const VIEWPORT_BRIDGE_SRC = readFileSync(join(ROOT, "web/src/transcript-viewport.ts"), "utf8");
/** 去掉注释再断言：说明里可以写 `scrollTop`，代码里不行。 */
const stripped = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

describe("输入框高度自适应与手动拉高交互规则", () => {
	it("COMPOSER_MAX_H 必须是有安全保护的紧凑值（<=360px），绝不能是 720px 遮挡正文", () => {
		const match = /const\s+COMPOSER_MAX_H\s*=\s*(\d+);/.exec(CHAT_INPUT_SRC);
		expect(match, "ChatInput.tsx 中必须定义 COMPOSER_MAX_H").not.toBeNull();
		const maxH = Number(match![1]);
		expect(maxH).toBeLessThanOrEqual(360);
		expect(maxH).toBeGreaterThanOrEqual(240);
	});

	it("必须定义安全视口截断函数 getComposerSafeMaxH() 防止在大屏或小屏上遮蔽正文", () => {
		expect(RESIZE_SRC).toContain("function getComposerSafeMaxH(");
		expect(RESIZE_SRC).toContain("window.innerHeight");
	});

	it("手动拖拽拉高后必须固定高度（不自适应），最低高度开始写才自适应", () => {
		expect(RESIZE_SRC).toContain("isManualFixed");
		expect(RESIZE_SRC).toMatch(/if\s*\(isManualFixed\)\s*\{\s*h\s*=\s*Math\.min\(composerH,\s*maxCap\);/);
		expect(RESIZE_SRC).toMatch(/h\s*=\s*Math\.min\(Math\.max\(naturalH,\s*COMPOSER_MIN_H\),\s*maxCap\);/);
	});

	it("拖拽回最低高度时必须自动解除固定，恢复最低高度自适应并清除持久化", () => {
		expect(CHAT_INPUT_SRC).toContain("next <= COMPOSER_MIN_H + 4");
		expect(CHAT_INPUT_SRC).toContain("localStorage.removeItem(COMPOSER_H_KEY)");
	});

	it("手柄必须具备悬浮提示（.composer-resize-tip），提示双击复位自适应与状态区分", () => {
		expect(CHAT_INPUT_SRC).toContain('className="composer-resize-tip"');
		expect(CHAT_INPUT_SRC).toContain('t("composerResizeFixed")');
		expect(CHAT_INPUT_SRC).toContain('t("composerResize")');
	});

	it("[核心防护] 输入框只管自己的高度，绝不去写消息区的 scrollTop（issue #1152）", () => {
		// 向上翻着看历史打字时，输入框长高把消息区挤矮——正文必须原地不动。
		// 从输入框侧补偿 scrollTop 等于替用户宣告「他还在看底部」，每折一行就把正文往上拽一行。
		const resizeCode = stripped(RESIZE_SRC);
		expect(resizeCode).not.toMatch(/scrollTop/);
		expect(resizeCode).not.toMatch(/querySelector/);
		expect(resizeCode).not.toMatch(/\.messages\b/);
		// 只报一声「刚量过身高」，正文去向由消息区定。
		expect(resizeCode).toMatch(/noteComposerResize\(\)/);
	});

	it("输入框量身高之后的滚动归消息区一处，且只认它自己的贴底状态", () => {
		const scrollCode = stripped(CHAT_SCROLL_SRC);
		expect(scrollCode).toMatch(
			/shouldFollowViewportShrink\(\{ stuck: stickRef\.current, escaped: escapedRef\.current \}\)/,
		);
		expect(scrollCode).toMatch(/registerTranscriptViewportSink\(followComposerResize\)/);
		// 贴底就重新贴底（顺带抹平量身高时 `height:auto` 瞬时塔缩夹掉的几像素），否则一个像素不写。
		expect(scrollCode.match(/followComposerResize = useCallback/g)?.length).toBe(1);
		expect(scrollCode).toMatch(/pinToBottom\(\);/);
		expect(VIEWPORT_BRIDGE_SRC).toMatch(/export function noteComposerResize/);
	});
});
