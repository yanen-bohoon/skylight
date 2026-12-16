# 自测记录 · 英文语言包与分栏模式下工具栏仍裁图标按钮

- 工程（Orca worktree）：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/fix-pane-actions-i18n-split`
- 基线：`main` @ `c2da613`（上一轮 `359px` 换行与 677px 隐藏态修复**未回退**）
- 缺陷来源：`deliverables/U-fix-pane-actions-320-评审报告.md` → S1-1（英文 380–419；split-v + 隐藏侧边栏约 780–940）
- 版本：**v3（第二轮复核「通过」后又按 4 条提醒补了小改：R1 写进已知限制、R2/R3 两条用例改成行为断言、R4 发布说明点名无 RO 宿主；产品代码零改动，`client.js` sha256 与 v2 逐字节相同）**
  - v2 = 按第一轮退回意见返工（1 阻断 + 7 建议）
- 开发：寇豆码；自测日期：2026-12-10
- 证据：`deliverables/evidence/fix-pane-actions-i18n-split/`（改前/改后各 136 张 png、4 份 measure json、`harness/` 副本；`review/` 是评审核核产物，原样保留）

## 零、根因（一句话）

这一排的换行门槛被写死成「容器宽 ≤ 359px」，而它**单行实际要多宽是随语言包和度量集变的**：同一套窄度量集里中文 360px 就装得下（实测需 359.33px）、英文要 400px（`scrollWidth=400`）；分栏把卡片撑过 560px 换回宽度量集后中文要 438px、英文要 479px —— 一个固定阈值不可能同时判对，于是英文 380–419 与分栏的宽卡窄栏这两段继续被 `overflow:hidden` 裁掉右侧图标按钮。

四个量集的实测「单行所需宽」（改前成品，`before-*-measure.json` 的 `paneRows[0].scrollWidth`）：

| 量集 | 触发条件 | 中文 | 英文 | 说明 |
| --- | --- | --- | --- | --- |
| 窄度量集 | 单栏、卡片 ≤560px | **360**（精确 359.33） | **400**（精确 399.97） | 中文 360 恰好装下（余量 0），英文 400 才装下 |
| 宽度量集 | 卡片 >560px 里的窄 pane（split-v） | **438** | **479** | RX 指标、3px 间距、25px 图标重新出现 |

## 零之二、收口口径：为什么选「换度量依据」而不是「补齐度量集」

- 视口 380px（pane 360px）：中文这一排 `scrollWidth=360`（装得下）；英文 `scrollWidth=400`（裁 2 个按钮）。**同一条 360px 容器，两种结果，只差文案宽度。**
- 而验收口径同时要求：英文 380 必须换行；中文容器 360 必须仍单行（上一轮的 359/360 临界）。任何 `@container (max-width: X)` 对同一条容器只给一个答案；把 X 抬到 400 会让中文 360–400 白白变两行。
- 结论：判据换成「**这一排单行实际所需宽**」——单行时量行自身的 `scrollWidth` 与 `clientWidth`，装不下才挂 `data-dsl-pane-actions-wrap="true"`。评审复核后确认这个方向成立（报告 §(4)「判据语义」「判据边界」），本卡不再换判据。

## 零之三、评审退回项 → 本次处理（返工对照）

| 编号 | 评审意见 | 处理 |
| --- | --- | --- |
| **阻断 B1** | `ResizeObserver` 从不 disconnect，卸载后仍回调并强持有已卸载动作栏（4 轮开关会话 created 1→5、disconnected 恒 0） | **已修**：`watchPaneActionRow` 返回 React 19 ref cleanup，cleanup 里 `disconnect()` + `WeakMap.delete()`；重复挂载复用同一个 cleanup。复跑评审探针：4 轮 created 5 / disconnected 4 / live 1（每轮 close 后 live 归 0）。新增卸载用例，变异 MA/MB 必红。见 §五 |
| **必修（测试有效性）** | 用例锁源码字面量：等价改名 M6 红、死代码 M5a 绿；「每次渲染后重量 / 无 RO 分支 / 卸载 cleanup」三类真回归（M7/M8/M9）全绿 | **已改**：删掉两条文本断言，换成 6 条行为用例（量测判据、CSS 属性契约、`syncPaneActionRows` 逐栏、卸载 disconnect、无 RO 分支、面板每渲染后重量）。复现 M5a/M7/M8/M9 等价变异**全部变红**，等价改名（M6）保持**绿**。见 §五 |
| **S1** | 无 `ResizeObserver` 时降级不完整，本卡英文窗口仍复现 | **选「明确写进已知限制」**（二选一里的第二条），理由见 §八第 1 条；行为已用用例钉死，交付说明如实写「无 RO 宿主在拖动侧栏/窗口变窄时不满足验收 1、2」 |
| **S2** | CSS 的 359 规则是 ≤359 的**实际判据**，不是「首帧/无脚本兜底」；首帧实测没问题 | **已改注释**（CSS 与两处 JS 注释都按实测定性），并重跑 `critical`/`firstframe` 探针复核：≤359 是 CSS 生效且 `mark=false`，en 380 首帧即换行 |
| **S4** | `measurePaneActionRow` 导出无消费者 | **已用起来**：`measurePaneActionRow` / `watchPaneActionRow` / `syncPaneActionRows` 三个导出都被新用例直接驱动（不再是死代码） |
| **S6** | 「恒为 3 的越界」是量测口径问题：只该算 `right > 视口右`，并跳过不可见子树 | **已修量测脚本**并重出全部 json/png：136 个组合 `outsideRightCount` **全 0**；15 个 en 隐藏态 key 各 3 个不可见元素改为单独留档（`invisibleRightCount=3`），不再计入越界 |
| **S7** | 「逐像素一致」表述不严谨（136 张里 116 张字节相同、20 张不同，其中 2 张是 13px 抗锯齿） | **已改为逐张 sha256 实测表述**：117 张字节相同、19 张不同 = 18 张预期换行 + 1 张几何全同的 13 像素抗锯齿（区域 x434..439 / y131..137）。见 §三末 |

## 零之四、评审点名要回答的三个数

1. **4 轮「关会话 → 重拉」后 created / disconnected**：`created 5`、`disconnected 4`、`live 1`（初始 created 1；每轮 close 后 disconnected +1 且 live 归 0，remount 后 created +1 且 live 1）。修复前同口径是 `created 5 / disconnected 0 / live 5`。
2. **无 RO 宿主下缺陷是否还复现**：**复现**。把 `window.ResizeObserver` 删掉、以 pane 400（装得下、不挂标记）挂载，再把 pane 拖到 360（不触发渲染）等 800ms：仍 `nowrap / mark=false / clipped=2`，`clear` 右边界 **405.969**（正是评审 S1-1 报的英文被裁坐标）；强制渲染一次（切 Auto-scroll）后变 `wrap / h=53 / clipped=0`。已作为**已知限制**写进 §八第 1 条，不假装支持。
3. **量测脚本改口径后「越界」剩几个**：**0 个**（136 个组合全部 `outsideRightCount=0`）。另有 15 个 en 隐藏态 key 各 3 个元素（1 个 `<svg>` + 2 个 `<path>`，`left=-7.469`、整条祖先链 `visibility:hidden`、rail 宽 2px、`elementFromPoint` 命不中）被排除，单独记在 `invisibleRightCount=3` 里，改前/改后逐字段相同。

## 零之五、第二轮复核的 4 条提醒 → 处理（R1–R4）

第二轮复核结论是**通过（0 阻断）**，本节只处理它留的 4 条「不阻断提醒」，**产品行为与判据逻辑零改动**（`client.js` sha256 `9C96E396…` 与 v2 逐字节相同，只有用例与 README 变了）。

| 编号 | 提醒 | 处理 |
| --- | --- | --- |
| **R1** | 「依赖 React 19 ref cleanup」没写进已知限制 | **已写**：§八第 11 条给出触发条件（宿主框架回退到 React < 19）、表现（卸载不再回调 ref 返回值 → `ResizeObserver` 不再 disconnect、已卸载动作栏被持续持有、观察器数量随开关会话线性增长，且**不报错**）、怎么发现（跑 `test/client.test.mjs` 那条卸载用例；或在浏览器里数 `ResizeObserver` 的 `disconnect` 次数，应每次卸载 +1），并给了兜底方向（可遍历集合 + effect cleanup）。README「兼容性与已知限制」也加了一句 |
| **R2** | 用例 3 用精确选择器字符串匹配假 root | **已改**：假 root 的 `querySelectorAll` 不再看选择器（给什么都返回那两行），改为按行为断言 —— 只查一遍面板根、**两条栏各量一次**（次数由假节点的 `measures` 计数器给出：量测每读一次 `scrollWidth` 记 1）、装得下的那条不被顺手换行。不再锁任何选择器字面量 |
| **R3** | 用例 6 断言「恰有一个无依赖 effect」锁实现形状 | **已改**：不再断言数量，改成断言行为 —— 面板里**存在**不传依赖数组的 effect（传 `[]` 只在首挂跑，切语言包就补不上），并且**跑它一次两条栏各量一次、再跑一次各量两次**（证明是「每渲染重量」而不是「只量首帧」）。评审点名的 ML 变异（给 effect 加 `[]`）仍然红 |
| **R4** | 无 RO 宿主这条限制要进发布说明 | **已加**：`README.md`「兼容性与已知限制」新增一句「**没有尺寸观察器能力的宿主需重新渲染一次才恢复**」，并写明触发场景（宿主拖侧栏 / 窗口变窄）与恢复方式（切语言包、切分栏、收起 rail） |

变异复跑（`harness/mutations.mjs`，含本轮新增的 ML；全部逐字节还原 + sha256 校验）：**MC / MD / ME / MF / ML 五条全部红**，等价改名 MG 仍绿，其余 MA / MB / MH / MI 也仍然红 —— 没有任何一条从红变绿。详见 §五。

## 一、修法（3 处源码 + 构建）

| # | 文件 | 改动 | 为什么 |
| --- | --- | --- | --- |
| 1 | `client-src/lib/panel-css.js` | 新增 `.dsl-pane-actions[data-dsl-pane-actions-wrap="true"] { flex-wrap: wrap; height: auto; }`；359 容器规则的注释按实测定性，规则本身一个字未动 | 标记由量测设置；≤359 由这条容器查询直接判定（不是兜底） |
| 2 | `client-src/ui/terminal-view.js` | 新增 `measurePaneActionRow()` / `watchPaneActionRow()` / `syncPaneActionRows()`（三者都导出）；动作栏挂 `ref: watchPaneActionRow`，**ref 返回 cleanup**（`disconnect()` + `WeakMap.delete()`），重复挂载复用同一 cleanup | 量「单行实际所需宽」；用 ResizeObserver 跟 pane 宽度变化；卸载即断，不再泄漏 |
| 3 | `client-src/ui/panel.js` | 面板根 `ref` + 每次渲染后 `syncPaneActionRows()`（无依赖数组） | 切语言包/切分栏/收起 rail 会改文案或 pane 宽但不一定改 pane 宽度，只有这条路径能补量 |
| 4 | `client.js` | `node scripts/build-client.mjs` 重建（`lib/panel-css`、`ui/terminal-view`、`ui/panel` 三个 region） | 构建产物，不手改 |

两处防抖动设计（都有中文注释说明为什么）：① **量之前先摘掉标记**（带着标记量到的是换行后的宽，永远「装得下」，会和换行状态来回抖）；② **ResizeObserver 只在 pane 宽度变化时重算**（换行只改高度、不改宽度，否则刚换的行会被自己当成一次尺寸变化）。

**没有采纳 S5 的「按宽度缓存跳过」优化**：切语言包时文案变了但 pane 宽度没变，按宽度缓存会漏掉英文那一段；`scrollWidth` 读取实测 0.006ms/次、每次渲染一次，不改。

## 二、验收标准逐条自测

量测口径与上一轮一致（无头 Edge + CDP、真实 React 19 + 真实 `client.js`、宿主替身、`Emulation.setEmulatedMedia` 压掉过渡、等工具栏矩形连拍稳定）；本轮只按评审 S6 修正了「越界」口径（只算右越界 + 跳过不可见子树），其余字段同名同义。`harness/` 只多了 `locale` / `layout` 两个量集参数与逐 pane 聚合。

| # | 验收标准 | 结果 |
| --- | --- | --- |
| 1 | 英文语言包 380–419：图标按钮 `right <= 视口宽`，越界 0、被裁 0、无横向滚动条 | ✅ 380/390/400/410/419 越界 6/5/3/0/0 → **0**；被裁 2/2/1/1/1 → **0**；420 仍单行且与改前逐像素一致 |
| 2 | split-v + 隐藏侧边栏约 780–940：同上 | ✅ 中文 820/860/900 被裁 3/2/1 → **0**、940 仍单行；英文 820/860/900/940 被裁 3/3/3/2 → **0**；越界 0 |
| 3 | 回归不许回退 | ✅ 320 显隐越界/被裁 0、按钮 `78.047..152.047` 不变；677 隐藏卡片 `107..1032`、日志 `184..993`；视口 379（pane 359）换行 `rowH=53`、380（pane 360）单行 `rowH=34`；560/677/720/721/1024/1440 × 两态 × zh/en：136 组合 `outsideRightCount` 全 0、`clippedIcons` 全 0、`horizontalOverflow` 全 false、`overlappingControls` 全 0、`pageErrors+consoleErrors` 全 0 |
| 4 | 采用新度量依据必须给改前/改后两批对比 | ✅ 同一量集 136 个组合逐 key 对比，见 §三；改前 18 个 `clippedIcons>0` 的 key 改后全 0 |
| 5 | 防回归用例 ≥2 条 + 变异验证（删规则/改断点/改度量依据） | ✅ 6 条行为用例（不读源码字面量、不数 effect 个数）；10 组变异全部实测（MA–MI + ML），其中 9 组必红、等价改名（MG）保持绿，见 §五 |
| 6 | 构建幂等 | ✅ 两次 `node scripts/build-client.mjs` 都输出 `already up to date`，`client.js` sha256 不变（v3 只改用例与 README，产品代码零改动）；`git status` 是 6 个 `M`（5 个代码/测试文件 + README 的一句发布说明），`_selftest/` 交付前删除 |
| 7 | 全量回归：失败项与基线 c2da613 数量与名称一致 | ✅ 基线 **688 / 684 / 4**，本次 **694 / 690 / 4**（多出的 6 条就是新用例且全绿），失败 4 条名称完全一致（`architecture: the documented L0 list…`、`client.js embeds an exact copy of host/esp-log.js`、`locale metadata …detail document`、`docs/DETAIL.md exists …`） |

## 三、改前 / 改后量测对比（同一量集）

单位 px。`越界` = `outsideRightCount`（口径修正后：只算 `right > 视口右` 且跳过不可见子树）；`被裁` = 逐 pane 求和的 `clippedIcons`；`rowH` = 工具栏高（34 单行、>34 即换行）。改前 = `c2da613` 产物，改后 = 本次产物。

### A. 英文语言包、单栏（验收 1）

| 视口 | pane | 改前 越界/被裁/rowH | 改后 越界/被裁/rowH | 改后三个按钮坐标 |
| --- | --- | --- | --- | --- |
| 380 | 360 | **6 / 2 / 34** | **0 / 0 / 53** | 86.578..110.578 / 111.578..135.578 / 136.578..160.578 |
| 390 | 370 | **5 / 2 / 34** | **0 / 0 / 53** | 同上 |
| 400 | 380 | **3 / 1 / 34** | **0 / 0 / 53** | 同上 |
| 410 | 390 | 0 / **1** / 34 | **0 / 0 / 53** | 同上 |
| 419 | 399 | 0 / **1** / 34 | **0 / 0 / 52** | 14..38 / 39..63 / 64..88（整组落到第二行行首） |
| 420（边界） | 400 | 0 / 0 / 34 | 0 / 0 / 34 | 332..356 / 357..381 / 382..406（**逐像素一致**） |

中文对照（证明没为英文把中文改坏）：380/390/400/410/419 改前改后都是 `0 / 0 / 34`，按钮坐标逐像素一致（如 380：`292..316 / 317..341 / 342..366`）。

### B. split-v + 隐藏侧边栏（验收 2）

| 视口 | pane | 中文 改前 越界/被裁/rowH | 中文 改后 | 英文 改前 越界/被裁/rowH | 英文 改后 |
| --- | --- | --- | --- | --- | --- |
| 780 | 360 | 0 / 0 / 53.391 | 0 / 0 / 53.391 | 0 / 0 / 53.391 | 0 / 0 / 53.391 |
| 820 | 380 | 0 / **3** / 34 | 0 / 0 / 55 | 0 / **3** / 34 | 0 / 0 / 53.391 |
| 860 | 400 | 0 / **2** / 34 | 0 / 0 / 55 | 0 / **3** / 34 | 0 / 0 / 55 |
| 900 | 420 | 0 / **1** / 34 | 0 / 0 / 55 | 0 / **3** / 34 | 0 / 0 / 55 |
| 940 | 440 | 0 / 0 / 34 | 0 / 0 / 34 | 0 / **2** / 34 | 0 / 0 / 55 |
| 1024 | 482 | 0 / 0 / 34 | 0 / 0 / 34 | 0 / 0 / 34 | 0 / 0 / 34 |

> 上一版这里英文恒为「3 越界」，是口径假阳性（见 §零之四 第 3 条）：那 3 个元素在折叠态 rail 的会话卡片里、整条祖先链 `visibility:hidden`、rail 宽仅 2px，`elementFromPoint` 命不中，与动作栏无关。口径修正后这些不再计入越界，改为 `invisibleRightCount=3` 留档。

### C. 回归量集（验收 3）

| 场景 | 结果 |
| --- | --- |
| 320 · 显示 / 隐藏 | 越界 0、被裁 0、`horizontalOverflow=false`；按钮 `78.047..102.047 / 103.047..127.047 / 128.047..152.047`，四舍五入到 3 位小数后与上一轮逐值相同 |
| 300 / 340 · 两态 | 几何字段与改前逐值相同（300 三行 76.391；340 两行 53） |
| **359 / 360 临界** | 视口 379（pane 359）→ **换行 rowH=53**；视口 380（pane 360）→ **单行 rowH=34**，改前改后相同 |
| 677 · 隐藏 | 卡片 `top..bottom = 107..1032`、pane `150..1030`、日志区 `184..993`、工具栏 34、按钮 `580..605 / 608..633 / 636..661`，与上一轮一致 |
| zh · 18 个宽度 × 2 态 | 几何字段与改前逐值相同 |
| 560 / 677 / 720 / 721 / 1024 / 1440 · 两态 · zh/en | 几何一致、越界 0（en 721 显由 2/1 修到 0/0，属同根因副产品） |
| split-h（700–1024，zh/en 两态） | 几何一致、越界 0、被裁 0 |

**截图逐字节对比（S7 修正后的表述）**：136 对 png 逐张 sha256 —— **117 张与改前字节完全相同**；**19 张不同** = 18 张是本次预期的换行变化（与「坐标变化的 18 个 key」完全一致）+ **1 张 `single-en-session-shown-1024` 几何字段全同、只有 13 个像素不同**（区域 x434..439 / y131..137，卡片圆角抗锯齿；像素级比对用 System.Drawing 逐点核对）。另做了对照：同一配置连跑两次截图逐字节相同（`aa1`/`aa2` 两次量测的 1024/721 两张 sha256 一致），所以这 1 张不是「跑两次不一样」，而是产物变化带来的像素级抖动，几何不受影响。

## 四、359/360 临界与上一轮保护点（逐条对照任务卡）

| 项 | 要求 | 实测 |
| --- | --- | --- |
| 容器 359 仍换行 | 是 | 视口 379 / pane 359：`rowH=53`、`flexWrap=wrap`、被裁 0 |
| 容器 360 仍单行 | 是 | 视口 380 / pane 360：`rowH=34`、`flexWrap=nowrap`、被裁 0 |
| 320 两态越界 0 | 是 | 0 / 0 |
| 677 隐藏卡片 107..1032 | 是 | `107..1032`（高 925），日志区 `184..993` |

**S2 复核（≤359 到底谁说了算）**：评审探针 `critical` 复跑 —— zh 379 / en 379 都是 `flexWrap=wrap` 但 `mark=false`（JS 量到的是 CSS 换行后的布局，`scrollWidth == clientWidth == 359`），zh 380 单行、en 380 `mark=true` 换行。即 **≤359 由 CSS 容器查询判定，JS 只负责 ≥360**；注释已按此改写（不再是「首帧/无脚本兜底」）。`firstframe` 探针：en 380 共 50 帧，`clipped>0` 的帧 0、`mark=false` 的帧 0（第一帧 t=68ms 就是 `mark=true / h=53`），所以「首帧被裁」没有复现。

## 五、防回归用例与变异验证（验收 5）

用例位置：`test/client.test.mjs`（`+155/−0`），**6 条行为用例**，全部不读源码字面量；上一轮的 359 阈值用例与「三个按钮成组」断言保留：

| # | 用例 | 钉住的契约 |
| --- | --- | --- |
| 1 | `measurePaneActionRow marks a row exactly when its single-line width exceeds the available width` | 假节点 400/399 挂标记、400/400 不挂、**量前必摘旧标记**（防抖） |
| 2 | `the panel CSS wraps the row on the attribute the measurement actually sets` | 先跑量测拿到属性名，再去 `PANEL_CSS` 找 `[<属性>="true"]` 规则，断言有 `flex-wrap: wrap` + `height: auto`（跨文件契约，改名不误伤） |
| 3 | `syncPaneActionRows measures every action row under the panel root` | 假 root 不关心实现查什么选择器（给什么都返回那两行）：断言只查一遍面板根、**两条栏各量一次**（`measures` 数 `scrollWidth` 读取次数）、装得下的那条不被顺手换行（R2 后不再锁选择器字符串） |
| 4 | `unmounting an action row disconnects its ResizeObserver and forgets the node` | ref 返回 cleanup；卸载 `disconnect` 且不再持有节点；**离断后重新挂载必须建新观察器**（B1 的口子） |
| 5 | `without ResizeObserver the row still measures on attach, and only a render can recover a width change` | 无 RO：不假装挂观察器、首挂仍量一次、拖窄后只有渲染路径能补（把已知限制写成断言） |
| 6 | `the panel re-measures every action row after each render` | 面板根 ref 可用 + 存在不传依赖数组的 effect；**跑一次两条栏各量一次、再跑一次各量两次**（R3 后不断言「只有一个 effect」，改断言「每次渲染都重量」） |

用例 6 的做法：临时给 `fakeReact` 加 `useRef` / `useEffect` 记录器（bundle 加载时 `useEffectSafe` 才会取到它），渲染面板后取出「无依赖数组」的 effect 并连续执行两次，用假节点的 `measures` 数每次量了几条栏 —— 断言的是「每次渲染后重量」这个行为，不是某行源码、也不数 effect 个数。

变异验证（`_selftest/mutations.mjs`，逐条改源码 → `node --test … test/client.test.mjs` → **逐字节还原 + sha256 校验**；需要产物的两条先 `build-client.mjs`）：

| 编号 | 变异 | 结果 |
| --- | --- | --- |
| MA | ref 不返回 cleanup（`return undefined`） | **✖ 红**：用例 4（46 过 / 1 失败）→ B1 回归必红 |
| MB | cleanup 只 `disconnect`、不删 WeakMap 条目 | **✖ 红**：用例 4（重新挂载没建新观察器） |
| MC | 量之前不摘旧标记（等价评审 M5a 的死代码 `if (false) removeAttribute`） | **✖ 红**：用例 1（上一版这里是绿） |
| MD | 观察器永不启用（等价评审 M9 `if (true) return`） | **✖ 红**：用例 4（上一版这里是绿） |
| ME | 面板每次渲染后不重量（等价评审 M8） | **✖ 红**：用例 6（上一版这里是绿，需重建产物） |
| MF | 删掉面板根 ref（等价评审 M7） | **✖ 红**：用例 6（需重建产物） |
| ML | 给「每次渲染后重量」的 effect 加 `[]` 依赖（评审点名的真实 bug：切语言包不再重量） | **✖ 红**：用例 6（需重建产物；R3 改造后仍然红） |
| MG | 等价重命名 `ACTION_ROW_WRAP` → `WRAP_ATTR`（评审 M6，**必须保持绿**） | **✔ 绿**（47/47）：不再锁源码字面量 |
| MH | 判据退回常量（`scrollWidth > 439`，等价评审 M3） | **✖ 红**：用例 1/2/3/5 共 4 条 |
| MI | CSS 标记规则去掉 `flex-wrap`（等价评审 M1） | **✖ 红**：用例 2 |
| M0 | 去掉整个修复（不重建，直接量基线产物） | 英文 380 越界 6 / 被裁 2、split-v 中文 820 被裁 3 → 量测侧同样必红（见 §三「改前」列） |

**评审探针复跑**（`harness/probe.mjs`，与评审同一份）：

| 探针 | 结果 |
| --- | --- |
| `leak2`（4 轮关会话→重拉） | created 1→**5**、observed 1→5、disconnected **0→4**、live 恒 **0 或 1**；每轮 close 后 `live=0`，remount 后 `live=1` |
| `leak`（卸载后再触发尺寸变化） | afterClose：`rows=0 / disconnected=1 / liveObservers=0`；`orphanProbe.heldByObserver=**false**`；把孤儿节点放回 body 并改宽 300→200 后 `callbacks` **1→1（没有再回调）** |
| `drag`（有 RO，pane 400→360 不渲染） | 500ms 内 `mark=true / wrap / h=53 / clipped=0`；拖回 400 → `nowrap / h=34` |
| `degrade2`（无 RO，pane 400→360 不渲染） | 800ms 仍 `nowrap / mark=false / clipped=2`（右边界 355.969/380.969/405.969）；强制渲染后 `wrap / h=53 / clipped=0` → 已知限制 |
| `firstframe` | en 380：50 帧、被裁 0 帧、未换行 0 帧；zh 379：被裁 0 帧（`wrap` + `mark=false`） |
| `critical` | zh/en 379：`wrap / mark=false`；zh 380：`nowrap`；en 380：`wrap / mark=true`；静置 1.2s 翻转 **0** 次 |

## 六、涉及文件清单

### 修改

| 文件 | 行数 | 说明 |
| --- | --- | --- |
| `client-src/lib/panel-css.js` | `+15/−6` | 标记规则（3 行 CSS + 5 行说明）；359 规则注释按评审 S2 改写定性，规则本身未动 |
| `client-src/ui/terminal-view.js` | `+48/−0` | 量测 / 观察 / 同步三个函数（都导出），ref 返回 cleanup，两处防抖动注释 |
| `client-src/ui/panel.js` | `+9/−1` | 面板根 `ref` + 每次渲染后同步（注释写明为什么不是按宽度缓存） |
| `client.js` | `+71/−6` | `node scripts/build-client.mjs` 重建（三个 region），幂等 |
| `test/client.test.mjs` | `+181/−0` | 6 条行为用例 + 假节点/假 ResizeObserver 辅助；上一轮的 359 用例与成组断言保留。v3 把用例 3/6 改成行为断言（不再锁选择器字符串、不再数 effect 个数） |
| `README.md` | `+2/−0` | 发布说明：「兼容性与已知限制」新增无 RO 宿主需重新渲染、卸载清理依赖宿主 React ≥19 两条（R1/R4） |

### 复用（未新增重复实现、未新增依赖）

- 复用既有 `span.dsl-pane-action-group` 分组与 `@container dsl-pane` 命名容器，**未新增断点体系、未新增 CSS 变量、未新增运行时依赖**；
- 复用既有 `data-dsl-*` 属性风格与 `ref` 回调风格（`attachCli`、`containerRef` 同款）；
- 复用评审提供的探针 `probe.mjs`（原样）做 B1/降级/拖拽/首帧/临界复核，没有另造量测工具。

### 未改动（明确保护）

`@container dsl (max-width: 720px)` 收起 rail 的两条规则、`@container dsl-terminal (max-width: 560px)`、`@container dsl-pane (max-width: 320px)`、`.dsl-pane-actions` 基础样式一个字未动；宿主 / RPC / WS / 面板外壳未动。

### 自测产物

`deliverables/evidence/fix-pane-actions-i18n-split/`：
- `before-<layout>-<locale>-session-<state>-<width>.png` / `after-…`：136 × 2 张（口径修正后重出）；
- `before-single-measure.json` / `before-split-measure.json` / `after-single-measure.json` / `after-split-measure.json`（新增 `invisibleRightCount` / `invisibleRight` 留档字段）；
- `harness/`：`measure.mjs`（口径已按 S6 修正）、`app.js`（`locale` / `layout` 两个量集参数）、`build-fixture.mjs`、`index.html`、`mutate.mjs`、`report.mjs`、`compare.mjs`、`probe.mjs`（评审探针）、`mutations.mjs`（本轮变异驱动）；
- `review/`：评审核核产物，原样保留（未改动）。

## 七、复现命令

```powershell
cd C:/Users/Administrator/orca/workspaces/dsh-io-workbench/fix-pane-actions-i18n-split

