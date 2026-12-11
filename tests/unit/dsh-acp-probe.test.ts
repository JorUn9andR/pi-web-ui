/**
 * `dsh acp` 的模型探测必须**把子进程收掉**。
 *
 * 背景：这条探针会真起一个 `dsh acp` 进程（拿 `session/new` 返回的 `configOptions` 当模型表）。
 * 收场如果走 `AcpConnection.close()`（只拒 pending、清缓冲，不发 kill），每次列模型就留一个
 * 常驻进程；而 `writableEnded` 是「已经收场」的可观察信号：`stop()` 会先 `stdin.end()`，
 * 适配器收到 EOF 才会退出。这里守住的就是这条出口。
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn: spawnMock,
}));

import { DshAcpDriver } from "../../server/universal/drivers/dsh-acp-driver.js";
import { stubExecutable } from "../helpers/stub-executable.js";

const roots: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dsh-probe-test-"));
	roots.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

beforeEach(() => spawnMock.mockReset());

function makeFakeAcpChild(onMessage?: (message: any) => unknown) {
	const child: any = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(),
	});
	child.stdin.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString().split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line);
			const result = onMessage?.(message);
			if (result !== undefined && message.id !== undefined) {
				child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
			}
		}
	});
	return child;
}

describe("DSH ACP 模型探测的收场", () => {
	it("listModels 结束后关闭子进程输入（close() 不是收场出口）", async () => {
		const root = tempDir();
		const bin = stubExecutable(join(root, "bin", "dsh"));
		const child = makeFakeAcpChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1, agentCapabilities: {} };
			if (msg.method === "session/new") {
				return {
					sessionId: "dsh-probe-1",
					configOptions: [
						{
							id: "model",
							category: "model",
							type: "select",
							options: [
								{
									name: "DeepSeek",
									options: [
										{ value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" },
										{ value: '["deepseek-official","deepseek-v4"]', name: "deepseek-v4" },
									],
								},
							],
						},
					],
				};
			}
			if (msg.method === "session/close") return {};
			return undefined;
		});
		spawnMock.mockReturnValue(child);

		const driver = new DshAcpDriver(root, { executablePath: bin.base });
		const models = await driver.listModels();
		expect(models.map((m) => m.id)).toEqual(
			expect.arrayContaining(["default", "deepseek-official/deepseek-v4-flash", "deepseek-official/deepseek-v4"]),
		);
		expect(child.stdin.writableEnded).toBe(true);
		await driver.dispose();
	});
});
