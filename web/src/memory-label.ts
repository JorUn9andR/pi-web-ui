/**
 * 记忆面板的**显示标签**单源：别名 > Bot 名（仅 `bot/<id>` 那一级）> 原始名。
 *
 * 为什么单独一层：定位只认路径（`scope` + `path`），路径又必须是稳定、可寻址的 ASCII 串，
 * 于是 `bot/<botId>` 把一串 uuid 顶到了人眼前。显示名是**另一件事**：它允许变、允许丢，
 * 丢了就回落到原样。因此这里只做纯映射，任何读写/检索/同步都不许读它。
 *
 * 三条优先级来自两处事实源：
 *   1. 人手填的别名（`<dataDir>/memory/.aliases.json`，见 `server/memory/aliases.ts`）——最高；
 *   2. Bot 名字（`device-center` 注册表）——只补 `bot/<id>` 这一级，Bot 改名后标签跟着变；
 *   3. 原名。
 */

export type MemoryNodeKind = "doc" | "folder";

export interface MemoryLabelSources {
	/** 别名表：键 = 相对 `<dataDir>/memory` 的路径（文章带 `.md`，文件夹不带）。 */
	aliases: Readonly<Record<string, string>>;
	/** Bot id → 名字（注册表投影；缺失时回落到 id）。 */
	botNames: Readonly<Record<string, string>>;
}

const BOT_NAMESPACE = "bot";
/** 需要两段才算一个 scope 的命名空间（与服务端 `scopeOfMemorySegments` 同一条规则）。 */
const MULTI_SEGMENT_NAMESPACES = new Set(["bot", "plugin", "workspace"]);

function splitPath(path: string): string[] {
	return String(path ?? "")
		.trim()
		.replace(/\\/g, "/")
		.split("/")
		.filter(Boolean);
}

/** `bot/<id>` 或 `bot/<id>/...` → `<id>`；不在 Bot scope 里返回 null。 */
export function botIdOfMemoryPath(path: string): string | null {
	const parts = splitPath(path);
	return parts[0] === BOT_NAMESPACE && parts.length >= 2 ? parts[1] : null;
}

/** 由路径段推导 scope：`bot/<id>` 族取两段，其余取一段。 */
function scopeOfSegments(parts: string[]): string | null {
	if (parts.length === 0) return null;
	return MULTI_SEGMENT_NAMESPACES.has(parts[0]) && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

/**
 * 把面板里敲的路径拆成 `scope` + scope 内路径（强制 `.md`），供「新建文档」输入框使用。
 * 命名空间规则只有上面一份：`bot/<id>/note.md` → `{ scope: "bot/<id>", path: "note.md" }`。
 */
export function splitMemoryScopePath(raw: string): { scope: string; path: string } | null {
	const parts = splitPath(raw);
	if (parts.length === 0) return null;
	const withMd = (name: string) => (name.toLowerCase().endsWith(".md") ? name : `${name}.md`);
	if (parts.length === 1) return { scope: "global", path: withMd(parts[0]) };
	const scope = scopeOfSegments(parts.slice(0, -1));
	if (!scope) return null;
	const rest = parts.slice(scope.split("/").length, -1);
	return { scope, path: [...rest, withMd(parts[parts.length - 1])].join("/") };
}

/** 单个节点的标签：别名 > Bot 名（仅 `bot/<id>` 目录本身）> 原始名。 */
export function memoryNodeLabel(
	node: { kind: MemoryNodeKind; path: string; name: string },
	sources: MemoryLabelSources,
): string {
	const path = splitPath(node.path).join("/");
	const alias = sources.aliases[path]?.trim();
	if (alias) return alias;
	const botId = botIdOfMemoryPath(path);
	// 只有 `bot/<id>` 这一级替换成 Bot 名：`bot` 命名空间本身与它下面的 `facts/` 仍显示原名。
	if (node.kind === "folder" && botId !== null && path === `${BOT_NAMESPACE}/${botId}`) {
		return sources.botNames[botId]?.trim() || node.name;
	}
	return node.name;
}

/**
 * 一路取到叶子的标签（面包屑、搜索结果、删除确认共用）。
 * `leafName` 缺省时按路径尾段去掉 `.md`。
 */
export function memoryPathLabels(
	input: { path: string; kind: MemoryNodeKind; leafName?: string },
	sources: MemoryLabelSources,
): { path: string; label: string }[] {
	const parts = splitPath(input.path);
	const out: { path: string; label: string }[] = [];
	let acc = "";
	for (let i = 0; i < parts.length; i++) {
		acc = acc ? `${acc}/${parts[i]}` : parts[i];
		const isLeaf = i === parts.length - 1;
		const kind: MemoryNodeKind = isLeaf ? input.kind : "folder";
		const name = isLeaf ? (input.leafName ?? (kind === "doc" ? parts[i].replace(/\.md$/i, "") : parts[i])) : parts[i];
		out.push({ path: acc, label: memoryNodeLabel({ kind, path: acc, name }, sources) });
	}
	return out;
}
