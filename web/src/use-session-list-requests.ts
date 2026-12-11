import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionSummary } from "./types";
import { normalizeSessionPathKey } from "./use-chat";

type Request = { type: "list_sessions"; path?: string; limit?: number };
export function useSessionListRequests({
	send,
	ready,
	status,
	engine,
	/** 每次成功握手 +1（重连 / 服务重启）：在飞表要跟着重置，否则旧请求占着位置（#1041）。 */
	connectionEpoch,
	cwd,
	sessions,
	projectSessions,
	projectSessionsPartial,
}: {
	send: (message: Request) => boolean;
	ready: boolean;
	status: string;
	engine?: string;
	connectionEpoch?: number;
	cwd: string;
	sessions: SessionSummary[];
	projectSessions?: Record<string, SessionSummary[]>;
	/** 该项目当前列表来自预热缓存（`sessions.partial`）：不算回执，不能结束等待。 */
	projectSessionsPartial?: Record<string, boolean>;
}) {
	/**
	 * 在飞请求表。**主键是项目**，不是请求：服务端的 `sessions` 帧不带请求号，所以一条响应
	 * 只能按「这个项目有了新答案」来结账（同一项目的并发请求会互相结账——翻页要得更多时
	 * 仍然如此，见 `request()` 的去重口径）。不变量只有两条：
	 * 1. 表里有条目 ⇒ 一定有一颗在走（`send` 失败不进表、翻页先发后换）；
	 * 2. 表外的响应也能清掉失败标记（迟到的答案照样算答案）。
	 */
	const requests = useRef(
		new Map<
			string,
			{
				baseline?: SessionSummary[];
				timer: ReturnType<typeof setTimeout>;
				deadline: number;
				/** 在飞请求的条数：「同一个请求」才算重复，翻页（要得更多）必须放行。 */
				limit?: number;
				timedOut?: boolean;
				/** 预热帧已经顺延过一次等待窗口：只顺延一次，否则永远等不到超时。 */
				partialGraceUsed?: boolean;
			}
		>(),
	);
	const scope = `${ready}:${status}:${engine ?? ""}:${connectionEpoch ?? 0}`;
	const previousScope = useRef(scope);
	const [pending, setPending] = useState<Set<string>>(() => new Set());
	const [failed, setFailed] = useState<Set<string>>(() => new Set());
	const current = useRef({ cwd, sessions, projectSessions });
	current.current = { cwd, sessions, projectSessions };
	const remove = (values: Set<string>, key: string) => {
		if (!values.has(key)) return values;
		const next = new Set(values);
		next.delete(key);
		return next;
	};
	const expire = useCallback((key: string) => {
		const item = requests.current.get(key);
		if (item) item.timedOut = true;
		setPending((prev) => remove(prev, key));
		setFailed((prev) => new Set(prev).add(key));
	}, []);
	useEffect(() => {
		if (previousScope.current !== scope) {
			requests.current.clear();
			setPending(new Set());
			setFailed(new Set());
			previousScope.current = scope;
		}
		for (const [key, item] of requests.current) {
			if (!item.timedOut) item.timer = setTimeout(() => expire(key), Math.max(0, item.deadline - Date.now()));
		}
		return () => {
			for (const item of requests.current.values()) clearTimeout(item.timer);
		};
	}, [scope, expire]);
	useEffect(() => {
		for (const [key, item] of requests.current) {
			if (projectSessionsPartial?.[key]) {
				// 预热帧是「正在补」，不是答案（#1132）。但它会把 20 秒窗口耗掉：真正的整份扫描
				// 在它之后才开始，大项目很容易超过 20 秒 → 白闪一次「加载失败」。允许顺延一次。
				if (!item.timedOut && !item.partialGraceUsed) {
					item.partialGraceUsed = true;
					clearTimeout(item.timer);
					item.deadline = Date.now() + 20_000;
					item.timer = setTimeout(() => expire(key), 20_000);
				}
				continue;
			}
			const response = projectSessions?.[key] ?? (key === normalizeSessionPathKey(cwd) ? sessions : undefined);
			if (response === undefined || response === item.baseline) continue;
			clearTimeout(item.timer);
			requests.current.delete(key);
			setPending((prev) => remove(prev, key));
			setFailed((prev) => remove(prev, key));
		}
	}, [projectSessions, projectSessionsPartial, sessions, cwd, expire]);
	const request = useCallback(
		(message: Request) => {
			if (!ready || status !== "open") return false;
			const state = current.current;
			const key = normalizeSessionPathKey(message.path ?? state.cwd);
			const previous = requests.current.get(key);
			if (previous && !previous.timedOut && previous.limit === message.limit) return true;
			// **先发，再换账**：`send` 失败时上一轮的条目与定时器都必须原样留着。反过来（先摘定时器
			// 再 send）会让失败路径留下「有条目、没定时器」的僵尸，`pending` 永远卡死 →「显示更多」
			// 永久 disabled，直到断线/重连（scope 变化）才恢复。
			if (!send(message)) return false;
			if (previous) clearTimeout(previous.timer);
			const baseline =
				state.projectSessions?.[key] ?? (key === normalizeSessionPathKey(state.cwd) ? state.sessions : undefined);
			const timer = setTimeout(() => expire(key), 20000);
			requests.current.set(key, { baseline, timer, deadline: Date.now() + 20000, limit: message.limit });
			setPending((prev) => new Set(prev).add(key));
			setFailed((prev) => remove(prev, key));
			return true;
		},
		[send, ready, status, expire],
	);
	return { request, pending, failed };
}
