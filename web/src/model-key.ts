/**
 * 模型标识与模型列表投影的单源：裸 id ↔ 规范 `provider/id` ↔「选模型」分组。
 *
 * 目录里同一个模型可能只给裸 id（`step-5`），也可能已经带 provider 前缀（`StepPlan/step-5`）；
 * 会话与 `softCapByModel` 的键统一是 `provider/id`，界面只显示裸 id。凡是要拼或拆这个前缀的
 * 地方都走这里（`UniversalModelPicker` 曾另有一份 `bareModelId`，行为已经开始漂移）。
 */

/** 模型目录条目的结构下限：只要拼键需要的字段，不绑 `ModelInfo`，也不引协议层。 */
export type ModelChoiceSource = {
	id: string;
	provider?: string | null;
	name?: string | null;
	enabled?: boolean;
};

export type ModelChoiceRow = { key: string; label: string };
export type ModelChoiceGroup = { provider: string; rows: ModelChoiceRow[] };

/** 界面展示用：去掉 provider 前缀。给了 `provider` 就只认它，没给就去掉第一段。 */
export function bareModelId(id: string, provider?: string): string {
	const trimmed = provider?.trim();
	if (trimmed) return id.startsWith(`${trimmed}/`) ? id.slice(trimmed.length + 1) : id;
	return id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
}

/** 会话与设置共用的键：目录已经给规范 id 的别再叠一层前缀（`vendor/model` 会被拼歪）。 */
export function canonicalModelKey(provider: string, id: string): string {
	const trimmed = provider.trim();
	if (!trimmed) return id;
	return id.includes("/") ? id : `${trimmed}/${id}`;
}

/**
 * 模型列表 → 按 provider 分组的下拉候选。禁用模型不进候选；同一个键只留第一行
 * （目录里裸 id 与规范 id 并存时会出现同键）。
 */
export function groupModelsByProvider(models: readonly ModelChoiceSource[]): ModelChoiceGroup[] {
	const groups = new Map<string, ModelChoiceRow[]>();
	const seen = new Set<string>();
	for (const model of models) {
		if (model.enabled === false) continue;
		const id = model.id?.trim();
		if (!id) continue;
		const provider = model.provider?.trim() ?? "";
		const key = canonicalModelKey(provider, id);
		if (seen.has(key)) continue;
		seen.add(key);
		const bare = bareModelId(id, provider);
		const rows = groups.get(provider) ?? [];
		rows.push({ key, label: model.name ? `${model.name} (${bare})` : bare });
		groups.set(provider, rows);
	}
	return [...groups.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([provider, rows]) => ({ provider, rows: rows.sort((a, b) => a.label.localeCompare(b.label)) }));
}
