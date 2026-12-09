import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readStylesCss } from "./helpers/styles-css.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const SHELL_SRC = read("web/src/app/WorkspaceShell.tsx");
const CHAT_INPUT_SRC = read("web/src/components/ChatInput.tsx");
const CHIPS_SRC = read("web/src/features/composer/ComposerAttachmentChips.tsx");
const RESIZE_SRC = read("web/src/features/composer/use-composer-resize.ts");
const CSS = readStylesCss(join(ROOT, "web/src/styles.css")).replace(/^\t/gm, "");

/**
 * 回归：粘贴图片时芯片「先跑到左边再瞬移」。
 *
 * 真因不是动画——进行中的上传（`attachmentProgress`）曾被渲染成 WorkspaceShell 里一个裸
 * `role="status"` 流内块：它在消息区、没有输入区的 `--chat-inset` 水平内衬，也没计进
 * `--composer-strip`。于是「image.png」先贴聊天列左缘（侧栏收起时就是窗口最左），
 * 图片准备好、芯片出现在输入框上方时再瞬移一次。
 *
 * 结论：进行中的上传只能是附件行（`.attach-row`）里的 pending 芯片——与成品芯片同一行、
 * 同一锚点，原地从「准备中」变成「可发送」。
 */
describe("进行中的上传住在输入框的附件行里（不另起一行）", () => {
	it("WorkspaceShell 不再把上传进度渲染成消息区的一行，只把它传给输入框", () => {
		expect(SHELL_SRC).not.toMatch(/Object\.entries\(attachmentProgress\)\.map\([^)]*\)\s*=>\s*\(\s*<div/);
		expect(SHELL_SRC).toMatch(/pendingUploads=\{pendingUploads\}/);
		// 引用必须稳定：ChatInput 是 memo，每次 render 新建数组会让整棵输入区每帧重渲。
		expect(SHELL_SRC).toMatch(/const pendingUploads = useMemo\(/);
	});

	it("ChatInput 把 pendingUploads 交给附件行，并让带子量到这一行", () => {
		expect(CHAT_INPUT_SRC).toContain("pendingUploads={pendingUploads}");
		expect(CHAT_INPUT_SRC).toMatch(/pendingUploadsCount:\s*pendingUploads\?\.length \?\? 0/);
		expect(RESIZE_SRC).toMatch(/pendingUploadsCount/);
		// 只有附件行首次出现（此时没有任何成品附件）时，靠这个依赖才会重测带子高度。
		expect(RESIZE_SRC).toMatch(/\}, \[attachmentsCount, pendingUploadsCount, [^\]]*\]\);/);
	});

	it("pending 芯片渲染在 .attach-row 之内，且与成品芯片同几何", () => {
		const rowStart = CHIPS_SRC.indexOf('className="attach-row"');
		expect(rowStart, "附件行的根节点必须还是 .attach-row").toBeGreaterThan(-1);
		const pendingAt = CHIPS_SRC.indexOf("pending.map(");
		expect(pendingAt, "pending 芯片必须在附件行里渲染").toBeGreaterThan(rowStart);
		expect(CHIPS_SRC).toMatch(/className="attach-chip is-pending"/);
		expect(CHIPS_SRC).toContain('className="attach-progress"');

		const pendingChip = /\.attach-chip\.is-pending\s*\{([^}]*)\}/.exec(CSS);
		expect(pendingChip, "styles.css 缺少 .attach-chip.is-pending").not.toBeNull();
		expect(pendingChip![1]).toMatch(/background:\s*color-mix\(in srgb,[^;]+,\s*var\(--bg-elev\)\)/);
		expect(CSS).toMatch(/\.attach-progress\s*\{[^}]*width:\s*\d+px/);
	});
});
