import { describe, expect, it } from "vitest";
import { changedLineRange, readLineRangeFromArgs, toolFileTarget } from "../../web/src/tool-file-preview";
import type { DiffHunk } from "../../web/src/file-diff";

const editDiff = (hunks: DiffHunk[]) =>
	({
		filePath: "a.ts",
		isWrite: false,
		hunks,
	}) as never;

describe("tool file preview targets", () => {
	it("readLineRangeFromArgs uses offset/limit", () => {
		expect(readLineRangeFromArgs(JSON.stringify({ path: "a.md", offset: 10, limit: 5 }))).toEqual({
			lineStart: 10,
			lineEnd: 14,
		});
	});

	it("readLineRangeFromArgs supports startLine without limit", () => {
		expect(readLineRangeFromArgs(JSON.stringify({ path: "a.md", startLine: 3 }))).toEqual({ lineStart: 3 });
	});

	it("readLineRangeFromArgs does not force source view for line 1", () => {
		expect(readLineRangeFromArgs(JSON.stringify({ path: "a.md", offset: 1, limit: 20 }))).toEqual({});
	});

	it("readLineRangeFromArgs tolerates streaming (partial JSON)", () => {
		expect(readLineRangeFromArgs('{"path":"a.md","offset": 42, "limit": 10')).toEqual({
			lineStart: 42,
			lineEnd: 51,
		});
	});

	it("readLineRangeFromArgs returns empty without a target line", () => {
		expect(readLineRangeFromArgs(undefined)).toEqual({});
		expect(readLineRangeFromArgs(JSON.stringify({ path: "a.md" }))).toEqual({});
	});

	it("changedLineRange picks the first and last changed new lines", () => {
		const hunks: DiffHunk[] = [
			{
				header: "@@ -1,3 +1,4 @@",
				lines: [
					{ type: "context", oldLineNum: 1, newLineNum: 1, content: "a" },
					{ type: "del", oldLineNum: 2, content: "b" },
					{ type: "add", newLineNum: 2, content: "B" },
					{ type: "context", oldLineNum: 3, newLineNum: 3, content: "c" },
					{ type: "add", newLineNum: 4, content: "d" },
				],
			},
		];
		expect(changedLineRange(hunks)).toEqual({ lineStart: 2, lineEnd: 4 });
	});

	it("changedLineRange falls back to oldLineNum for deletion-only hunks", () => {
		const hunks: DiffHunk[] = [
			{
				header: "@@ -7,2 +7,1 @@",
				lines: [
					{ type: "context", oldLineNum: 7, newLineNum: 7, content: "a" },
					{ type: "del", oldLineNum: 8, content: "b" },
				],
			},
		];
		expect(changedLineRange(hunks)).toEqual({ lineStart: 8, lineEnd: 8 });
	});

	it("changedLineRange only highlights the first change, not the span across distant hunks", () => {
		const hunks: DiffHunk[] = [
			{
				header: "@@ -5,1 +5,1 @@",
				lines: [
					{ type: "del", oldLineNum: 5, content: "old" },
					{ type: "add", newLineNum: 5, content: "new" },
				],
			},
			{
				header: "@@ -500,1 +500,1 @@",
				lines: [
					{ type: "del", oldLineNum: 500, content: "old" },
					{ type: "add", newLineNum: 500, content: "new" },
				],
			},
		];
		expect(changedLineRange(hunks)).toEqual({ lineStart: 5, lineEnd: 5 });
	});

	it("changedLineRange skips a leading hunk with no changes", () => {
		const hunks: DiffHunk[] = [
			{
				header: "@@ -1,2 +1,2 @@",
				lines: [
					{ type: "context", oldLineNum: 1, newLineNum: 1, content: "a" },
					{ type: "context", oldLineNum: 2, newLineNum: 2, content: "b" },
				],
			},
			{
				header: "@@ -9,1 +9,1 @@",
				lines: [{ type: "add", newLineNum: 9, content: "c" }],
			},
		];
		expect(changedLineRange(hunks)).toEqual({ lineStart: 9, lineEnd: 9 });
	});

	it("toolFileTarget keeps read/write/edit distinct and ignores non-file tools", () => {
		expect(toolFileTarget({ name: "read", argumentsText: '{"offset":8,"limit":2}' }, { path: "a.md" })).toEqual({
			path: "a.md",
			lineStart: 8,
			lineEnd: 9,
		});
		expect(
			toolFileTarget({ name: "write", argumentsText: "{}" }, { path: "a.md" }, undefined, "", editDiff([])),
		).toEqual({
			path: "a.md",
		});
		expect(
			toolFileTarget(
				{ name: "edit" },
				{ path: "a.ts" },
				undefined,
				"",
				editDiff([
					{
						header: "@@ -3,1 +3,1 @@",
						lines: [{ type: "add", newLineNum: 3, content: "x" }],
					},
				]),
			),
		).toEqual({ path: "a.ts", lineStart: 3, lineEnd: 3 });
		// 别的工具也可能带 path 参数，但它们不是文件视图，不生成 chip。
		expect(toolFileTarget({ name: "grep", argumentsText: '{"path":"a.ts"}' }, { path: "a.ts" })).toBeNull();
		expect(toolFileTarget({ name: "read" }, {})).toBeNull();
	});

	it("changedLineRange ignores hunks without changed lines", () => {
		expect(changedLineRange([])).toEqual({});
		expect(
			changedLineRange([
				{
					header: "@@ -1,1 +1,1 @@",
					lines: [{ type: "context", oldLineNum: 1, newLineNum: 1, content: "a" }],
				},
			]),
		).toEqual({});
	});
});
