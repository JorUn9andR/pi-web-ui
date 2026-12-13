# `keel-engine` 用量计量与对话生命周期对接方案（参考 DSH Cordis 设计）

> **目标**：把 `keel` 引擎底部状态栏（上下文占用 `host:ctx`、累计费用 `host:cost`、缓存命中率 `host:cache`）以及对话恢复、压缩、中断、关停的生命周期，收口为一套**单源、事件驱动、副作用可自动回收**的计量模型，消除驱动层手工累加与状态不同步。
> **关联文档**：[`architecture-keel-engine.md`](architecture-keel-engine.md)

---

## 一、核心设计原则（对齐 DSH Cordis）

1. **核心循环与统计逻辑解耦**
   - `TurnLoop` 只负责执行模型流与工具调度，并在生命周期节点产出标准事件（`assistant_message`、消息落盘、压缩完成），不关心状态栏如何展示、也不自行累加费用。
2. **瞬时读数与累计读数严格分离**
   - **上下文占用（`host:ctx`）是瞬时读数**：只取**最近一次模型请求**的 `input + cacheRead + cacheWrite + output` 作为分子，当前模型 `contextWindow` 作为分母；多步工具循环绝不能把各步前缀重复相加。
   - **费用与缓存命中（`host:cost` / `host:cache`）是累计读数**：在单轮内按每步 `assistant_message` 累加 `input`、`output`、`cacheRead`、`cacheWrite`、`costTotal`，回合结束一次性向宿主结算增量。
3. **生命周期事件单源驱动**
   - 无论是**流式每步完成**、**自动/手动压缩（`/compact`）**，还是**重启/切换恢复历史会话**，统一由 `SessionMeter` 计算最新快照并通过同一订阅通道推送，前端底栏不再出现切回历史显示 `—` 或压缩后不回落的问题。
4. **增量落盘防崩溃**
   - 延续逐消息追加 `.jsonl`（`onMessageCommitted`）与宿主检查点落盘机制，保证异常重启后 `.jsonl` 中保留最后完成的步骤及 `usage`，恢复时即可重建上下文与底栏读数。

---

## 二、架构与数据流

```mermaid
flowchart LR
    subgraph L2["L2 Runtime (AgentSession)"]
        LOOP["TurnLoop<br/>每步 assistant_message"]
        COMP["Compactor<br/>自动/手动压缩"]
        TRANS["Transcript (.jsonl)<br/>恢复历史消息"]
        METER["SessionMeter<br/>单源计量状态机"]
    end

    subgraph L4["L4 Host (KeelAgentDriver)"]
        DRV["KeelAgentDriver<br/>纯事件翻译器"]
        SINK["UniversalSession<br/>applyContextUsage / settleTurnCost"]
    end

    UI["FooterBar (host:ctx / cost / cache)"]

    LOOP -- "recordStep(usage, window)" --> METER
    COMP -- "recordCompaction(messages, window)" --> METER
    TRANS -- "restoreFromMessages(messages, window)" --> METER
    METER -- "usage_updated (contextTokens, contextWindow)" --> DRV
    METER -- "finishTurn() 累计增量" --> DRV
    DRV -- "onUsageUpdate / onTurnComplete" --> SINK
    SINK -- "snapshot" --> UI
```

---

## 三、关键生命周期阶段行为规范

| 阶段            | 触发时机                           | `SessionMeter` 动作                                                                                   | 宿主 `KeelAgentDriver` 动作                                 |
| :-------------- | :--------------------------------- | :---------------------------------------------------------------------------------------------------- | :---------------------------------------------------------- |
| **新建 / 恢复** | `createSession` / `restoreSession` | `restoreFromMessages(messages, win)` 回溯最后一条带 `usage` 的 `assistant` 消息，恢复 `contextTokens` | 若有活跃 `sink`，立即推一次 `onUsageUpdate` 刷新底栏        |
| **回合开始**    | `sendPrompt` 调用前                | `beginTurn()` 清零本轮增量累加器                                                                      | 订阅 `meter` 变更并转发 `onUsageUpdate`                     |
| **每步完成**    | `TurnEvent: assistant_message`     | `recordStep(usage, win)` 更新瞬时 `contextTokens` 并累加本轮/会话 Token 与费用                        | 实时向 `sink.onUsageUpdate` 推送最新占用                    |
| **上下文压缩**  | `compactor.compact()` 完成后       | `recordCompaction(messages, win)` 按压缩后消息估算新 `contextTokens`                                  | 立即推送回落后的 `onUsageUpdate`，底栏实时下降              |
| **回合结束**    | `session.submit()` 返回            | `finishTurn()` 返回整轮累计 `TurnUsageSummary`                                                        | 通过 `sink.onTurnComplete({ model, usage })` 结算费用与缓存 |
| **会话退役**    | `session.dispose()`                | 清理订阅监听器，释放内存                                                                              | 取消订阅并等待队列刷盘                                      |

---

## 四、模块落点

- **计量模块**：`keel-engine/src/runtime/meter.ts`（`SessionMeter`、`SessionUsageSnapshot`、`TurnUsageSummary`）
- **会话集成**：`keel-engine/src/runtime/session.ts`（`AgentSession.meter` 在构造、恢复、压缩、每步完成时同步状态）
- **宿主驱动**：`server/keel-engine/keel-driver.ts`（移除驱动内手工 `turnInput` 等累加变量，改为直接消费 `session.meter`）
