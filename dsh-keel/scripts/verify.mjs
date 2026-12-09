/**
 * 端到端自检：证明「不改 dsh 源码，只靠一个 npm bundle 包就能挂上 host 能力 + 客户端 UI」。
 *
 * 步骤：确保 keeldev profile 存在 → 本地 link 安装插件 → 起一个临时 web 宿主 →
 * 检查 boot graph 里有本包的 entry、bundle 路由能取到、自建路由能回 JSON → 收拾进程。
 *
 * 全程只用临时 profile `keeldev`，不碰用户日常的 `web` profile。
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(here, "..");
const PROFILE = "keeldev";
const PACKAGE_NAME = "dsh-keel-demo";
const home = process.env.DSH_HOME ?? join(homedir(), ".dsh");
const profileDir = join(home, "profiles", PROFILE);
const profileManifest = join(profileDir, "package.json");

const log = (msg) => console.log(`[verify] ${msg}`);

function freePort() {
	return new Promise((res, rej) => {
		const srv = createServer();
		srv.once("error", rej);
		srv.listen(0, "127.0.0.1", () => {
			const port = srv.address().port;
			srv.close(() => res(port));
		});
	});
}

function profileBundles() {
	if (!existsSync(profileManifest)) return [];
	try {
		return JSON.parse(readFileSync(profileManifest, "utf8"))?.dsh?.profile?.bundles ?? [];
	} catch {
		return [];
	}
}

function run(cmd, args, opts = {}) {
	return new Promise((res) => {
		const child = spawn(cmd, args, { cwd: workspace, stdio: ["ignore", "pipe", "pipe"], ...opts });
		let out = "";
		child.stdout?.on("data", (d) => (out += d));
		child.stderr?.on("data", (d) => (out += d));
		child.on("close", (code) => res({ code, out }));
		opts.onSpawn?.(child);
	});
}

/** 用 shipped 的 web 模板把 profile 建出来；建好就杀掉（它同时会把 web 应用跑起来）。 */
async function ensureProfile() {
	if (profileBundles().some((name) => name.includes("dsh-web-app"))) return;
	log(`创建 profile ${PROFILE}（来自默认 web 模板）`);
	let child;
	const done = run("dsh", ["--profile", PROFILE, "--from-default-profile", "web", "--no-open", "--port", "0"], {
		onSpawn: (c) => (child = c),
	});
	const deadline = Date.now() + 120_000;
	while (Date.now() < deadline) {
		if (profileBundles().some((name) => name.includes("dsh-web-app"))) break;
		await new Promise((r) => setTimeout(r, 300));
	}
	child?.kill("SIGTERM");
	await done;
	if (!profileBundles().some((name) => name.includes("dsh-web-app"))) {
		throw new Error(`profile ${PROFILE} 没能建出来，检查 ${profileManifest}`);
	}
}

async function installBundle() {
	log(`pnpm link 安装 ${PACKAGE_NAME}`);
	const { code, out } = await run("dsh", ["plugin", "--profile", PROFILE, "add", "./packages/keel-demo"]);
	if (code !== 0) throw new Error(`dsh plugin add 失败：\n${out}`);
	if (!profileBundles().includes(PACKAGE_NAME)) throw new Error(`安装后 profile 的 bundles 里没有 ${PACKAGE_NAME}`);
}

async function waitForBoot(child) {
	return new Promise((res, rej) => {
		let out = "";
		hostLog = () => out;
		const timer = setTimeout(() => rej(new Error(`宿主没在 90s 内起来：\n${out}`)), 90_000);
		child.stdout.on("data", (d) => {
			out += d;
			const m = out.match(/dsh web: (http:\/\/[^\s]+)/);
			if (m) {
				clearTimeout(timer);
				res(m[1]);
			}
		});
		child.stderr.on("data", (d) => (out += d));
		child.on("exit", (code) => {
			clearTimeout(timer);
			rej(new Error(`宿主提前退出（code ${code}）：\n${out}`));
		});
	});
}

function bootGraph(html) {
	const at = html.indexOf('globalThis["__DSH_BOOT__"]');
	if (at < 0) throw new Error("页面里没有 __DSH_BOOT__");
	const text = html.slice(html.indexOf("{", at));
	let depth = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] === "{") depth += 1;
		else if (text[i] === "}") {
			depth -= 1;
			if (depth === 0) return JSON.parse(text.slice(0, i + 1));
		}
	}
	throw new Error("__DSH_BOOT__ 的 JSON 不完整");
}

let hostLog = () => "";

const port = await freePort();
await ensureProfile();
await installBundle();

log(`启动临时宿主 127.0.0.1:${port}`);
const host = spawn("dsh", ["--profile", PROFILE, "--port", String(port), "--no-open"], {
	cwd: workspace,
	stdio: ["ignore", "pipe", "pipe"],
});
let failed = null;
try {
	const url = await waitForBoot(host);
	const token = new URL(url).searchParams.get("token");

	// token → HttpOnly cookie 的握手：303 + Set-Cookie，之后带 cookie 取页面。
	const first = await fetch(url, { redirect: "manual" });
	if (first.status !== 303) throw new Error(`token 换 cookie 期望 303，得到 ${first.status}`);
	const cookie = first.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");
	const page = await fetch(new URL("/", url), { headers: { cookie } });
	const html = await page.text();

	const graph = bootGraph(html);
	const entry = graph.entries.find((row) => row.id === PACKAGE_NAME);
	if (!entry) throw new Error(`boot graph 里没有 ${PACKAGE_NAME}；entries=${graph.entries.length}`);
	log(`boot graph 命中：${entry.id} inject=${JSON.stringify(entry.inject ?? [])}`);

	const bundle = await fetch(new URL(`/${entry.url}`, url), { headers: { cookie } });
	const code = await bundle.text();
	if (!bundle.ok) throw new Error(`bundle 路由 ${bundle.status}`);
	if (!code.includes("__ModuleLoader__.load")) throw new Error("bundle 内容不是 __ModuleLoader__.load 外壳");
	if (!code.includes(PACKAGE_NAME)) throw new Error("bundle 里没有注册自己的包名");
	log(`bundle 路由 OK（${code.length} 字节）`);

	const api = await fetch(new URL("/keel-demo/status", url), { headers: { cookie } });
	const body = await api.json();
	if (!api.ok || body?.ok !== true) throw new Error(`自建路由没回预期 JSON：${JSON.stringify(body)}`);
	log(`自建 host 路由 OK：${JSON.stringify(body)}`);

	// 插件注册（工具 schema、slot 声明）出错时宿主不会退出，只会打日志：必须主动查。
	const noisy = hostLog()
		.split("\n")
		.filter((line) => /\b(failed|FAILED|cannot|Cannot|error)\b/.test(line));
	if (noisy.length > 0) throw new Error(`宿主日志里有失败行：\n${noisy.join("\n")}`);
	log("宿主日志无失败行");

	const dump = await run("dsh", ["--profile", PROFILE, "--dump-config"]);
	if (!dump.out.includes(PACKAGE_NAME)) throw new Error("--dump-config 里没有本包的行");
	log("--dump-config 命中插件行");

	console.log("\n[verify] PASS：host 半 + client 半 + 组合层全部到位");
} catch (error) {
	failed = error;
	console.error("\n[verify] FAIL:", error?.message ?? error);
} finally {
	host.kill("SIGTERM");
	await new Promise((r) => setTimeout(r, 500));
	host.kill("SIGKILL");
}
process.exit(failed ? 1 : 0);
