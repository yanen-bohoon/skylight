# 评审报告 · dsh-pane 320px 视口下 `pane-actions` 图标按钮越界修复

- 评审对象（Orca worktree）：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/fix-pane-actions-320`
- 基线：`main` @ `f12631f`（上一轮窄宽度侧边栏修复，本次未改动它）
- 交付内容：`client-src/lib/panel-css.js`(+9/−0)、`client-src/ui/terminal-view.js`(+17/−14)、`client.js`(+26/−14，构建产物)、`test/client.test.mjs`(+41/−0)
- 评审人：苟德拜（只评审，未改产品代码；临时变异全部按字节还原，见第七节）
- 自测记录（开发方）：`deliverables/U-fix-pane-actions-320-自测记录.md`
- 评审日期：2026-12-10

---

## 一、结论

**通过**：阻断 0 条，建议 4 条（S1 两条、S2 两条），观察 4 条。

判据（全部我自己实跑，命令与输出见第三节）：

1. **根因独立复现**：改前 `320px`、侧边栏显示/隐藏两态都是 `outsideRightCount = 8`（2 个 `.dsl-icon-btn` + 各自 3 个后代）、工具栏自身 `clippedIcons = 3`，三个按钮坐标 `287.328..311.328` / `312.328..336.328` / `337.328..361.328`——与开发方自测逐像素一致（`clear` 右边界越出视口 41.328px）。
2. **修法最小且有效**：19 个宽度 × 2 态（zh、单栏）实测，`≤379px` 全部 `outside=0 / clipped=0`，`≥380px` 与改前**逐像素一致**；`677px` 隐藏态卡片仍 `107..1032`（日志区 `184..993`），上一轮修复未回退；构建幂等；客户端用例 **52/52**；全量 **688/684/4**，4 条失败与改前**同一组**且与本次改动无关（证据见 3.3）。
3. **未发现回归，但发现两个"覆盖缺口"**：断点只在 `@container dsl-terminal (max-width:560px)` 这套窄度量集下成立——**英文语言包**（视口 380–419）与 **split-v + 侧边栏隐藏**（视口约 780–940）仍会裁按钮。这两处**改前就是坏的、本次既没修好也没弄坏**（改前/改后几何逐像素一致），且不在本次任务卡验收口径（zh、320px、两态、单栏）内，因此计为建议 S1、不阻断；但自测记录里"最少要 352px"的表述需要收紧（见 S1-1、S2-2）。

---

## 二、问题清单

### 2.0 阻断项（0 条）

| 现象 | 为什么不阻断 |
| --- | --- |
| 英文语言包在视口 380–419 仍裁按钮（S1-1） | 改前同样裁、坐标逐像素一致（我用 `f12631f:client.js` 重建 fixture 量过）；本次验收口径是 zh + 320px + 两态；本次改动把该窗口从"300–440 整段"缩到"380–419"，是净改善 |
| split-v 隐藏侧边栏在视口约 780–940 仍裁按钮（S1-1） | 同上：改前 `clippedIcons` 3/2/1 与改后完全相同，属既有缺陷，非本次引入 |
| 用例换任意阈值都绿（S1-2） | 现状仍能拦住"整体回退"（删源码 / 删源码并重建 / 改组结构都必红，见变异 M-A/M-B/M-C），只是拦不住"阈值调小"；属防护强度不足，不是缺陷回归 |

### S1-1（建议·高）断点 359 只对"窄度量集"成立，宽卡窄栏（拆分布局）与英文语言包仍被裁

- 位置：`client-src/lib/panel-css.js:1629-1631`（阈值）、`:1625-1628`（注释里的"最少 352px"）、窄度量集来源 `:1604-1614`（`@container dsl-terminal (max-width:560px)`）
- 证据（我的量测，改前 fixture = `git show f12631f:client.js`）：

**A. 英文语言包（`locale=en`，单栏，改后）**

| 视口 | 容器宽 | 换行 | 需要单行宽 | 被裁按钮 | 越界元素 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| 320 | 300 | wrap（3 行，高 76.39） | 395.969 | 0 | 0 | 320 档在 en 下也被修好 |
| 380 | 360 | nowrap | 399.969 | 2 | 6 | `clear` 右边界 405.969，越出窗口 25.97px |
| 390 | 370 | nowrap | 399.969 | 2 | 5 | 同上 |
| 400 | 380 | nowrap | 399.969 | 1 | 3 | |
| 410 | 390 | nowrap | 399.969 | 1 | 0 | 已在窗口内但仍被这一排自己裁 |
| 420 | 400 | nowrap | 400 | 0 | 0 | 恰装下（0 余量） |

改前 en/380 也是 `outside=5`、`clipped=2`，三个按钮坐标 `331.969..355.969 / 356.969..380.969 / 381.969..405.969` 与改后**完全相同**（改后多出的 1 个越界元素是新增的 `span.dsl-pane-action-group`，见 O-2）。原因：英文 `Auto-scroll` / `Filter` / `rows` 比中文宽，自然最小宽从 351.33 涨到约 392px，而断点仍按 359 判。

**B. split-v + 侧边栏隐藏（zh，改后）**

| 视口 | 面板宽 | 行内容宽 | 换行 | 需要单行宽 | 被裁按钮 | 越界元素 |
| --- | --- | --- | --- | --- | --- | --- |
| 720 | 341 | 327 | wrap | — | 0 | 0 |
| 800 | 370 | 356 | nowrap | 437.906 | 3 | 8（改前 7，多的是 wrapper） |
| 840 | 390 | 376 | nowrap | 437.906 | 2 | 5（改前 4） |
| 900 | 420 | 406 | nowrap | 437.906 | 1 | 0 |
| 1024 | 482 | 468 | nowrap | — | 0 | 0 |

改前 800/840/900 是 `clipped=3/2/1`、`outside=7/4/0`，与改后按钮坐标逐像素一致。原因：卡片宽 >560px，`@container dsl-terminal (max-width:560px)` 不再生效 → RX 指标重新出现、`gap` 3px、图标 25px、行 padding 6px，单行需要 437.9px；而面板容器 360–437 之间既不换行（>359）也装不下。

- 建议改法（二选一）：
  1. **收口口径**：把注释与自测记录改成"前提：`@container dsl-terminal (max-width:560px)` 生效（单栏、zh）"，并把 en / 拆分布局两个窗口写进"未覆盖项"，交后续任务卡；或
  2. **补一条嵌套容器查询**兜住"宽卡里的窄栏"（CSS 允许嵌套 `@container`，两个条件分别对 `dsl-terminal` / `dsl-pane` 求值）：
     ```css
     @container dsl-terminal (min-width: 561px) {
       @container dsl-pane (max-width: 439px) {
         .dsl-pane-actions { flex-wrap: wrap; height: auto; }
       }
     }
     ```
     这样单栏（卡片 ≤560）不受影响，不会为了拆分布局把 380–460 也强行换成两行。

### S1-2（建议·高）防回归用例只保证"存在一个 ≤360 的换行块"，不保证阈值够用

- 位置：`test/client.test.mjs:847-881`，关键在 `:848-856`
  ```js
  const blocks = [...panelCssSource.matchAll(/@container dsl-pane \(max-width: (\d+)px\) \{/g)];
  const wrapping = blocks.filter((match) => { if (Number(match[1]) > 360) return false; ... });
  assert.ok(wrapping.length > 0, ...)
  ```
- 证据（我实跑的变异，见 3.5）：

| 变异 | 用例结果 |
| --- | --- |
| 删整段 359 块、**不重建**（M-A） | ✖ 红（目标断言失败） |
| 删整段 359 块、**并重建**（M-B） | ✖ 红 |
| 只把组名改掉（M-C） | ✖ 红 |
| **只把 359 改成 300**、重建（M-D） | ✔ **绿** |
| **只把 359 改成 320**、重建（M-E） | ✔ **绿** |

M-D/M-E 才是问题：阈值 300/320 时 `321–359`（改前实测 340 `clip=2`、352 `clip=2`、358 `clip=1`）全部回到被裁状态，而用例照绿。它守着"有没有换行"，不守"换行门槛对不对"。

- 建议改法：解析出断点值后断言区间，而不是只断言存在：
  ```js
  const widths = blocks.map(match => Number(match[1])).filter(w => w <= 360);
  // 352 = 实测最小内容宽 351.33 向上取整；360 = 第一个单行装得下的容器宽。
  assert.ok(widths.some(w => w >= 352),
    'the wrap threshold must cover the measured 351.33px minimum content width, '
    + 'or 321..359px viewports go back to clipped buttons (340px: clipped=2)');
  ```
  这样既不锁死 359（352/359/360 都过），又能拦住"阈值被调小"。

### S2-1（建议·中）断点在容器 360 的余量是 0

- 位置：`client-src/lib/panel-css.js:1629`
- 证据：容器 359（视口 379）单行需要 `359.328`，差 0.33px → 换行（正确）；容器 360（视口 380）`需要=360、可用=360`，**刚好装下、零余量**，此时 `clipped=0`，但任何字体回退 / 非整数缩放 / 更长的本地化串都会把这一档重新推回"裁 1 个按钮"。
- 建议：可接受现状；若想稳，阈值取 `360`（多 1 个宽度换行）或 `362`（留 2px）。**不建议**抬到 380+，那会把单栏 380–460 无谓变成两行。

### S2-2（建议·中）注释里的"352px"缺前提、"子项都不收缩"不准确、"41px"不精确

- 位置：`client-src/lib/panel-css.js:1625-1628`；自测记录第 11、17 行
- 证据：
  - 352 的来源我复算了：改前 320 下这一排 `scrollWidth=355`、`clientWidth=300`（内容溢出 55px）；强制单行的实测需要 `355.328`（≤320 档）与 `359.328`（321–359 档，差 4px 来自 `@container dsl-pane (max-width:320px)` 把过滤按钮 padding 从 6 收到 4）。含两侧 4px 内边距 → 最小内容宽 **351.33**，写 352 是向上取整，**这个数成立**，359 = 352+4+4 也成立。
  - 但"**这一排的控件都不收缩**"不准确：两个 `.dsl-autoscroll-toggle` 会收缩、文案会换行——改前 320 截图里"自动滚动"就是被压成竖排两行（我复现的 `before-shot-session-shown-320.png`）；真正"不收缩"的是两个指标、过滤按钮、三个 `flex: none` 的图标按钮，搜索框最窄 110px。自然宽合计约 392px，收缩后才是 351.33px。
  - "越出卡片外 41px"应写成 `41.328px`（`clear` `337.328..361.328` vs 视口 320），且那是**视口**越界而非卡片越界。
- 建议：改成"指标/过滤/三个图标按钮不收缩、搜索框最窄 110px、两个开关会被压到文字换行；含两侧 4px 内边距最小 351.3px（记作 352），容器 ≤359 时单行差 0.33px 装不下"，并补前提"（卡片 ≤560px 的窄度量集下）"。

### S2-3（建议·中）`_selftest/` 12.0MB 未跟踪脚手架：提交前删除，不要加 `.gitignore`

- 证据：`git status` → `?? _selftest/`；体积 `fixture 1.3MB / out 5.0MB（170 文件）/ tmp 5.7MB（457 文件，浏览器缓存）`，合计 **12.0MB**；`.gitignore` 未被改动。
- 建议：**删除**（`Remove-Item -Recurse -Force _selftest`）。理由：①一次性量测脚手架，不是项目资产；②复现脚本已复制到 `deliverables/evidence/fix-pane-actions-320/harness/`（我核对过 5 个文件一致：`measure.mjs/app.js/build-fixture.mjs/index.html/mutate.mjs`）；③加 `.gitignore` 只是让 12MB 永久留在本机、并让后来人误以为它是项目的一部分；④现有 `.gitignore` 条目都是"依赖/日志/凭据/local docs"，没有一次性工具的类比。若要长期复用这套 harness，应放 `deliverables/` 或独立 tools 目录，而不是仓库根的隐藏目录。

### 观察（不构成问题，但值得记一笔）

- **O-1 用例两半都不冗余，但分工要认清**：源码半段负责"删掉修复必红"（M-A/M-B/M-C 都红在这一半）；渲染树半段是**唯一端到端**断言——`boot()` 经 `loadEntry` → `vm.runInNewContext(clientSource)` 加载的确实是 `client.js` 产物（`test/client-harness.mjs:9,113,411`），所以它证明"产物真的这么渲染"。它与既有 `test/client-src-drift.test.mjs`（源码/产物逐字一致）职责重叠；要精简可以只留源码半段，但保留更稳，**不建议删**。
- **O-2 新增 wrapper 会让"越界元素计数"多 1**：在仍被裁的场景（en-380、split-hidden-800/840）改后 `outsideRightCount` 比改前多 1，多出来的正是 `span.dsl-pane-action-group` 的盒子（左右边界等于三按钮并集）。**不是视觉变化**，后续量测别误判成回归。
- **O-3 `gap: inherit` 正确**：实测组宽 74px（窄度量集 `3×24 + 2×1`）/ 81px（宽度量集 `3×25 + 2×3`），与改前三按钮间距逐像素一致；换行后行内间距也沿用父级 gap。写法偏隐式，但正是"不新增 CSS 变量、不复制两套 gap 值"的最小做法。
- **O-4 契约冻结成立**：DOM 只多一层 `span`；`data-dsl-action` / `data-dsl-pane-actions` / 事件 / i18n key / model 与 RPC 都没动；已 grep 确认没有 `.dsl-pane-actions > .dsl-icon-btn` 这类直接子代选择器或 `children[0]` 依赖会被新 wrapper 打破。

---

## 三、复核记录（实跑命令 + 输出摘要）

所有量测都在**真实 Edge（headless）+ CDP** 里跑：宿主替身复用开发方 `_selftest/fixture`（真实 React 19 + 真实 `client.js` 工厂 + 22 个 DSH 令牌），我另加 `scene=split`、`locale=en` 两个参数；改前 fixture 用 `git show f12631f:client.js` 重建，改后用工作区 `client.js`；量测前用 `Emulation.setEmulatedMedia` 打开面板自带的 `prefers-reduced-motion`，等工具栏矩形连拍稳定后才取数。

> 沙箱限制：本会话文件沙箱下 Edge 一启动就 `STATUS_BREAKPOINT` 崩溃（`exit 2147483651`），浏览器量测只能在放宽权限的一次性命令里执行；量测脚本、fixture、JSON、截图都在临时目录 `%TEMP%\rev-pane320`，没有写进仓库。

### 3.1 基线与改动面

```text
git status --short
 M client-src/lib/panel-css.js
 M client-src/ui/terminal-view.js
 M client.js
 M test/client.test.mjs
?? _selftest/
git diff --numstat
9       0       client-src/lib/panel-css.js
17      14      client-src/ui/terminal-view.js
26      14      client.js
41      0       test/client.test.mjs
```

（自测记录写 terminal-view `+31/−17`，实际是 `+17/−14` = 31 行变动；diffstat 的 31 是增+删合计，不影响结论。）

### 3.2 根因核算（读代码，对应任务卡第 1 项）

| 待核 | 结论 | 依据 |
| --- | --- | --- |
| `.dsl-pane-actions` 基础样式 | 单行、固定高、overflow 裁 | `panel-css.js:846-861`：`display:flex; gap:3px; height:34px; min-height:34px; overflow:hidden; flex:none` |
| 子项是否不收缩 | **部分是**（原注释不准确） | `.dsl-icon-btn`：`flex:none`（基类）+ `width:25px`（`:863`）/ `24px`（`:1609`）；`.dsl-pane-search` `min-width:110px`（`:910`）；两个 `.dsl-autoscroll-toggle` 可收缩、文案换行（改前 320 截图"自动/滚动"竖排） |
| 容器定义与作用元素 | 存在且正确 | `.dsl-pane { container-type: inline-size; container-name: dsl-pane }`（`:838-839`）；工具栏确实在 `.dsl-pane` 内（`panel.js:317-326` 卡片 > `.dsl-split-area` > `.dsl-pane`；`terminal-view.js:567`）；另有 `.dsl-terminal-card { container-name: dsl-terminal }`（`:576-577`）提供窄度量集 |
| 自算"最少 352px" | **成立**（实测 351.33 → 向上取整 352） | 改前 320：`scrollWidth=355 / clientWidth=300`；强制单行探针：容器 359 需 `359.328`（含两侧 4px），容器 360 需 `360`；321–359 档比 ≤320 档多 4px（过滤按钮 padding 6 vs 4） |
| 359 这个数字 | **对，且是最小可取值** | 容器 359 → 需 359.328，差 0.33px 装不下 → 必须换行；容器 360 → 恰好 0 余量装下 → 不换行。若写 358，容器 359 会漏 0.33px（该档改前实测 `clipped=1`） |

**重叠区间是否打架**：`@container dsl-pane (max-width:359px)`（`1629`）与既有 `@container dsl-pane (max-width:320px)`（`1615`）属性**完全不重叠**（前者只改 `flex-wrap` / `height`，后者只改 `display` / `padding` / `min-width` / composer），因此不互相覆盖、也不依赖书写顺序；两者叠加产生的唯一差异是 ≤320 档过滤按钮 padding 收到 4px（最小内容宽 347.3 而不是 351.3），属预期，且不改变"≤359 必须换行"的结论。

### 3.3 构建一致 + 测试

```text
node scripts/build-client.mjs        → "client.js generated regions already up to date"
（跑前/跑后四个文件 sha256 全部相同 → 幂等，无新增改动）

node --test --test-isolation=none test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs
  → tests 52 / pass 52 / fail 0

npm test
  → tests 688 / pass 684 / fail 4
  ✖ client.js embeds an exact copy of host/esp-log.js
  ✖ locale metadata is complete ... points at the detail document
  ✖ docs/DETAIL.md exists ...
  ✖ architecture: the documented L0 list matches the real core
```

4 条既有失败的独立性证明（不只信自测记录）：`client.js` 里 esp-log 记录 sha = `95393e27…f3e5c`，而 `host/esp-log.js` 实际 sha = `59a5fbec…6003`；我在 `f12631f:client.js` 里读到**同一个** `95393e27…` → 改前就失败。另外三条指向仓库缺失的 `docs/DETAIL.md` / `docs/ARCHITECTURE.md` 与 locale `meta.detail`，与本次四个文件无关。

### 3.4 回归矩阵（zh、单栏；19 宽度 × 侧边栏两态）

`outside` = 越出视口的元素数（任务卡口径）；`clip` = 被这一排自己 `overflow:hidden` 裁掉一截的图标按钮数（更严格，能看见"仍在窗口内但被裁"的隐蔽情况）；`h` = 工具栏高。

| 视口 | 改前 outside/clip/h | 改后 outside/clip/h | 备注 |
| --- | --- | --- | --- |
| 300 | 12 / 3 / 34 | 0 / 0 / 76.39 | 3 行；日志区仍 292.81px，未塌 |
| 320 | 8 / 3 / 34 | 0 / 0 / 53 | 修复目标档 |
| 340 | 4 / 2 / 34 | 0 / 0 / 53 | |
| 346 | 4 / 2 / 34 | 0 / 0 / 53 | |
| 352 | 4 / 2 / 34 | 0 / 0 / 53 | |
| 355 / 356 / 357 | 3 / 1 / 34 | 0 / 0 / 53 | |
| 358 / 359 / 360 | 2 / 1 / 34 | 0 / 0 / 53 | |
| 361 / 362 | 1 / 1 / 34 | 0 / 0 / 53 | |
| 367 / 368 / 372 / 378 | **0 / 1** / 34 | 0 / 0 / 53 | 改前"没出窗口但被自己裁"的隐蔽区间 |
| 379 | 0 / 0 / 34 | 0 / 0 / 53 | 容器 359：差 0.33px，改后换行 |
| 380 | 0 / 0 / 34 | 0 / 0 / 34 | 容器 360，单行，坐标逐像素一致 |
| 388 / 560 / 677 / 720 / 721 / 1024 / 1440 | 0 / 0 / 34 | 0 / 0 / 34 | 按钮坐标与改前**逐像素一致**（677：`580..605 / 608..633 / 636..661`；721 显示：`627..651 / 652..676 / 677..701`；1024：`921..946 / 949..974 / 977..1002`；1440：`1337..1362 / 1365..1390 / 1393..1418`） |

所有 38 个组合：`horizontalOverflow=false`、`pageErrors+consoleErrors=0`、`overlappingControls=0`。

**上一轮修复保护点（任务卡特别确认）**：`677px` + 侧边栏隐藏，改前/改后同为 `card = 107..1032`、`pane = 150..1030`、`log = 184..993`、工具栏 `34px`、按钮 `580..605/608..633/636..661`——**未回退**。

换行代价（如实记录）：320 显示态日志区 `335.2 → 316.2`（−19px），隐藏态 `780 → 761`；300 显示态日志区仍有 292.81px。

双击缩放/临界抖动：宽度单调增大时工具栏只会从两行回到单行（379→380 一个台阶 53→34），不存在来回抖动；没有发现"卡在断点上反复重排"的现象（量测前把过渡压掉后连拍稳定）。

### 3.5 防回归用例的变异验证（5 组，每组都还原并校验 sha256）

| 编号 | 变异 | 执行 | 结果 | 还原 |
| --- | --- | --- | --- | --- |
| M-A | `panel-css.js` 删整段 359 块，**不重建** | `node --test --test-isolation=none test/client.test.mjs` | ✖ 红（`a very narrow pane lets its action row wrap…`） | sha256 一致 |
| M-B | 同上，**并 `node scripts/build-client.mjs`** | 同上 | ✖ 红 | sha256 一致 |
| M-C | `terminal-view.js` 组名改成 `dsl-pane-action-row` | 同上 | ✖ 红 | sha256 一致 |
| M-D | 359 → **300** 并重建 | 同上 | ✔ **绿**（漏 301–359） | sha256 一致 |
| M-E | 359 → **320** 并重建 | 同上 | ✔ **绿**（漏 321–359） | sha256 一致 |

结论：用例能抓住"修复被整体删掉 / 组结构被改"，抓不住"阈值被调小"（S1-2）；它确实读源码而非产物（M-A 不重建也红），也没有锁死 359 这个具体数字（任何 ≤360 都算通过）。

### 3.6 量测口径的自我校验

- 改前 fixture 由 `git show f12631f:client.js` 重建（`git cat-file -s` = 630731，与 baseline blob 一致），与工作区 `client.js`（646743）不同 → 前后差异只来自本次 4 个文件。
- 320 档改前量测与开发方 `measure-after-v2.json` 的 8 条越界记录**同形同坐标**（`287.328 / 312.328 / 337.328..361.328`）；改后与自测记录 `78.047..102.047 / 103.047..127.047 / 128.047..152.047` 逐像素一致 → 两套量测口径可互相对照。

---

## 四、未覆盖项与剩余风险

1. **未在真实 DSH Electron 宿主里截图**：宿主是替身（46px 顶栏 + 剩余高度槽 + 22 个令牌），横向几何与项目既有 `measure-after-v2.json` 逐像素对齐，纵向可能有 1px（顶栏边框）差异。
2. **SSH 终端面板（`isTerminal`）未单独量**：该分支不渲染搜索框/过滤/两个开关，控件只有两个指标 + 图标组（约 22.6+22.6+74+8 ≈ 130px），远小于 292px 可视宽，`flex-wrap` 不会触发；但**没有真实 xterm 面板截图验证**（脚手架只搭了串口日志面板）。
3. **英文语言包只抽测 320–440**：已证明 380–419 仍裁（S1-1），其余宽度未逐档扫；其它语言包未测。
4. **拆分布局只抽测 720/800/840/900/1024**：`split-v` 隐藏态在容器 360–437 仍裁（S1-1），`split-h` 未测。
5. **300px 以下未量**：逻辑上会继续换行成 3 行以上、不越界；但 300px 已是 3 行（76.39px），更低宽度的可用性（日志区被压）未经产品确认。
6. **零余量边界**（S2-1）：容器 360 的"刚好装下"依赖当前字体度量；125%/150% 缩放、字体回退、Linux 宿主未验证，可能出现"该换行却没换、裁 0.3–1px"的亚像素现象。
7. **RTL / 高对比度主题未测**：`gap: inherit` 与 `flex-wrap` 都与书写方向无关，风险低但未实证。
8. **`overlappingControls` 口径**：换行后按 `top` 取整分组比较，本例行高不同不会误判，但这是脚本口径而非产品断言。

---

## 五、四条铁律逐条

| 铁律 | 结论 | 依据 |
| --- | --- | --- |
| 简洁为荣 | ✅ | 净新增 9 行 CSS + 1 层 wrapper + 1 条用例；没有新增 CSS 变量/断点体系/依赖/新文件；`client.js` 只由构建产生 |
| 注释只在关键处且说明为什么 | ⚠️ 基本合格（S2-2） | 三处新注释都是"为什么"，不是复述代码；两处瑕疵：`352px` 缺前提、"控件都不收缩"不准确、"41px"应为 41.328 且是视口越界 |
| 契约冻结 | ✅ | DOM 只多 `span.dsl-pane-action-group`；`data-dsl-action` / `data-dsl-pane-actions` / 事件 / i18n key / 模型与 RPC 全未变；无直接子代选择器依赖（已 grep）；`@container dsl-pane (max-width:320px)` 既有规则一个字没动 |
| 交付必须落盘 | ✅ | 源码 + 产物 + 用例 + 自测记录 + 38×2 张 png + 两份 json + harness 副本都在 `deliverables/`；一次性脚手架空目录不进仓库是正确的，但需要删除（S2-3） |

---

## 六、给开发的改动清单（按优先级）

1. （S1-1）注释与自测记录加前提"单栏、zh、卡片 ≤560px 度量集"；或补嵌套 `@container` 兜住宽卡窄栏。
2. （S1-2）用例把"存在 ≤360 的换行块"改成"断点 ≥352 且 ≤360"，并注释 352/360 来源。
3. （S2-2）按实测值修注释（351.33 / 41.328 / 开关会收缩）。
4. （S2-1）自行决定是否把阈值从 359 抬到 360/362 换 1–3px 余量。
5. （S2-3）提交前 `Remove-Item -Recurse -Force _selftest`，不要改 `.gitignore`。

---

## 七、还原声明

- 我对 4 个交付文件做过 5 组临时变异（3.5）；每组都用**字节级备份副本**还原，并当场校验 sha256（上表"还原"列均为 `sha256 一致`）。
- 本会话文件沙箱禁止写入 `.git/worktrees/...`（`git checkout` 报 `index.lock: Permission denied`），因此改用"备份副本 + sha256 校验"还原，效果与 `git checkout` 等价；没有留下任何半改状态。
- 复核结束时四个文件与交付时**逐字节一致**（sha256 前 16 位与 `git diff` 头里的对象号对得上）：

| 文件 | sha256（前 16） | `git hash-object`（前 16） | `git diff` 头 |
| --- | --- | --- | --- |
| `client-src/lib/panel-css.js` | `635D4606FE2654F6` | `aac10bbe2c8b75fc` | `..aac10bb` |
| `client-src/ui/terminal-view.js` | `214DB8177BC5A64B` | `8e2ed9f69b65acaf` | `..8e2ed9f` |
| `client.js` | `DDF4BA8DEC312F77` | `92badc32fbb7427f` | `..92badc3` |
| `test/client.test.mjs` | `6429D7BD70AA4FF7` | `9fbb173e7c383fcc` | `..9fbb173` |

- `git status` 复核结束时：4 个 `M` + `?? _selftest/`（与交付时相同；`_selftest/` 的处置见 S2-3）。
- 我自己的临时产物全部在 `%TEMP%\rev-pane320`（fixture / json / png / 变异脚本），没有写入仓库或 `deliverables/`；`deliverables/` 下只新增本报告。
