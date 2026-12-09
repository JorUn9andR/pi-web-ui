/**
 * host 半：跑在 dsh 的 Node 进程里。
 *
 * 硬约束（dsh-keel 骨架规则，见 ../README.md）：
 * 1. 只准 `import type`；运行时不 import 任何 `@deepseek-ai/*`——本地 link 安装的插件没有
 *    自己的 node_modules，运行时 import 会解析失败把 fiber 打挂。能力一律从 `ctx` 拿。
 * 2. 注册即 effect：Cordis 在插件卸载时自动回收 ctx 上的注册，不需要手写清理。
 * 3. 自建 HTTP 路由不在 Connection 的 `/api` 信任围栏内，必须自己做同源/来源判定。
 */
import type { Context } from "@deepseek-ai/cordis";

export const name = "keel-demo";
export const inject = ["webServer", "tools"];

/** 自建路由前缀。故意不用 `/api`，避免和 Connection 的信任围栏抢匹配。 */
const PREFIX = "/keel-demo";

const startedAt = Date.now();

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});
}

/** `/api` 之外的自建路由没有现成的同源保护：写操作必须自己挡跨站。 */
function isSameOrigin(req: import("node:http").IncomingMessage): boolean {
	const origin = req.headers.origin;
	if (origin === undefined) return true; // 同源 GET 不带 Origin
	try {
		return new URL(origin).host === req.headers.host;
	} catch {
		return false;
	}
}

export function apply(ctx: Context): void {
	// —— host 能力①：一条自己的 HTTP 路由（前端用它取 host 侧状态；要推流就让它长连 SSE） ——
	ctx.webServer.register({
		kind: "prefix",
		path: PREFIX,
		handler: (req, res) => {
			if (req.method !== "GET" && req.method !== "HEAD") {
				res.writeHead(405).end();
				return;
			}
			if (!isSameOrigin(req)) {
				res.writeHead(403).end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
			res.end(
				JSON.stringify({
					ok: true,
					plugin: name,
					uptimeMs: Date.now() - startedAt,
					path: (req.url ?? "").split("?")[0],
				}),
			);
		},
	});

	// —— host 能力②：一个模型可调用的工具。用普通对象字面量注册，不 import defineTool ——
	ctx.tools.register({
		name: "keel_demo_ping",
		description: "Return the dsh-keel demo plugin's uptime in milliseconds.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		output: {
			schema: { type: "integer" },
			render: (_args, value) => [{ type: "text", text: `keel-demo uptime: ${String(value)} ms` }],
		},
		async execute() {
			return Date.now() - startedAt;
		},
	});
}
