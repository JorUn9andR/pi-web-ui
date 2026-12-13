/** @vitest-environment jsdom */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "../../web/src/types.js";
import { useSessionListRequests } from "../../web/src/use-session-list-requests.js";

type Api = ReturnType<typeof useSessionListRequests>;
let api: Api;

function Harness({ send }: { send: (message: { type: "list_sessions"; path?: string; limit?: number }) => boolean }) {
	api = useSessionListRequests({
		send,
		ready: true,
		status: "open",
		cwd: "/current",
		sessions: [] as SessionSummary[],
		projectSessions: {},
	});
	return null;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
	vi.useFakeTimers();
	container = document.createElement("div");
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	vi.useRealTimers();
});

/**
 * 请求记账的唯一不变量：**表里有条目 ⇒ 一定有一颗在走**。
 * `send` 失败时把上一轮的定时器摘掉，就会留下「有条目、没定时器」的僵尸：
 * `pending` 永远不结束（「显示更多」永久 disabled / 骨架一直转），只有重连才恢复。
 */
describe("会话列表请求记账", () => {
	it("send 失败不动上一轮的账：定时器还活着，到点照样落到失败态", async () => {
		await act(async () => {
			root.render(createElement(Harness, { send: () => true }));
		});
		let first = false;
		await act(async () => {
			first = api.request({ type: "list_sessions", path: "/archive", limit: 20 });
		});
		expect(first).toBe(true);
		expect(api.pending.has("/archive")).toBe(true);

		// socket 已断但 status 还是 open（close 事件还没到）——客户端这一拍的新请求发不出去。
		await act(async () => {
			root.render(createElement(Harness, { send: () => false }));
		});
		let second = true;
		await act(async () => {
			second = api.request({ type: "list_sessions", path: "/archive", limit: 30 });
		});
		expect(second).toBe(false);

		await act(async () => {
			vi.advanceTimersByTime(20_001);
		});
		expect(api.failed.has("/archive")).toBe(true);
		expect(api.pending.has("/archive")).toBe(false);
	});

	it("同一个请求重复发起不重复记账；翻页（要得更多）放行", async () => {
		const sent: number[] = [];
		await act(async () => {
			root.render(
				createElement(Harness, {
					send: (message) => {
						sent.push(message.limit ?? 0);
						return true;
					},
				}),
			);
		});
		await act(async () => {
			api.request({ type: "list_sessions", path: "/archive", limit: 20 });
		});
		await act(async () => {
			api.request({ type: "list_sessions", path: "/archive", limit: 20 });
		});
		expect(sent).toEqual([20]);
		await act(async () => {
			api.request({ type: "list_sessions", path: "/archive", limit: 30 });
		});
		expect(sent).toEqual([20, 30]);
	});
});
