import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { CoreMessage } from "../transport/types.js";

export const TRANSCRIPT_SCHEMA_VERSION = 1;

export interface TranscriptHeader {
	readonly type: "header";
	readonly schemaVersion: number;
	readonly sessionId: string;
	readonly cwd?: string;
	readonly parentSession?: string;
	readonly createdAt: number;
}

export interface TranscriptMessageEntry {
	readonly type: "message";
	readonly id: string;
	readonly parentId: string | null;
	readonly message: CoreMessage;
	readonly timestamp: number;
}

export interface TranscriptCompactionEntry {
	readonly type: "compaction";
	readonly id: string;
	readonly parentId: string | null;
	readonly summary: string;
	/** 压缩后从哪一条消息起保留（null 表示仅保留摘要）。 */
	readonly keepFromId: string | null;
	readonly timestamp: number;
}

export interface TranscriptCustomEntry {
	readonly type: "custom";
	readonly id: string;
	readonly parentId: string | null;
	readonly customType: string;
	readonly data: unknown;
	readonly timestamp: number;
}

export type TranscriptEntry = TranscriptMessageEntry | TranscriptCompactionEntry | TranscriptCustomEntry;

export class UnsupportedTranscriptVersionError extends Error {
	readonly code = "unsupported_transcript_version";
	readonly foundVersion: unknown;

	constructor(filePath: string, foundVersion: unknown) {
		super(
			`Unsupported transcript schemaVersion (${String(foundVersion)}) in "${filePath}"; expected ${TRANSCRIPT_SCHEMA_VERSION} (fail-closed)`,
		);
		this.name = "UnsupportedTranscriptVersionError";
		this.foundVersion = foundVersion;
	}
}

export class TranscriptHeldError extends Error {
	readonly code = "transcript_held";
	readonly filePath: string;
	readonly owner: string;

	constructor(filePath: string, owner: string) {
		super(`Transcript "${filePath}" is already held by owner "${owner}"`);
		this.name = "TranscriptHeldError";
		this.owner = owner;
		this.filePath = filePath;
	}
}

export interface TranscriptLease {
	readonly filePath: string;
	readonly owner: string;
	transfer(newOwner: string): TranscriptLease;
	release(): void;
}

/**
 * 进程级转录写入租约表：同一转录文件同一时刻至多一个活跃写者，防止多会话/多客户端并发写坏同一文件。
 */
export class TranscriptLeaseRegistry {
	private readonly holders = new Map<string, string>();

	ownerOf(filePath: string): string | undefined {
		return this.holders.get(resolve(filePath));
	}

	claim(filePath: string, owner: string): TranscriptLease {
		const key = resolve(filePath);
		const existing = this.holders.get(key);
		if (existing && existing !== owner) {
			throw new TranscriptHeldError(key, existing);
		}
		this.holders.set(key, owner);

		let released = false;
		const makeLease = (currentOwner: string): TranscriptLease => ({
			filePath: key,
			owner: currentOwner,
			transfer: (newOwner: string) => {
				if (released || this.holders.get(key) !== currentOwner) {
					throw new TranscriptHeldError(key, this.holders.get(key) ?? "<released>");
				}
				this.holders.set(key, newOwner);
				released = true;
				return makeLease(newOwner);
			},
			release: () => {
				if (released) return;
				released = true;
				if (this.holders.get(key) === currentOwner) {
					this.holders.delete(key);
				}
			},
		});
		return makeLease(owner);
	}
}

function serializeLine(obj: TranscriptHeader | TranscriptEntry): string {
	return `${JSON.stringify(obj)}\n`;
}

function parseHeader(rawLine: string, filePath: string): TranscriptHeader {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawLine);
	} catch {
		throw new UnsupportedTranscriptVersionError(filePath, "corrupt-header");
	}
	if (!parsed || typeof parsed !== "object") {
		throw new UnsupportedTranscriptVersionError(filePath, "invalid-header");
	}
	const rec = parsed as Record<string, unknown>;
	if (rec.type !== "header" || rec.schemaVersion !== TRANSCRIPT_SCHEMA_VERSION || typeof rec.sessionId !== "string") {
		throw new UnsupportedTranscriptVersionError(filePath, rec.schemaVersion);
	}
	return parsed as TranscriptHeader;
}

/**
 * 树形 JSONL 转录（参考 Pi 的追加写树结构，内置版本门禁、写入租约、无损分叉与内存转正）：
 * - 每条条目挂在 `parentId` 上，当前活跃分支由 `leafId` 指向；
 * - 压缩节点（`compaction`）追加在树上，不破坏历史；恢复上下文时自动从最近压缩点拼接摘要 + 尾消息。
 */
