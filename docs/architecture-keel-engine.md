# 独立引擎 `keel` 架构方案（基于 `@earendil-works/pi-ai`，不动现有 `pi` 引擎）

> **定位**：作为独立新引擎 `id: "keel"`（显示名 `Keel`）并列接入，**当前 `pi` 引擎与 `packages/keel/` 保持零改动**。
> **核心理念**：**骨架参考 DSH**（极简微内核 + `provide/inject` + `effect` 自动回收 + 声明式 Profile），**血肉参考 Pi**（树形 `.jsonl` 转录 + 流式事件 + 工具暴露分级），底层仅依赖 `@earendil-works/pi-ai` 解决多厂商 LLM 协议问题。
> **源码落点**：独立包 `keel-engine/`（避开已被现有 `pi` 编排层占用的 `packages/keel/`），宿主接入层落在 `server/keel-engine/`（参照 `server/durable/` 模式接入 `server/index.ts` 与 `ENGINE_CATALOG`）。
> **目标形态**：本文件只记**已落地现状**；「最纯净形态」的边界、端口、不变量与迁移路线见 [`architecture-keel-engine-target.md`](architecture-keel-engine-target.md)（设计稿，未落地）。

---

## 一、设计目标与非目标

### 目标

1. **零特权宿主**：CLI、Web Server、桌面端、Bot、子代理全部通过同一套声明式 `Profile` 启动，彻底消灭「CLI 有、SDK 没有」的分裂。
2. **严格契约（Fail-Fast）**：显式请求的缺失工具、缺失依赖服务、非法状态迁移一律立即报错，绝不静默吞掉。
3. **原生多会话 / 多角色**：从第一天起支持并发多对话、独立工作区/远程执行载体、受限角色（Bot/沙盒/子代理）、会话退役防晚到喂轮。
4. **底层可替换**：`@earendil-works/pi-ai` 被隔离在单一协议适配层内，未来可无痛替换为任意 LLM SDK。

### 非目标（避免过度设计）

- 不兼容 `~/.pi/agent/extensions` 旧扩展格式，不做旧 `AgentSession` 逐字段兼容层。
- 不照搬完整 Cordis 框架或复杂客户端打包外壳（微内核保持在 ~250 行以内，只保留最有价值的 3 个原语）。
- 不自己从零重写十几家模型厂商的 HTTP/SSE 协议（全部交给 `pi-ai`）。

---

## 二、总体分层架构

```mermaid
flowchart TD
    subgraph L4["L4 宿主层（平等，均通过 Profile 装配）"]
        CLI["CLI Host"]
        WEB["Web / WS Host"]
        BOT["Bot / Subagent Host"]
    end

    subgraph L3["L3 标准能力插件（可插拔 / 可整行替换）"]
        EXEC["ExecutionBackend (Local / SSH / Sandbox)"]
        TOOLS["工具插件 (fs / shell / mcp / tool_search / codemode)"]
        APPROVAL["Approval Middleware (权限审批)"]
        COMPACT["Compactor (上下文压缩)"]
    end

    subgraph L2["L2 Agent 运行态核心"]
        SESS["SessionManager & Phase StateMachine"]
        LOOP["TurnLoop (流式 / 工具调度 / 队列 / 中断)"]
        STORE["TranscriptStore (树形 JSONL + Lease)"]
        TREG["ToolRegistry & Loadout (Strict Fail-Fast)"]
        PROMPT["PromptComposer (结构化槽位)"]
    end

    subgraph L1["L1 极简微内核 (~250 行)"]
        KERNEL["PluginHost (provide / inject / effect / Profile Patch / dump)"]
    end

    subgraph L0["L0 协议反腐层（唯一依赖外部库）"]
        TRANS["ModelTransport (窄口抽象)"]
        PIAI["@earendil-works/pi-ai"]
    end

    L4 --> L1
    L3 --> L1
    L2 --> L1
    LOOP --> TRANS
    TRANS --> PIAI
    L3 -.提供服务/中间件.-> L2
```

### 依赖规则（硬约束）

- **严格单向**：`L4 → L3 → L2 → L1`，只有 `L0`（`keel-engine/src/transport/pi-ai-transport.ts`）允许 `import "@earendil-works/pi-ai"`。
- **核心不认具体实现**：`L2` 只依赖抽象服务接口（`ModelTransport`、`ExecutionBackend`、`TranscriptStore`、`ToolMiddleware`），不直接 `spawn`、不直接读盘、不硬编码某个工具。

---

## 三、核心模块与契约设计

### 1. L0：协议反腐层（`ModelTransport`）

把 `@earendil-works/pi-ai` 锁在唯一文件 `keel-engine/src/transport/pi-ai-transport.ts`，复用它已有的 `createModels`、流式解析、`validateToolArguments`、`isContextOverflow`、`calculateCost`、`providers/faux`（单测用假模型）。

