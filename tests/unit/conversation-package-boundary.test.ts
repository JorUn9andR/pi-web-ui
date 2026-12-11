import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "..", "..", "packages", "conversation");

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walk(full));
		else if (entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

const IMPORT = /(?:from\s+|import\s*\(\s*)["']([^"']+)["']/g;

function importsOf(file: string): string[] {
	const source = readFileSync(file, "utf8");
	return [...source.matchAll(IMPORT)].map((match) => match[1]);
}

describe("packages/conversation 的解耦边界（I8）", () => {
	it("组件内只允许 node 内建与包内相对引用", () => {
		const offenders: string[] = [];
		const files = walk(packageRoot);
		expect(files.length).toBeGreaterThan(5);
		for (const file of files) {
			for (const specifier of importsOf(file)) {
				if (specifier.startsWith("node:") || specifier.startsWith("./") || specifier.startsWith("../")) continue;
				offenders.push(`${relative(packageRoot, file)} → ${specifier}`);
			}
		}
		expect(offenders, `组件不许依赖宿主或第三方：\n${offenders.join("\n")}`).toEqual([]);
	});

	it("组件内不出现宿主目录、SDK 与宿主框架的名字", () => {
		const banned = [
			"server/",
			"web/src",
			"desktop/",
			"mobile/",
			"keel-engine/",
			"@earendil-works/",
			"@cindy/",
			"express",
			"electron",
		];
		const offenders: string[] = [];
		for (const file of walk(packageRoot)) {
			for (const specifier of importsOf(file)) {
				for (const needle of banned) {
					if (specifier.includes(needle)) offenders.push(`${relative(packageRoot, file)} → ${specifier}`);
				}
			}
		}
		expect(offenders).toEqual([]);
	});
});