export class Transcript {
	private header: TranscriptHeader;
	private readonly entries: TranscriptEntry[] = [];
	private readonly byId = new Map<string, TranscriptEntry>();
	private leafId: string | null = null;
	private filePath: string | null;
	private lease: TranscriptLease | null;

	private constructor(header: TranscriptHeader, filePath: string | null, lease: TranscriptLease | null) {
		this.header = header;
		this.filePath = filePath;
		this.lease = lease;
	}

	static inMemory(options: { sessionId?: string; cwd?: string } = {}): Transcript {
		const header: TranscriptHeader = {
			type: "header",
			schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
			sessionId: options.sessionId ?? randomUUID(),
			...(options.cwd ? { cwd: options.cwd } : {}),
			createdAt: Date.now(),
		};
		return new Transcript(header, null, null);
	}

	static async create(
		filePath: string,
		options: {
			sessionId?: string;
			cwd?: string;
			parentSession?: string;
			leases?: TranscriptLeaseRegistry;
			owner?: string;
		} = {},
	): Promise<Transcript> {
		const abs = resolve(filePath);
		const owner = options.owner ?? randomUUID();
		const lease = options.leases ? options.leases.claim(abs, owner) : null;
		const header: TranscriptHeader = {
			type: "header",
			schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
			sessionId: options.sessionId ?? randomUUID(),
			...(options.cwd ? { cwd: options.cwd } : {}),
			...(options.parentSession ? { parentSession: options.parentSession } : {}),
			createdAt: Date.now(),
		};
		try {
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, serializeLine(header), "utf8");
			return new Transcript(header, abs, lease);
		} catch (error) {
			lease?.release();
			throw error;
		}
	}

	static async open(
		filePath: string,
		options: { leases?: TranscriptLeaseRegistry; owner?: string } = {},
	): Promise<Transcript> {
		const abs = resolve(filePath);
		let exists = false;
		try {
			exists = (await stat(abs)).isFile();
		} catch {
			exists = false;
		}
		if (!exists) {
			throw new Error(`Transcript file does not exist (fail-closed): ${abs}`);
		}

		const raw = await readFile(abs, "utf8");
		const lines = raw
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
		if (lines.length === 0) {
			throw new UnsupportedTranscriptVersionError(abs, "empty");
		}
		// 版本门禁优先于租约与写入：看不懂的版本直接拒读，一个字节都不改。
		const header = parseHeader(lines[0]!, abs);

		const owner = options.owner ?? randomUUID();
		const lease = options.leases ? options.leases.claim(abs, owner) : null;

		const transcript = new Transcript(header, abs, lease);
		for (let i = 1; i < lines.length; i++) {
			const entry = JSON.parse(lines[i]!) as TranscriptEntry;
			transcript.entries.push(entry);
			transcript.byId.set(entry.id, entry);
			transcript.leafId = entry.id;
		}
		return transcript;
	}

	get sessionId(): string {
		return this.header.sessionId;
	}

	get path(): string | null {
		return this.filePath;
	}

	get currentLeafId(): string | null {
		return this.leafId;
	}

	getEntries(): readonly TranscriptEntry[] {
		return this.entries;
	}

	/** 沿着 `leafId → root` 返回当前分支上的完整条目路径（根在前，叶在后）。 */
	getBranchPath(targetLeafId: string | null = this.leafId): TranscriptEntry[] {
		const path: TranscriptEntry[] = [];
		const seen = new Set<string>();
		let curId = targetLeafId;
		while (curId) {
			if (seen.has(curId)) break;
			seen.add(curId);
			const entry = this.byId.get(curId);
			if (!entry) break;
			path.push(entry);
			curId = entry.parentId;
		}
		path.reverse();
		return path;
	}

	/**
	 * 从当前分支重建喂给模型的消息数组：
	 * 若分支上存在压缩节点，则以最近一次压缩摘要替代其之前的历史，再拼接 `keepFromId` 之后保留的消息。
	 */
	getActiveMessages(): CoreMessage[] {
		const branch = this.getBranchPath();
		let lastCompactIdx = -1;
		for (let i = branch.length - 1; i >= 0; i--) {
			if (branch[i]!.type === "compaction") {
				lastCompactIdx = i;
				break;
			}
		}

		if (lastCompactIdx < 0) {
			return branch.filter((e): e is TranscriptMessageEntry => e.type === "message").map((e) => e.message);
		}

		const compact = branch[lastCompactIdx] as TranscriptCompactionEntry;
		const out: CoreMessage[] = [
			{
				role: "user",
				content: `[Conversation Summary]\n${compact.summary}`,
				timestamp: compact.timestamp,
			},
		];

		if (compact.keepFromId) {
			const keepStart = branch.findIndex((e, idx) => idx < lastCompactIdx && e.id === compact.keepFromId);
			if (keepStart >= 0) {
				for (let i = keepStart; i < lastCompactIdx; i++) {
					const e = branch[i]!;
					if (e.type === "message") out.push(e.message);
				}
			}
		}

		for (let i = lastCompactIdx + 1; i < branch.length; i++) {
			const e = branch[i]!;
			if (e.type === "message") out.push(e.message);
		}
		return out;
	}

	async appendMessage(message: CoreMessage): Promise<TranscriptMessageEntry> {
		const entry: TranscriptMessageEntry = {
			type: "message",
			id: randomUUID(),
			parentId: this.leafId,
			message,
			timestamp: message.timestamp,
		};
		await this.appendEntry(entry);
		return entry;
	}

	async appendCompaction(summary: string, keepFromId: string | null): Promise<TranscriptCompactionEntry> {
		const entry: TranscriptCompactionEntry = {
			type: "compaction",
			id: randomUUID(),
			parentId: this.leafId,
			summary,
			keepFromId,
			timestamp: Date.now(),
		};
		await this.appendEntry(entry);
		return entry;
	}

	async appendCustom(customType: string, data: unknown): Promise<TranscriptCustomEntry> {
		const entry: TranscriptCustomEntry = {
			type: "custom",
			id: randomUUID(),
			parentId: this.leafId,
			customType,
			data,
			timestamp: Date.now(),
		};
		await this.appendEntry(entry);
		return entry;
	}

	/** 内存临时会话转正落盘：把全部条目一次性写入目标文件并获取租约。 */
	async persistTo(
		targetFile: string,
		options: { leases?: TranscriptLeaseRegistry; owner?: string } = {},
	): Promise<string> {
		if (this.filePath) {
			throw new Error(`Transcript is already persisted at "${this.filePath}"`);
		}
		const abs = resolve(targetFile);
		const owner = options.owner ?? randomUUID();
		const lease = options.leases ? options.leases.claim(abs, owner) : null;
		const payload = serializeLine(this.header) + this.entries.map(serializeLine).join("");
		try {
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, payload, "utf8");
			this.filePath = abs;
			this.lease = lease;
			return abs;
		} catch (error) {
			lease?.release();
			throw error;
		}
	}

	/**
	 * 事务性分叉：只拷贝 `root → leafId` 这条路径写进一份全新 `.jsonl`，原文件一个字节不动。
	 */
	async fork(
		leafId: string,
		targetFile: string,
		options: { leases?: TranscriptLeaseRegistry; owner?: string } = {},
	): Promise<Transcript> {
		if (!this.byId.has(leafId)) {
			throw new Error(`Cannot fork: leafId "${leafId}" not found in transcript`);
		}
		const branch = this.getBranchPath(leafId);
		if (branch.length === 0) {
			throw new Error(`Cannot fork: branch path for "${leafId}" is empty`);
		}
		const abs = resolve(targetFile);
		const owner = options.owner ?? randomUUID();
		const lease = options.leases ? options.leases.claim(abs, owner) : null;
		const header: TranscriptHeader = {
			type: "header",
			schemaVersion: TRANSCRIPT_SCHEMA_VERSION,
			sessionId: randomUUID(),
			...(this.header.cwd ? { cwd: this.header.cwd } : {}),
			...(this.filePath ? { parentSession: this.filePath } : {}),
			createdAt: Date.now(),
		};
		const payload = serializeLine(header) + branch.map(serializeLine).join("");
		try {
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, payload, "utf8");
			const forked = new Transcript(header, abs, lease);
			for (const entry of branch) {
				forked.entries.push(entry);
				forked.byId.set(entry.id, entry);
				forked.leafId = entry.id;
			}
			return forked;
		} catch (error) {
			lease?.release();
			throw error;
		}
	}

	release(): void {
		this.lease?.release();
		this.lease = null;
	}

	private async appendEntry(entry: TranscriptEntry): Promise<void> {
		if (this.filePath) {
			await appendFile(this.filePath, serializeLine(entry), "utf8");
		}
		this.entries.push(entry);
		this.byId.set(entry.id, entry);
		this.leafId = entry.id;
	}
}
