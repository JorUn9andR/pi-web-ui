# 独立引擎 `keel` 目标形态（纯净设计稿）

> **定位**：**设计稿，尚未落地**。本文件只回答一个问题——如果要把 `keel` 引擎做成「最纯净、最完美」的形态，边界、契约与校验该怎么定。落地代码仍是现状。
> **与既有文档的分工**：[`architecture-keel-engine.md`](architecture-keel-engine.md) 记**已落地**的内核（DSH 式微内核 + Pi 式运行态原语 + P1–P4 阶段表）；[`architecture-keel-engine-meter.md`](architecture-keel-engine-meter.md) 记计量模型。本文件记**目标形态、六条不变量与迁移路线**——实现与本文冲突时，以本文为准去改实现，而不是反过来改本文。
> **关联**：[`single-source-remediation.md`](single-source-remediation.md)（同能力多份实现清单） · [`tool-context-budget.md`](tool-context-budget.md)（上下文预算） · [`root-cause-boundaries.md`](root-cause-boundaries.md)（异步归属） · [`agent-rules.md`](agent-rules.md)（红线细则）

---

## 一、现状：三处结构性偏差

内核方向是对的（微内核 + 端口 + effect 作用域），偏差几乎全部长在内核**外面**：

| 症状                                                                                | 事实源                                                                                                                                      | 根因                                                                 |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 宿主 26 件内置工具在 keel 会话里全缺，且**无声无息**                                | `server/keel-engine/keel-driver.ts` 声明 `mcpTransport: "none"`；`server/universal/universal-session.ts` 因此不组 `buildInternalMcpTools()` | 宿主工具走「MCP 桥」这一条路，没有第二条进程内通道；缺了就只是少能力 |
| 能力位与实际打架（`planMode` / `delegateMode` / `steer` / `softCap` / `lazyTools`） | `packages/keel/src/engine-capabilities.ts` 的 `DEFAULT_KEEL_CAPABILITIES` **手写**，与 `server/universal/driver-base.ts` 的推导结果两套     | 能力位是「声明」，不是「注册的投影」                                 |
| 产品能力散落成引擎专属代码（计划/委派/审批/子代理/证据外置）                        | `packages/keel/src/app/*`（pi 内核） vs. `server/keel-engine/keel-driver.ts`（keel 适配层，836 行）                                         | 每个引擎各写一遍"模式"，而不是把模式拆成可复用的三个扩展点           |

派生问题（同源）：`keel-engine/src/backends/local.ts` 无路径边界；`keel-sessions/*.jsonl` 与 pi 转录不互通；`server/engine-probe.ts` 把版本硬编码成 `0.1.0`；`keel-driver.ts` 里另抄了一份工具描述表。

---

## 二、三条公理

1. **引擎 = 纯回合状态机 + 效应作用域**。它认识的世界只有八个端口；不认识 fs、网络、Node 全局、`dataDir`、Bot、画布、WebUI。
2. **一切能力从注册推导，不从声明推导**。能力位是 `host.dump()` + 注册面的纯函数投影——「说谎的开关」这一类 bug 应当结构性不存在。
3. **转录 = 不可变事件日志，投影可重放**。恢复 / 分叉 / 编辑 / 压缩都是「重放 + 追加」，不是「改内存再序列化」；换引擎＝换投影，不是换存储格式。

由此推论出一条最省事的规则：**产品功能只能通过三个扩展点进入引擎**——`ToolSource`（工具）、`PromptSlot`（提示词槽）、`Middleware`（洋葱拦截）。`计划模式 = 写门禁 Middleware + 模式 PromptSlot + plan_update 工具`，`审批 = 一个 Middleware`，`证据外置 / obs = post-tool Middleware`，`子代理 = 一个工具`。**不许**再为某个模式在引擎里加分支。

---

## 三、目标架构

