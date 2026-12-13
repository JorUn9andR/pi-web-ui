/**
 * 宿主持有的斜杠命令（单源）：驱动**永不**把它们转给引擎，`getSlashCommands` 也不许把它们
 * 当成引擎命令列出去。
 *
 * 为什么单源：ACP 基类与 Claude CLI 驱动各抄过一份，`plan` 只出现在其中一份里 —— 适配器一旦
 * 广告同名命令，宿主就不再接管，plan 模式退化成一句发给模型的 prompt。新增宿主命令改这里。
 *
 * 边界：这里只说「谁的名字归宿主」；真正的实现仍在 `universal-commands.ts` / marker 服务。
 */
const HOST_OWNED_SLASH_COMMANDS: ReadonlySet<string> = new Set([
	"new",
	"name",
	"model",
	"cwd",
	"plan",
	"thinking",
	"resume",
	"reload",
	"help",
	"copy",
	"subagent",
	"pi-web-ui:quit",
]);

/** True when the host owns `name` (leading slash optional). */
export function isHostOwnedSlashCommand(name: string): boolean {
	return HOST_OWNED_SLASH_COMMANDS.has(name.trim().replace(/^\/+/, ""));
}
