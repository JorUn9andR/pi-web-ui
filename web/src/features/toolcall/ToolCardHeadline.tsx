import type { ToolHeadline } from "../../tool-args";
import type { ToolFileTarget } from "../../tool-file-preview";
import { ToolFileLink } from "../../components/ToolFileLink";

/**
 * 工具卡 headline：有可预览的文件目标时变成路径 chip，否则仍是原来的纯文本。
 * 单独一层是为了让「哪张卡能点开什么」只在 `toolFileTarget()` 里判断，渲染这里只做选择。
 */
export function ToolCardHeadline({
	headline,
	target,
}: {
	headline: ToolHeadline | null;
	target: ToolFileTarget | null;
}) {
	if (!headline) return null;
	if (!target) {
		return (
			<span className={headline.className} title={headline.title ?? headline.text}>
				{headline.prefix}
				{headline.text}
			</span>
		);
	}
	return (
		<ToolFileLink
			className={headline.className}
			path={target.path}
			label={`${headline.prefix ?? ""}${headline.text}`}
			{...(target.lineStart !== undefined ? { lineStart: target.lineStart, lineEnd: target.lineEnd } : {})}
			showIcon={false}
		/>
	);
}
