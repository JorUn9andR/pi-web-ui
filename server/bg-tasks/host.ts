/**
 * 后台任务模块的**宿主入口**：一个 dataDir 一份 `BgTaskRegistry`（与「一个数据目录一个内核」同口径）。
 *
 * 目录单源在这里：`<dataDir>/bg-tasks/`。所有任务文件（metadata + output）都落在这个目录，
 * 谁也不许另挑一个路径再写一遍 —— 换目录就是换宿主这一处。
 *
 * 生命周期：boot 时构造（顺带做重启对账，见 `registry.reconcile()`），shutdown 时 `dispose()`
 * 杀整棵进程树收场。调用方一律用这里的单例（`BackgroundTaskService` → `registryFor()`），
 * **不要**再 `new BgTaskRegistry(...)` 第二份：那会对同一目录重做一次对账，把正在跑的任务判成 failed。
 */
import { join } from "node:path";
import { BgTaskRegistry } from "./registry.js";
import type { BgTaskRegistryOptions } from "./types.js";

/** 任务目录单源：`<dataDir>/bg-tasks`。 */
export function bgTasksDir(dataDir: string): string {
	return join(dataDir, "bg-tasks");
}

/**
 * 已建的注册表：**按目录**一份（`<dataDir>/bg-tasks` → 注册表）。
 *
 * 单例的判据是「同一个 dataDir 只能有一份」，不是「整个进程只能有一份」：两份实例对同一目录构造时
 * 会各做一次重启对账，把对方**正在跑**的任务判成 failed，清理时还会删掉对方的文件。
 * 不同 dataDir 天然是不同的一批任务（`--data-dir` 切换、测试里的临时目录），按目录分开才是准确模型。
 */
const hosts = new Map<string, BgTaskRegistry>();

/**
 * 取（或建）该 dataDir 的后台任务注册表。重复调用返回同一份，并把新给的回调挂上（不覆盖没传的）。
 */
export function backgroundTaskHost(
	dataDir: string,
	hooks: Pick<BgTaskRegistryOptions, "onChange" | "onTerminal" | "onProgress"> = {},
): BgTaskRegistry {
	const dir = bgTasksDir(dataDir);
	const existing = hosts.get(dir);
	if (existing) {
		existing.setHooks(hooks);
		return existing;
	}
	const created = new BgTaskRegistry({ dir: () => dir, ...hooks });
	hosts.set(dir, created);
	return created;
}

/** 该目录已经建过的实例（没建过返回 undefined：不顺手造一个）。 */
export function currentBackgroundTaskHost(dataDir: string): BgTaskRegistry | undefined {
	return hosts.get(bgTasksDir(dataDir));
}

/** 退出前收场：所有目录的注册表各杀整棵进程树，之后全部失效。 */
export async function disposeBackgroundTaskHost(): Promise<void> {
	const all = [...hosts.values()];
	hosts.clear();
	await Promise.allSettled(all.map((host) => host.dispose()));
}

/** 仅供测试：把已建的注册表从表里清掉（不 dispose，测试自带的临时目录随用例删除）。 */
export function resetBackgroundTaskHostForTests(): void {
	hosts.clear();
}