```mermaid
flowchart TB
    subgraph L4["宿主层（唯一认识产品的地方）"]
        WEB["Web / WS"]
        CLI["CLI"]
        BOT["Bot / 定时 / 无人值守"]
        WEB --> ADP
        CLI --> ADP
        BOT --> ADP
        ADP["通用 PortsDriver（一份，所有引擎共用）"]
    end

    subgraph L3["产品能力 = 三个扩展点组合（不属于引擎）"]
        T["ToolSource：宿主 26 件 + 插件 + MCP"]
        M["Middleware：审批 / 写门禁 / 证据外置 / 审计 / 上下文打包"]
        P["PromptSlot：计划 / 委派 / 技能 / 上下文文件"]
    end

    subgraph L2["keel-engine（纯运行时）"]
        SM["Session 状态机"]
        LOOP["TurnLoop"]
        REG["ToolRegistry"]
        TR["TranscriptStore"]
        SM --> LOOP
        LOOP --> REG
        TR --> SM
    end

    subgraph L1["微内核"]
        HOST["PluginHost：provide / inject / effect / profile / dump"]
    end

    L0["ModelTransport ← 唯一 import @earendil-works/pi-ai 的地方"]

    ADP --> L2
    L3 --> L2
    L2 --> L1
    LOOP --> L0
```

---

## 四、八个端口

引擎与外界之间的**全部**通道。全部可注入、全部有 fake（测试不碰真 fs / 真网络 / 真时钟）。

| 端口               | 契约要点                                               | 宿主实现                                                       | 今天的反例                                                          |
| ------------------ | ------------------------------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------------- |
| `ModelTransport`   | 流式补全、工具参数校验、上下文溢出判定                 | 宿主全权（provider / OAuth / payload 覆盖 / 模型管理页同一份） | `keel-engine/src/transport/pi-ai-transport.ts` 平行读 `models.json` |
| `ExecutionBackend` | 读写 + 执行，**强制路径边界**                          | local / ssh / sandbox 同接口                                   | 只有 local，且 `resolvePath` 不限边界                               |
| `ToolSource`       | 工具清单（含 exposure / readOnly / 能力声明）          | `server/tool-bridge-host.ts` + 插件 + 项目 MCP                 | keel 只拿到插件与 MCP 工具                                          |
| `PromptSlot`       | 结构化槽位，禁解析渲染文本                             | 宿主 prompt-composer（已是单源）                               | ——                                                                  |
| `Middleware`       | 洋葱拦截：审批、写门禁、审计、证据外置、上下文打包     | 宿主规则库 + `server/approval-audit.ts`                        | 审批写成引擎插件，规则库留在 pi 侧                                  |
| `TranscriptStore`  | append-only、`schemaVersion`、单写租约、`fork(leafId)` | `pi-jsonl` 适配器 / `keel-native` / 内存                       | 私有 `keel-sessions/*.jsonl`，迁移断头                              |
| `EventSink`        | 唯一可观测出口（`TurnEvent` 流），快照由纯投影推导     | 宿主快照通道                                                   | driver 里逐条手调 sink，没有可重放投影                              |
| `Clock` / `Id`     | 时间与 id 注入，保证重放确定性                         | 生产取系统；测试取自增                                         | 重放不可复现                                                        |

---

## 五、六条不变量（每条都要有可执行守卫）

