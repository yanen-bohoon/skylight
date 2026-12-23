# dsh-pane 迁移到 Orca 插件的可行性分析

日期：2026-12-10 ｜ 范围：只做分析，不做 spike，不改代码
依据：本机 Orca 版本实测（`orca plugin create --template …` 生成的模板 + `.orca/types/*/index.d.ts` 类型声明 + `orca plugin validate` 验证），不是文档转述。

## 一、结论

**不能直接拿来用，但迁移代价可控，属于「搬七成、重写三成」。** 结构性利好是：Orca 有 `trusted-worker` 形态——插件自己的代码跑在独立 Node 进程里，带用户账号权限；同一个插件还能同时挂一个任意 HTML 的 `panel/index.html` 面板。这个组合和 dsh-pane 的「host 半管设备 + client 半画界面」几乎一一对应。

## 二、Orca 插件的三种形态（实测）

| 形态 | manifest 关键字段 | 面板怎么画 | 能不能跑 Node |
|---|---|---|---|
| `sandboxed-ui`（`--template panel`） | `execution: "sandboxed-ui"`，`contributes.panels[].entry = panel/index.html` | 任意 HTML/CSS/JS，沙箱 frame，通过 `window.orca` 调宿主方法 | 不能 |
| `components`（`--template components`） | `ui: "components"`，`entry: src/panel.tsx` | 只能组合 Orca 组件（Stack/Row/Table/Tree/CodeView/Markdown/Image/Toolbar/Tabs/Progress/EmptyState…）。类型里 `IntrinsicElements = {}`，**写不了原生 DOM** | 不能（worker-panel 例外） |
| `trusted-worker`（`--template worker-panel`） | `execution: "trusted-worker"`，`main: src/worker.ts` | 可以同时贡献 HTML 面板 | 能，独立 Node 进程，用户账号权限 |

关键验证：把 `trusted-worker` 模板的 `entry` 从 `src/panel.tsx` 换成 `panel/index.html` 后，`orca plugin validate` 通过，输出「Runs its own code in a separate Node.js process on the Orca host, with your user account's access to that machine」。**即一种插件同时具备「可信 Node 进程 + 任意 HTML 面板」。**

推论：`components` 面板进不了 xterm 和自绘日志墙（没有原生 DOM），所以这套 UI 只能走 HTML 面板，不能走 components。

## 三、宿主能力盘点（host API 1.x）

有的：
- 面板↔插件通信：`plugin.request` / `orca.panels.handle` / `orca.panels.post`（可替代自建 WebSocket）
- 存储与机密：`storage.*`、`secrets.*`（OS keyring，`linux basic_text` 时不可用）、`settings.*`
- 工作区与终端：`workspace.readContext` / `workspace.list`、`terminal.create/read/sendText/focus/close/list`、`agents.list`、`agent.launch`
- 其它：`notifications.show`、`shell.openExternal`、`files.saveAs`
- 能力按 manifest `capabilities` 申请（如 `storage:own`、`workspace:read`）

没有的：
- 自建 webServer 路由、自建 WebSocket（DSH 的 RPC + WS 双通道要重做）
- 往 DSH 那种 appbar / 侧边栏注入（面板边界由 Orca 给，不能改宿主界面）

## 四、按层看：哪些搬、哪些重写

| dsh-pane 层 | 规模/内容 | 迁移结论 |
|---|---|---|
| L0 领域核心 | 约 2600 行，零外部 import 的纯函数与纯数据 | **原样搬**，一行不改 |
| L1 适配器 | serialport / ssh2 / PTY / 密钥存储 / host key 校验 | 作为 trusted-worker 的代码搬，`ctx.credentials` 等 DSH 服务换成 storage/secrets |
| L2 会话 | 会话生命周期、有界缓冲、订阅者、状态机 | 原样搬，只换传输注入 |
| L3 应用服务 | 会话集合、id 分配、烧录窗口、归档、profile 编排 | 基本原样搬 |
| L4 驱动面 | RPC 路由、WS 流、agent 工具、xterm 资源 | **重写**：RPC/WS → `plugin.request` + `panels.post`；agent 工具保留 `serial-cli-bridge` 或包成 MCP server |
| L5 组合根 | `index.js` + `cordis.patch.yml` | **重写**为 `orca-plugin.json` + `activate(orca)` |
| Client 半 | `client.js` 35 个生成区、61KB CSS、DSH loader 的 React、DSH 设计令牌/顶栏/侧边栏 | **重宿**：走 HTML 面板、自带 React 打包、补 DSH 令牌垫片；模型层把 fetch/WS 换成 `plugin.request`，这里需要一个「传输适配接缝」 |
| 项目作用域 | DSH Session 的 cwd → projectKey | 用 `workspace.readContext` / `workspace.list` 映射 |

工作量分布：L0 + L1–L3 是低成本区（复制 + 换注入点）；真正的成本集中在三处——
1. **传输适配接缝**（把 fetch/WS 抽象成可替换的传输，客户端模型层才不用改逻辑）
2. **面板外壳**（HTML 面板入口、React 打包、与 `plugin.request` 的桥）
3. **DSH 令牌垫片**（61KB CSS 里大量 `--dsh-*` 变量要补一份等价色板，否则视觉全塌）

## 五、两条未验证的风险（决定可行性上限）

因为本次只做分析、不做 spike，以下**都没有实测**，不能算结论：

1. **原生模块 ABI**：`serialport` / `ssh2` 在插件 trusted-worker 进程里能不能加载。若该进程是 Electron 的 `ELECTRON_RUN_AS_NODE` fork，原生绑定 ABI 可能与装机 Node 不同，需要按 Electron ABI 重建，或改用纯 JS 传输层。**这条不通，串口核心能力要换实现。**
2. **面板还原度**：61KB CSS 依赖 DSH 设计令牌与顶栏上下文，沙箱 frame 里要补垫片；xterm 与自绘日志墙在 HTML 面板里理论上可行，但需要真机截图确认。

## 六、如果要往下走

建议顺序（等 owner 决定再动）：
1. 最小 spike：一个 trusted-worker 插件，`require('serialport')` 并列出端口 —— 验风险 1，半天量级
2. 同一插件挂 `panel/index.html`，塞进 xterm 画一条假日志 —— 验风险 2 的一半
3. 把现有 `client.js` bundle 原样塞进 HTML 面板，补令牌垫片 —— 验风险 2 的另一半（还原度）
4. 三条都通，再按上表分层搬；任一条不通，先决定替代方案（纯 JS 传输 / 换 UI 外壳）再开工

## 七、这件事和当前在跑的工作的关系

与 320px 越界修复、`client.js` 编码问题**都无关**。窄宽度侧边栏修复已合入 main（`f12631f`）。本分析不影响任何在途改动。
