// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { GlobalPromptFiles } from "../../web/src/components/GlobalPromptFiles.js";
import { requestJson } from "../../web/src/api-client.js";

vi.mock("../../web/src/i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../web/src/api-client", () => ({ requestJson: vi.fn() }));

const catalog = {
	files: [
		{
			id: "pi:system",
			agent: "pi",
			kind: "system",
			path: "/tmp/agent/SYSTEM.md",
			custom: false,
			exists: true,
			content: "global soul",
			revision: "1:11",
			truncated: false,
		},
		{
			id: "claude:context",
			agent: "claude",
			kind: "context",
			path: "/tmp/home/.claude/CLAUDE.md",
			custom: false,
			exists: false,
			content: "",
			revision: "missing",
			truncated: false,
		},
	],
	directories: [],
	customStorageBlocked: false,
};

let root: Root | undefined;

beforeEach(() => {
	vi.mocked(requestJson).mockReset();
	vi.mocked(requestJson).mockResolvedValue(catalog);
});

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = undefined;
	document.body.innerHTML = "";
});

async function mount(onApplied = vi.fn()) {
	const host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root!.render(createElement(GlobalPromptFiles, { onApplied })));
	return onApplied;
}

function edit(selector: string, value: string) {
	const input = document.querySelector<HTMLTextAreaElement>(selector)!;
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	return input;
}

describe("global prompt files settings view", () => {
	it("lists registered files and saves an edited Pi file with its revision", async () => {
		const onApplied = await mount();
		expect(document.body.textContent).toContain("/tmp/agent/SYSTEM.md");
		expect(document.body.textContent).toContain("/tmp/home/.claude/CLAUDE.md");

		const row = document.querySelector<HTMLDivElement>(".prompt-d-row")!;
		act(() => row.click());
		act(() => document.querySelector<HTMLElement>(".prompt-d-content")!.click());
		const input = document.querySelector<HTMLTextAreaElement>(".prompt-d-textarea")!;
		expect(input.value).toBe("global soul");
		edit(".prompt-d-textarea", "updated soul");
		vi.mocked(requestJson).mockResolvedValueOnce({
			file: { ...catalog.files[0], content: "updated soul", revision: "2:13" },
		});
		await act(async () => {
			document.querySelector<HTMLTextAreaElement>(".prompt-d-textarea")!.blur();
		});

		expect(requestJson).toHaveBeenLastCalledWith("/api/global-prompts", {
			method: "PUT",
			body: { id: "pi:system", content: "updated soul", expectedRevision: "1:11" },
		});
		expect(onApplied).toHaveBeenCalledOnce();
	});

	it("keeps dirty drafts on rescan and clears the saved badge after a new edit", async () => {
		await mount();
		act(() => document.querySelector<HTMLDivElement>(".prompt-d-row")!.click());
		act(() => document.querySelector<HTMLElement>(".prompt-d-content")!.click());
		edit(".prompt-d-textarea", "dirty draft");
		vi.mocked(requestJson).mockResolvedValueOnce({
			...catalog,
			files: [{ ...catalog.files[0], content: "external change", revision: "9:16" }, catalog.files[1]],
		});
		const refresh = document.querySelector<HTMLButtonElement>(
			'.prompt-d-files-actions button[title="globalPromptRefresh"]',
		)!;
		await act(async () => refresh.click());
		expect(document.querySelector<HTMLTextAreaElement>(".prompt-d-textarea")!.value).toBe("dirty draft");

		vi.mocked(requestJson).mockResolvedValueOnce({
			file: { ...catalog.files[0], content: "dirty draft", revision: "10:11" },
		});
		await act(async () => {
			document.querySelector<HTMLTextAreaElement>(".prompt-d-textarea")!.blur();
		});
		expect(document.body.textContent).toContain("globalPromptSaved");
		act(() => document.querySelector<HTMLElement>(".prompt-d-content")!.click());
		edit(".prompt-d-textarea", "another edit");
		expect(document.body.textContent).not.toContain("globalPromptSaved");
	});

	it("allows creating a missing built-in file", async () => {
		await mount();
		const rows = document.querySelectorAll<HTMLDivElement>(".prompt-d-row");
		act(() => rows[1]!.click());
		act(() => document.querySelector<HTMLElement>(".prompt-d-content")!.click());
		const input = document.querySelector<HTMLTextAreaElement>(".prompt-d-textarea")!;
		expect(input.value).toBe("");
		expect(input.disabled).toBe(false);
		edit(".prompt-d-textarea", "claude global");
		vi.mocked(requestJson).mockResolvedValueOnce({
			file: { ...catalog.files[1], exists: true, content: "claude global", revision: "3:14" },
		});
		await act(async () => {
			document.querySelector<HTMLTextAreaElement>(".prompt-d-textarea")!.blur();
		});
		expect(requestJson).toHaveBeenLastCalledWith("/api/global-prompts", {
			method: "PUT",
			body: { id: "claude:context", content: "claude global", expectedRevision: "missing" },
		});
	});
});
