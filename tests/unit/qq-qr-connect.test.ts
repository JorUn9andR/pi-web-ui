import { describe, expect, it, vi } from "vitest";
import { createQrConnector, QR_CONNECT_DEP } from "../../plugins/qq/qr-connect.mjs";

type Callbacks = {
	onQrDisplayed: (url: string) => void;
	onQrExpired: () => void;
	onSuccess: (creds: { appId: string; appSecret: string }[]) => void;
	onFailure: (err: Error) => void;
};

function fakeSdk() {
	const callbacks: Callbacks[] = [];
	const stops: ReturnType<typeof vi.fn>[] = [];
	const startQrConnect = vi.fn((cbs: Callbacks) => {
		callbacks.push(cbs);
		const stop = vi.fn();
		stops.push(stop);
		return stop;
	});
	return { module: { startQrConnect }, callbacks, stops, startQrConnect };
}

function makeHost() {
	const broadcasts: any[] = [];
	const host = {
		log: vi.fn(),
		broadcast: vi.fn((payload: any) => broadcasts.push(payload)),
		ensureDeps: vi.fn(async () => true),
	};
	return { host, broadcasts };
}

describe("qq 扫码连接状态机", () => {
	it("start 等首帧二维码，成功后回调落盘并广播", async () => {
		const sdk = fakeSdk();
		const { host, broadcasts } = makeHost();
		const onCredentials = vi.fn(async (_creds: Array<{ appId: string; appSecret: string }>) => ({
			appId: "1905849155",
		}));
		const connector = createQrConnector({ host, onCredentials, load: async () => sdk.module });

		const started = connector.start({ source: "pi-web-ui" });
		await vi.waitFor(() => expect(sdk.callbacks.length).toBe(1));
		sdk.callbacks[0].onQrDisplayed("https://q.qq.com/conn?task_id=abc");
		const state = await started;

		expect(state.status).toBe("waiting");
		expect(state.url).toBe("https://q.qq.com/conn?task_id=abc");
		// 二维码 URL 一定进广播：面板重开也能恢复同一个码，而不是各自弹一个。
		expect(broadcasts.some((b) => b.type === "qr_connect_state" && b.url)).toBe(true);

		sdk.callbacks[0].onSuccess([{ appId: "1905849155", appSecret: "s3cret" }]);
		await vi.waitFor(() => expect(onCredentials).toHaveBeenCalledTimes(1));
		expect(onCredentials.mock.calls[0]?.[0]).toEqual([{ appId: "1905849155", appSecret: "s3cret" }]);
		await vi.waitFor(() => expect(connector.getState().status).toBe("success"));
		expect(connector.getState().appId).toBe("1905849155");
	});

	it("过期后清掉旧码，等刷新帧推进", async () => {
		const sdk = fakeSdk();
		const { host } = makeHost();
		const connector = createQrConnector({ host, onCredentials: vi.fn(), load: async () => sdk.module });

		const started = connector.start();
		await vi.waitFor(() => expect(sdk.callbacks.length).toBe(1));
		sdk.callbacks[0].onQrDisplayed("https://q.qq.com/conn?task_id=one");
		await started;

		sdk.callbacks[0].onQrExpired();
		expect(connector.getState().status).toBe("expired");
		expect(connector.getState().url).toBe("");

		sdk.callbacks[0].onQrDisplayed("https://q.qq.com/conn?task_id=two");
		expect(connector.getState().status).toBe("waiting");
		expect(connector.getState().url).toBe("https://q.qq.com/conn?task_id=two");
	});

	it("扫码成功但写配置失败时，报错而不是假成功", async () => {
		const sdk = fakeSdk();
		const { host } = makeHost();
		const onCredentials = vi.fn(async () => {
			throw new Error("secrets 不可写");
		});
		const connector = createQrConnector({ host, onCredentials, load: async () => sdk.module });

		const started = connector.start();
		await vi.waitFor(() => expect(sdk.callbacks.length).toBe(1));
		sdk.callbacks[0].onQrDisplayed("https://q.qq.com/conn?task_id=abc");
		await started;
		sdk.callbacks[0].onSuccess([{ appId: "1", appSecret: "2" }]);

		await vi.waitFor(() => expect(connector.getState().status).toBe("failed"));
		expect(connector.getState().error).toContain("secrets 不可写");
	});

	it("取消会停掉轮询，重复 start 不叠加会话", async () => {
		const sdk = fakeSdk();
		const { host } = makeHost();
		const connector = createQrConnector({ host, onCredentials: vi.fn(), load: async () => sdk.module });

		const started = connector.start();
		await vi.waitFor(() => expect(sdk.callbacks.length).toBe(1));
		sdk.callbacks[0].onQrDisplayed("https://q.qq.com/conn?task_id=abc");
		await started;

		// 等待中再次 start 复用同一个会话，不再调 SDK（否则手机端会出现两个二维码）。
		await connector.start();
		expect(sdk.startQrConnect).toHaveBeenCalledTimes(1);

		connector.cancel();
		expect(sdk.stops[0]).toHaveBeenCalledTimes(1);
		expect(connector.getState().status).toBe("idle");
		expect(connector.isBusy()).toBe(false);
	});

	it("宿主缺 ensureDeps 或装不上依赖时给出可读失败", async () => {
		const { host } = makeHost();
		(host as any).ensureDeps = undefined;
		const connector = createQrConnector({ host, onCredentials: vi.fn() });
		const state = await connector.start();
		expect(state.status).toBe("failed");
		expect(state.error).toContain("ensureDeps");

		const { host: host2 } = makeHost();
		(host2 as any).ensureDeps = vi.fn(async () => false);
		const connector2 = createQrConnector({ host: host2, onCredentials: vi.fn() });
		const state2 = await connector2.start();
		expect(state2.status).toBe("failed");
		expect(state2.error).toContain(QR_CONNECT_DEP);
	});

	it("SDK 报错时收敛到 failed，不把异常抛给调用方", async () => {
		const sdk = fakeSdk();
		const { host } = makeHost();
		const connector = createQrConnector({ host, onCredentials: vi.fn(), load: async () => sdk.module });

		const started = connector.start();
		await vi.waitFor(() => expect(sdk.callbacks.length).toBe(1));
		sdk.callbacks[0].onFailure(new Error("网络断了"));
		const state = await started;
		expect(state.status).toBe("failed");
		expect(state.error).toContain("网络断了");
	});
});
