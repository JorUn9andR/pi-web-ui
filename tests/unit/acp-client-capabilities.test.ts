/**
 * ACP 客户端能力只有一个组装点：驱动在 `capabilities` 里**声明**的事实，必须自动进 `initialize`。
 *
 * 为什么要有这条守卫：同一件事写两处时漏一处不会报错——适配器只会悄悄退回 legacy 形态
 * （子代理没有子会话行、审批/问卷通道缺席），现象与原因之间隔着一整个进程，很难倒推。
 * 守卫同时把「声明了但没发」和「发了但没声明」两个方向都锁住。
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_CLIENT_CAPABILITIES } from "../../server/universal/acp/index.js";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp-driver.js";
import { ClaudeAcpDriver } from "../../server/universal/drivers/claude-acp-driver.js";
import { CodexAcpDriver } from "../../server/universal/drivers/codex-acp-driver.js";
import { DshAcpDriver } from "../../server/universal/drivers/dsh-acp-driver.js";
import { OpenCodeAcpDriver } from "../../server/universal/drivers/opencode-acp-driver.js";
import { PiAcpDriver } from "../../server/universal/drivers/pi-acp-driver.js";

const cwd = process.cwd();
const clientCapabilitiesOf = (driver: unknown): Record<string, any> =>
	((driver as any).getInitializeOptions().clientCapabilities ?? {}) as Record<string, any>;

const drivers = [
	new PiAcpDriver(cwd),
	new ClaudeAcpDriver(cwd),
	new CodexAcpDriver(cwd),
	new OpenCodeAcpDriver(cwd),
	new DshAcpDriver(cwd),
	new AgyAcpDriver(cwd),
];

describe("ACP 客户端能力：声明 → initialize 单源", () => {
	it("声明原生子会话的驱动一定声明 clientCapabilities.subagents，反之一定不声明", () => {
		for (const driver of drivers) {
			const caps = clientCapabilitiesOf(driver);
			expect(
				Boolean(caps.subagents),
				`${driver.id}：capabilities.supportsSubagents=${String(driver.capabilities.supportsSubagents)} 与 clientCapabilities.subagents 不一致`,
			).toBe(driver.capabilities.supportsSubagents === true);
		}
	});

	it("默认能力位（表单 elicitation / plan）不因组装而丢掉", () => {
		for (const driver of drivers) {
			const caps = clientCapabilitiesOf(driver);
			expect(caps.elicitation?.form, `${driver.id} 丢了 elicitation.form`).toEqual(
				DEFAULT_CLIENT_CAPABILITIES.elicitation?.form,
			);
			expect(caps.plan, `${driver.id} 丢了 plan`).toEqual(DEFAULT_CLIENT_CAPABILITIES.plan);
		}
	});

	it("claude 只额外声明 session.compaction，subagents 由声明派生", () => {
		const caps = clientCapabilitiesOf(new ClaudeAcpDriver(cwd));
		expect(caps.session).toEqual({ compaction: {} });
		expect(caps.subagents).toEqual({});
	});

	it("pi-acp 不声明 subagents（适配器没有原生子会话）", () => {
		const caps = clientCapabilitiesOf(new PiAcpDriver(cwd));
		expect("subagents" in caps).toBe(false);
	});
});
