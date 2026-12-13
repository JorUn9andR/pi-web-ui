import type { RefObject } from "react";
import { FiCpu } from "react-icons/fi";
import { appResourceCrossOrigin, appResourceUrl } from "../../base-url";
import { attachmentKey } from "../../composer-gate";
import { TextQuoteCard } from "../../components/TextQuoteCard";
import { openFilePreview } from "../../file-preview-bridge";
import { HostIcon } from "../../host-icon";
import { useT } from "../../i18n";
import { openImageLightbox } from "../../image-lightbox-bridge";
import type { TextQuote } from "../../types";
import { resolveWorkspaceFileUrl } from "../../workspace-file-url";

export interface ComposerAttachmentItem {
	path: string;
	name: string;
	mode?: "inline" | "reference" | "lines" | "page" | "conversation" | "quote" | "canvas" | "terminal";
	quote?: TextQuote;
	terminalId?: string;
	conversationId?: string;
	sessionPath?: string;
	isDir?: boolean;
	lines?: { start: number; end: number };
	imageData?: string;
	mimeType?: string;
	fileData?: string;
	attachmentHash?: string;
	attachmentUrl?: string;
	size?: number;
	key?: string;
}

/** 附件 → 图标词表名（数据层只写名字，渲染层统一走 `HostIcon`）。 */
function attachIconName(a: ComposerAttachmentItem): string {
	if (a.fileData || a.attachmentHash) return "file";
	if (a.isDir) return "folder";
	if (a.mode === "page") return "browser";
	if (a.mode === "canvas") return "share";
	if (a.mode === "terminal") return "desktop";
	if (a.mode === "conversation") return "message";
	if (a.mode === "reference") return "link";
	return "attachment";
}

/**
 * 进行中的上传（图片解码 / 文件读盘）：它不是附件，只是这件附件「还没定型」。
 *
 * 必须作为 `attach-row` 里的 pending 芯片出现，跟成品芯片同一行、同一锚点：芯片在原地从
 * 「准备中」变成「可发送」，用户看不到任何位移。若另起一行渲染到消息区（历史上就是这样），
 * 它既没有输入区的 `--chat-inset` 水平内衬、也没计进 `--composer-strip`，于是粘贴图片时
 * 「image.png」先贴聊天列左缘、准备好后再瞬移到输入框上方。
 */
export interface ComposerPendingUpload {
	id: string;
	name: string;
	/** `undefined` = 还没拿到进度（原生 `<progress>` 的不确定态）。 */
	percent?: number;
}

export interface ComposerAttachmentChipsProps {
	attachRowRef: RefObject<HTMLDivElement | null>;
	attachments: ComposerAttachmentItem[];
	/** 进行中的上传；渲染在附件之后，定型后正好落在同一个坑位。 */
	pendingUploads?: ComposerPendingUpload[];
	botDraftMode: boolean;
	onCancelBotDraft: () => void;
	onRemoveAttachment: (key: string) => void;
	onAnnotateImage?: (attachment: ComposerAttachmentItem, dataUrl: string) => void | Promise<void>;
}

