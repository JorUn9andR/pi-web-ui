/**
 * Responsibility: 插件宿主门面（`host`）失效后的对外语义 —— 激活失效时只拒「出站 / 会话 / UI」三类调用，
 * 返回与正常返回**同形状**的拒绝值；其余能力（fs / storage / secrets / 只读查询）照常可用。
 * Invariants: 门面**永不以抛异常表达失效**。插件把 `host` 捕进 ws.onclose、定时器、promise 续体后，
 * 失效期的调用落在没人能接的 async frame 里，抛异常会升级成进程级 uncaughtException。
 * 登记类（register… / on… / route / schedule / effect）不在这里拦：它们统一进 PluginEffectStack，
 * release 之后 `add()` 会立即执行注销（注销单源），门面再拦一道只会制造第二个真相。
 * Boundaries: 不校验 manifest 能力、不负责注销、不猜调用方是否 await（因此拒绝值必须同形状）。
 */

/** 失效期被拒调用的统一错误文案（插件据此展示，宿主日志也用它）。 */
const DISPOSED_REASON = "plugin activation is disposed";

const refused =
	<T>(value: T) =>
	(): Promise<T> =>
		Promise.resolve(value);

/**
 * 失效后必须拒绝的成员（点号路径）→ 忠实拒绝值工厂。
 * 判据：调用会**在宿主/客户端留下无法回滚的痕迹**（推送、会话写入、UI 行、工作区命令、权限弹窗）。
 * 登记类不在此表：副作用栈已经保证「release 后 add 立即注销」。
 * 新增出站/会话类成员必须登记在这里，否则它在失效后会照常打到宿主上。
 */
export const STALE_REFUSALS: Record<string, () => unknown> = {
	broadcast: () => {},
	notify: () => {},
	"notifications.push": () => null,
	sendTo: () => {},
	"events.emit": () => {},
	"leftPanel.setRunning": () => {},
	"leftPanel.clear": () => {},
	// ui.register 虽进副作用栈，但重复登记会先往 uiRuntime 塞一份再被注销，直接拒更省事。
	"ui.register": () => () => {},
	"ui.update": () => {},
	"ui.patch": () => {},
	"ui.remove": () => {},
	"ui.arrange": () => {},
	chat: refused({ ok: false, conversationId: "", clientId: "", error: DISPOSED_REASON }),
	chatWait: refused({ ok: false, error: DISPOSED_REASON }),
	prompt: refused({ ok: false, error: DISPOSED_REASON }),
	steer: refused({ ok: false, error: DISPOSED_REASON }),
	abortRun: refused({ ok: false, error: DISPOSED_REASON }),
	execCommand: refused({ ok: false, error: DISPOSED_REASON }),
	bash: refused({ ok: false, output: "", error: DISPOSED_REASON }),
	"llm.complete": refused({ ok: false, error: DISPOSED_REASON }),
	"mcp.install": refused({ ok: false, error: DISPOSED_REASON }),
	"mcp.promptInstall": refused({ ok: false, error: DISPOSED_REASON }),
	ensureDeps: refused(false),
	"project.create": refused({ ok: false, error: DISPOSED_REASON, log: [] as string[], dir: "" }),
	requestPermission: refused(false),
};

export interface PluginFacadeGuardOptions {
	/** 当前激活是否仍然有效（代次未推进且副作用栈未释放）。 */
	isCurrent: () => boolean;
	/** 失效期调用被拒时的上报口；去重与限流由调用方决定。 */
	onRefuse?: (path: string) => void;
}

/**
 * 给门面包一层「失效拒绝」代理。返回的对象身份稳定（插件把它存进闭包也一直有效），
 * 嵌套的普通对象同样被代理，因此 `host.ui.remove` 这类深层调用也能按路径判定。
 */
export function guardPluginFacade<T extends object>(facade: T, options: PluginFacadeGuardOptions): T {
	// 按路径缓存代理：同一成员多次读取必须拿到同一个函数包装，否则 `host.x === host.x` 会翻车。
	const cache = new Map<string, object>();
	const fnCache = new Map<string, (...args: unknown[]) => unknown>();
	const wrap = <O extends object>(target: O, prefix: string): O => {
		const hit = cache.get(prefix);
		if (hit) return hit as O;
		const proxy = new Proxy(target, {
			get: (obj, key) => {
				const path = prefix ? `${prefix}.${String(key)}` : String(key);
				const value = Reflect.get(obj, key);
				if (typeof value !== "function") {
					if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
						return wrap(value, path);
					return value;
				}
				const cachedFn = fnCache.get(path);
				if (cachedFn) return cachedFn;
				const wrapped = (...args: unknown[]) => {
					if (options.isCurrent()) return Reflect.apply(value, obj, args);
					const refusal = STALE_REFUSALS[path];
					if (!refusal) return Reflect.apply(value, obj, args);
					options.onRefuse?.(path);
					return refusal();
				};
				fnCache.set(path, wrapped);
				return wrapped;
			},
		});
		cache.set(prefix, proxy);
		return proxy as O;
	};
	return wrap(facade, "");
}
