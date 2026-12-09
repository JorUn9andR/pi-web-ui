# dsh-keel

把 pi-web-ui（keel）的差异化能力，以 **dsh web 插件（bundle）** 的形式移植过去的工作区。

不改 dsh 源码、不 fork：一个插件就是一个 npm 包，装进 profile 后由 dsh 自己的插件树点亮。
本目录的 `packages/keel-demo` 是可跑通的最小骨架（host 半 + client 半），`npm run verify` 会端到端验证。

## dsh web 的原理（决定了一切移植方式）

| 层        | 谁负责                                       | 你要记住的                                                                                               |
| --------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 微内核    | `@deepseek-ai/cordis`                        | 一切皆插件；注册即 effect，卸载自动回滚。没有可打补丁的特权内核，**只能加，不能改**                      |
| 组合层    | `$DSH_HOME/profiles/<name>/`                 | profile 只列「按序叠哪些 bundle」；每个 bundle 自带 `cordis.patch.yml` 补丁层，按行 id 插入/整行替换     |
| 宿主 HTTP | `ctx.webServer`                              | 插件自己注册 `exact`/`prefix` 路由（可长连 SSE）。**`/api` 之外没有现成鉴权**，要自己判同源              |
| RPC       | Typert + `ctx.remote`                        | 强类型远程方法，但**代码生成器只在 dsh 仓库内**，三方包用不了 → 自建能力走 `ctx.webServer`               |
| 浏览器端  | `dsh-client-modules` + `dsh-client-ui-slots` | 宿主注入 `window.__DSH_BOOT__` 入口图，`/plugins/??a/client.js&rev=` 下发；UI 只通过类型化 slot 注册贡献 |

浏览器 bundle 的协议只有一句（见 `@deepseek-ai/dsh-client-modules` 的 `manifest.ts`）：

```js
window.__ModuleLoader__.load({ id: "<包名>", factory: require => { …; return module.exports } })
```

`factory` 里的 `require()` 只认两类：**平台 seed 模块**（react / dsh-client-ui-{slots,primitives,renderer,chat,conversation,session,layout,dockkit} / client-store / client-modules / api-session-controller）和 `dsh.client.inject` 声明的图行。

## 目录

```
dsh-keel/
├── package.json                 # 工作区脚本（build / verify / add:demo）
├── scripts/build.mjs            # esbuild：一个包 → host 半(dist/index.js) + client 半(dist/client.js 外壳)
├── scripts/verify.mjs           # 端到端自检：建 profile → link 安装 → 起宿主 → 验 boot graph/路由/组合层
└── packages/keel-demo/
    ├── package.json             # dsh.bundle（补丁层）+ dsh.client（客户端入口）+ exports["./client"]
    ├── cordis.patch.yml         # 插进 profile 的那一行
    └── src/
        ├── index.ts             # host 半：自建 HTTP 路由 + 注册一个工具
        └── client/index.tsx     # client 半：往 conversation.session.header.actions 注册一个按钮
```

## 命令

```sh
node scripts/build.mjs          # 构建所有 packages/*
node scripts/verify.mjs         # 端到端自检（用临时 profile keeldev，不碰日常 web profile）
dsh plugin --profile web add ./packages/keel-demo   # 装进你自己的 web profile
dsh web                         # 打开 http://127.0.0.1:3080
node scripts/build.mjs --watch  # 改源码自动重打包（页面刷新即取新 rev）
```

## 三条硬约束

1. **host 半零运行时依赖**：只准 `import type`。本地 `pnpm link` 安装的插件没有自己的 `node_modules`，运行时 `import '@deepseek-ai/…'` 会解析失败把 fiber 打挂。能力一律从 `ctx` 拿（要 `defineTool` 这类语法糖就写成普通对象字面量）。
2. **client 半必须包外壳**：输出必须是 `window.__ModuleLoader__.load({id, factory})`，`id` 与包名一致；否则宿主报 `loaded without registering … via __ModuleLoader__.load`。
3. **UI 只走 slot**：`ctx.slots.inject(key, () => ctx.slots.register({name, id, order}, Component))`；组件拿不到 `ctx`，只通过闭包回调 / 声明式 store 通信。可用 slot 见 dsh 的 `docs/subsystems/slots.md`（`conversation.session.header.actions`、`conversation.input.dock`、`conversation.chat.node`、`settings.general.item`、`shell.overlay`、`sidebar.right.pane.tab` …）。

## 移植清单（哪些 keel 功能落哪里）

| keel 功能                                     | 落点                                                                             | 备注                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------- |
| 安静模式（只显示每轮最终回复）                | 纯 client 半：`conversation.chat.node` 或 hoc 层 + localStorage                  | 不需要 host，最省事的首例                         |
| 终端右键引用                                  | client 半：终端面板右键 + 引用解析纯函数                                         | 解析函数是单源，前后端共用同一份                  |
| 统一 TTS                                      | host 半 `ctx.webServer`（引擎注册表 + `/tts` 路由，长连可选）+ client 半听读按钮 | dsh 只有 STT，没有 TTS                            |
| 通知中心                                      | host 半单点存储 + SSE + client `shell.overlay`                                   | 复用本骨架的路由形态                              |
| 附件 OCR / 图片标注                           | 只搬前端标注层                                                                   | dsh 已有附件与 office 工具                        |
| 设备中心 / 画布 / Bot / 凭据保险库 / 桌面更新 | 不移植                                                                           | 强耦合 keel 自己的协议、Electron 主进程或设备 Hub |

## 分发

- 本地开发：`dsh plugin --profile <p> add ./packages/<name>`（离线 link，秒装）。
- 团队/公开：发 npm 包（声明 `engines.dsh` 版本闸），或自建静态 `index.json` 插件索引后在 Plugins → Discover 里装。
- 版本闸：安装与启动都会拒绝 `engines.dsh` 不满足的 bundle（当前 dsh 为 `0.2.2-rc.*`）。

## 已知限制

- 产物 `dist/` 不入库（`.gitignore` 已覆盖），发布前必须构建；`files` 已声明 `dist`。
- CSS 走 `loader: { ".css": "text" }` 内联进 client bundle，再由 `apply()` 挂 `<style data-plugin-css>`；`url()` 资源不会自动映射成 `/plugins/<pkg>/assets/…`，需要资源时改用 dsh 的 `require.asset()` 约定。
- 客户端没有 sourcemap（外壳会漂移行号），因此不压缩、保留可读标识符。