```ts
export interface ModelRef {
	readonly provider: string;
	readonly id: string;
}

export interface StreamTurnRequest {
	readonly model: ModelRef;
	readonly systemPrompt: string;
	readonly messages: readonly CoreMessage[];
	readonly tools: readonly ToolSchema[];
	readonly thinkingLevel?: ThinkingLevel;
	readonly signal: AbortSignal;
}

export interface ModelTransport {
	listModels(): Promise<readonly ModelInfo[]>;
	getModelInfo(ref: ModelRef): ModelInfo | undefined;
	stream(req: StreamTurnRequest): AsyncIterable<StreamChunk>;
	validateToolArgs(tool: ToolSchema, callId: string, args: Record<string, unknown>): Record<string, unknown>;
	isContextOverflow(message: CoreAssistantMessage, model?: ModelRef): boolean;
}
```

### 2. L1：极简微内核（参考 DSH Cordis，保持极小）

只实现 4 个核心原语，不引入重型框架：

1. **服务容器（`provide` / `inject`）**：插件声明依赖的 service key，拓扑排序启动；缺依赖或存在环依赖时启动即报错（fail-fast）。
2. **Effect 作用域（`ctx.effect(dispose)`）**：任何注册（工具、中间件、事件监听、定时器、子进程句柄）都返回 `dispose`，插件卸载、启动失败回滚或会话关闭时自动逆序清理。
3. **声明式 Profile 与覆盖层**：支持 `insert`、`disable`、`replace`（按插件 `id` 整行替换内置能力，例如用 `ssh-exec` 替换 `exec-backend`）。
4. **自省（`host.dump()`）**：随时输出最终生效的插件树、服务表与来源层，供 UI 展示和 CI 守卫断言。

### 3. L2：Agent 运行态核心

#### 3.1 会话生命周期状态机（原生防并发与退役泄漏）

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Running : prompt()
    Running --> WaitingApproval : tool requires approval
    WaitingApproval --> Running : approve / deny
    Running --> Compacting : soft-cap / overflow
    Compacting --> Running : drain queued intents
    Running --> Idle : turn settled / aborted
    Idle --> Retiring : close() / dispose()
    Running --> Retiring : force close()
    Retiring --> Retired : effects disposed
    Retired --> [*]
```

- **唯一喂轮出口**：所有入站消息经过 `AgentSession.submit()`，由当前相位唯一裁定：
  - `idle` → 立即起轮；
  - `running` → 按模式进入 `steer`（本轮工具完成后注入）或 `follow_up`（下轮执行）；
  - `compacting` → 自动进入意图队列，压缩完成后单一排空点放行；
  - `retiring` / `retired` → **直接拒绝（`SessionRetiredError`，fail-closed）**，绝不静默丢弃或复活会话。

#### 3.2 自研 `TurnLoop`

一轮（Turn）的纯异步执行流程：

1. 通过 `PromptComposer` 按结构化槽位组装 `systemPrompt`（基础角色 + 扩展槽位 + 活跃工具指引，**绝不解析渲染后的文本**）；
2. 通过 `ToolRegistry.resolveActive(policy)` 产出本轮活跃工具集（支持 `direct` / `deferred` / `codemode` / `hidden` 分级）；
3. 调用 `ModelTransport.stream(...)` 消费 `StreamChunk`，实时发射标准 `TurnEvent`；
4. 若 `stopReason === "tool_use"`：
   - 对每个 `tool_call` 执行参数校验；
   - 按洋葱模型穿过 `ToolMiddleware[]`（权限审批 → 真实 `execute`）；
   - 并行执行只读工具（`readOnly: true`）、串行执行有副作用工具；
   - 排空 `steer` 队列并检查 `AbortSignal`；
5. 若检测到上下文溢出（`ModelTransport.isContextOverflow`）：显式回报 `overflow: true` 交由会话状态机进入压缩。

#### 3.3 树形转录存储（`TranscriptStore`，P3）

- 保留 Pi 的追加写 `.jsonl` + `id` / `parentId` 树结构 + `leafId` 指针；
- 内置版本头（`schemaVersion`）：遇到不认识的新版本格式 fail-closed 拒写；
- 内置写入租约（`TranscriptLease`）：同一转录文件同一时刻只允许一个活跃写者，支持事务性 `fork(leafId)`。

#### 3.4 工具注册表与严格校验（`ToolRegistry`）

- **严格校验不变量**：若某 Profile/会话显式要求启用工具 `X`，但 `ToolRegistry` 中未注册 `X`，**立即抛出 `MissingToolError`**，彻底杜绝静默丢失。
- **动态热切**：运行中随时可调整 `disabled`、`allow`、`promoted`、`readOnlyOnly`，下一轮立即生效，不需要重建会话。

### 4. L3：执行载体抽象（`ExecutionBackend`）

- `fs` 和 `shell` 工具插件只依赖 `ctx.get("execBackend")`；
- 切远程 `ssh://` 或 Docker 沙盒时，只需在对应会话的 Profile 里 `replace: { "exec-backend": sshBackendPlugin }`，所有工具自动透明切换到远程/沙盒，零重复包装代码。

---

## 四、目录结构

