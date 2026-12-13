import { FiFileText } from "react-icons/fi";
import { openFilePreview } from "../file-preview-bridge";
import { useT } from "../i18n";

export interface ToolFileLinkProps {
	path: string;
	label?: string;
	/** 目标行；设置后预览面板会切到源码视图并滚动到这里。 */
	lineStart?: number;
	lineEnd?: number;
	className?: string;
	showIcon?: boolean;
}

/**
 * 工具卡里的文件路径 chip：点击在侧边文件预览面板里打开对应文件。
 * 自带 stopPropagation，避免触发工具卡的展开 / 详情弹窗。
 */
export function ToolFileLink({ path, label, lineStart, lineEnd, className, showIcon = true }: ToolFileLinkProps) {
	const t = useT();
	if (!path) return null;
	const name = path.split(/[\\/]/).pop() || path;
	const visible = label ?? name;
	const title = `${t("diffOpenFile")} · ${path}`;
	return (
		<button
			type="button"
			className={className ? `tool-file-link ${className}` : "tool-file-link"}
			title={title}
			aria-label={`${t("diffOpenFile")}: ${visible}`}
			onClick={(e) => {
				e.preventDefault();
				e.stopPropagation();
				openFilePreview({
					path,
					name,
					...(lineStart !== undefined ? { lineStart, lineEnd: lineEnd ?? lineStart } : {}),
				});
			}}
		>
			{showIcon && <FiFileText className="tool-file-link-icon" aria-hidden="true" />}
			<span className="tool-file-link-label">{visible}</span>
		</button>
	);
}
