/**
 * QQ 官方「扫码连接」绑定（Agent 接入）。
 *
 * 与手机 QQ →「连接机器人服务」→「扫码连接」是同一条官方链路：
 * 本地生成一个绑定 URL（`q.qq.com/qqbot/openclaw/connect.html?task_id=…`），
 * 手机 QQ 扫码后选择要绑定的机器人并确认，回调里直接给出该机器人的
 * AppID / AppSecret —— 等价于手填凭证，但少一步抄写。
 *
 * 协议实现只此一处：官方 `@tencent-connect/qqbot-connector`（腾讯自家 SDK，
 * `startQrConnect`）。本模块只负责「可选依赖 + 状态机 + 广播」，
 * 不自己拼签到接口、不缓存第二份绑定结论。
 *
 * 依赖按需安装（与 silk-wasm 同一机制）：该包 UNLICENSED，不随本仓库分发。
 */
export const QR_CONNECT_DEP = "@tencent-connect/qqbot-connector@1.2.0";
/** 只用来兜住「SDK 已经起来了但一直没回调二维码」的异常，正常路径由回调推进。 */
const QR_FIRST_DISPLAY_TIMEOUT_MS = 20000;

/** @typedef {"idle"|"starting"|"waiting"|"expired"|"success"|"failed"} QrConnectStatus */

function initialState() {
	return { status: "idle", url: "", appId: "", error: null, updatedAt: Date.now() };
}

/**
 * @param {object} options
 * @param {any} options.host 宿主（只用 log / broadcast / ensureDeps）
 * @param {(creds: {appId: string, appSecret: string, userOpenid?: string}[]) => Promise<{appId?: string}|void>} options.onCredentials
 *   绑定成功后的落盘动作；返回值里的 appId 会回显到状态里。
 * @param {(spec: string[]) => Promise<any>} [options.load] 取 SDK（默认真实动态 import），测试可注入。
 * @param {(level: string, msg: string) => void} [options.log]
 */
export function createQrConnector({ host, onCredentials, load, log } = {}) {
	const logger = log || ((level, msg) => host?.log?.(level, msg));
	const loadSdk = load || (() => loadQrConnectSdk(host));
	let state = initialState();
	let stopFn = null;
	/** 首帧二维码/失败的 settle 句柄：start() 要等它才能把状态回给调用方。 */
	let settleFirst = null;

	function getState() {
		return { ...state };
	}

	function emit() {
		try {
			host?.broadcast?.({ type: "qr_connect_state", ...getState() });
		} catch (err) {
			logger("warn", `qq qr_connect broadcast 失败：${err?.message || err}`);
		}
	}

	function settle() {
		const fn = settleFirst;
		settleFirst = null;
		fn?.(getState());
	}

	function setState(patch) {
		state = { ...state, ...patch, updatedAt: Date.now() };
		emit();
		return getState();
	}

	function clearTimer() {
		if (stopFn) {
			try {
				stopFn();
			} catch {}
		}
		stopFn = null;
	}

	async function start({ source = "pi-web-ui" } = {}) {
		if (state.status === "starting" || state.status === "waiting") return getState();
		clearTimer();
		setState({ ...initialState(), status: "starting" });

		const first = new Promise((resolve) => {
			settleFirst = resolve;
		});

		let sdk;
		try {
			sdk = await loadSdk();
			if (typeof sdk?.startQrConnect !== "function") throw new Error("连接器 SDK 未导出 startQrConnect");
		} catch (err) {
			const message = `扫码组件加载失败：${err?.message || err}`;
			logger("warn", message);
			setState({ status: "failed", error: message });
			settle();
			return getState();
		}

		try {
			stopFn = sdk.startQrConnect(
				{
					onQrDisplayed(url) {
						if (state.status === "success") return;
						setState({ status: "waiting", url: String(url ?? ""), error: null });
						settle();
					},
					onQrExpired() {
						if (state.status === "success") return;
						// 不保留旧 url：过期后旧码再扫只会得到「已失效」，让 SDK 的刷新帧来推进。
						setState({ status: "expired", url: "", error: null });
					},
					onSuccess(creds) {
						void finish(creds);
					},
					onFailure(err) {
						const message = String(err?.message || err || "扫码连接失败");
						logger("warn", `qq qr_connect 失败：${message}`);
						setState({ status: "failed", error: message });
						settle();
					},
				},
				{ displayQrCodeToConsole: false, source },
			);
		} catch (err) {
			const message = `扫码启动失败：${err?.message || err}`;
			logger("warn", message);
			setState({ status: "failed", error: message });
			settle();
			return getState();
		}

		const timeout = new Promise((resolve) => {
			const timer = setTimeout(() => resolve(getState()), QR_FIRST_DISPLAY_TIMEOUT_MS);
			timer.unref?.();
		});
		return Promise.race([first, timeout]);
	}

	async function finish(creds) {
		clearTimer();
		const list = Array.isArray(creds) ? creds.filter((c) => c?.appId && c?.appSecret) : [];
		if (!list.length) {
			setState({ status: "failed", url: "", error: "扫码成功但未取到 AppID / AppSecret" });
			settle();
			return;
		}
		try {
			const applied = await onCredentials?.(list);
			setState({ status: "success", url: "", appId: String(applied?.appId || list[0].appId), error: null });
			logger("info", `QQ 扫码绑定成功：AppID ${list[0].appId}`);
		} catch (err) {
			const message = `扫码成功但写入配置失败：${err?.message || err}`;
			logger("warn", message);
			setState({ status: "failed", url: "", error: message });
		}
		settle();
	}

	function cancel({ error = null } = {}) {
		clearTimer();
		// 已成功就不再退回 idle：绑定结论已被落盘，退回去只会让面板撒谎。
		if (state.status === "success") return getState();
		setState({ ...initialState(), error });
		settle();
		return getState();
	}

	function dispose() {
		clearTimer();
		settleFirst = null;
	}

	return { start, cancel, dispose, getState, isBusy: () => state.status === "starting" || state.status === "waiting" };
}

/** 可选依赖取用：先让宿主装，再动态 import（与 voice.mjs 的 silk-wasm 同一机制）。 */
async function loadQrConnectSdk(host) {
	if (typeof host?.ensureDeps !== "function") {
		throw new Error("当前宿主不支持按需安装依赖（host.ensureDeps 缺失），请升级 pi-web-ui");
	}
	const ok = await host.ensureDeps([QR_CONNECT_DEP]);
	if (!ok) throw new Error(`组件安装失败：${QR_CONNECT_DEP}（请检查网络或手动安装）`);
	return import("@tencent-connect/qqbot-connector");
}
