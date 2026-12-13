import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ENGINE_CATALOG, isBuiltinEngineId, isNativeCliEngineId } from "../../server/engine-catalog.js";
import { DEFAULT_CLIENT_CAPABILITIES } from "../../server/universal/acp/index.js";
import { extractAcpToolOutput } from "../../server/universal/acp/protocol-helpers.js";
import { stubExecutable } from "../helpers/stub-executable.js";
import {
	buildDshCustomProvidersPatch,
	DshAcpDriver,
	parseDshAcpConfigModels,
	toDshConfigModelValue,
} from "../../server/universal/drivers/dsh-acp-driver.js";

const roots: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "dsh-acp-test-"));
	roots.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of roots.splice(0)) {
		await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

describe("DSH ACP engine wiring & driver", () => {
	it("registers dsh in ENGINE_CATALOG as builtin and native CLI engine", () => {
		expect(isNativeCliEngineId("dsh")).toBe(true);
		expect(isBuiltinEngineId("dsh")).toBe(true);
		expect(ENGINE_CATALOG.dsh).toMatchObject({
			id: "dsh",
			name: "DSH",
			packageName: "@deepseek-ai/dsh",
			installCommand: "npm i -g @deepseek-ai/dsh",
			cliCommand: "dsh",
			cliModelArgs: null,
		});
	});

	it("parses grouped dsh acp configOptions model list and keeps default fallback", () => {
		const { models, rawValues } = parseDshAcpConfigModels([
			{
				id: "model",
				category: "model",
				type: "select",
				currentValue: '["deepseek-official","deepseek-v4-flash"]',
				options: [
					{
						group: "deepseek-official",
						name: "DeepSeek",
						options: [
							{ value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" },
							{ value: '["deepseek-official","deepseek-v4"]', name: "deepseek-v4" },
						],
					},
				],
			},
			{
				id: "reasoning_effort",
				category: "thought_level",
				type: "select",
				currentValue: "high",
			},
		]);

		expect(models.map((m) => m.id)).toEqual([
			"default",
			"deepseek-official/deepseek-v4-flash",
			"deepseek-official/deepseek-v4",
		]);
		expect(models[1]).toMatchObject({
			id: "deepseek-official/deepseek-v4-flash",
			name: "deepseek-v4-flash (DeepSeek)",
			provider: "dsh",
			discoverySource: "discovered",
		});
		expect(rawValues).toEqual({
			"deepseek-official/deepseek-v4-flash": '["deepseek-official","deepseek-v4-flash"]',
			"deepseek-official/deepseek-v4": '["deepseek-official","deepseek-v4"]',
		});
	});

	it("converts normalized model ids back to dsh acp config values", () => {
		const map = new Map([["deepseek-official/deepseek-v4-flash", '["deepseek-official","deepseek-v4-flash"]']]);
		expect(toDshConfigModelValue("deepseek-official/deepseek-v4-flash", map)).toBe(
			'["deepseek-official","deepseek-v4-flash"]',
		);
		expect(toDshConfigModelValue("custom-provider/my-model")).toBe('["custom-provider","my-model"]');
		expect(toDshConfigModelValue('["raw","tuple"]')).toBe('["raw","tuple"]');
	});

	it("resolves dsh acp launch spec and applies model before reasoning_effort in configureSession", async () => {
		const root = tempDir();
		const bin = stubExecutable(join(root, "bin", "dsh"));
		const driver = new DshAcpDriver(root, {
			executablePath: bin.base,
			dataDir: root,
		});
		expect(driver.id).toBe("dsh");
		expect(driver.name).toBe("DSH");
		expect((driver as any).resolveLaunch(root)).toEqual({
			file: bin.resolved,
			args: ["acp"],
		});

		await driver.setModel("dsh/deepseek-official/deepseek-v4-flash");
		expect((driver as any).getCurrentModel()).toBe("deepseek-official/deepseek-v4-flash");
		driver.setThinkingLevel("max");
		expect(driver.getDefaultThinkingLevel()).toBe("high");
		expect(driver.getSupportedThinkingLevels()).toEqual(["off", "low", "high", "max"]);

		const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
		const fakeConn = {
			request: vi.fn(async (method: string, params: Record<string, unknown>) => {
				calls.push({ method, params });
				return {};
			}),
		};
		await (driver as any).configureSession(fakeConn, "sess-1", {}, {});
		expect(calls).toEqual([
			{
				method: "session/set_config_option",
				params: {
					sessionId: "sess-1",
					configId: "model",
					value: '["deepseek-official","deepseek-v4-flash"]',
				},
			},
			{
				method: "session/set_config_option",
				params: {
					sessionId: "sess-1",
					configId: "reasoning_effort",
					value: "max",
				},
			},
		]);

		await driver.dispose();
	});

	it("advertises ask_user, plan, subagents capabilities and extracts dsh tool_call_update content", () => {
		const root = tempDir();
		const driver = new DshAcpDriver(root, { dataDir: root });
		expect(driver.capabilities.supportsAskUser).toBe(true);
		expect(driver.capabilities.nativeAskUser).toBe(false);
		expect(driver.capabilities.supportsSubagents).toBe(true);
		expect(driver.capabilities.mcpTransport).toBe("http");
		expect((driver as any).getInitializeOptions()).toEqual({
			clientCapabilities: { ...DEFAULT_CLIENT_CAPABILITIES, subagents: {} },
		});
		expect(DEFAULT_CLIENT_CAPABILITIES.elicitation).toEqual({ form: {} });
		expect(DEFAULT_CLIENT_CAPABILITIES.plan).toEqual({});

		expect(
			extractAcpToolOutput(
				{
					sessionUpdate: "tool_call_update",
					toolCallId: "call-1",
					status: "completed",
					content: [{ type: "content", content: { type: "text", text: "ok\n" } }],
				},
				"DSH ACP",
			),
		).toEqual({ output: "ok\n" });
	});

	it("loads global/project models.json providers into listModels and --patch launch spec", async () => {
		const root = tempDir();
		const agentDir = tempDir();
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					"my-gateway": {
						name: "My Gateway",
						api: "openai-completions",
						baseUrl: "http://127.0.0.1:4000/v1",
						apiKey: "sk-local-secret",
						models: [{ id: "glm-5", name: "GLM 5", reasoning: true }],
					},
				},
			}),
		);

		const patchSpec = buildDshCustomProvidersPatch(agentDir);
		expect(patchSpec).not.toBeNull();
		expect(patchSpec!.patch).toEqual([
			{
				id: "llm-pi-ai",
				config: {
					providers: {
						"my-gateway": {
							displayName: "My Gateway",
							api: "openai-completions",
							baseURL: "http://127.0.0.1:4000/v1",
							apiKeyEnv: "KEEL_DSH_API_KEY_0",
							models: [{ id: "glm-5", name: "GLM 5" }],
						},
					},
				},
			},
		]);
		expect(patchSpec!.env).toEqual({ KEEL_DSH_API_KEY_0: "sk-local-secret" });

		const bin = stubExecutable(join(root, "bin", "dsh"));
		const driver = new DshAcpDriver(root, {
			executablePath: bin.base,
			agentDir,
			dataDir: root,
		});
		const launch = (driver as any).resolveLaunch(root);
		expect(launch.file).toBe(bin.resolved);
		expect(launch.args[0]).toBe("acp");
		expect(launch.args[1]).toBe("--patch");
		const patchPath = launch.args[2];
		expect(existsSync(patchPath)).toBe(true);
		expect(JSON.parse(readFileSync(patchPath, "utf8"))).toEqual(patchSpec!.patch);
		expect(launch.env).toEqual({ KEEL_DSH_API_KEY_0: "sk-local-secret" });

		const merged = (driver as any).mergeCustomModels([{ id: "default", name: "DSH config default", provider: "dsh" }]);
		expect(merged).toContainEqual({
			id: "my-gateway/glm-5",
			name: "GLM 5",
			provider: "my-gateway",
			reasoning: true,
			discoverySource: "override",
		});

		await driver.dispose();
		expect(existsSync(patchPath)).toBe(false);
	});

	it("forwards DEEPSEEK_API_KEY from agentDir credentials into dsh acp launch env", async () => {
		const root = tempDir();
		const agentDir = tempDir();
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({
				deepseek: { type: "api_key", key: "sk-ds-from-auth" },
			}),
		);
		const bin = stubExecutable(join(root, "bin", "dsh"));
		const driver = new DshAcpDriver(root, {
			executablePath: bin.base,
			agentDir,
			dataDir: root,
		});
		const launch = (driver as any).resolveLaunch(root);
		expect(launch.env).toEqual({ DEEPSEEK_API_KEY: "sk-ds-from-auth" });
		await driver.dispose();
	});

	it("routes default model to first global models.json model when no DEEPSEEK_API_KEY is configured", async () => {
		const prevKey = process.env.DEEPSEEK_API_KEY;
		delete process.env.DEEPSEEK_API_KEY;
		try {
			const root = tempDir();
			const agentDir = tempDir();
			writeFileSync(
				join(agentDir, "models.json"),
				JSON.stringify({
					providers: {
						"my-gateway": {
							api: "openai-completions",
							baseUrl: "http://127.0.0.1:4000/v1",
							apiKey: "sk-local",
							models: [{ id: "glm-5", name: "GLM 5" }],
						},
					},
				}),
			);
			const driver = new DshAcpDriver(root, { agentDir, dataDir: root });
			const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
			const fakeConn = {
				request: vi.fn(async (method: string, params: Record<string, unknown>) => {
					calls.push({ method, params });
					return {};
				}),
			};
			await (driver as any).configureSession(fakeConn, "sess-default", {}, {});
			expect(calls).toEqual([
				{
					method: "session/set_config_option",
					params: {
						sessionId: "sess-default",
						configId: "model",
						value: '["my-gateway","glm-5"]',
					},
				},
			]);

			const merged = (driver as any).mergeCustomModels([
				{ id: "default", name: "DSH config default", provider: "dsh" },
				{ id: "deepseek-official/deepseek-v4-flash", name: "deepseek-v4-flash", provider: "dsh" },
			]);
			expect(merged.map((m: { id: string }) => m.id)).toEqual(["default", "my-gateway/glm-5"]);
			await driver.dispose();
		} finally {
			if (prevKey !== undefined) process.env.DEEPSEEK_API_KEY = prevKey;
		}
	});

	it("resolves bare modelId containing slashes on a fresh driver without prior listModels()", async () => {
		const root = tempDir();
		const agentDir = tempDir();
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					"deepseek-magpie": {
						api: "openai-completions",
						baseUrl: "http://127.0.0.1:3425/v1",
						models: [{ id: "auto/mimo-v2.6-flash-free", name: "MiMo-V2.6-Flash Free" }],
					},
				},
			}),
		);
		const driver = new DshAcpDriver(root, { agentDir, dataDir: root });
		await driver.setModel("auto/mimo-v2.6-flash-free");
		const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
		const fakeConn = {
			request: vi.fn(async (method: string, params: Record<string, unknown>) => {
				calls.push({ method, params });
				return {};
			}),
		};
		await (driver as any).configureSession(fakeConn, "sess-bare", {}, {});
		expect(calls).toEqual([
			{
				method: "session/set_config_option",
				params: {
					sessionId: "sess-bare",
					configId: "model",
					value: '["deepseek-magpie","auto/mimo-v2.6-flash-free"]',
				},
			},
		]);
		await driver.dispose();
	});
	it("hands our plugin-row overlay to `dsh acp` as the last --patch layer", async () => {
		const root = tempDir();
		const bin = stubExecutable(join(root, "bin", "dsh"));
		const driver = new DshAcpDriver(root, { executablePath: bin.base, dataDir: root });

		// No overlay file yet: no extra layer, so the engine boots exactly as configured.
		const bare = await (driver as any).resolveLaunchAsync(root);
		expect(bare.args).toEqual(["acp"]);

		const { writeDshOverlay } = await import("../../server/dsh-plugin-overlay.js");
		await writeDshOverlay(root, [{ id: "hmr", disabled: false }]);
		const launch = await (driver as any).resolveLaunchAsync(root);
		expect(launch.args[0]).toBe("acp");
		expect(launch.args[1]).toBe("--patch");
		const overlayPath = launch.args[2];
		expect(JSON.parse(readFileSync(overlayPath, "utf8"))).toEqual([{ id: "hmr", disabled: false }]);

		await driver.dispose();
		expect(existsSync(overlayPath)).toBe(false);
	});
});