# 1) 构建（幂等）+ 测试
node scripts/build-client.mjs
node --test --test-isolation=none test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs   # 58/58
npm test                                                                                                                # 694 / 690 / 4（与基线同一组）

# 2) 量测 / 探针 / 变异（脚手架不进仓库，从交付证据拷回工作区再跑，跑完删）
Copy-Item deliverables/evidence/fix-pane-actions-i18n-split/harness/* _selftest/ -Force
node _selftest/build-fixture.mjs
node _selftest/measure.mjs --out out --tag after-single --scenes session `
  --widths 300,320,340,359,360,379,380,390,400,410,419,420,560,677,720,721,1024,1440 --locales zh,en --layouts single
node _selftest/measure.mjs --out out --tag after-split --scenes session `
  --widths 700,720,780,820,860,900,940,1024 --locales zh,en --layouts split-v,split-h
node _selftest/probe.mjs --only leak,leak2,degrade2,drag,firstframe,critical --out _selftest/probe-after.json
node _selftest/mutations.mjs
node _selftest/compare.mjs _selftest/out/before-single-measure.json _selftest/out/after-single-measure.json
```

> 量测必须用 Edge headless（`--headless=new`）+ CDP；本机在文件沙箱里 Edge 一启动就崩（评审也踩到同一条），需放宽权限跑。`_selftest/` 交付前已删除。

## 八、未覆盖项 / 已知限制

1. **无 `ResizeObserver` 的宿主在「不触发渲染的宽度变化」上不满足验收 1、2（已知限制，不是支持）**：在这类宿主里拖动侧栏 / 窗口变窄不会触发重量，英文 380–419 与 split-v 窄栏会一直保持被裁状态，直到下一次 React 渲染（切语言包、切分栏、收起 rail…）才补上。实测：pane 400→360 不渲染，800ms 后仍 `clipped=2`、`clear` 右边界 405.969；强制渲染后恢复。
   **为什么选「写进已知限制」而不是加降级路径**：唯一能覆盖「pane 变宽变窄但 React 不渲染」的信号就是 `ResizeObserver`；`window.resize` 只覆盖窗口缩放，覆盖不了宿主拖侧栏（评审 `degrade2` 这条正是拖 pane、不是拖窗口），挂了它看起来像支持、实测仍红，属于评审明令禁止的「假装支持」。现网 Electron/Chromium 都带 RO，无 RO 属假设环境；行为已用用例 5 钉死，不会悄悄变动。若将来真要兜，正确做法是在 `syncPaneActionRows` 之外加一条「窗口 resize + 宿主侧栏变化」的显式通知，需要宿主配合，不在本卡范围。**已对下游点名（R4）**：`README.md`「兼容性与已知限制」里写明了「没有尺寸观察器能力的宿主需重新渲染一次才恢复」，不是只写在自测记录里。
2. **英文隐藏态里那 15 个 key 的 3 个元素**：口径修正后不再算越界，但仍留档在 `invisibleRightCount`。它们是折叠态 rail 会话卡片里的 14px 图标（`left=-7.469`、整条祖先链 `visibility:hidden`、rail 宽 2px、`elementFromPoint` 命不中），改前/改后逐字段相同，与本卡无关。要清零只能改 rail 卡片布局（超出「只修这两个场景」的边界）。
3. **不在真实 DSH Electron 宿主里截图**：宿主仍是上一轮的替身（46px 顶栏 + 挂载槽 + 22 个令牌），横向几何与项目既有 `measure-after-v2.json` 逐像素对齐，纵向可能有 1px（顶栏边框）差异。
4. **SSH 终端面板（`isTerminal`，不渲染搜索框/开关/过滤）未单独量**：该分支控件最少，远小于可视宽。
5. **只测了 zh / en 两个语言包**；split-h 只抽测 700–1024 共 8 个宽度 × zh/en × 两态。
6. **<0.5px 的裁切判不出**（`scrollWidth` / `clientWidth` 取整）；当前 0.33px 量集（359.33）由 CSS 兜住，未来若出现 0.4px 级临界需要别的办法。
7. **高频日志流下「每渲染量一次」的端到端开销未压测**：评审实测单次量测 0.006ms、静置 1s 读 `scrollWidth` 0 次；端到端未模拟高频刷新。本卡**没有**采纳按宽度缓存（会漏掉语言包切换）。
8. **125% / 150% 缩放、字体回退、Linux 宿主未测**：判据是实测宽度，理论上自适应，但没有实证。
9. **B1 的回收时机未用堆快照证明**：结论建立在「卸载即 disconnect、WeakMap 条目删除、观察器数量不随挂载线性增长、卸载后不再回调」四条实测上（probe `leak` / `leak2`）。
10. **仓库没有 lint 脚本**，`npm test` 是唯一的静态检查入口；`_selftest/` 已删除，`git status` 是 6 个 `M`（5 个代码/测试文件 + README 发布说明）。
11. **卸载清理依赖宿主 React ≥19 的 ref cleanup（R1，静默回归风险）**：
    - **触发条件**：宿主框架回退到 React 18 或更老。本修复靠「ref 回调返回 cleanup 函数、卸载时框架调它」来 `disconnect()`，React 19 才支持这种写法。
    - **表现**：卸载时 cleanup 不会被调用 → `ResizeObserver` 不再断开、`WeakMap` 条目也不会删；已卸载的动作栏节点被观察器持续持有，观察器数量随「关会话→重拉」线性增长，**整个过程不报错、界面也看不出异常**（即静默回归）。
    - **怎么发现**：① 跑 `test/client.test.mjs` 里的 `unmounting an action row disconnects its ResizeObserver and forgets the node`（它直接断言 ref 返回值是函数、调用后 `disconnect` 计数为 1、离断后重新挂载会建新观察器）；② 或在真实宿主里把 `ResizeObserver` 包一层计数，数 `disconnect` 次数 —— 每次卸载应 +1，若不增长就是这条回归。
    - **兜底方向**：把 `actionRowWatch` 从 `WeakMap` 换成可遍历的 `Set`，在面板 `useEffect` 的 cleanup 与每次 `syncPaneActionRows` 里对「已不在当前 DOM 里的节点」补 `disconnect()` + 删除（评审 B1 给的另一条修法）。本卡没有实现它，因为现网宿主是 React 19；若宿主降版，需要连同这条用例一起改。README「兼容性与已知限制」已对下游写明。

## 九、最终交付状态（可逐项复核）

```text
$ git status --short
 M README.md                    ← v3 新增：发布说明两条（R1/R4）
 M client-src/lib/panel-css.js
 M client-src/ui/panel.js
 M client-src/ui/terminal-view.js
 M client.js
 M test/client.test.mjs        ← 6 个 M，没有 ??（_selftest/ 已删）

$ git diff --numstat
2       0      README.md
15      6      client-src/lib/panel-css.js
9       1      client-src/ui/panel.js
48      0      client-src/ui/terminal-view.js
71      6      client.js
181     0      test/client.test.mjs

$ node scripts/build-client.mjs
client.js generated regions already up to date

$ node --test --test-isolation=none test/client.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs
tests 58 / pass 58 / fail 0

$ node --test --test-isolation=none test/client.test.mjs
tests 47 / pass 47 / fail 0

$ npm test
tests 694 / pass 690 / fail 4     ← 与基线 c2da613（688 / 684 / 4）同一组 4 条
```

| 文件 | sha256（v3 交付） |
| --- | --- |
| `client-src/lib/panel-css.js` | `8050368DDB80F876709C5BD7AE2B45565DA13A0A0878DE985505A6CB0B72CA39` |
| `client-src/ui/panel.js` | `E7A9E9016C8D055731DF83A29DEE8ED21148F33E2B91B88AA673B88BCE98128E` |
| `client-src/ui/terminal-view.js` | `6BE02E4321FF62DD3C497C211EDA2E110D90109258CDCFB7133CFE33E287C05B` |
| `client.js` | `9C96E3960CD3F4685D25AE436B5A1C5F9346A11B2077A9581A767814E8BE6409`（与 v2 逐字节相同） |
| `test/client.test.mjs` | `F4687937C56F69320904C04BDCF90026CDA6C91F664EAD47BF6C69C7D174D182` |
| `README.md` | `14AE3A9A398A7F355EE2CD3CF1F1C196D8B3779A1BEB859C772475FF0599D9E6` |
