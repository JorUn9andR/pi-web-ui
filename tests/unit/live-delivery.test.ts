import { describe, expect, it } from "vitest";
import { planLiveDelivery, type LiveDeliveryInput } from "../../server/universal/live-delivery.js";

/**
 * 流式中再发一段字的投递策略单源（#1138）。
 *
 * 两条不变式优先于一切：抢占式注入不能与在飞工具共存；不能越过已在排队的消息。
 */
const base: LiveDeliveryInput = {
	isSlash: false,
	canInject: true,
	injectPreempts: true,
	pendingToolCalls: 0,
	steerQueueDepth: 0,
	followUpQueueDepth: 0,
};

describe("planLiveDelivery — 能注入的引擎", () => {
	it("空闲的流式回合 → 真注入", () => {
		expect(planLiveDelivery(base)).toBe("inject");
	});

	it("抢占式注入 + 工具在飞 → 插队（否则工具结果永远不来）", () => {
		expect(planLiveDelivery({ ...base, pendingToolCalls: 1 })).toBe("enqueue-steer");
	});

	it("非抢占式注入 + 工具在飞 → 仍可注入", () => {
		expect(planLiveDelivery({ ...base, injectPreempts: false, pendingToolCalls: 2 })).toBe("inject");
	});

	it("已有插队或排队跟随或注入在飞 → 不越过、不并发重入", () => {
		expect(planLiveDelivery({ ...base, steerQueueDepth: 1 })).toBe("enqueue-steer");
		expect(planLiveDelivery({ ...base, followUpQueueDepth: 1 })).toBe("enqueue-steer");
		expect(planLiveDelivery({ ...base, steeringInFlight: true })).toBe("enqueue-steer");
	});

	it("斜杠命令有宿主侧生命周期：空闲走中断重发，积压时排队", () => {
		expect(planLiveDelivery({ ...base, isSlash: true })).toBe("abort-resend");
		expect(planLiveDelivery({ ...base, isSlash: true, steerQueueDepth: 1 })).toBe("enqueue-steer");
	});
});

describe("planLiveDelivery — 没有注入通道的引擎（与引入前一致）", () => {
	it("纯流式吐字期 → 中断重发", () => {
		expect(planLiveDelivery({ ...base, canInject: false })).toBe("abort-resend");
	});

	it("工具在飞或有积压 → 插队，不掐断当前生成", () => {
		expect(planLiveDelivery({ ...base, canInject: false, pendingToolCalls: 1 })).toBe("enqueue-steer");
		expect(planLiveDelivery({ ...base, canInject: false, steerQueueDepth: 1 })).toBe("enqueue-steer");
	});

	it("没有注入通道时 `injectPreempts` 无关紧要", () => {
		for (const injectPreempts of [true, false]) {
			expect(planLiveDelivery({ ...base, canInject: false, injectPreempts })).toBe("abort-resend");
		}
	});
});

describe("planLiveDelivery — 与「回落判定」自洽", () => {
	it("注入没成后按 canInject=false 重算，结果永远不是 inject", () => {
		for (const pendingToolCalls of [0, 1]) {
			for (const steerQueueDepth of [0, 1]) {
				const input = { ...base, pendingToolCalls, steerQueueDepth };
				if (planLiveDelivery(input) !== "inject") continue;
				expect(planLiveDelivery({ ...input, canInject: false })).toBe("abort-resend");
			}
		}
	});
});
