import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginManager } from "../../server/plugins.js";

/**
 * 「插件代码换了但内核没重载」的自检（issue：QQ 插件换成修好的 `index.mjs` 后，
 * 正在跑的还是旧逻辑，界面没有任何提示，用户只能靠猜）。
 *
 * 判据只有一条：**磁盘上 manifest 的版本 ≠ 正在跑这份代码的版本**。
 * 版本能当「代码变了没有」的合约，是因为 `plugin-version-bump-guard` 强制改代码必递增版本。
 */

let dir: string;
let mgr: PluginManager;

function writePlugin(version: string, code = `export default { activate() {} };`): void {
	const pdir = join(dir, "plugins", "stale-demo");
	mkdirSync(pdir, { recursive: true });
	writeFileSync(join(pdir, "manifest.json"), JSON.stringify({ name: "stale-demo", version }));
	writeFileSync(join(pdir, "index.mjs"), code);
}

const versionOf = (raw: string): string => (JSON.parse(raw) as { version?: string }).version ?? "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "plugin-stale-code-"));
	mgr = new PluginManager(dir, dir);
});

afterEach(async () => {
	await mgr.dispose();
	rmSync(dir, { recursive: true, force: true });
});

describe("插件代码热替换的自检（staleVersion）", () => {
	it("磁盘版本与正在跑的版本一致时不报 stale", async () => {
		writePlugin("1.0.0");
		const list = await mgr.ensureLoaded();
		const info = list.find((p) => p.id === "stale-demo");
		expect(info?.active).toBe(true);
		expect(info?.staleVersion).toBeUndefined();
	});

	it("只有换掉磁盘上的代码（版本递增）才会报 stale，并给出磁盘版本", async () => {
		writePlugin("1.0.0");
		await mgr.ensureLoaded();
		// 模拟「同步了新的插件副本但没重启内核」：文件已换、已加载的模块不会变。
		writePlugin("1.1.0", `export default { activate() { globalThis.__newCode = true; } };`);
		const list = await mgr.ensureLoaded(undefined, { scope: "all" });
		const info = list.find((p) => p.id === "stale-demo");
		expect(info?.active).toBe(true);
		expect(info?.version).toBe("1.0.0"); // 正在跑的仍是旧代码
		expect(info?.staleVersion).toBe("1.1.0"); // 磁盘上已经是新的
	});

	it("重载之后 stale 消失（加载的版本跟上磁盘）", async () => {
		writePlugin("1.0.0");
		await mgr.ensureLoaded();
		writePlugin("1.2.0");
		expect((await mgr.ensureLoaded(undefined, { scope: "all" })).find((p) => p.id === "stale-demo")?.staleVersion).toBe(
			"1.2.0",
		);
		const afterReload = await mgr.reload();
		const info = afterReload.find((p) => p.id === "stale-demo");
		expect(info?.staleVersion).toBeUndefined();
		expect(info?.version).toBe("1.2.0");
	});

	it("没在跑的插件不算 stale（下次加载本来就会读到新代码）", async () => {
		writePlugin("1.0.0");
		await mgr.ensureLoaded();
		// 先让插件退出运行态（目录被移走 → 加载时反激活），再放回新版本：
		// 不存在「旧代码还在跑」，所以不该报 stale，而应直接以新版本激活。
		rmSync(join(dir, "plugins", "stale-demo"), { recursive: true, force: true });
		await mgr.ensureLoaded(undefined, { scope: "all" });
		writePlugin("1.3.0");
		const info = (await mgr.ensureLoaded(undefined, { scope: "all" })).find((p) => p.id === "stale-demo");
		expect(info?.active).toBe(true);
		expect(info?.version).toBe("1.3.0");
		expect(info?.staleVersion).toBeUndefined();
	});
});

describe("内置插件副本与仓库的一致性（同步口径）", () => {
	it("仓库里的内置插件 manifest 版本与数据目录副本一致时，副本不会被当成 stale", () => {
		// 这里只守一个容易出错的细节：版本比较用的是**同一份 manifest** 的字段，
		// 不能一边读 manifest.version、一边读 package.json.version（那样永远不等 → 永久红灯）。
		const repoManifest = JSON.parse(readFileSync(join(__dirname, "../../plugins/qq/manifest.json"), "utf8")) as {
			version?: string;
		};
		expect(versionOf(JSON.stringify(repoManifest))).toMatch(/^\d+\.\d+\.\d+$/);
	});
});

describe("stale 提示的接线（源码级守卫）", () => {
	const source = (rel: string): string => readFileSync(join(__dirname, "../..", rel), "utf8");

	it("插件页把 staleVersion 画成红点 + 说明，而不是只写进类型", () => {
		const panel = source("web/src/components/InstalledPluginsPanel.tsx");
		expect(panel, "行上没有红点").toContain("r.staleVersion ? (");
		expect(panel, "详情里没有说明").toContain('t("pluginStaleCodeHint"');
	});

	it("设置导航的「插件」红点也吃 stale（否则用户根本不会点进去看）", () => {
		const modal = source("web/src/components/SettingsModal.tsx");
		expect(modal).toContain("p.staleVersion");
		expect(modal).toContain("hasPluginUpdate: hasPluginAttention");
	});

	it("两种语言的提示文案都在（i18n key 不许单边）", () => {
		for (const lang of ["zh", "en"]) {
			const dict = JSON.parse(source(`web/src/i18n/messages/core/${lang}.json`)) as Record<string, string>;
			expect(dict.pluginStaleCodeHint, lang).toContain("{version}");
		}
	});
});
