export interface DirEntry {
	readonly name: string;
	readonly kind: "file" | "dir" | "symlink" | "other";
}

export interface ExecOptions {
	readonly cwd?: string;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}

export interface ExecResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
	readonly aborted: boolean;
}

/**
 * 执行载体抽象：将文件系统与命令执行从工具定义中剥离。
 * 切换本地 / SSH 远程 / Docker 沙盒时，只需在 Profile 里整行 replace `exec-backend`。
 */
export interface ExecutionBackend {
	readonly kind: "local" | "ssh" | "sandbox";
	readonly cwd: string;
	readFile(path: string): Promise<string>;
	writeFile(path: string, content: string): Promise<void>;
	listDir(path?: string): Promise<readonly DirEntry[]>;
	exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
}
