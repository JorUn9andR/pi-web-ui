import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientStateStore } from "../../server/client-state.js";
import { MockAgentDriver, UniversalSession, UniversalSessionStore } from "../../server/universal/index.js";
import { planSubagentSpawn, resolveSubagentThinking } from "../../server/universal/subagent-spawn-plan.js";

/**
 * 派发契约守卫（`docs/architecture-universal-cordis.md` §六 Phase 1a）。
 *
 * 病根：工具侧给宿主的是 `SubagentToolHost.spawnSubagent` 的 **12 个位置参数**，而宿主侧原来是
 * `(prompt, type, cwd, templateName, model, parentId, persist, title, _thinking, notifyOnDone)`：
 *
 * - `thinking` 落在第 9 位（`_thinking`，从未使用）；
 * - `isolation` / `extra` / `signal` 根本没有声明，连「丢了」都看不出来。
 *
 * 现在入口收成具名规格，且有明确口径：
 * - `isolation: "worktree"` → **显式拒绝**（外部引擎没有宿主侧工作树），不再假装已启用；
 * - `thinking` → 真的落到子代理驱动上（显式档位 > 模板档位 > 跟随父会话）；
 * - `extra`（受限子代理白名单）→ 接受但不强制：ACP 子会话的工具在引擎进程里，宿主没有工具门。
 */

class ThinkingDriver extends MockAgentDriver {
	readonly thinkingCalls: string[] = [];

	override setThinkingLevel(level: string): void {
		this.thinkingCalls.push(level);
	}

	override getSupportedThinkingLevels(): string[] {
		return ["low", "high"];
	}
}

describe("planSubagentSpawn（纯函数：能不能派、要带什么档位）", () => {
	const base = {
		spec: { prompt: "do it", type: "general", cwd: "/work" },
		lang: "zh" as const,
		engine: "claude",
		liveCount: 0,
		maxLive: 8,
	};

	it("worktree 隔离：显式拒绝并指出出路（不再静默丢）", () => {
		const plan = planSubagentSpawn({ ...base, spec: { ...base.spec, isolation: "worktree" } });
		expect(plan.ok).toBe(false);
		if (plan.ok) return;
		expect(plan.error).toContain("工作树隔离");
		expect(plan.error).toContain("keel");
	});

	it("notifyOnDone=manual：只有 keel 引擎支持", () => {
		const plan = planSubagentSpawn({ ...base, spec: { ...base.spec, notifyOnDone: "manual" } });
		expect(plan.ok).toBe(false);
		if (plan.ok) return;
		expect(plan.error).toContain("manual");
	});

	it("并发闸到顶就拒派", () => {
		const plan = planSubagentSpawn({ ...base, liveCount: 8 });
		expect(plan.ok).toBe(false);
		if (plan.ok) return;
		expect(plan.error).toContain("上限");
	});

	it("档位优先级：显式 thinking > 模板档位 > 跟随父会话", () => {
		expect(
			planSubagentSpawn({ ...base, spec: { ...base.spec, thinking: "low" }, template: { thinkingLevel: "high" } }),
		).toEqual({
			ok: true,
			thinking: "low",
		});
		expect(planSubagentSpawn({ ...base, template: { thinkingLevel: "high" } })).toEqual({ ok: true, thinking: "high" });
		expect(planSubagentSpawn(base)).toEqual({ ok: true, thinking: undefined });
	});

	it("档位按支持集收窄；驱动不报支持集就原样下发", () => {
		expect(resolveSubagentThinking("max", ["low", "high"])).toBe("high");
		expect(resolveSubagentThinking("minimal", ["low", "high"])).toBe("low");
		expect(resolveSubagentThinking("max", [])).toBe("max");
		expect(resolveSubagentThinking(undefined, ["low"])).toBeUndefined();
	});
});

describe("子代理派发契约（拿到会话上验一遍）", () => {
	let dataDir: string;
	let session: UniversalSession;
	let spawnedDrivers: ThinkingDriver[];

	beforeEach(async () => {
		dataDir = mkdtempSync(join(tmpdir(), "pi-subagent-spawn-"));
		spawnedDrivers = [];
		session = new UniversalSession({
			clientId: "spawn-contract-client",
			cwd: dataDir,
			dataDir,
			agentDir: dataDir,
			send: () => {},
			store: new UniversalSessionStore(dataDir),
			stateStore: new ClientStateStore(join(dataDir, "client-state.json")),
			driver: new ThinkingDriver(dataDir),
			driverFactory: (cwd) => {
				const driver = new ThinkingDriver(cwd);
				spawnedDrivers.push(driver);
				return driver;
			},
			lang: "zh",
		});
		await session.newChat();
	});

	afterEach(() => {
		session.dispose();
		if (existsSync(dataDir)) {
			try {
				rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
			} catch {}
		}
	});

	it("isolation: worktree 走到宿主层被拒，且不留半成品", async () => {
		await expect(
			session.subagentHost.spawnSubagent(
				"在独立工作树里改代码",
				"general",
				dataDir,
				undefined,
				undefined,
				undefined,
				false,
				undefined,
				undefined,
				"worktree",
			),
		).rejects.toThrow(/工作树隔离/);
		// 拒绝必须发生在建对话之前，否则运行列表里会多一条永远「运行中」的子代理。
		expect(session.listSubagents("all")).toHaveLength(0);
	});

	it("thinking 真的落到子代理驱动上（不是被丢掉）", async () => {
		const convId = await session.subagentHost.spawnSubagent(
			"慢慢想",
			"general",
			dataDir,
			undefined,
			undefined,
			undefined,
			false,
			"low",
		);
		await session.waitSubagents(5, [convId]);
		expect(spawnedDrivers).toHaveLength(1);
		expect(spawnedDrivers[0].thinkingCalls).toEqual(["low"]);
	});

	it("extra（受限子代理白名单）不会让派发失败：外部引擎不强制，但也不假装强制", async () => {
		const convId = await session.subagentHost.spawnSubagent(
			"只读调研",
			"explore",
			dataDir,
			undefined,
			undefined,
			undefined,
			false,
			undefined,
			undefined,
			undefined,
			{ securityMode: "readonly" },
		);
		await session.waitSubagents(5, [convId]);
		expect(session.subagentHost.getSubagent(convId)?.state).toBe("done");
	});

	it("宿主不再摆空桩：不可实现的成员应当缺席（缺席才会走到诚实的错误上）", () => {
		expect(session.subagentHost.finalizeSubagentWorktree).toBeUndefined();
		expect(session.subagentHost.markSubagentsConsumed).toBeUndefined();
	});
});
