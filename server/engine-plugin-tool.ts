/**
 * `engine_plugin`：读写引擎**自带**插件体系的行开关（当前只有 DSH profile）。
 *
 * 为什么归宿主：
 * - 「插件装没装」是 CLI 自己的 package 管理（`dsh plugin --profile acp add <pkg>`，bundle 会被
 *   自动登记进 `dsh.profile.bundles`）；这一步**不**归模型，装包是供应链动作。
 * - 「这一行开没开」才是模型能帮上忙的部分：它要能看见 profile 组合出了哪些行、谁关着，
 *   并把这些判定写进**我们自己的覆盖层**（`server/dsh-plugin-overlay.ts`），
 *   绝不改用户 `~/.dsh/profiles/<name>/cordis.patch.yml`。
 * - 生效时机不需要我们做任何事：`AcpAgentDriver.sendPrompt` 每一轮都 spawn 一个新的
 *   `dsh acp` 进程，插件树在 boot 时重新组合，所以**下一轮对话就是新树**。
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { pick, type ServerLang } from "./i18n.js";
import { ENGINE_PLUGIN_TOOL_NAME } from "./tool-manager.js";
import {
	DSH_ACP_PROFILE,
	dshHome,
	dshProfileDir,
	effectiveRows,
	readDshOverlay,
	readDshProfileRows,
	writeDshOverlay,
	type DshRowOverride,
} from "./dsh-plugin-overlay.js";

export { ENGINE_PLUGIN_TOOL_NAME };

export const ENGINE_PLUGIN_ACTIONS = ["list", "enable", "disable", "clear"] as const;

type EnginePluginAction = (typeof ENGINE_PLUGIN_ACTIONS)[number];

export interface EnginePluginHost {
	/** 数据目录：我们的覆盖层落在 `<dataDir>/dsh/overlay.json`。 */
	dataDir(): string;
	/** 选过的 DSH 可执行文件（Custom 安装路径）；缺省走 PATH / 全局包解析。 */
	executablePath?(): string | undefined;
}

type TextResult = { content: { type: "text"; text: string }[]; details: unknown };

const text = (body: string, details: unknown = {}): TextResult => ({
	content: [{ type: "text", text: body }],
	details,
});

function fmtRow(row: { id: string; name?: string; disabled: boolean; overridden: boolean }): string {
	const state = row.disabled ? "off" : "on";
	const mark = row.overridden ? "*" : " ";
	const name = row.name && row.name !== row.id ? `  ${row.name}` : "";
	return `${mark} ${state.padEnd(3)} ${row.id}${name}`;
}

export function makeEnginePluginTool(host: EnginePluginHost, lang?: () => ServerLang): ToolDefinition {
	const getLang: () => ServerLang = lang ?? (() => "en");

	return defineTool({
		name: ENGINE_PLUGIN_TOOL_NAME,
		label: "Engine plugin rows",
		description:
			"List or toggle the rows of the engine's own plugin tree (DSH profile). Install/remove of packages stays manual; toggles are written to pi-web-ui's own overlay layer and apply from the next turn.",
		promptSnippet: "inspect or toggle DSH plugin rows (own overlay layer, next turn)",
		parameters: Type.Object({
			action: Type.Optional(Type.Unsafe<EnginePluginAction>({ type: "string", enum: [...ENGINE_PLUGIN_ACTIONS] })),
			id: Type.Optional(Type.String({ description: "Row id from `list` (required for enable / disable / clear)" })),
		}),
		execute: async (_id, p) => {
			const dataDir = host.dataDir();
			if (!dataDir) {
				return text(
					pick(getLang(), "服务端没给数据目录，覆盖层无处可写。", "No data dir on the server; nothing to write."),
				);
			}
			const action = ((p.action ?? "list").trim().toLowerCase() || "list") as EnginePluginAction;
			const executablePath = host.executablePath?.();
			const dump = await readDshProfileRows(executablePath ? { executablePath } : {});
			if (dump.error) {
				return text(
					pick(
						getLang(),
						`读不到 DSH 插件树（${dump.error}）。先确认这台机器装了 dsh CLI：npm i -g @deepseek-ai/dsh。`,
						`Cannot read the DSH plugin tree (${dump.error}). Make sure the dsh CLI is installed here: npm i -g @deepseek-ai/dsh.`,
					),
					{ error: dump.error },
				);
			}
			const rows = effectiveRows(dump.rows, await readDshOverlay(dataDir));
			if (rows.length === 0) {
				return text(
					pick(getLang(), "组合树是空的：这个 profile 还没有任何行。", "The composed tree is empty for this profile."),
				);
			}

			if (action === "list") {
				const header = pick(
					getLang(),
					`DSH profile \`${DSH_ACP_PROFILE}\`（${dshProfileDir()}）组合出 ${rows.length} 行；\`*\` = 由 pi-web-ui 覆盖层决定：`,
					`DSH profile \`${DSH_ACP_PROFILE}\` (${dshProfileDir()}) composes ${rows.length} rows; \`*\` = decided by pi-web-ui's overlay:`,
				);
				return text([header, ...rows.map(fmtRow)].join("\n"), { rows });
			}

			const id = (p.id ?? "").trim();
			if (action === "clear" && !id) {
				await writeDshOverlay(dataDir, []);
				return text(
					pick(
						getLang(),
						"已清空覆盖层：所有行回到 DSH 自己的配置（下一轮对话生效）。",
						"Overlay cleared: every row falls back to DSH's own config (applies from the next turn).",
					),
				);
			}
			if (!id) {
				return text(
					pick(
						getLang(),
						"需要 `id`：先用 action=list 看行 id。",
						"`id` is required: call action=list first to see row ids.",
					),
				);
			}
			const target = rows.find((row) => row.id === id);
			if (!target) {
				return text(
					pick(
						getLang(),
						`组合树里没有 \`${id}\` 这一行（共 ${rows.length} 行）。可能没装、或拼错了；用 action=list 核对。`,
						`No row \`${id}\` in the composed tree (${rows.length} rows). It may be uninstalled or misspelled; check action=list.`,
					),
				);
			}

			const overrides = await readDshOverlay(dataDir);
			const next: DshRowOverride[] = overrides.filter((row) => row.id !== id);
			if (action === "enable" || action === "disable") {
				next.push({ id, disabled: action === "disable" });
			}
			await writeDshOverlay(dataDir, next);
			const home = dshHome();
			if (action === "clear") {
				return text(
					pick(
						getLang(),
						`已撤销对 \`${id}\` 的覆盖：这一行回到 DSH 自己的判定（下一轮对话生效）。`,
						`Override for \`${id}\` removed: the row falls back to DSH's own decision (applies from the next turn).`,
					),
					{ id },
				);
			}
			return text(
				pick(
					getLang(),
					`已把 \`${id}\` 设为 ${action === "disable" ? "关" : "开"}（写在 ${dataDir}/dsh/overlay.json，不动 ${home} 下的用户配置）。下一轮对话生效。`,
					`Row \`${id}\` is now ${action === "disable" ? "off" : "on"} (written to ${dataDir}/dsh/overlay.json; the user config under ${home} is untouched). Applies from the next turn.`,
				),
				{ id, disabled: action === "disable" },
			);
		},
	});
}
