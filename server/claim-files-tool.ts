import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { relative, sep } from "node:path";
import { Type } from "typebox";
import { pick, type ServerLang } from "./i18n.js";
import { isInsideRoots } from "./path-boundary.js";
import { CLAIM_FILES_TOOL_NAME } from "./tool-manager.js";
import { CLAIM_TTL_MS, matchClaims, resolveClaimPath, type Claim, type ClaimStore } from "./claim-store.js";
import type { TouchedFile } from "./conversation-touches.js";

export { CLAIM_FILES_TOOL_NAME };

export const CLAIM_FILES_ACTIONS = ["claim", "release", "list"] as const;

/**
 * 工具提示词（纯英文精简，三处职责分离）：description 说这是什么，snippet 说何时想起它，
 * 这里说「怎么做 / 顺序 / 禁区」。
 *
 * 现实一点：**主对话的提示词是宿主渲染的**（`server/prompt-composer.ts`，`{{guidelines}}` 那段
 * 已经下线），所以 guidelines 真正落地的地方是子代理（走 SDK 默认提示词）与工具提示词编辑器；
 * 主对话的行为触发点靠两件事：snippet（进工具列表）+ 每轮尾部提醒
 * （`claimBriefingText` → `HostToolPorts.claimReminder`）。两处都改了，才叫「改提示词」。
 */
export const CLAIM_FILES_PROMPT_GUIDELINES = [
	"Claim before your first edit once you know the paths: this table is how a parallel run sees you coming",
	"Conflicting paths come back as conflicts (first-wins): steer around them or ask the user, never overwrite",
	"Claims are advisory and short-lived (this conversation's claims are released at its next turn start, and by TTL): a stale table is not permission to edit someone else's file",
];

type ClaimFilesAction = (typeof CLAIM_FILES_ACTIONS)[number];

export interface ClaimFilesHost {
	cwd(): string;
	self(): { convId: string; title: string };
	store(): ClaimStore | undefined;
}

