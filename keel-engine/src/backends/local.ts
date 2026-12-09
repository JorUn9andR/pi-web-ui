import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import type { PluginDef } from "../kernel/types.js";
import type { DirEntry, ExecOptions, ExecResult, ExecutionBackend } from "./types.js";

/** 与旧 pi 引擎 `server/bash-timeout.ts` 对齐：默认 120s，可用 `KEEL_BASH_TIMEOUT_SEC` 覆盖，上限 3600s。 */
const DEFAULT_BASH_TIMEOUT_SEC = 120;
const MAX_BASH_TIMEOUT_SEC = 3600;
/** 与旧 pi 引擎 `DEFAULT_MAX_BYTES` 对齐：单次命令输出上限 50KB。 */
const MAX_OUTPUT_BYTES = 50 * 1024;

function resolveExecTimeoutMs(requestedMs?: number): number {
	if (typeof requestedMs === "number" && Number.isFinite(requestedMs) && requestedMs > 0) {
		return Math.min(Math.ceil(requestedMs), MAX_BASH_TIMEOUT_SEC * 1000);
	}
	const envSec = Number(process.env.KEEL_BASH_TIMEOUT_SEC);
	if (Number.isFinite(envSec) && envSec > 0) {
		return Math.min(Math.ceil(envSec), MAX_BASH_TIMEOUT_SEC) * 1000;
	}
	return DEFAULT_BASH_TIMEOUT_SEC * 1000;
}

export class LocalExecutionBackend implements ExecutionBackend {
	readonly kind = "local" as const;
	readonly cwd: string;

	constructor(cwd: string) {
		this.cwd = resolve(cwd);
	}

	private resolvePath(target: string): string {
		return isAbsolute(target) ? target : resolve(this.cwd, target);
	}

	async readFile(path: string): Promise<string> {
		return readFile(this.resolvePath(path), "utf8");
	}

	async writeFile(path: string, content: string): Promise<void> {
		const full = this.resolvePath(path);
		await mkdir(dirname(full), { recursive: true });
		await writeFile(full, content, "utf8");
	}

	async listDir(path = "."): Promise<readonly DirEntry[]> {
		const entries = await readdir(this.resolvePath(path), { withFileTypes: true });
		return entries
			.map<DirEntry>((e) => ({
				name: e.name,
				kind: e.isDirectory() ? "dir" : e.isFile() ? "file" : e.isSymbolicLink() ? "symlink" : "other",
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
		const cwd = opts.cwd ? this.resolvePath(opts.cwd) : this.cwd;
		const timeoutMs = resolveExecTimeoutMs(opts.timeoutMs);
		const signal = opts.signal;

		return new Promise<ExecResult>((resolveResult) => {
			if (signal?.aborted) {
				resolveResult({ exitCode: -1, stdout: "", stderr: "Aborted", timedOut: false, aborted: true });
				return;
			}

			const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
			const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command];
			const child = spawn(shell, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });

			let stdout = "";
			let stderr = "";
			let stdoutTruncated = false;
			let stderrTruncated = false;
			let timedOut = false;
			let aborted = false;
			let settled = false;

			const appendBounded = (cur: string, chunk: string): { next: string; truncated: boolean } => {
				const combined = cur + chunk;
				if (Buffer.byteLength(combined, "utf8") <= MAX_OUTPUT_BYTES) {
					return { next: combined, truncated: false };
				}
				// 与旧 pi 引擎 `bash` 行为一致：保留尾部最新输出
				const buf = Buffer.from(combined, "utf8");
				return { next: buf.subarray(buf.length - MAX_OUTPUT_BYTES).toString("utf8"), truncated: true };
			};

			child.stdout.on("data", (buf: Buffer) => {
				const res = appendBounded(stdout, buf.toString("utf8"));
				stdout = res.next;
				if (res.truncated) stdoutTruncated = true;
			});
			child.stderr.on("data", (buf: Buffer) => {
				const res = appendBounded(stderr, buf.toString("utf8"));
				stderr = res.next;
				if (res.truncated) stderrTruncated = true;
			});

			const killChild = () => {
				try {
					child.kill("SIGTERM");
				} catch {}
			};

			const timer = setTimeout(() => {
				timedOut = true;
				killChild();
			}, timeoutMs);

			const onAbort = () => {
				aborted = true;
				killChild();
			};
			signal?.addEventListener("abort", onAbort, { once: true });

			const finish = (exitCode: number) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				const finalStdout = stdoutTruncated ? `[...output truncated to last 50KB...]\n${stdout}` : stdout;
				const finalStderr = stderrTruncated ? `[...stderr truncated to last 50KB...]\n${stderr}` : stderr;
				resolveResult({ exitCode, stdout: finalStdout, stderr: finalStderr, timedOut, aborted });
			};

			child.on("error", (err) => {
				stderr = stderr ? `${stderr}\n${err.message}` : err.message;
				finish(-1);
			});
			child.on("close", (code) => {
				finish(typeof code === "number" ? code : -1);
			});
		});
	}
}

export function createLocalBackendPlugin(cwd: string): PluginDef {
	return {
		id: "exec-backend",
		description: "Local filesystem and shell execution backend",
		provides: ["execBackend"],
		apply(ctx) {
			ctx.provide("execBackend", new LocalExecutionBackend(cwd));
		},
	};
}
