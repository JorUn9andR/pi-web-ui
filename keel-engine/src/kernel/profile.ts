import type { PluginDef, ProfilePatch, ProfileRowDump } from "./types.js";

export interface ResolvedProfile {
	readonly active: readonly PluginDef[];
	readonly rows: readonly ProfileRowDump[];
}

interface MutableRow {
	plugin: PluginDef;
	enabled: boolean;
	source: string;
	replacedBy?: string;
	disabledBy?: string;
}

/**
 * 声明式 Profile 解析（参考 DSH 分层组合思想）：
 * - base 按序登记基础插件行；
 * - patches 按序应用 insert / replace / disable；
 * - 任何未知 id 的 replace 或重复 insert 均显式报错（fail-fast）；
 * - 返回最终激活列表 + 完整来源审计表（供 dump() 自省与 CI 守卫）。
 */
export function resolveProfile(base: readonly PluginDef[], patches: readonly ProfilePatch[] = []): ResolvedProfile {
	const order: string[] = [];
	const map = new Map<string, MutableRow>();

	const insertRow = (plugin: PluginDef, source: string) => {
		if (!plugin.id.trim()) {
			throw new Error(`Plugin id must be non-empty (source: ${source})`);
		}
		if (map.has(plugin.id)) {
			throw new Error(`Duplicate plugin id "${plugin.id}" in ${source}`);
		}
		order.push(plugin.id);
		map.set(plugin.id, { plugin, enabled: true, source });
	};

	for (const plugin of base) {
		insertRow(plugin, "base");
	}

	patches.forEach((patch, idx) => {
		const source = patch.source ?? `patch[${idx}]`;

		for (const plugin of patch.insert ?? []) {
			insertRow(plugin, source);
		}

		for (const [targetId, replacement] of Object.entries(patch.replace ?? {})) {
			const existing = map.get(targetId);
			if (!existing) {
				throw new Error(`Cannot replace unknown plugin "${targetId}" in ${source}`);
			}
			if (replacement.id !== targetId) {
				throw new Error(`Replacement plugin id "${replacement.id}" must match target id "${targetId}" in ${source}`);
			}
			existing.plugin = replacement;
			existing.replacedBy = source;
			existing.enabled = true;
			existing.disabledBy = undefined;
		}

		for (const targetId of patch.disable ?? []) {
			const existing = map.get(targetId);
			if (!existing) {
				throw new Error(`Cannot disable unknown plugin "${targetId}" in ${source}`);
			}
			existing.enabled = false;
			existing.disabledBy = source;
		}
	});

	const rows: ProfileRowDump[] = [];
	const active: PluginDef[] = [];

	for (const id of order) {
		const row = map.get(id)!;
		rows.push({
			id: row.plugin.id,
			enabled: row.enabled,
			source: row.source,
			...(row.replacedBy ? { replacedBy: row.replacedBy } : {}),
			...(row.disabledBy ? { disabledBy: row.disabledBy } : {}),
			requires: [...(row.plugin.requires ?? [])],
			provides: [...(row.plugin.provides ?? [])],
		});
		if (row.enabled) {
			active.push(row.plugin);
		}
	}

	return { active, rows };
}