| #   | 不变量                                                                                                                                                                                                                                                                                                                                                                                                                         | 守卫（`tests/unit/`）                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| 1   | **IO 只能住在端口的实现里**：`kernel/` 与 `runtime/`（`session` / `turn-loop` / `tool-registry` / `meter`）不 import `node:fs` / `node:child_process`；IO 只允许出现在端口实现（`backends/`、`transport/` 适配器、`TranscriptStore` 的 `pi-jsonl` / `keel-native`）。现状待改的两处：`runtime/context-files.ts`（项目上下文发现应改为宿主注入的 `ContextSource`）、`transport/pi-ai-transport.ts`（读 `models.json` 应归宿主） | `keel-engine-kernel.test.ts` 扩展：按目录白名单校验 import 来源             |
| 2   | **端口闭合**：对外通道恰好八个；新增第九个通道必须先改这条守卫                                                                                                                                                                                                                                                                                                                                                                 | 新增 `keel-engine-ports.test.ts`                                            |
| 3   | **能力位只由推导产生**：`deriveCapabilities(dump, registrations)` 纯函数，宿主 / 设置页 / CLI 只读它的结果；禁止第二张手写能力表                                                                                                                                                                                                                                                                                               | 新增 `keel-engine-capabilities.test.ts`                                     |
| 4   | **单一投递门**：`deliveryMode(phase, kind)` → `run / steer / queue / reject` 是唯一判据（沿用 `server/conversation-delivery.ts` 的语义），`steer` 只是其中一格，不再有 `supportsSteering` 这类旁路开关                                                                                                                                                                                                                         | 新增 `keel-engine-delivery-gate.test.ts`（性质测试：相位 × 投递类型全组合） |
| 5   | **失败闭合、禁止静默降级**：`MissingToolError` / `MissingBackendError` / `MissingCapabilityError` / `UnsupportedTranscriptVersionError`；少一层能力必须报错，不许"悄悄少 26 个工具"                                                                                                                                                                                                                                            | 同上（负向用例）                                                            |
| 6   | **重放等价**：同一份事件日志 + 同一批注入的 clock/id，`replay(log)` 与实时运行得到逐字节相同的消息投影与计量快照                                                                                                                                                                                                                                                                                                               | 新增 `keel-engine-replay.test.ts`（fixture 回放）                           |

---

## 六、七条关键设计决策

1. **产品功能降级为三个扩展点的组合**（§二 的推论）。收益：任何引擎只要装配了这三个扩展点，就自动拥有全部产品能力；不再出现"pi 有计划模式、keel 没有"。
2. **工具只有一张表，住在契约包里**。`packages/keel/src/tool-catalog.ts` 自述"属于内核、纯数据"，却埋在 pi 包里，于是 `keel-driver.ts` 又抄了一份描述表。新建 `packages/keel-contracts/`（零 IO、零进程、纯数据 + 纯函数）：`tool-names` / `tool-catalog` / `engine-capabilities`（类型 + 推导）/ `path-boundary` / `delivery-mode` / `transcript-schema` / 两引擎共用的 protocol 类型。配置页、工具门控、工具桥、引擎适配器全从它取。
3. **转录用事件日志 + 适配器，而不是自有 jsonl**。同一份 `TranscriptStore` 契约下三个实现：`memory`（测试）、`pi-jsonl`（读写既有 `agentDir/sessions/*.jsonl`，老对话可直接续跑）、`keel-native`（新格式）。于是"替换 pi"从**数据迁移**降级为**换适配器**；`会话搜索 / 导入导出 / 证据回读 / 上下文恢复` 全部只依赖契约。
4. **权限以「能力 × 资源」建模，不以工具名建模**。工具声明 `capabilities: ["fs:read" | "fs:write" | "exec" | "net" | "spawn"]`；`ExecutionBackend` 是唯一执行载体并强制路径边界（`packages/keel/src/path-boundary.ts` 提为契约包单源）；审批规则匹配 `(capability, resource)`。收益：规则库 / 预设 / 审计天然引擎无关；只读自动放行不再靠每个工具手写 `readOnly`；ssh / sandbox 只是换 backend，`remoteSsh` / `sandboxes` 能力位自动为真。
5. **子代理是一等 session**。同内核、独立 `TranscriptStore`（落盘）、独立计量、父子边写在日志里、事件带 `parentSessionId`。于是侧栏卡片 / 模板 / 工作树隔离 / 预算 / `communicate` / 移交 / 完成通知全部复用同一套，不必每引擎一套。
6. **宿主适配层收敛成一份 `PortsDriver`**。目标是「接一个引擎 = 绑八个端口，零业务代码」：工具装配 → `ToolSource`，提示词 → `PromptSlot`，审批 → `Middleware`，slash 命令 → 宿主分发，模型 → `ModelTransport`，转录路径 → `TranscriptStore`。现有 836 行的 `server/keel-engine/keel-driver.ts` 应当被拆空，`claude / codex / durable / keel` 共用一个适配器，差异只剩端口实现。
7. **零特权装配**。CLI / Web / Bot / 测试走同一个 `createEngine(profile)`，宿主只能用 `ProfilePatch`（`insert / disable / replace`）覆盖；`host.dump()` 是运行时自省的唯一真相，直接喂设置页的"引擎插件树"。

