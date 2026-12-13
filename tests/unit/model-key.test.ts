import { describe, expect, it } from "vitest";
import { bareModelId, canonicalModelKey, groupModelsByProvider } from "../../web/src/model-key.js";

describe("model key normalization", () => {
	it("accepts bare model ids", () => {
		expect(canonicalModelKey("StepPlan", "step-5")).toBe("StepPlan/step-5");
		expect(bareModelId("step-5")).toBe("step-5");
	});

	it("does not duplicate an existing provider prefix", () => {
		expect(canonicalModelKey("StepPlan", "StepPlan/step-5")).toBe("StepPlan/step-5");
		expect(bareModelId("StepPlan/step-5")).toBe("step-5");
	});

	it("preserves slashes that belong to the model id", () => {
		expect(canonicalModelKey("openrouter", "openrouter/vendor/model")).toBe("openrouter/vendor/model");
		expect(bareModelId("openrouter/vendor/model", "openrouter")).toBe("vendor/model");
	});

	it("没有 provider 时不产出 `/id` 这种半截键", () => {
		expect(canonicalModelKey("", "step-5")).toBe("step-5");
		expect(canonicalModelKey("  ", "step-5")).toBe("step-5");
	});
});

describe("groupModelsByProvider（设置里的选模型下拉）", () => {
	const groups = groupModelsByProvider([
		{ id: "step-5", provider: "StepPlan", name: "Step 5" },
		{ id: "grok-4", provider: "xai", name: "" },
		{ id: "xai/grok-4", provider: "xai", name: "Grok 4" },
		{ id: "hidden", provider: "xai", name: "Hidden", enabled: false },
		{ id: "   ", provider: "xai" },
	]);

	it("按 provider 分组，行上给规范键 + 裸 id 标签", () => {
		expect(groups.map((group) => group.provider)).toEqual(["StepPlan", "xai"]);
		expect(groups[0].rows).toEqual([{ key: "StepPlan/step-5", label: "Step 5 (step-5)" }]);
		expect(groups[1].rows).toEqual([{ key: "xai/grok-4", label: "grok-4" }]);
	});

	it("同一个键只留第一行（裸 id 与规范 id 在目录里并存）", () => {
		expect(groups[1].rows.filter((row) => row.key === "xai/grok-4")).toHaveLength(1);
	});

	it("全部禁用 / 空列表时没有候选（调用方据此退回手写输入）", () => {
		expect(groupModelsByProvider([{ id: "m", provider: "p", enabled: false }])).toEqual([]);
		expect(groupModelsByProvider([])).toEqual([]);
	});
});
