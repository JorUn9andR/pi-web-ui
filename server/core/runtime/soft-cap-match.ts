/**
 * 按模型软上限的唯一查表口：`softCapByModel` + 会话模型键 → 生效的按模型上限。
 *
 * 键是 `provider/id`；历史设置里有人手写大小写不同的 provider（`stepplan/step-5` 对上
 * `StepPlan/step-5`），曾因此静默失效。规则只有两条，按顺序：① 精确键存在就以它为准
 * （哪怕值是非正数的「关掉」）；② 否则接受**唯一**的大小写不敏感匹配，有歧义就回退全局，
 * 绝不猜是哪一家。
 *
 * 调用方是两条引擎路径：`server/soft-cap.ts`（通用/旧路径）与 `adapters/sdk/session-stats.ts`
 * （keel 原生）。别再各写一份查表——两份已经漂移过一次。
 */

function positiveCap(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function resolveSoftCapOverride(
	byModel: Record<string, number> | undefined,
	modelId: string | null | undefined,
): number | undefined {
	const key = modelId?.trim();
	if (!key || !byModel) return undefined;
	if (Object.hasOwn(byModel, key)) return positiveCap(byModel[key]);

	const folded = key.toLowerCase();
	let found: number | undefined;
	for (const [candidate, cap] of Object.entries(byModel)) {
		if (candidate.trim().toLowerCase() !== folded) continue;
		const value = positiveCap(cap);
		if (value === undefined) continue;
		if (found !== undefined) return undefined;
		found = value;
	}
	return found;
}
