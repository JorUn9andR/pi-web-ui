import type { Express, Request, Response } from "express";
import type { MemoryService } from "./service.js";
import type { MemoryCaller, MemorySearchMode, MemoryWriteMode } from "./types.js";

const UI_CALLER: MemoryCaller = { kind: "ui", id: "web-ui" };

function handleMemoryError(res: Response, err: unknown): void {
	const code = (err as NodeJS.ErrnoException)?.code;
	const message = err instanceof Error ? err.message : String(err);
	if (code === "ENOENT") {
		res.status(404).json({ ok: false, error: message });
		return;
	}
	if (
		/Invalid|cannot be empty|escapes scope|must be relative|not authorized|Refusing to store|requires/i.test(message)
	) {
		res.status(400).json({ ok: false, error: message });
		return;
	}
	res.status(500).json({ ok: false, error: message });
}

export function registerMemoryRoutes(app: Express, service: MemoryService): void {
	app.get("/api/memory/scopes", async (_req: Request, res: Response) => {
		try {
			const scopes = await service.listScopes(UI_CALLER);
			res.json({ ok: true, scopes });
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.get("/api/memory/tree", async (req: Request, res: Response) => {
		try {
			const rawScope = req.query.scope ? String(req.query.scope).trim() : "*";
			const tree = rawScope === "*" ? await service.treeAll(UI_CALLER) : await service.tree(rawScope, UI_CALLER);
			res.json({ ok: true, ...tree });
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.post("/api/memory/folder", async (req: Request, res: Response) => {
		try {
			const path = String(req.body?.path ?? "");
			const result = await service.createFolder(path, UI_CALLER);
			res.json(result);
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.delete("/api/memory/folder", async (req: Request, res: Response) => {
		try {
			const path = String(req.query.path ?? req.body?.path ?? "");
			const result = await service.deleteFolder(path, UI_CALLER);
			res.json(result);
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	/**
	 * 设置/清除一条显示别名（`alias: ""` = 清除）。
	 * 别名只影响面板上的标签：写完不需要重建索引，也不会碰任何 `.md`。
	 */
	app.put("/api/memory/alias", async (req: Request, res: Response) => {
		try {
			const body = (req.body ?? {}) as { kind?: unknown; path?: unknown; alias?: unknown };
			const kind = body.kind === "folder" ? "folder" : "doc";
			const aliases = await service.setAlias(
				{ kind, path: String(body.path ?? ""), alias: String(body.alias ?? "") },
				UI_CALLER,
			);
			res.json({ ok: true, aliases });
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.get("/api/memory/doc", async (req: Request, res: Response) => {
		try {
			const scope = String(req.query.scope ?? "global");
			const path = String(req.query.path ?? "");
			const startLine = req.query.startLine ? Number(req.query.startLine) : undefined;
			const endLine = req.query.endLine ? Number(req.query.endLine) : undefined;
			const doc = await service.read({ scope, path, startLine, endLine }, UI_CALLER);
			res.json({ ok: true, doc });
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.put("/api/memory/doc", async (req: Request, res: Response) => {
		try {
			const body = (req.body ?? {}) as {
				scope?: string;
				path?: string;
				content?: string;
				mode?: MemoryWriteMode;
				section?: string;
			};
			if (typeof body.content !== "string") {
				res.status(400).json({ ok: false, error: "content must be a string" });
				return;
			}
			const result = await service.write(
				{
					scope: String(body.scope ?? "global"),
					path: String(body.path ?? ""),
					content: body.content,
					mode: body.mode,
					section: body.section,
				},
				UI_CALLER,
			);
			res.json(result);
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.delete("/api/memory/doc", async (req: Request, res: Response) => {
		try {
			const scope = String(req.query.scope ?? req.body?.scope ?? "global");
			const path = String(req.query.path ?? req.body?.path ?? "");
			const result = await service.delete({ scope, path }, UI_CALLER);
			res.json(result);
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.post("/api/memory/search", async (req: Request, res: Response) => {
		try {
			const body = (req.body ?? {}) as {
				scopes?: string | string[];
				scope?: string;
				query?: string;
				topK?: number;
				mode?: MemorySearchMode;
				minScore?: number;
			};
			const scopes = body.scopes ?? (body.scope ? [body.scope] : ["global"]);
			const result = await service.search(
				{
					scopes,
					query: String(body.query ?? ""),
					topK: body.topK,
					mode: body.mode,
					minScore: body.minScore,
				},
				UI_CALLER,
			);
			res.json({ ok: true, ...result });
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.post("/api/memory/reindex", async (req: Request, res: Response) => {
		try {
			const scope = String(req.body?.scope ?? req.query.scope ?? "global");
			const result = await service.reindexScope(scope, UI_CALLER);
			res.json({ ok: true, scope, ...result });
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.get("/api/memory/stats", (req: Request, res: Response) => {
		try {
			const scope = req.query.scope ? String(req.query.scope) : undefined;
			const stats = service.stats(scope, UI_CALLER);
			res.json({ ok: true, stats });
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.get("/api/memory/config", (_req: Request, res: Response) => {
		try {
			res.json({ ok: true, config: service.getConfig() });
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.put("/api/memory/config", async (req: Request, res: Response) => {
		try {
			const body = (req.body ?? {}) as Record<string, unknown>;
			const config = await service.updateConfig({
				...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
				...(typeof body.autoInject === "boolean" ? { autoInject: body.autoInject } : {}),
				...(body.provider === "local" || body.provider === "openai" ? { provider: body.provider } : {}),
				...(typeof body.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
				...(typeof body.model === "string" ? { model: body.model } : {}),
				...(typeof body.apiKey === "string" ? { apiKey: body.apiKey } : {}),
				...(body.clearApiKey === true ? { clearApiKey: true } : {}),
				...(typeof body.localModel === "string" ? { localModel: body.localModel } : {}),
				...(typeof body.hfMirror === "boolean" ? { hfMirror: body.hfMirror } : {}),
				...(body.timeoutMs !== undefined ? { timeoutMs: Number(body.timeoutMs) } : {}),
				...(body.batchSize !== undefined ? { batchSize: Number(body.batchSize) } : {}),
			});
			res.json({ ok: true, config });
		} catch (err) {
			handleMemoryError(res, err);
		}
	});

	app.post("/api/memory/install-local", async (_req: Request, res: Response) => {
		try {
			const config = await service.installLocalRuntime();
			res.json({ ok: true, config });
		} catch (err) {
			handleMemoryError(res, err);
		}
	});
}
