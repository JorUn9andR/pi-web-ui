import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { claimBriefingText, type ClaimBriefingInput } from "../../server/claim-files-tool.js";
import { ClaimStore } from "../../server/claim-store.js";
import { extractTouches } from "../../server/conversation-touches.js";

/**
 * 认领简报 = 认领表的**读侧出口**。
 *
 * 为什么值得单测：这一支以前根本不存在（`matchClaims` 只有测试在调），结果认领表只写不读——
 * 模型看不到别人的认领，也感知不到并行，于是再也不调 `claim_files`。这些用例守的是
 * 「有别人的认领就必须说出来 / 没有就一个字都不加 / 文案必须确定（不许抖缓存）」。
 */
const CWD = resolve("/repo/proj");

function input(over: Partial<ClaimBriefingInput> = {}): ClaimBriefingInput {
	return { cwd: CWD, self: { convId: "cA", title: "对话A" }, claims: [], ...over };
}

function claim(path: string, ownerConvId: string, ownerTitle = "别人", note?: string) {
	return {
		path: resolve(CWD, path),
		ownerConvId,
		ownerTitle,
		...(note ? { note } : {}),
		claimedAt: 1_000,
		expiresAt: 2_000,
	};
}

describe("claimBriefingText", () => {
	it("没有别人的认领 → undefined（这一轮一个字都不加）", () => {
		expect(claimBriefingText(input())).toBeUndefined();
		// 自己名下的认领也不构成「需要绕行」的信息：认领一轮跑完就释放。
		expect(claimBriefingText(input({ claims: [claim("a.ts", "cA", "对话A")] }))).toBeUndefined();
	});

	it("有别人的认领 → 项目相对路径 + 归属 + note", () => {
		const text = claimBriefingText(
			input({ claims: [claim("src/b.ts", "cB", "对话B", "重构导出"), claim("src/a.ts", "cB", "对话B")] }),
		);
		expect(text).toBeDefined();
		const lines = (text as string).split("\n");
		expect(lines[0]).toContain("[Parallel claims] 2 path(s)");
		// 排序稳定（同一份认领表每轮渲染一致，前缀缓存才不会被自己抖碎）。
		expect(lines[1]).toBe('- src/a.ts — "对话B"');
		expect(lines[2]).toBe('- src/b.ts — "对话B": 重构导出');
		expect(text).toContain('claim_files, action="claim"');
		expect(text).not.toContain("already wrote");
	});

	it("10 条以内全部列出不截断，超过 30 条才折叠剩余数量", () => {
		const ten = Array.from({ length: 10 }, (_, i) => claim(`f${i}.ts`, "cB", "对话B"));
		const textTen = claimBriefingText(input({ claims: ten })) as string;
		expect(textTen).not.toContain(" more");
		expect(textTen.match(/^- /gm)?.length).toBe(10);

		const many = Array.from({ length: 33 }, (_, i) => claim(`g${String(i).padStart(2, "0")}.ts`, "cB", "对话B"));
		const textMany = claimBriefingText(input({ claims: many })) as string;
		expect(textMany).toContain("- … 3 more");
		expect(textMany.match(/^- /gm)?.length).toBe(31);
	});

	it("认领表为空但同项目有并行对话 → 提示正在运行的对话并引导首次 claim_files", () => {
		let touchCalls = 0;
		const text = claimBriefingText(
			input({
				peers: [{ title: "修复鉴权" }, { title: "写单测", isSubagent: true }],
				touches: () => {
					touchCalls++;
					return [];
				},
			}),
		);
		expect(text).toContain("[Parallel runs] 2 active:");
		expect(text).toContain('"修复鉴权"');
		expect(text).toContain('subagent "写单测"');
		expect(text).toContain("Claim target paths (claim_files) before editing");
		expect(text).toContain("ask_user_question (continue in parallel / wait / watch read-only)");
		// 没有别人的认领时依然惰性，不扫 touches。
		expect(touchCalls).toBe(0);
	});

	it("自己已经认领过文件 → 省略重复的 claim_files 引导句，节省上下文", () => {
		const textNoOthers = claimBriefingText(
			input({
				claims: [claim("mine.ts", "cA", "对话A")],
				peers: [{ title: "修复鉴权" }],
			}),
		);
		expect(textNoOthers).toContain("[Parallel runs] 1 active");
		expect(textNoOthers).not.toContain("claim_files");

		const textWithOthers = claimBriefingText(
			input({
				claims: [claim("mine.ts", "cA", "对话A"), claim("other.ts", "cB", "对话B")],
				peers: [{ title: "对话B" }],
			}),
		);
		expect(textWithOthers).toContain("Active parallel runs:");
		expect(textWithOthers).toContain("Steer around the claimed paths above");
		expect(textWithOthers).not.toContain('action="claim"');
	});

	it("本对话已经写过的文件撞上别人的认领 → 点名要求先确认（走 matchClaims）", () => {
		const messages = [
			{ role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: { path: "src/a.ts" } }] },
		];
		const touches = extractTouches(messages as never);
		expect(touches.map((t) => t.path)).toEqual(["src/a.ts"]);
		const text = claimBriefingText(input({ claims: [claim("src/a.ts", "cB", "对话B")], touches: () => touches }));
		expect(text).toContain('You already wrote src/a.ts ("对话B")');
		expect(text).toContain("re-read before touching again");
		expect(text).toContain("ask_user_question to confirm (continue in parallel / wait / watch read-only)");
	});

	it("没有别人的认领时一次都不去扫触碰集（惰性）", () => {
		let calls = 0;
		const text = claimBriefingText(
			input({
				claims: [claim("a.ts", "cA", "对话A")],
				touches: () => {
					calls++;
					return [];
				},
			}),
		);
		expect(text).toBeUndefined();
		expect(calls).toBe(0);
	});

	it("真认领表跑一遍：store 里的认领能直接喂进来", async () => {
		const dir = mkdtempSync(join(tmpdir(), "claimbrief-"));
		try {
			const store = new ClaimStore(join(dir, "claims.json"));
			await store.claim(CWD, { convId: "cB", title: "对话B" }, [{ path: "src/a.ts", note: "改登录" }]);
			const text = claimBriefingText({
				cwd: CWD,
				self: { convId: "cA", title: "对话A" },
				claims: store.list(CWD),
			});
			expect(text).toContain('- src/a.ts — "对话B": 改登录');
			// 自己看自己的表：不该提醒自己绕行。
			expect(
				claimBriefingText({ cwd: CWD, self: { convId: "cB", title: "对话B" }, claims: store.list(CWD) }),
			).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
