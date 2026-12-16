# 自测记录 · dsh-pane 窄宽度下隐藏侧边栏时新建会话不自动顶上来

- 工程：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/fix-dshpane-sidebar-collapse`（Orca worktree，基线 `main` @ b611c0e）
- 缺陷截图：`C:\Users\Administrator\.dsh\attachments\v1\objects\7b\7b7105eaf85f1a2d1fa0e6773858d11bab874a463f20b5c0b6db982a473cf50e`（677×1040）
- 版本：v2（按评审报告 B1 / B2 / T1 返工后重测；评审报告见同目录 `U-fix-sidebar-collapse-empty-state-评审报告.md`）
- 自测日期：2026-12-10

## 零、根因（一句话）

`@container dsl (max-width: 720px)` 把 rail 与终端区从「左右两列」改成「上下两行」（`grid-template-rows: auto minmax(0, 1fr)`），而收起侧边栏时只把 rail 的**列宽**归零（`grid-template-columns: 0 minmax(0, 1fr)`）；在单列布局下 rail 变成第一行，`auto` 行仍按 rail 内容和 `min-height: 430px` 占位，于是终端区（含空状态与「+ 新建会话」）被挤到窗口底部，中间全是空白。

## 一、返工对照（评审意见 → 处理）

| 编号 | 评审意见 | 处理 |
| --- | --- | --- |
| B1 | 记录称越界元素为 0，与 `measure-after.json` 里 320px 的 8 条越界矛盾 | **已改**：验收标准 3/4、边界表、遗留清单全部如实写成「320px 有会话态 8 条越界，既有、坐标与改前一致、本次未修」，并补了越界明细表 |
| B2 | 改写 `@container` 块时删掉了既有的 `.dsl-sidebar-collapsed .dsl-terminal-card { min-height: 0; }`，320px 下终端卡片塌成一条 | **已修**：恢复该行，与新增的 `display: none` 并存；320px 两态重新量测并附改前/改后数字（见第四节） |
| T1 | 防回归用例断言的是 `client.js` 产物，改 `panel-css.js` 不构建时用例仍然绿 | **已改**：用例改为 `import { PANEL_CSS } from '../client-src/lib/panel-css.js'` 直接断言**源码**；变异验证结果见第五节——删源码里的修复，用例立刻变红 |
| S1 | 第二条断言重复锁实现细节 | **已处理**：原 `grid-template-rows: minmax(0,1fr)` 断言删掉，换成一条**独立有效**的断言——折叠态必须清掉 `.dsl-terminal-card` 的 `min-height`（正是 B2 那条约束），并用变异验证证明它非空转（第五节 M-D） |
| S2 | 用例未锁断点值 720 | **未采纳，理由见第七节**：锁字面断点值属于锁实现；而「断点被悄悄改掉导致 677 重新出缺陷」这个行为已被「缺陷本身」覆盖（任何宽度下只要栏叠列，就必须 `display:none`，用例与 677 无关）。若评审仍要求，可一行加上。 |
| S3 | 注释可再压一句 | **已做**：两行注释压成两句，去掉了与 `@container` 块重复的解释 |
| S4 | `client.js` 索引 LF、HEAD BOM+CRLF，每次构建产生约 500 行噪声 diff | **未采纳，改为记录**，理由与实测见第六节（改动会波及全仓换行约定，属越界） |
| S6 | 记录里 `grid-template-rows: 787px 130px` 在 json 中无对应字段 | **已修**：量测脚本新增 `gridTemplateRows` / `display` / `minHeight` 字段，`measure-after-v2.json` 里可直接复核；改前那句 787 已删除，改前数据改用本 json 可复核的 `rail 107..544` |

## 二、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
| --- | --- | --- | --- | --- |
| 1 | 677px + 侧边栏隐藏时，内容/新建会话面板顶到可视区顶部，无大片空白 | 无头 Edge 渲染真实面板，量 `.dsl-terminal-card` / `.dsl-terminal-empty` 的 `top`；改前 `902..1032`（空状态 top 903）→ 改后 **`107..1032`**（空状态 top 108） | ✅ 通过 | `evidence/empty-677.png`（并排对比）、`evidence/shots-after/empty-677.png`、`evidence/measure-after-v2.json` |
| 2 | 同宽度下底部「+ 新建会话」与输入区不与内容重叠、不被遮挡 | 有会话态：终端卡片 `107..1032`、日志区高 809、输入区 `993..1030`，输入区完整落在卡片内并贴底；空状态按钮居中于整块内容区 | ✅ 通过 | `evidence/sessionHidden-677.png`、`evidence/shots-after/sessionHidden-677.png` |
| 3 | 右侧悬浮按钮不再被窗口边缘裁切 | 逐元素扫 `.dsl-app *` 的 `getBoundingClientRect`，统计 `right > innerWidth` 或 `left < 0`：677/560/720/721/1024/1440 × 两态 × 空/有会话 = **全部 0 条**；**320px × 有会话态仍有 8 条**（既有缺陷，详见下一行与「三、边界场景」） | ⚠️ 部分通过：宽屏与 677 全为 0；320px 的 8 条越界**改动前就存在、坐标完全相同、本次未修**，已列为遗留 | `evidence/measure-after-v2.json` 的 `outsideRight` / `outsideRightCount` |
| 4 | 回归：320 / 677 / 1024 / 1440 × 侧边栏显示/隐藏 无错位、无横向溢出、无内容被截断 | 16 个组合逐一截图 + 量测：`horizontalOverflow=false` 全通过；终端卡片/日志区高度与改前逐项比对（见第四节表格）。**320 × 有会话态**的工具栏 `8` 个元素越出右边界（`.dsl-pane-actions` 内两个 `.dsl-icon-btn`：`left=312..361`，视口 320），改前改后**坐标完全一致**，属既有缺陷 | ⚠️ 部分通过：除 320px 的既有越界外均通过；该越界本次不修（任务边界明确要求只记录） | `evidence/measure-after-v2.json`、`evidence/measure-before.json`、`evidence/sessionHidden-320.png`、`evidence/sessionShown-320.png` |
| 5 | 自测记录含改前/改后截图证据与启动命令 | 见本节下方的启动命令、第四节的数字表、`evidence/` 下的并排对比图 | ✅ 通过 | `evidence/*.png`（5 张并排对比）、`evidence/shots-before/`、`evidence/shots-after/` |
| 6 | 项目现有构建/检查通过，无新增报错 | `node scripts/build-client.mjs` 幂等（第二次执行 `already up to date`）；客户端相关用例 **51/51**；全量 440 过 / 33 失败，与改动前**数量完全一致**（详见第七节） | ✅ 通过（无新增失败） | 第七节 |

### 自测用的启动命令

项目 `package.json` 只有 `test` 脚本，没有 build/lint：

```powershell
cd C:/Users/Administrator/orca/workspaces/dsh-io-workbench/fix-dshpane-sidebar-collapse

# 1) 从 client-src 重建打包文件 client.js（改样式必须执行）
node scripts/build-client.mjs

# 2) 项目自带测试
npm test

# 3) 本次改造的相关用例
node --test --test-isolation=none test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs

# 4) 渲染自测（一次性工具，方案见下，未随仓库交付）
#    真实 React 19 + react-dom 挂载面板，宿主替身只回放 ports/list、session/list、session/current
node <tmp>/render-dom.mjs
$env:DSL_WIDTHS="320,560,677,720,721,1024,1440"; $env:DSL_HEIGHT="1040"; node <tmp>/shoot.mjs
```

### 渲染自测怎么搭的（可独立复现）

1. `render-dom.mjs`：截获 `client.js` 的 `window.__ModuleLoader__.load`，用 `entry.factory(() => React)` 拿到真实面板；宿主替身实现 `locale.register/bind`（取 `zh` 词典）、`connection.rpc.call`（只回放 `ports/list`、`session/list`、`session/current`）、`slots.inject/register`、`sidebarRight*`、`effect`。页面注入 React 19 生产包（CJS + 最小 `require` 注册表，含 `scheduler`、`react-dom`），外壳是 46px 顶栏 + `flex:1` 挂载槽 + 22 个 DSH 设计令牌的深色取值。
2. `shoot.mjs`：playwright-core 驱动本机 Edge（headless），逐个「场景 × 宽度」打开、等 `window.__ready`、截图，并量 `.dsl-app / .dsl-workspace / .dsl-rail / .dsl-terminal-card / .dsl-terminal-empty / .dsl-term-composer / .dsl-log` 的几何**以及** `display`、`gridTemplateRows`、`minHeight`（S6 要求补的字段），同时扫描越界元素、判横向溢出、收集 `pageerror` 与 console error。
3. `compare.mjs`：把改前/改后截图并排拼图并标注关键几何。

## 三、异常/边界场景自测

| 场景 | 期望 | 结果 |
| --- | --- | --- |
| 断点临界 720px（容器查询生效） | 折叠后单行满高，卡片 `107..1032`，`gridTemplateRows=925px` | ✅ 通过 |
| 断点临界 721px（桌面双列） | 与改动前一致，卡片 `113..1032` | ✅ 通过（改前改后相同） |
| **320px + 侧边栏隐藏 + 有会话**（B2 复查重点） | 卡片不能塌：改后应为满高 `107..1032`、日志区有内容高度 | ✅ 通过：卡片 `107..1032`（高 **925**，`min-height: 0px`），日志区高 **780**；改前同场景卡片 `808..1032`（高 224）、日志区高 79 |
| **320px + 侧边栏隐藏 + 无会话** | 空状态 `top=108`，无空白 | ✅ 通过（改前 903） |
| **320px + 侧边栏显示 + 有会话**（不折叠分支） | 与改动前逐项相同 | ✅ 通过：卡片 `552..1032`（高 480）、日志区高 335，改前改后完全一致 |
| 320px 工具栏横向越界 | 本次不修，如实记录 | ⚠️ 既有缺陷：`.dsl-pane-actions` 内 2 个 `.dsl-icon-btn`（`left=312 right=336`、`left=337 right=361`，视口 320）越出右边界，连同其内部 `svg/rect/path` 共 8 个元素；改前改后坐标**完全相同**。截图中表现为工具栏「自动滚动」只剩「动/译」两字、右侧「过滤 0 / 暂停 / 清空 / 保存」被切到卡片外 |
| 侧边栏显示 + 窄宽度 | rail 正常显示可滚动，卡片按 `min-height: 430px` 下推（既有设计） | ✅ 通过（分支未改动） |
| 折叠/展开切换 | `railCollapsed` 状态与 `dsl-sidebar-collapsed` 类正常 | ✅ 通过（既有用例 + 新增用例） |
| 页面运行期报错 | 28 个场景页 `pageerror` / console error 均为 0 | ✅ 通过 |
| 横向溢出 | 28 个场景 `horizontalOverflow=false` | ✅ 通过（注意：`.dsl-pane-actions` 自身的 `overflow:hidden` 把越界按钮裁掉了，所以整页没有滚动条，但元素确实越界——这正是 B1 指出的「不能用「无滚动」代替「无越界」」） |

## 四、关键几何（改前 → 改后，视口 1040 高）

单位 px，区间为元素 `getBoundingClientRect` 的 `top..bottom`；数据源 `evidence/measure-before.json` 与 `evidence/measure-after-v2.json`。

| 场景 | 改前 终端卡片 | 改后 终端卡片 | 改前 日志区高 | 改后 日志区高 | 改后 `min-height` | 越界元素（改前 → 改后） |
| --- | --- | --- | --- | --- | --- | --- |
| 677 · 隐藏 · 无会话 | `902..1032`（130） | **`107..1032`（925）** | — | — | 0px | 0 → 0 |
| 677 · 隐藏 · 有会话 | `837..1032`（195） | **`107..1032`（925）** | 79 | **809** | 0px | 0 → 0 |
| **320 · 隐藏 · 有会话** | `808..1032`（224） | **`107..1032`（925）** | 79 | **780** | 0px | 8 → **8**（既有，坐标一致） |
| **320 · 隐藏 · 无会话** | `902..1032`（130） | **`107..1032`（925）** | — | — | 0px | 0 → 0 |
| 320 · 显示 · 有会话 | `552..1032`（480） | `552..1032`（480） | 335 | 335 | 430px | 8 → **8**（既有） |
| 677 · 显示 · 有会话 | `552..1032`（480） | `552..1032`（480） | 364 | 364 | 430px | 0 → 0 |
| 1024 / 1440 · 隐藏 · 有会话 | `113..1032`（919） | `113..1032`（919） | 803 | 803 | 0px | 0 → 0 |
| 720 · 隐藏（断点内） | 同 677 的缺陷 | `107..1032`（925），`rows=925px` | — | — | 0px | 0 → 0 |
| 721 · 隐藏（断点外） | `113..1032`（919） | `113..1032`（919） | 803 | 803 | 0px | 0 → 0 |

`.dsl-workspace` 的 `gridTemplateRows`（S6 要求可复核的字段）：
- 改后 `empty-677` / `empty-720` / `sessionHidden-677` / `sessionHidden-320` 均为 **`925px`**（单行满高）；
- 改后 `emptyShown-677` 为 `273.938px 643.062px`、`sessionShown-677` 为 `436.797px 480.203px`（rail 一行 + 终端区一行，折叠分支未受影响）；
- 改后 `empty-721` 为 `919px`（桌面双列，rail 在左列）。

> 上一版记录里「改前 `.dsl-workspace` 的 `grid-template-rows` 实测为 `787px 130px`」这句在 json 中没有对应字段、且与 rail 实测高度（`107..544`，437px）对不上，**本轮已删除**，改用上表可复核的数字：改前 rail `107..544`、卡片 `902..1032`。

## 五、防回归用例与变异验证（T1）

用例位置：`test/client.test.mjs` → `the narrow layout drops a collapsed rail and keeps the terminal card full height`。

断言对象已从 `client.js`（产物）改为**源码**：`import { PANEL_CSS as panelCssSource } from '../client-src/lib/panel-css.js'`，在该字符串里切出 `@container dsl (max-width: 720px) { ... }` 块后断言两条：

1. 块内必须有 `.dsl-sidebar-collapsed .dsl-rail { ... display: none; ... }`（本次缺陷的修复）；
2. 块内必须有 `.dsl-sidebar-collapsed .dsl-terminal-card { ... min-height: 0; ... }`（B2 那条既有约束，防止 320px 卡片塌掉）。

变异验证（本人实际执行，全部在本工作区；每次变异后都还原并用 `Compare-Object` 确认恢复原样）：

| 编号 | 变异 | 执行 | 结果 |
| --- | --- | --- | --- |
| **M-A（T1 核心）** | 只在 `client-src/lib/panel-css.js` 删掉 `.dsl-sidebar-collapsed .dsl-rail { display: none; }`，**`client.js` 不动**（模拟「改了源码忘了构建」） | `node --test --test-isolation=none test/client.test.mjs` | **✖ 用例变红**：`AssertionError: the collapsed rail must leave the grid, or its auto row still reserves the terminal height`（39 过 / 1 失败）→ **T1 要求已满足** |
| M-B | 只在 `panel-css.js` 删掉 `.dsl-sidebar-collapsed .dsl-terminal-card { min-height: 0; }`，`client.js` 不动 | 同上 | **✖ 用例变红**：`a collapsed rail must lift the desktop min-height, or the card collapses on very narrow widths`（39 过 / 1 失败）→ 第二条断言同样抓得住 |
| M-C | 删掉 `display:none` **并**重新构建 `client.js` | `node scripts/build-client.mjs` + 测试 | `client-src-drift` **7/7 绿**（产物已同步，抓不到），新增用例 **✖ 红** → 源/产物两条路径都被覆盖 |
| M-D | 只删 `min-height: 0` 并重建，然后实际渲染 | 无头 Edge 量 320/677 | 320px 卡片仍是 `107..1032`（925，`min-height: 430px`），**布局未变** → 说明第二条断言对应的是「保留既有约束」而非「防止某种当前可复现的塌陷」；它锁的是 B2 那条规则本身。如实记录，供评审决定是否保留 |
| 还原后 | — | 三个测试文件 + 构建 | 51/51 绿，`client.js` 与交付版逐字节一致 |

**回答 T1**：我在 `panel-css.js`（源码）里删掉修复、`client.js` 保持不动，跑 `test/client.test.mjs`，新增用例**立即失败**（M-A）；恢复后 40/40 绿。上一版用例在那个变异下是绿的（评审 M2 的结论），本次已修正。

## 六、S4（`client.js` 行尾/BOM 噪声）——未采纳，附实测

- 仓库现状：`git config --show-origin core.autocrlf` → **系统级 `E:/Program Files/Git/etc/gitconfig` 设为 `true`**，仓库无 `.gitattributes`。实测 `HEAD:client.js` 是 **UTF-16LE BOM（字节 `255,254`）+ CRLF**（1,276,262 字节），工作区与索引是 **UTF-8 无 BOM + LF**（630,731 字节）——`i/lf w/lf`，所以 `git diff` 在索引→工作区这一层**已经**只剩真实改动（`3 +++`，无删除行）。评审看到的 ~500 行噪声来自「构建脚本写 LF 无 BOM」与「仓库 HEAD 那份 CRLF+BOM」之间的差异，在**他人重新构建**时才会出现。
- `client-src-drift` 用例读的是工作区文件，因此 LF 无 BOM 的 `client.js` 是它唯一认的形态。
- 我试过把 `client.js` 改成 CRLF：drift 用例仍 7/7 绿（该用例按行归一化比较），`node scripts/build-client.mjs` 也保持幂等；但 `git -c core.autocrlf=false diff` 会变成 **14975 行替换的整文件重写**，用默认配置看反而是 `3 +++`。也就是说两种形态在「diff 干净」上依赖本机 `core.autocrlf`，**只改 `client.js` 的行尾解决不了根因**。
- 根因在**仓库级行尾约定**（系统级 `autocrlf=true` + HEAD 那份 BOM/CRLF + 构建脚本写 LF）。修它要么加 `.gitattributes`（`*.js text eol=lf`）、要么改构建脚本的 BOM 约定，两者都会一次性改写 `client.js` 与其它文件的入库形态，波及全仓——按「不改构建与依赖、不做无关重构」的边界，**本次不动**，只在此记录，建议单独立项（同评审 S4 结论）。

## 七、涉及文件清单

### 修改

| 文件 | 说明 |
| --- | --- |
| `client-src/lib/panel-css.js` | ① 折叠 rail 的样式上方加两句中文注释（只说「为什么」）；② `@container dsl (max-width: 720px)` 块内**新增** `.dsl-sidebar-collapsed .dsl-rail { display: none; }`。共 `+3/−0` 行——`min-height: 0` 那一行**保持原样未动**（B2 已恢复） |
| `client.js` | `node scripts/build-client.mjs` 重新内联生成，内容与 `panel-css.js` 逐行一致，`+3/−0` |
| `test/client.test.mjs` | 新增 1 条用例（`+14/−0`），断言读**源码** `PANEL_CSS`，锁「折叠 rail 必须 `display:none`」与「折叠态必须清掉卡片 `min-height`」 |

### 复用（确认未新增重复实现）

- 复用既有断点 `@container dsl (max-width: 720px)`，未新增断点、类名、CSS 变量；
- 复用既有折叠类 `dsl-sidebar-collapsed`（由 `SerialLogModel.railCollapsed` 驱动），未改模型/接口/数据模型；
- 复用既有空状态 `dsl-terminal-empty` 与按钮 `dsl-terminal-empty-action`；
- 用例复用的 `PANEL_CSS` 导出是 `panel-css.js` 既有导出，`client-src-isolation.test.mjs` 已证明它可脱离 bundle 单独 import。

### 自测产物

`deliverables/evidence/`：5 张并排对比图（`empty-677` / `sessionHidden-677` / `sessionHidden-320` / `sessionShown-320` / `emptyShown-677`）、`shots-before/`（改前 16 张）、`shots-after/`（改后 28 张）、`measure-before.json`、`measure-after-v2.json`。

## 八、未覆盖项 / 遗留问题

1. **320px 工具栏横向越界（既有，本次不修）**：`.dsl-pane-actions` 内两个 `.dsl-icon-btn` 及其 `svg/rect/path` 共 8 个元素越出右边界（`left=312..361`，视口 320），改前改后坐标完全一致。成因是工具栏按钮不收缩（`@container dsl-pane (max-width: 320px)` 只隐藏了速率指标），本次任务边界明确要求不修，**已上报 owner 决定是否单独立项**。
2. **未在真实 DSH 宿主里截图**：宿主是 Electron 主窗口，不便本机自动化。自测用「最小宿主替身」（46px 顶栏 + 剩余高度挂载槽 + DSH 设计令牌深色取值），在无头 Edge 里用**真实 React 19 + react-dom** 渲染同一个 `client.js` 的面板；改前渲染结果与缺陷截图一致（顶栏下方整块空白、空状态贴底），结论可信，但真实宿主的令牌值与顶栏高度不同，像素位置会略有位移。
3. **缺陷截图右下角被裁切的圆形悬浮控件，其 DOM 不在本插件 `client-src` 中**，判断属 DSH 宿主自身浮层。插件侧在 677/560/720/721/1024/1440 下已证明无元素越界；320px 的越界只涉及工具栏按钮，与圆形控件无关。若该控件在真实宿主中仍被裁切，需宿主侧单独排查。
4. **全量测试 33 个失败项与本改动无关**：worktree 无 `node_modules`（缺 `serialport`、`ssh2`、`@xterm/*`），另有 `docs/DETAIL.md`、`docs/ARCHITECTURE.md` 缺失导致 manifest/architecture 用例失败；改动前后失败数完全一致（33 → 33）。**未逐条核对每个失败项的具体原因**。
5. **S2（锁断点值 720）未采纳**：锁字面断点值属锁实现；677 这个宽度落在哪个断点，应由「缺陷本身」被覆盖的方式保证（用例断言的是「窄布局里折叠 rail 必须 `display:none`」，与 677 的具体断点无关）。若评审坚持，一行 `assert.match(panelCssSource, /@container dsl \(max-width: 720px\)/)` 即可补。
6. **S4（行尾/BOM 噪声）未采纳**，理由见第六节：根因在仓库级行尾约定与构建脚本的 BOM 处理，改它属于构建/仓库约定变更，超出本次边界。
7. **M-D 的结论需评审留意**：当前实现下，删掉 `min-height: 0` 不会让 320px 卡片塌掉（`display:none` 已让 rail 离开布局，卡片拿到 925px）。这条断言锁的是 B2 要求保留的既有约束，不是「可复现的缺陷」；保留与否请评审定夺。
8. 一次性自测脚本（`render-dom.mjs` / `shoot.mjs` / `compare.mjs`）未纳入仓库；如需长期回归，建议把「多宽度 × 两态」截图纳入 CI（需引入 playwright 依赖，超本次边界）。
