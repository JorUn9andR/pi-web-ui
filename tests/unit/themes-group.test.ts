import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listThemes, resolveThemeFile } from "../../server/themes.js";

const BUILTIN_DIR = join(__dirname, "../../themes");
const NON_EXISTENT_USER_DIR = join(__dirname, "../../tests/fixtures/non-existent");

describe("主题分组与默认内置主题测试", () => {
	it("listThemes 能够扫描出默认内置主题 极简行文·丝绸白 与 极简行文·曜石炭灰", () => {
		const themes = listThemes(BUILTIN_DIR, NON_EXISTENT_USER_DIR);
		const byId = new Map(themes.map((t) => [t.id, t]));
		expect(byId.has("flow-silk-light")).toBe(true);
		expect(byId.get("flow-silk-light")?.builtin).toBe(true);
		expect(byId.get("flow-silk-light")?.group).toBe("builtin");
		expect(byId.get("flow-silk-light")?.scheme).toBe("light");
		expect(byId.get("flow-silk-light")?.name).toBe("极简行文 · 丝绸白");

		expect(byId.has("flow-silk-dark")).toBe(true);
		expect(byId.get("flow-silk-dark")?.builtin).toBe(true);
		expect(byId.get("flow-silk-dark")?.group).toBe("builtin");
		expect(byId.get("flow-silk-dark")?.scheme).toBe("dark");
		expect(byId.get("flow-silk-dark")?.name).toBe("极简行文 · 曜石炭灰");

		expect(byId.has("flow-silk-eye")).toBe(true);
		expect(byId.get("flow-silk-eye")?.builtin).toBe(true);
		expect(byId.get("flow-silk-eye")?.group).toBe("builtin");
		expect(byId.get("flow-silk-eye")?.scheme).toBe("light");
		expect(byId.get("flow-silk-eye")?.name).toBe("极简行文 · 护眼松烟");
	});

	it("resolveThemeFile 能解析默认亮暗主题以及用户目录安装的社区主题", () => {
		const light = resolveThemeFile(BUILTIN_DIR, NON_EXISTENT_USER_DIR, "flow-silk-light");
		expect(light).toBeTruthy();
		expect(light).toContain("flow-silk-light.css");
		const dark = resolveThemeFile(BUILTIN_DIR, NON_EXISTENT_USER_DIR, "flow-silk-dark");
		expect(dark).toBeTruthy();
		expect(dark).toContain("flow-silk-dark.css");

		const userDir = mkdtempSync(join(tmpdir(), "pi-user-themes-"));
		try {
			mkdirSync(userDir, { recursive: true });
			writeFileSync(
				join(userDir, "tokyo-night.css"),
				"/* theme-name: Tokyo Night */\n:root { color-scheme: dark; --bg: #1a1b26; }\n",
				"utf8",
			);
			const themes = listThemes(BUILTIN_DIR, userDir);
			const community = themes.find((t) => t.id === "tokyo-night");
			expect(community).toBeTruthy();
			expect(community?.builtin).toBe(false);
			expect(community?.scheme).toBe("dark");
			expect(resolveThemeFile(BUILTIN_DIR, userDir, "tokyo-night")).toBe(join(userDir, "tokyo-night.css"));
		} finally {
			rmSync(userDir, { recursive: true, force: true });
		}
	});
});