```text
keel-engine/             # 独立自研引擎核心（零依赖 pi-coding-agent / pi-agent-core）
├── package.json                  # 仅依赖 @earendil-works/pi-ai
└── src/
    ├── kernel/
    │   ├── types.ts              # ServiceMap / PluginDef / ProfilePatch 类型
    │   ├── profile.ts            # Profile 合并（insert / replace / disable）与来源审计
    │   └── host.ts               # 微内核：PluginHost / 拓扑排序 / EffectScope / dump()
    ├── transport/
    │   ├── types.ts              # ModelTransport 窄口定义
    │   └── pi-ai-transport.ts    # 唯一 import @earendil-works/pi-ai 的文件
    ├── runtime/
    │   ├── session.ts            # AgentSession 状态机 + submit 投递门禁 + 退役守卫
    │   ├── turn-loop.ts          # 核心 Agent Loop（流式 / 工具调度 / steer / 中断）
    │   ├── prompt-composer.ts    # 结构化槽位提示词组装
    │   ├── tool-registry.ts      # 工具注册 / 暴露分级 / 严格校验 / 中间件链
    │   ├── transcript.ts         # [P3] 树形 JSONL + fork + 版本校验 + 写入租约
    │   └── compactor.ts          # [P3] 上下文预算与压缩抽象
    ├── backends/
    │   ├── types.ts              # ExecutionBackend 接口
    │   └── local.ts              # 默认本地 FS / 异步 Shell 实现
    ├── plugins/
    │   ├── fs-tools.ts           # read / write / edit / ls
    │   ├── shell-tool.ts         # bash（带硬超时与 AbortSignal 取消）
    │   ├── approval.ts           # 工具审批中间件
    │   ├── tool-search.ts        # [P4] deferred 工具按需发现
    │   └── mcp-bridge.ts         # [P4] 独立 MCP 客户端插件（支持 exposure 分级）
    └── index.ts                  # 公开导出与 createDefaultKeelPlugins

server/keel-engine/               # [P4] 极薄宿主桥接层（参照 server/durable/ 接入 WebUI）
└── index.ts                      # 实现 EngineService / 注册进 ENGINE_CATALOG（id: "keel"）

tests/unit/
├── keel-engine-kernel.test.ts    # L1 微内核 + L0 单源依赖边界守卫
└── keel-engine-runtime.test.ts   # 基于 pi-ai fauxProvider 的端到端运行态测试
```

---

## 五、六条核心架构不变量

1. **单源依赖**：全包只有 `transport/pi-ai-transport.ts` 允许导入 `@earendil-works/pi-ai`，禁止导入 `pi-coding-agent` / `pi-agent-core`（守卫：`tests/unit/keel-engine-kernel.test.ts`）。
2. **注册即 Effect**：所有插件注册的副作用必须挂在 `ctx.effect`，确保会话/插件卸载后零残留定时器与监听。
3. **无特权装配**：CLI 与服务端共用同一 `createDefaultKeelPlugins` + `ProfilePatch`，内置能力全部走标准插件列表。
4. **严格工具可达性**：Profile 声明的工具名必须在 `ToolRegistry` 中可解析，否则抛出 `MissingToolError`。
5. **单一投递门禁**：所有用户输入、定时任务、子代理回传只能走 `AgentSession.submit()`，相位决定放行、排队或拒收。
6. **单写入租约**：同一转录文件同一时刻至多一个活跃写者，分叉永远先建新文件再移动引用。

---

## 六、分阶段实施路线

| 阶段                          |  状态  | 交付物                                                                            | 验收标准                                                                                                   |
| :---------------------------- | :----: | :-------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------- |
| **P1：微内核 + 协议层**       | 已完成 | `kernel/` + `transport/pi-ai-transport.ts`                                        | 插件 `provide/inject/replace/disable` + `effect` 清理 + L0 单源守卫全绿；`pi-ai` `fauxProvider` 流式跑通。 |
| **P2：最小可跑闭环**          | 已完成 | `turn-loop` + `session` + `tool-registry` + `local` backend + `fs/shell/approval` | 多轮工具调用、审批拦截、Profile 替换 `exec-backend`、压缩队列、退役 fail-closed、`MissingToolError` 全绿。 |
| **P3：持久化与压缩**          | 已完成 | `transcript.ts` + `compactor.ts`                                                  | `.jsonl` 读写、树分叉、重启恢复、双写租约拦截、上下文溢出自动压缩并排空队列。                              |
| **P4：高级能力与 WebUI 接入** | 已完成 | `mcp-bridge` + `tool-search` + `server/keel-engine/` + `ENGINE_CATALOG.keel`      | 真实 MCP Server 验证 `direct` / `deferred` 暴露；WebUI 可切换至 `Keel` 引擎对话且 `Pi` 引擎零回归。        |

---

## 七、关键假设与代价

1. **关于 `codemode`**：若需要脚本批量调用工具，可作为独立可选插件封装 `@earendil-works/pi-codemode`（或后续自行接入 QuickJS WASM），不进入核心必选依赖。
2. **关于上下文压缩质量**：自研 `compactor` 保持可替换接口，先落保守摘要策略，再结合真实长对话迭代。
3. **生态取舍**：不兼容 `~/.pi/agent/extensions` 旧扩展格式，所有扩展统一走本内核的极简插件协议。
