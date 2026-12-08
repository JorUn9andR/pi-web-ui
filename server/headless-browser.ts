import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnChild, type SpawnedChild } from "./spawn-child.js";
import type { PageCallRequest, PageCallResult } from "../packages/keel/src/contracts/page.js";

const IDLE_CLOSE_MS = 5 * 60_000;
const LAUNCH_TIMEOUT_MS = 15_000;

interface CdpTarget {
	id: string;
	type: string;
	title: string;
	url: string;
	webSocketDebuggerUrl?: string;
}

function findLocalChromiumExecutable(): string | undefined {
	const envPath = process.env.BROWSER_EXECUTABLE?.trim();
	if (envPath && existsSync(envPath)) return envPath;
	const candidates =
		process.platform === "darwin"
			? [
					"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
					"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
					"/Applications/Chromium.app/Contents/MacOS/Chromium",
					"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
				]
			: process.platform === "win32"
				? [
						"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
						"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
						"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
						"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
					]
				: [
						"/usr/bin/google-chrome",
						"/usr/bin/google-chrome-stable",
						"/usr/bin/chromium",
						"/usr/bin/chromium-browser",
						"/usr/bin/microsoft-edge",
					];
	return candidates.find((p) => existsSync(p));
}

class CdpSession {
	private ws: WebSocket;
	private seq = 0;
	private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	private readonly opened: Promise<void>;

	constructor(wsUrl: string) {
		this.ws = new WebSocket(wsUrl);
		this.opened = new Promise<void>((resolve, reject) => {
			this.ws.addEventListener("open", () => resolve(), { once: true });
			this.ws.addEventListener("error", () => reject(new Error("CDP WebSocket connection failed")), { once: true });
		});
		this.ws.addEventListener("message", (ev) => {
			try {
				const data = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
				if (typeof data.id !== "number") return;
				const entry = this.pending.get(data.id);
				if (!entry) return;
				this.pending.delete(data.id);
				if (data.error) entry.reject(new Error(data.error.message || "CDP error"));
				else entry.resolve(data.result);
			} catch {}
		});
		this.ws.addEventListener("close", () => {
			for (const entry of this.pending.values()) entry.reject(new Error("CDP connection closed"));
			this.pending.clear();
		});
	}

	async send<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
		await this.opened;
		const id = ++this.seq;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`CDP ${method} timed out (${timeoutMs}ms)`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve(v as T);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	close(): void {
		try {
			this.ws.close();
		} catch {}
	}
}

/**
 * 零依赖服务端无头浏览器兜底（直接拉起本机 Chrome / Edge / Chromium 并通过原生 CDP 通信）：
 * 当后台任务（如 `scheduler:`）调用 `browser_page` 且当前没有任何在线桌面端/浏览器连接时启用，
 * 按需懒启动，空闲 5 分钟自动关闭。
 */
export class HeadlessBrowserFallback {
	private proc: SpawnedChild | null = null;
	private port = 0;
	private userDataDir = "";
	private launchPromise: Promise<number> | null = null;
	private activeTargetId = "";
	private readonly sessions = new Map<string, CdpSession>();
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private executableUsed = "";