function fmtTtl(ms: number): string {
	const m = Math.round(ms / 60000);
	return m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ""}` : `${m}m`;
}

export function makeClaimFilesTool(host: ClaimFilesHost, lang?: () => ServerLang): ToolDefinition {
	const getLang: () => ServerLang = lang ?? (() => "en");
	const text = (t: string, details: unknown = {}): { content: { type: "text"; text: string }[]; details: unknown } => ({
		content: [{ type: "text", text: t }],
		details,
	});
	return defineTool({
		name: CLAIM_FILES_TOOL_NAME,
		label: "Claim files to avoid parallel conflicts",
		description:
			"Advisory file reservation for parallel runs: first-wins, released when this conversation starts its next turn (or by TTL).",
		promptSnippet: "claim paths before your first edit when the project may run in parallel",
		promptGuidelines: [...CLAIM_FILES_PROMPT_GUIDELINES],
		parameters: Type.Object({
			action: Type.Optional(Type.Unsafe<ClaimFilesAction>({ type: "string", enum: [...CLAIM_FILES_ACTIONS] })),
			paths: Type.Optional(Type.Array(Type.String())),
			note: Type.Optional(Type.String()),
			ttlMinutes: Type.Optional(Type.Number()),
		}),
		execute: async (_id, p, _signal, _onUpdate, _ctx) => {
			const store = host.store();
			if (!store) {
				return text(
					pick(
						getLang(),
						`认领表暂不可用（服务端未接线），先按无认领处理。`,
						`Claim store unavailable (not wired); proceed as if nothing is claimed.`,
						"claimfiles.no.store",
					),
				);
			}
			const cwd = host.cwd();
			const self = host.self();
			const action = (p.action ?? "list").trim().toLowerCase();
			if (action === "list") {
				const rows = store.list(cwd);
				const L = getLang();
				if (rows.length === 0) {
					return text(
						pick(
							L,
							`本项目暂无认领（parallel reminder 的触碰集照常工作）。`,
							`No claims in this project (parallel touch reminders still apply).`,
							"claimfiles.list.empty",
						),
						{ cwd, total: 0, claims: [] },
					);
				}
				const lines = rows.map((c) => {
					const own = c.ownerConvId === self.convId;
					const ttl = fmtTtl(Math.max(0, c.expiresAt - Date.now()));
					const who = pick(
						L,
						own ? "（本对话）" : "（其它对话）",
						own ? "(this conversation)" : "(another conversation)",
						own ? "claimfiles.list.own" : "claimfiles.list.other",
					);
					return `- ${c.path} · 「${c.ownerTitle}」${who}${c.note ? ` · ${c.note}` : ""} · ${pick(
						L,
						`剩约 ${ttl}`,
						`~${ttl} left`,
						"claimfiles.list.ttl",
						{ ttl },
					)}`;
				});
				// 本对话自己的（前几轮遗留）必须能认出来：否则读表的人会把它们当成并发会话——真这么误判过。
				const ownCount = rows.filter((c) => c.ownerConvId === self.convId).length;
				if (ownCount > 0) {
					lines.push(
						pick(
							L,
							`（其中 ${ownCount} 条是本对话留下的：下一轮开始时会自动释放；现在也能用 action="release" 清掉。）`,
							`(${ownCount} of them are from this conversation: released automatically at its next turn; you can also clear them now with action="release".)`,
							"claimfiles.list.own.tail",
							{ count: ownCount },
						),
					);
				}
				return text(
					`${pick(
						L,
						`本项目认领表（${rows.length} 条，先到先得，只作绕行参考）：`,
						`Claim table for this project (${rows.length}, first-wins, advisory):`,
						"claimfiles.list.head",
						{ total: rows.length },
					)}\n${lines.join("\n")}`,
					{
						cwd,
						total: rows.length,
						claims: rows.map((c) => ({
							path: c.path,
							ownerTitle: c.ownerTitle,
							note: c.note,
							own: c.ownerConvId === self.convId,
						})),
					},
				);
			}
			if (action === "claim" || action === "release") {
				const rawPaths = Array.isArray(p.paths) ? p.paths : [];
				if (action === "release" && rawPaths.length === 0) {
					const n = await store.release(cwd, self.convId);
					return text(
						pick(
							getLang(),
							n > 0 ? `已释放你名下 ${n} 条认领。` : `你名下没有认领，无事可做。`,
							n > 0 ? `Released ${n} of your claim(s).` : `You hold no claims; nothing to do.`,
							"claimfiles.release.all",
							{ n },
						),
						{ cwd, released: n },
					);
				}
				if (rawPaths.length === 0) {
					return text(
						pick(
							getLang(),
							`action=${action} 需要 paths（release 不给 paths = 全放自己名下的）。`,
							`action=${action} needs paths (release without paths = free all yours).`,
							"claimfiles.bad.paths",
							{ action },
						),
					);
				}
				const bad = rawPaths.filter((s) => !resolveClaimPath(s, cwd));
				if (bad.length > 0) {
					return text(
						pick(
							getLang(),
							`这些路径不在项目目录内，认领只接受项目内路径：${bad.slice(0, 3).join("、")}${bad.length > 3 ? `（等 ${bad.length} 个）` : ""}。`,
							`These paths escape the project directory (claims are project-local): ${bad.slice(0, 3).join(", ")}${bad.length > 3 ? ` (+${bad.length - 3})` : ""}.`,
							"claimfiles.bad.outside",
							{ paths: bad.slice(0, 3).join(", ") },
						),
					);
				}
				if (action === "claim") {
					const ttlMs =
						typeof p.ttlMinutes === "number" && Number.isFinite(p.ttlMinutes)
							? Math.floor(p.ttlMinutes * 60000)
							: CLAIM_TTL_MS;
					const { claimed, conflicts } = await store.claim(
						cwd,
						{ convId: self.convId, title: self.title },
						rawPaths.map((s) => ({
							path: s,
							...(typeof p.note === "string" && p.note.trim() ? { note: p.note } : {}),
							ttlMs,
						})),
					);
					const L = getLang();
					const ttl = fmtTtl(ttlMs);
					const okLine =
						claimed.length > 0
							? pick(
									L,
									`已认领 ${claimed.length} 个（${claimed.map((c) => c.path).join("、")}），约 ${ttl} 后过期（你发 prompt 自动续）。`,
									`Claimed ${claimed.length} (${claimed.map((c) => c.path).join(", ")}), expiring in ~${ttl} (refreshed by your prompts).`,
									"claimfiles.claim.ok",
									{
										n: claimed.length,
										paths: claimed.map((c) => c.path).join(", "),
										pathsZh: claimed.map((c) => c.path).join("、"),
										pathsEn: claimed.map((c) => c.path).join(", "),
										ttl,
									},
								)
							: "";
					const clashLine =
						conflicts.length > 0
							? pick(
									L,
									`先到先得，以下已被别人认领（没抢占）：${conflicts.map((c) => `${c.path}（「${c.claim.ownerTitle}」${c.claim.note ? `：${c.claim.note}` : ""}）`).join("；")} —— 绕行，或问用户。`,
									`First-wins; already claimed by others (not overridden): ${conflicts.map((c) => `${c.path} ("${c.claim.ownerTitle}"${c.claim.note ? `: ${c.claim.note}` : ""})`).join("; ")} — steer clear or ask the user.`,
									"claimfiles.claim.conflict",
									{ n: conflicts.length },
								)
							: "";
					return text(
						[okLine, clashLine].filter(Boolean).join("\n") ||
							pick(L, `无事可做。`, `Nothing to do.`, "claimfiles.claim.noop"),
						{
							cwd,
							claimed: claimed.map((c) => c.path),
							conflicts: conflicts.map((c) => ({ path: c.path, ownerTitle: c.claim.ownerTitle })),
						},
					);
				}
				const n = await store.release(cwd, self.convId, rawPaths);
				return text(
					pick(
						getLang(),
						n > 0
							? `已释放 ${n} 条你名下的认领（别人的动不了，也没动）。`
							: `这些路径没有你名下的认领（可能是别人的，无权释放）。`,
						n > 0
							? `Released ${n} of your claim(s) (others' untouched, as they should be).`
							: `None of these are yours (possibly someone else's — not yours to release).`,
						"claimfiles.release.paths",
						{ n },
					),
					{ cwd, released: n },
				);
			}
			return text(
				pick(
					getLang(),
					`action 非法：${p.action}（只能是 claim、release 或 list）。`,
					`Invalid action: ${p.action} (must be "claim", "release" or "list").`,
					"claimfiles.bad.action",
					{ "p.action": p.action },
				),
			);
		},
	});
}

