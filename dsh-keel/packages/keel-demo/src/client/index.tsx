/**
 * client 半：跑在浏览器里的 Cordis 应用，产物由 scripts/build.mjs 包成
 * `window.__ModuleLoader__.load({ id, factory })` 外壳。
 *
 * 硬约束（见 ../README.md）：
 * 1. 只准 `import type` 引 dsh 包；运行时 `require()` 只能命中平台 seed 模块白名单。
 * 2. 组件永远拿不到 `ctx`：ctx 活在 `apply` 的闭包里，只把回调/observable 投给组件。
 * 3. UI 只通过 slot 注册贡献，不 import 别的功能插件的组件。
 */
import { useEffect, useState } from "react";
import type { Context } from "@deepseek-ai/cordis";
// 仅类型：把 ctx.slots 的声明合并拉进来，运行时不存在这个 import。
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";

import css from "./styles.css";

export const name = "keel-demo";
/** 只有 slots 服务是必需的；slot 的声明者由 dsh.client.inject 的图边保证先到。 */
export const inject = ["slots"];

const SLOT = "conversation.session.header.actions";

interface HostStatus {
	ok: boolean;
	uptimeMs: number;
}

function readHostStatus(signal: AbortSignal): Promise<HostStatus> {
	// 页面可能挂在反向代理的前缀下：以 document.baseURI 为基准解析，不要写死根路径。
	return fetch(new URL("keel-demo", document.baseURI), { signal, headers: { accept: "application/json" } }).then(
		async (res) => {
			if (!res.ok) throw new Error(`keel-demo: HTTP ${res.status}`);
			return (await res.json()) as HostStatus;
		},
	);
}

function DemoAction() {
	const [status, setStatus] = useState<"idle" | "loading" | "ok" | "error">("idle");
	const [uptimeMs, setUptimeMs] = useState<number | null>(null);

	useEffect(() => {
		if (status !== "loading") return;
		const abort = new AbortController();
		readHostStatus(abort.signal).then(
			(next) => {
				setUptimeMs(next.uptimeMs);
				setStatus("ok");
			},
			() => setStatus("error"),
		);
		return () => abort.abort();
	}, [status]);

	return (
		<button
			type="button"
			className="keel-demo-action"
			data-state={status === "error" ? "error" : undefined}
			title="dsh-keel 骨架样例：一次 host 路由往返"
			onClick={() => setStatus("loading")}
		>
			{status === "ok" && uptimeMs !== null ? `host up ${Math.round(uptimeMs / 1000)}s` : "keel-demo"}
		</button>
	);
}

function mountStyles(text: string): () => void {
	const el = document.createElement("style");
	el.dataset.pluginCss = name;
	el.textContent = text;
	document.head.appendChild(el);
	return () => el.remove();
}

export function apply(ctx: Context): void {
	ctx.effect(() => mountStyles(css));
	// inject 而不是直接 register：宿主 slot 尚未声明时等它出现，声明卸载时自己的贡献一起撤掉。
	ctx.slots.inject(SLOT, () =>
		ctx.slots.register(
			{
				name: SLOT,
				id: "keel-demo",
				order: 100,
			},
			DemoAction,
		),
	);
}