	private armIdleClose(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => {
			void this.close();
		}, IDLE_CLOSE_MS);
		this.idleTimer.unref?.();
	}

	private async ensureLaunched(): Promise<number> {
		if (this.proc && !this.proc.child.killed && this.port > 0) {
			this.armIdleClose();
			return this.port;
		}
		if (this.launchPromise) return this.launchPromise;

		this.launchPromise = new Promise<number>((resolve, reject) => {
			const executable = findLocalChromiumExecutable();
			if (!executable) {
				reject(new Error("未在本机找到 Chrome / Edge / Chromium 可执行文件，且当前没有在线桌面端连接"));
				return;
			}
			this.executableUsed = executable;
			const dir = mkdtempSync(join(tmpdir(), "keel-headless-"));
			this.userDataDir = dir;
			const args = [
				"--headless=new",
				"--remote-debugging-port=0",
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-gpu",
				"--no-sandbox",
				"--disable-dev-shm-usage",
				`--user-data-dir=${dir}`,
				"about:blank",
			];
			const spawned = spawnChild({ cmd: executable, args, stdio: ["ignore", "ignore", "pipe"] });
			this.proc = spawned;
			const child = spawned.child;
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				void this.close();
				reject(new Error("启动本机无头浏览器超时"));
			}, LAUNCH_TIMEOUT_MS);

			child.stderr?.on("data", (chunk: Buffer) => {
				if (settled) return;
				const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(chunk.toString("utf8"));
				if (!m) return;
				settled = true;
				clearTimeout(timer);
				this.port = Number(m[1]);
				this.armIdleClose();
				resolve(this.port);
			});

			child.once("error", (err) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				void this.close();
				reject(err);
			});

			child.once("exit", () => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					reject(new Error("本机无头浏览器启动后立即退出"));
				}
				this.proc = null;
				this.port = 0;
			});
		}).finally(() => {
			this.launchPromise = null;
		});

		return this.launchPromise;
	}

	private async listTargets(): Promise<CdpTarget[]> {
		const port = await this.ensureLaunched();
		const res = await fetch(`http://127.0.0.1:${port}/json/list`);
		const all = (await res.json()) as CdpTarget[];
		return all.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
	}

	private async createTarget(url = "about:blank"): Promise<CdpTarget> {
		const port = await this.ensureLaunched();
		const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
		if (res.ok) return (await res.json()) as CdpTarget;
		const fallback = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`);
		return (await fallback.json()) as CdpTarget;
	}

	private async sessionFor(target?: string, createIfEmpty = false): Promise<{ info: CdpTarget; cdp: CdpSession }> {
		let targets = await this.listTargets();
		if (targets.length === 0 && createIfEmpty) {
			targets = [await this.createTarget("about:blank")];
		}
		if (targets.length === 0) {
			throw new Error("无头浏览器当前没有打开的页面，请先调用 goto(url)");
		}
		const picked =
			(target ? targets.find((t) => t.id === target || t.url === target || t.url.startsWith(target)) : undefined) ??
			(this.activeTargetId ? targets.find((t) => t.id === this.activeTargetId) : undefined) ??
			targets[0]!;
		this.activeTargetId = picked.id;
		let cdp = this.sessions.get(picked.id);
		if (!cdp) {
			cdp = new CdpSession(picked.webSocketDebuggerUrl!);
			this.sessions.set(picked.id, cdp);
		}
		return { info: picked, cdp };
	}

	private async evalInPage<T = unknown>(cdp: CdpSession, expression: string, timeoutMs = 30_000): Promise<T> {
		const res = await cdp.send<{
			result?: { value?: T };
			exceptionDetails?: { text?: string; exception?: { description?: string } };
		}>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
		if (res.exceptionDetails) {
			throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Page script error");
		}
		return res.result?.value as T;
	}

	async handle(req: PageCallRequest, signal: { aborted?: boolean }): Promise<PageCallResult> {
		if (signal?.aborted) return { ok: false, error: "Page call aborted" };
		try {
			const args = (req.args ?? {}) as Record<string, unknown>;
			const timeout = typeof req.timeoutMs === "number" ? req.timeoutMs : 30_000;
			const op = req.op;

			if (op === "status") {
				const targets = await this.listTargets();
				return {
					ok: true,
					result: {
						connected: true,
						mode: "headless",
						tabs: targets.length,
						executable: this.executableUsed,
					},
				};
			}

			if (op === "pages") {
				const targets = await this.listTargets();
				return {
					ok: true,
					result: {
						mode: "headless",
						pages: targets.map((t, idx) => ({
							tabId: t.id,
							url: t.url,
							title: t.title,
							active: t.id === this.activeTargetId || (idx === 0 && !this.activeTargetId),
						})),
					},
				};
			}

			if (op === "goto") {
				const url = String(args.url ?? "").trim();
				if (!url) return { ok: false, error: "goto 需要提供 url" };
				const { cdp } = await this.sessionFor(req.target, true);
				await cdp.send("Page.enable", {}, timeout);
				await cdp.send("Page.navigate", { url }, timeout);
				// 等待 DOM 就绪
				await this.evalInPage(
					cdp,
					`new Promise((resolve) => {
						if (document.readyState === 'complete' || document.readyState === 'interactive') return resolve(true);
						const done = () => resolve(true);
						document.addEventListener('DOMContentLoaded', done, { once: true });
						setTimeout(done, 5000);
					})`,
					timeout,
				);
				const meta = await this.evalInPage<{ url: string; title: string }>(
					cdp,
					"({ url: location.href, title: document.title })",
					timeout,
				);
				return { ok: true, result: meta };
			}

			const { cdp } = await this.sessionFor(req.target, false);

			if (op === "read") {
				const what = String(args.what ?? "text");
				const selector = typeof args.selector === "string" ? args.selector.trim() : "";
				const all = args.all === true;
				const result = await this.evalInPage(
					cdp,
					`(() => {
						const what = ${JSON.stringify(what)};
						const sel = ${JSON.stringify(selector)};
						const all = ${JSON.stringify(all)};
						if (what === 'url') return { url: location.href };
						if (what === 'title') return { title: document.title };
						if (what === 'query' && sel) {
							const els = Array.from(document.querySelectorAll(sel));
							const items = (all ? els : els.slice(0, 1)).map((el) => (el.innerText || el.textContent || '').trim());
							return { count: els.length, items };
						}
						if (what === 'html') {
							if (sel) {
								const el = document.querySelector(sel);
								if (!el) throw new Error('Element not found: ' + sel);
								return { html: el.innerHTML };
							}
							return { html: document.documentElement.outerHTML };
						}
						if (sel) {
							const el = document.querySelector(sel);
							if (!el) throw new Error('Element not found: ' + sel);
							return { url: location.href, title: document.title, text: el.innerText || el.textContent || '' };
						}
						return { url: location.href, title: document.title, text: document.body ? document.body.innerText : '' };
					})()`,
					timeout,
				);
				return { ok: true, result };
			}

			if (op === "click") {
				const selector = String(args.selector ?? "").trim();
				if (!selector) return { ok: false, error: "click 需要提供 selector" };
				const index = typeof args.index === "number" && args.index >= 0 ? Math.floor(args.index) : 0;
				await this.evalInPage(
					cdp,
					`(() => {
						const els = document.querySelectorAll(${JSON.stringify(selector)});
						const el = els[${index}];
						if (!el) throw new Error('Element not found');
						el.click();
						return true;
					})()`,
					timeout,
				);
				return { ok: true, result: { clicked: selector, index } };
			}

			if (op === "type") {
				const selector = String(args.selector ?? "").trim();
				const text = String(args.text ?? "");
				if (!selector) return { ok: false, error: "type 需要提供 selector" };
				await this.evalInPage(
					cdp,
					`(() => {
						const el = document.querySelector(${JSON.stringify(selector)});
						if (!el) throw new Error('Element not found');
						el.focus();
						el.value = ${JSON.stringify(text)};
						el.dispatchEvent(new Event('input', { bubbles: true }));
						el.dispatchEvent(new Event('change', { bubbles: true }));
						return true;
					})()`,
					timeout,
				);
				return { ok: true, result: { typed: selector } };
			}

			if (op === "scroll") {
				const selector = typeof args.selector === "string" ? args.selector.trim() : "";
				await this.evalInPage(
					cdp,
					selector
						? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.scrollIntoView({ block: 'center' }); })()`
						: `window.scrollBy(0, Math.floor(window.innerHeight * 0.8))`,
					timeout,
				);
				return { ok: true, result: { scrolled: selector || "window" } };
			}

			if (op === "wait") {
				const selector = typeof args.selector === "string" ? args.selector.trim() : "";
				const text = typeof args.text === "string" ? args.text : "";
				if (!selector && !text) return { ok: false, error: "wait 需要提供 selector 或 text" };
				await this.evalInPage(
					cdp,
					`new Promise((resolve, reject) => {
						const sel = ${JSON.stringify(selector)};
						const needle = ${JSON.stringify(text)};
						const deadline = Date.now() + ${timeout};
						const check = () => {
							if (sel && document.querySelector(sel)) return resolve({ matched: sel });
							if (needle && (document.body?.innerText || '').includes(needle)) return resolve({ matchedText: needle });
							if (Date.now() >= deadline) return reject(new Error('Wait timed out'));
							setTimeout(check, 150);
						};
						check();
					})`,
					timeout + 1000,
				);
				return { ok: true, result: selector ? { matched: selector } : { matchedText: text } };
			}

			if (op === "eval") {
				const code = String(args.code ?? "");
				if (!code.trim()) return { ok: false, error: "eval 需要提供 code" };
				const value = await this.evalInPage(cdp, code, timeout);
				return { ok: true, result: { value } };
			}

			if (op === "shot") {
				const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" }, timeout);
				return {
					ok: true,
					result: {
						image: {
							dataUrl: `data:image/png;base64,${shot.data}`,
							mimeType: "image/png",
						},
					},
				};
			}

			if (op === "snapshot") {
				const snap = await this.evalInPage(
					cdp,
					"({ title: document.title, url: location.href, text: (document.body ? document.body.innerText : '').slice(0, 8000) })",
					timeout,
				);
				return { ok: true, result: snap };
			}

			return { ok: false, error: `无头浏览器不支持操作：${op}` };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	}

	async close(): Promise<void> {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		for (const s of this.sessions.values()) s.close();
		this.sessions.clear();
		const spawned = this.proc;
		this.proc = null;
		this.port = 0;
		this.activeTargetId = "";
		if (spawned) {
			await spawned.stop().catch(() => {});
		}
		const dir = this.userDataDir;
		this.userDataDir = "";
		if (dir) {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {}
		}
	}
}
