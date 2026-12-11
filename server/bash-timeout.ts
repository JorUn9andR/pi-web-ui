/**
 * bash 硬超时的**兼容出口**（barrel）。
 *
 * 实现已经上移到内核：`packages/keel/src/adapters/tools/bash-timeout.ts` —— 因为真正执行 bash 的
 * 是内核的 `guarded` 工具（`adapters/tools/guarded.ts`），宿主的 `server/` 不能被它 import。
 * 这里只保留出口，`server/terminals.ts` / `server/tool-prompts.ts` / 单测的既有 import 不用改。
 */
export * from "../packages/keel/src/adapters/tools/bash-timeout.js";