---

## 七、落地步骤与验收

| 步  | 动作                                                                                  | 验收                                                                                      |
| --- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1   | 抽 `packages/keel-contracts/`（纯数据 + 推导函数），pi 与 keel 一起改读               | 第二份工具描述表消失；`deriveCapabilities` 单测绿；`host.dump()` 与设置页工具清单逐项一致 |
| 2   | 定八个端口契约 + `PortsDriver`，把 keel 的宿主适配层压到 150 行以内                   | `keel-driver.ts` 消失；宿主 26 件内置工具在 keel 可用；`MissingToolError` 负向用例通过    |
| 3   | 权限改 `capability × resource`；`ExecutionBackend` 强制边界；补 ssh / sandbox backend | 越界写被拒；`remoteSsh` / `sandboxes` 能力位由 backend 推导而非手写                       |
| 4   | `TranscriptStore` 三实现 + `pi-jsonl` 读写（首版只读优先）                            | 老 pi 对话能被 keel 直接续跑；`server/unified-sessions-bootstrap.ts` 不再需要引擎特例     |
| 5   | 子代理升格为一等 session；计划 / 委派模式改写成「中间件 + 槽位 + 工具」组合           | 两个模式开关对**所有**引擎同时生效；清掉 `DEFAULT_KEEL_CAPABILITIES` 手写表               |

**先写验收装置，再写实现**：一份**跨引擎一致性规范**同时跑 pi 与 keel——工具清单（名字 + schema）、`deliveryMode` 四态、审批决策、压缩前后计量、分叉/编辑后的投影、子代理父子关系。跑不过就是差距，不再靠人肉盘点（现状之所以要靠人工核对，就是缺这份 spec）。

---

## 八、明确不做（避免把「纯净」做成过度设计）

- **不自己写 LLM 协议层**：继续锁 `@earendil-works/pi-ai`，全仓只留一个 import 点。
- **不实现完整 Cordis**：现有约 430 行微内核够用，不加反射 DI / AOP / 动态热更。
- **不做插件市场协议**：插件只贡献 `ToolSource` / `Middleware` / `PromptSlot` 三样，pi 扩展格式交给兼容适配器。
- **引擎内不做 UI / 快照 / 帧格式**：快照投影归宿主，并复用既有 `server/snapshot-channel.ts` 单源。
- **不为「模式」在引擎里加代码**：任何新模式先问"能不能拆成工具 + 槽位 + 中间件"。

---

## 九、术语

| 词         | 含义                                                                   |
| ---------- | ---------------------------------------------------------------------- |
| 端口       | 引擎与外界之间唯一允许的通道（见 §四）                                 |
| 扩展点     | 产品功能进入引擎的三个入口：`ToolSource` / `PromptSlot` / `Middleware` |
| 推导能力位 | 由注册面计算出的能力集，替代手写声明（见不变量 3）                     |
| 重放等价   | 同一事件日志重放得到同一投影（见不变量 6）                             |
| 适配器     | 同一契约的实现变体（`TranscriptStore` / `ExecutionBackend` 各有多个）  |
