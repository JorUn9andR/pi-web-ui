/**
 * dsh-keel 构建：一个包产出两个半。
 *
 * - host 半 → dist/index.js（ESM，Node 侧 import，零外部依赖）
 * - client 半 → dist/client.js（必须包成 `window.__ModuleLoader__.load({id, factory})`，
 *   否则宿主会报 "loaded without registering … via __ModuleLoader__.load"）
 *
 * client 半只允许 require() 平台 seed 模块；这份白名单抄自 dsh web 前端 dist 的实际表，
 * 与 packages/client/modules 的 staticModules 保持一致。
 */
import { readdirSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "..");
const watch = process.argv.includes("--watch");

/** 平台单例：由 dsh web 前端自己提供实例，插件只能用、不能自带副本。 */
const PLATFORM_SEEDS = [
	"react",
	"react-dom",
	"react/jsx-runtime",
	"react-dom/client",
	"@deepseek-ai/cordis",
	"@deepseek-ai/dsh-client-modules",
	"@deepseek-ai/dsh-client-store",
	"@deepseek-ai/dsh-client-ui-slots",
	"@deepseek-ai/dsh-client-ui-primitives",
	"@deepseek-ai/dsh-client-ui-renderer",
	"@deepseek-ai/dsh-client-ui-chat",
	"@deepseek-ai/dsh-client-ui-conversation",
	"@deepseek-ai/dsh-client-ui-session",
	"@deepseek-ai/dsh-client-ui-layout",
	"@deepseek-ai/dsh-client-ui-dockkit",
	"@deepseek-ai/dsh-api-session-controller",
];

async function loadEsbuild() {
	try {
		return await import("esbuild");
	} catch {
		// 允许复用外层仓库已装好的 esbuild（本工作区不强制自己 npm install）。
		const hoisted = resolve(workspace, "..", "node_modules", "esbuild", "lib", "main.js");
		if (existsSync(hoisted)) return await import(hoisted);
		throw new Error("找不到 esbuild：在 dsh-keel/ 里 npm i -D esbuild，或复用上层仓库的 node_modules。");
	}
}

const esbuild = await loadEsbuild();

/** client 半的外壳：等价于 dsh 自带包 lib/client.js 的第一层。 */
function clientShell(id, code) {
	return `window.__ModuleLoader__.load({id:${JSON.stringify(id)},factory:require=>{var module={exports:{}};var exports=module.exports;${code}\nreturn module.exports}});\n`;
}

function readPackages() {
	const dir = join(workspace, "packages");
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "package.json")))
		.map((entry) => {
			const root = join(dir, entry.name);
			const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
			return { root, manifest };
		});
}

async function buildOne({ root, manifest }) {
	const outdir = join(root, "dist");
	mkdirSync(outdir, { recursive: true });

	const hostEntry = join(root, "src/index.ts");
	const clientEntry = join(root, "src/client/index.tsx");
	const jobs = [];

	if (existsSync(hostEntry)) {
		jobs.push(
			esbuild.build({
				entryPoints: [hostEntry],
				outfile: join(outdir, "index.js"),
				bundle: true,
				format: "esm",
				platform: "node",
				target: "node22",
				sourcemap: false,
				logLevel: "warning",
			}),
		);
	}

	if (existsSync(clientEntry)) {
		jobs.push(
			esbuild
				.build({
					entryPoints: [clientEntry],
					outfile: join(outdir, "client.raw.js"),
					bundle: true,
					format: "cjs",
					platform: "browser",
					target: "es2022",
					jsx: "automatic",
					external: PLATFORM_SEEDS,
					// CSS 作为文本内联进 JS，由 apply() 里的 ctx.effect 挂 <style data-plugin-css>。
					loader: { ".css": "text" },
					// 不压缩也不出 sourcemap：包了外壳后行号会漂移，raw map 反而误导；
					// 保留可读标识符就够 devtools 直接读了。
					minify: false,
					sourcemap: false,
					logLevel: "warning",
					write: false,
				})
				.then((result) => {
					writeFileSync(join(outdir, "client.js"), clientShell(manifest.name, result.outputFiles[0].text));
				}),
		);
	}

	await Promise.all(jobs);
	console.log(`[dsh-keel] built ${manifest.name} → ${outdir}`);
}

const packages = readPackages();
if (packages.length === 0) {
	console.error("[dsh-keel] packages/ 下没有可构建的包");
	process.exit(1);
}

for (const pkg of packages) await buildOne(pkg);

if (watch) {
	console.log("[dsh-keel] watch 模式：改动后请 dsh web 页面刷新（客户端 bundle 由 /plugins 路由按 rev 重新取）");
	const { watch: watchFs } = await import("node:fs");
	for (const pkg of packages) {
		let timer = null;
		watchFs(join(pkg.root, "src"), { recursive: true }, () => {
			clearTimeout(timer);
			timer = setTimeout(() => buildOne(pkg).catch((err) => console.error(err)), 120);
		});
	}
}