export interface ParallelPeerView {
	title: string;
	isSubagent?: boolean;
}

/**
 * 新一轮开始时的认领收尾：本对话上一轮已经结束，它留下的认领不再代表「正在开工」。
 *
 * 旧实现只靠 TTL，认领能活过好几十轮；下一条对话（甚至本对话的下一轮）看到它们，
 * 会当成并发会话去绕行——真这么误判过。释放是异步的，所以读侧同步过滤掉自己的旧行，
 * 不让「刚发起的释放还没落盘」变成一次假提示。
 */
export function refreshClaimsForTurn(store: ClaimStore | undefined, cwd: string, convId: string): Claim[] {
	if (!store) return [];
	void store.release(cwd, convId).catch(() => {});
	return store.list(cwd).filter((c) => c.ownerConvId !== convId);
}

export interface ClaimBriefingInput {
	cwd: string;
	self: { convId: string; title: string };
	claims: readonly Claim[];
	/** 同项目里当前正在运行的其他对话（不含自己）；缺省 = 无。 */
	peers?: readonly ParallelPeerView[];
	/** 本对话已经写过的文件（`extractTouches` 的结果）；惰性求值：没有别人的认领时一次都不算。 */
	touches?: () => readonly TouchedFile[];
}

/** 简报最多列几条认领：覆盖常规多文件重构（30 条），仅防极端情况撑爆上下文。 */
const BRIEFING_MAX_CLAIMS = 30;
const BRIEFING_MAX_PEERS = 5;

