# 流式消息稳定性约束

流式内容变化需要重新渲染；稳定性要求是已有内容不因身份交接而卸载、重置状态或移动用户阅读位置。

## 身份贯穿三层

1. `MessageList` 将 stream ID 映射到正式消息的稳定 render key。集群外层同样使用首消息的稳定 key。不能仅稳定内层 Message 的 key：React key 只在同一父节点下有效。
2. 助手连续输出保持相同 React 父级归属。普通模式中包含正文的集群使用透明容器，不把正文放进密集工具外观；flow 模式保留回合容器。消息从空帧到思考、工具、正文、定稿时不迁移父节点。主题切换或会话切换不承诺保持相同节点。
3. `Message` 内部块按块位置标识，不使用会在定稿时变化的 message.id。`StreamMarkdown` 的冻结段与活动尾段使用同一种 Segment 组件和同一 keyed list，避免尾段冻结时改变组件类型。

块位置规则依赖协议的内容块追加顺序。若未来允许在已有块前插入、重排或删除，必须引入稳定 block ID，不能继续依赖索引。

同一个流式消息的 pending 边界不会被后续快照覆盖。旧消息定稿与新流开始可以分帧或同帧抵达，但不能让下一条消息继承旧消息的身份。

## 渲染与滚动

流式生成过的文本块在定稿后保留 StreamMarkdown，不为了“最终校正”切回另一棵静态 Markdown 树。段落冻结立即使用最新文本，但保留 MarkdownBody。代码围栏关闭后启用完整语法高亮，允许高亮内部节点变化。

用户向上滚动后，定稿不得重新吸底。浏览器测试通过实际 wheel 语义退出贴底，再检查 scrollTop；仅脚本设置 scrollTop 不能替代用户滚动行为。

图片、公式、插件异步加载可能有合理的尺寸变化，不能把它们的完成误判为身份重建。本套测试不承诺任何内容变化都完全没有布局变化。

## 布局几何：一个权威（issue #1117）

一条消息可以装着整个回合（agy 单条 411 块 / 366 KB，claude 单条 799 块）。所以**渲染单元不能等于语义消息**：块数或字符数超过 `MAX_ITEM_BLOCKS` / `MAX_ITEM_CHARS` 时，`clusterMessages` 按块前缀把它切成多个渲染单元（`msgId#start`）。切分只依赖内容，所以追加内容不会挪动已有单元的 id。

四条约定，违背任何一条都会重新出现「有字↔无字」的持续闪屏：

1. **高度真值只有一张表**（`use-lazy-window` 的 `heightMetaRef`）。占位高度只经 `getPlaceholderHeight` 取。首测的补偿基准就是它（`applied`），之后才是上一次实测值——两侧同口径，显隐才对布局零影响。
2. **显隐只由 `visibilityDecision` 判**（`web/src/lazy-window.ts`）。IntersectionObserver 只提供「几何变了」事件，不自带规则；双阈值（挂载 1200px / 卸载 2400px）提供迟滞。
3. **高度变化只在测点补偿一次**（`applyHeight` → `scrollTop += Δ`），且只补偿视口上方的单元。分页 prepend 的 settle 环期间让位（`suspendRef`）。浏览器锚定（`overflow-anchor: auto`）必须关着——否则同一段高度变化会被补两次。
4. **同一个「该不该渲染」只允许一个权威**。项级懒挂载与 `content-visibility` 互斥：后者会让**已挂载**的项按内在尺寸参与布局、内容变空，实测高度被污染成 `contain-intrinsic-size`（120px），于是「按测出来的高度撑占位」把误差固化成抖动。被测量的子树里禁用 `content-visibility` / `contain-intrinsic-size`。

体积预算也是这套几何的一部分：常驻集合按视口高度派生（不再用 1600px 魔数），单条巨型消息不会一条吃穿常驻预算。

## 视口高度：输入框只量自己（issue #1152）

输入框长高会把 `.messages`（`flex: 1`）挤矮，视口是**从下边缘**变矮的：不贴底时浏览器会让内容原地不动，这正是用户要的；只有贴底态才有「保持贴底」这回事。所以：

1. 输入框只调 `noteComposerResize()` 报一声「刚量过身高」（`web/src/transcript-viewport.ts`），不写任何 `scrollTop`，也不去 `querySelector(".messages")`。
2. 判定与写入两头都在消息区：`shouldFollowViewportShrink`（`stuck && !escaped`）→ `pinToBottom()`。
3. 量身高本身会把 `textarea` 临时打回 `height:auto`（矮≈ 5px），那一下的夹带只能靠「贴底就重新贴底」抹平，所以这个口子在**每次**量完都要报，而不是只在「长高了」时报。

副作用是以前被无条件补偿掩盖的一个问题现在可见了：不贴底时正文不会被拽走。回归：`tests/e2e-pw/composer-scroll-anchor.spec.ts`（真实浏览器：翻着历史打字正文不动 / 贴底打字继续贴底）。

## 自动门禁

`npm test` 自动发现以下组件测试：

- `message-finalization-dom.test.ts`：真实 Message → StreamMarkdown → MarkdownBody，定稿保留正文节点。
- `stream-segment-identity.test.ts`：真实 Markdown，段落冻结保留 p/行内 code，长尾冻结不丢字，代码围栏正常高亮。
- `message-list-identity.test.ts`：真实列表分支下检查挂载生命周期与节点，覆盖普通/flow、空帧→工具→正文、旧流定稿与新流交接。
- `message-clustering-split.test.ts`：超长消息切分确定性、区间连续、追加内容后已有单元 id 不变、片不并进簇。
- `lazy-window.test.ts`：显隐判定（迟滞/跨边缘/always/可收敛）、占位高度与补偿基准同口径。
- `virtual-layout-authority.test.ts`：样式里禁 `content-visibility` / `contain-intrinsic-size`、禁开回浏览器锚定；源码里高度写入与 `scrollTop` 补偿各只有一处。

`node tests/stream-stability-ui-test.mjs` 使用独立 Vite 与 Chrome，不请求模型、不操作用户浏览器。覆盖真实 MessageList/Markdown、普通与 flow 布局、段落冻结、正常/中止/错误定稿、思考转正文，以及用户阅读位置。已登记到 `tests/run-smoke.mjs`，CI 冒烟执行；没有 Chrome 时按仓库惯例 SKIP。flow 测试开启主题能力令牌，未加载完整自定义主题样式。

测试夹具仅位于 tests/fixtures，不进入生产入口。断言以 DOM identity、生命周期与滚动位置为主，不依赖截图像素或 React 渲染次数。