export function ComposerAttachmentChips({
	attachRowRef,
	attachments,
	pendingUploads,
	botDraftMode,
	onCancelBotDraft,
	onRemoveAttachment,
	onAnnotateImage,
}: ComposerAttachmentChipsProps) {
	const t = useT();
	const pending = pendingUploads ?? [];
	if (attachments.length === 0 && pending.length === 0 && !botDraftMode) return null;

	return (
		<div className="attach-row" ref={attachRowRef}>
			{botDraftMode && (
				<span className="attach-chip is-bot-draft">
					<FiCpu size={12} className="attach-bot-icon" aria-hidden="true" />
					<span className="attach-label">{t("agentBotsComposerBadge")}</span>
					<button
						type="button"
						className="attach-remove"
						title={t("agentBotsCreateCancel")}
						aria-label={t("agentBotsCreateCancel")}
						onClick={onCancelBotDraft}
					>
						<HostIcon name="x" />
					</button>
				</span>
			)}
			{attachments.map((a) => {
				if (a.mode === "quote" && a.quote) {
					return <TextQuoteCard key={a.key} quote={a.quote} onRemove={() => onRemoveAttachment(attachmentKey(a))} />;
				}
				const isImage = Boolean(
					a.imageData ||
					a.mimeType?.startsWith("image/") ||
					(a.path && /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(a.path)),
				);
				const isFile = Boolean(
					a.attachmentHash ||
					(a.path && !a.isDir && a.mode !== "conversation" && a.mode !== "page" && a.mode !== "canvas"),
				);
				const resourceUrl = a.attachmentUrl
					? a.attachmentUrl.startsWith("/")
						? appResourceUrl(a.attachmentUrl)
						: a.attachmentUrl
					: undefined;
				const isPreviewable = Boolean(a.imageData || resourceUrl || isFile);
				const imgSrc = isImage
					? (resourceUrl ??
						(a.imageData
							? a.imageData.startsWith("data:")
								? a.imageData
								: `data:${a.mimeType ?? "image/png"};base64,${a.imageData}`
							: a.path
								? resolveWorkspaceFileUrl(a.path)
								: undefined))
					: undefined;
				const handlePreview = () => {
					if (imgSrc) {
						openImageLightbox({
							src: imgSrc,
							alt: a.name,
							onSaveAnnotation: onAnnotateImage ? (dataUrl) => onAnnotateImage(a, dataUrl) : undefined,
						});
					} else if (isFile && a.path) {
						openFilePreview({ path: a.path, name: a.name });
					} else if (resourceUrl) {
						window.open(resourceUrl, "_blank", "noopener,noreferrer");
					}
				};
				const baseTitle =
					isImage && (a.imageData || a.attachmentHash)
						? t("attachImage", { name: a.name })
						: a.fileData || a.attachmentHash
							? t("attachFile", { name: a.name })
							: a.isDir
								? t("folderRef", { path: a.path })
								: a.mode === "page"
									? t("attachPage", { name: a.name })
									: a.mode === "canvas"
										? `${t("canvasTab")} · ${a.name}`
										: a.mode === "terminal"
											? t("attachTerminal", { name: a.name })
											: a.mode === "conversation"
												? t("attachConversation", { name: a.name })
												: a.mode === "reference"
													? t("refOnly", { path: a.path })
													: a.mode === "lines" && a.lines
														? t("attachLines", {
																path: a.path,
																start: a.lines.start,
																end: a.lines.end,
															})
														: t("attachContent", { path: a.path });
				return (
					<span
						key={
							a.key ??
							(a.mode === "conversation"
								? `conv|${a.conversationId ?? ""}|${a.sessionPath ?? ""}`
								: `${a.path}|${a.mode}|${a.lines ? `${a.lines.start}-${a.lines.end}` : ""}`)
						}
						className={`attach-chip ${isImage ? "image" : a.fileData || a.attachmentHash ? "file" : a.mode}${isPreviewable ? " previewable" : ""}`}
						title={baseTitle + (isPreviewable ? ` (${isImage ? t("toolImageZoom") : t("fileOpenPreview")})` : "")}
						onClick={isPreviewable ? handlePreview : undefined}
						role={isPreviewable ? "button" : undefined}
						tabIndex={isPreviewable ? 0 : undefined}
						onKeyDown={
							isPreviewable
								? (e) => {
										if (e.key === "Enter" || e.key === " ") {
											e.preventDefault();
											handlePreview();
										}
									}
								: undefined
						}
					>
						{imgSrc ? (
							<img crossOrigin={appResourceCrossOrigin(imgSrc)} src={imgSrc} alt={a.name} className="attach-thumb" />
						) : (
							<HostIcon name={attachIconName(a)} />
						)}
						<span className="attach-label" title={a.name}>
							{a.name}
						</span>
						{a.mode === "lines" && a.lines && (
							<span className="attach-range">
								L{a.lines.start}-{a.lines.end}
							</span>
						)}
						<button
							type="button"
							className="attach-remove"
							title={t("removeAttachment")}
							onClick={(e) => {
								e.stopPropagation();
								onRemoveAttachment(attachmentKey(a));
							}}
						>
							<HostIcon name="x" />
						</button>
					</span>
				);
			})}
			{pending.map((p) => {
				const label =
					p.percent === undefined
						? t("uploadPreparing", { name: p.name })
						: t("uploadReading", { name: p.name, percent: p.percent });
				return (
					<span
						key={p.id}
						className="attach-chip is-pending"
						role="status"
						aria-busy="true"
						aria-label={label}
						title={label}
					>
						<HostIcon name={isPendingImageName(p.name) ? "image" : "attachment"} />
						<span className="attach-label" title={p.name}>
							{p.name}
						</span>
						<progress className="attach-progress" max={100} value={p.percent} />
					</span>
				);
			})}
		</div>
	);
}

/** 上传中的条目只有文件名可用：按扩展名选图标，不做内容嗅探。 */
function isPendingImageName(name: string): boolean {
	return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name);
}