/** 简报里的路径一律项目相对：模型读的是相对路径，绝对路径只是白烧 token。 */
function briefingPath(cwd: string, path: string): string {
	// 越界判定走单源（`server/path-boundary.ts`）：这里只是展示层，但「是否在项目内」只能有一个答案。
	if (!isInsideRoots(path, [cwd], cwd)) return path;
	const rel = relative(cwd, path);
	return rel ? rel.split(sep).join("/") : path;
}

function capBriefTitle(title: string): string {
	const clean = title.replace(/\s+/g, " ").trim() || "untitled";
	return clean.length <= 40 ? clean : `${clean.slice(0, 39)}…`;
}

function formatPeerNames(peers: readonly ParallelPeerView[]): string {
	const labels = peers
		.map((p) => (p.isSubagent ? `subagent "${capBriefTitle(p.title)}"` : `"${capBriefTitle(p.title)}"`))
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	const shown = labels.slice(0, BRIEFING_MAX_PEERS);
	return labels.length > shown.length
		? `${shown.join(", ")} (+${labels.length - shown.length} more)`
		: shown.join(", ");
}

const PARALLEL_ASK_CUE =
	"assess conflict risk first; if you need the same file, coordinate with the owner or use ask_user_question (continue in parallel / wait / watch read-only).";

/**
 * 每轮开工前的「认领简报」（认领表与并行运行者的**统一读侧出口**）：
 *
 * - 只列**别人持有**的认领与**正在并行**的其他对话：自己的认领不构成「需要绕行」的信息；
 * - 既无别人认领、也无并行运行者 = 返回 `undefined` = 这一轮完全不多一段话（零成本，不动前缀缓存）；
 * - 自己已经认领过路径时，省略重复的 `claim_files` 引导句，节省上下文；
 * - 文案必须**确定**（排序、不带剩余 TTL）：同一份状态每轮渲染出同一个字符串，缓存前缀才不会被抖碎。
 */
export function claimBriefingText(input: ClaimBriefingInput): string | undefined {
	const others = input.claims
		.filter((c) => c.ownerConvId !== input.self.convId)
		.slice()
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const peers = input.peers ?? [];
	if (others.length === 0 && peers.length === 0) return undefined;

	const selfHasClaims = input.claims.some((c) => c.ownerConvId === input.self.convId);

	if (others.length === 0) {
		const peerNames = formatPeerNames(peers);
		if (selfHasClaims) {
			return `[Parallel runs] ${peers.length} active: ${peerNames}. ${PARALLEL_ASK_CUE}`;
		}
		return `[Parallel runs] ${peers.length} active: ${peerNames}. Claim target paths (claim_files) before editing; ${PARALLEL_ASK_CUE}`;
	}

	const shown = others.slice(0, BRIEFING_MAX_CLAIMS);
	const lines = shown.map(
		(c) => `- ${briefingPath(input.cwd, c.path)} — "${capBriefTitle(c.ownerTitle)}"${c.note ? `: ${c.note}` : ""}`,
	);
	if (others.length > shown.length) lines.push(`- … ${others.length - shown.length} more`);
	const out = [
		`[Parallel claims] ${others.length} path(s) here are claimed by other conversations (advisory, first-wins):`,
		...lines,
	];
	if (peers.length > 0) {
		out.push(`Active parallel runs: ${formatPeerNames(peers)}.`);
	}
	out.push(
		selfHasClaims
			? `Steer around the claimed paths above; ${PARALLEL_ASK_CUE}`
			: `Before editing this project, state your own paths (claim_files, action="claim"); steer around the list above, and ${PARALLEL_ASK_CUE}`,
	);
	// 已经写过的文件撞上别人的认领：这是唯一需要现在就打断的信号（其余只是「知道一下」）。
	const clashes = matchClaims([...(input.touches?.() ?? [])], others, input.cwd);
	if (clashes.length > 0) {
		const paths = clashes.map(
			(c) => `${briefingPath(input.cwd, c.claim.path)} ("${capBriefTitle(c.claim.ownerTitle)}")`,
		);
		out.push(
			`⚠ You already wrote ${paths.join(", ")} — re-read before touching again, and use ask_user_question to confirm (continue in parallel / wait / watch read-only).`,
		);
	}
	return out.join("\n");
}
