# 评审报告 · 英文语言包与分栏窄栏裁按钮修复（判据从固定阈值改为实测所需宽）

- 评审对象：worktree `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/fix-pane-actions-i18n-split`，基线 `main` @ `c2da613`
- 改动文件（未提交）：`client-src/lib/panel-css.js`、`client-src/ui/terminal-view.js`、`client-src/ui/panel.js`、`client.js`（构建）、`test/client.test.mjs`
- 被评审材料：`deliverables/U-fix-pane-actions-i18n-split-自测记录.md`、`deliverables/evidence/fix-pane-actions-i18n-split/`（改前/改后各 136 张 png、4 份 measure json、harness 副本）
- 评审人：苟德拜；评审环境：Windows、Node v24.15.0、npm 11.12.1、Edge 158.0.4370.61 headless（CDP）
- 复核证据（本次新增）：`deliverables/evidence/fix-pane-actions-i18n-split/review/`（`probe.mjs` + 4 份探针输出 + `mutations.txt`）

## 一、结论

**退回。** 判据本身成立：我在真机 headless Edge 上独立复跑了 32 个单栏组合 + 16 个 split-v 组合，按 `clientWidth` 与开发证据对齐后，**行高、被裁数、三个图标按钮坐标逐值相同**，`clippedIcons` 全 0；`scrollWidth > clientWidth` 与"被自身 `overflow:hidden` 裁掉"等价，不是代理指标；抖动未复现；构建幂等；全量 690/686/4 与基线 688/684/4 同 4 条失败。
但这次改动**新引入一个可复现、无用例兜底的资源泄漏**：`ResizeObserver` 从不 `disconnect`，每次动作栏挂载都多一个永不离断的观察器，且它仍强持有已卸载的动作栏节点（实测 4 轮开关会话累积 5 个观察器、离断数恒 0）。**阻断 1 条、建议 7 条**。修掉阻断项并补一条卸载路径用例即可通过。

## 二、问题清单

### 阻断（必须修）

#### B1　`ResizeObserver` 从不 disconnect：卸载后观察器与被卸载节点一起泄漏

- 位置：`client-src/ui/terminal-view.js:292-305`（`watchPaneActionRow`）、`:606-607`（动作栏 `ref: watchPaneActionRow`）、`client-src/ui/panel.js:499-503`
- 代码事实：`ref` 回调在卸载时收到 `null`，函数第一行 `if (node === null || node === undefined) return;`（`terminal-view.js:293`）直接返回；`state.observer` 只写进 `actionRowWatch`（WeakMap，`terminal-view.js:304`），全文件没有任何 `disconnect()` / `unobserve()`（grep 无命中）。WeakMap 只是不额外持 key，观察器自身的 observe 列表仍然强引用目标节点。
- 实测（探针 `leak` / `leak2`，真实 React 19 + 真实 `client.js`，把 `ResizeObserver` 包一层计数）：
  - 挂载 1 个 pane：`created=1 / observed=1 / disconnected=0`；
  - `closeSession('s1')` 后动作栏已从 DOM 移除（`rows=0`）：`disconnected=0`、`liveObservers=1`、`callbacks` 仍在增长；
  - 把卸载掉的 `<div class="dsl-pane-actions">` 放回 body 并改宽：`callbacks 2→5`，且这个孤儿节点被重新写了 `data-dsl-pane-actions-wrap="true"`；`observer.targets.includes(orphan) === true`（观察器仍强持有它）；
  - 「关闭会话 → 重新拉会话列表」4 轮：`created 1→5`、`observed 1→5`、`disconnected` 恒为 0、`live=5`。
- 影响：切标签/关会话每次挂载都线性累积观察器；被卸载的 pane 子树（动作栏 + 整块日志列表，行数上限可达设置里的 maxLines）在离断前无法回收。**"到底会不会被 GC"我没有用堆快照证明**（如实说明），但"每挂载一次多一个永不离断的观察器、且它仍持有已卸载节点、并继续对这个节点执行量测"是确定测到的。
- 修法（最小）：让 `ref` 返回清理函数（React 19 支持 ref cleanup）：
  ```js
  function watchPaneActionRow(node) { …
    return () => { state.observer.disconnect(); actionRowWatch.delete(node); };
  }
  ```
  并补一条"卸载后 `disconnect` 被调用 / 观察器数量不随开关会话增长"的用例（现在这条路径没有任何用例，见 S3 的 M9）。若宿主不是 React 19（ref cleanup 不被调用），退而求其次：把 `actionRowWatch` 换成可遍历的 `Set`，在面板 `useEffect` 的 cleanup 与每次 `syncPaneActionRows` 里对"已不在当前 DOM 里的节点"补 `disconnect` + 删除。二者必须选一个。

### 建议

#### S1　无 `ResizeObserver` 时降级不完整，本卡要修的英文窗口会重现

- 位置：`client-src/ui/terminal-view.js:295`（`typeof ResizeObserver !== 'function'` 时直接不观察）、`client-src/ui/panel.js:499-503`（只在渲染后补量）
- 实测（探针 `degrade2`，页面里 `delete window.ResizeObserver`）：以 420（pane 400，单行装得下）挂载 → 把 pane 拖窄到 360（不触发 React 渲染，等价宿主拖侧栏 / 窗口变窄）→ 800ms 后仍 `nowrap / mark=false / clipped=2`，按钮右边界 **355.969 / 380.969 / 405.969** —— 正是评审 S1-1 报的英文被裁坐标；强制一次渲染（切 Auto-scroll）后才变成 `wrap / h=53 / clipped=0`。
- 附带：`client-src/lib/panel-css.js:1638-1640` 的 359 兜底盖不住这一段（它要求容器 ≤359，这里 pane 是 360）。
- 触发条件只在"宿主没有 ResizeObserver"成立（现代 Chromium/Electron 都有），故判建议；但交付说明必须写清"**无 RO 宿主在拖动侧栏/窗口 resize 期间不满足验收 1、2**"。便宜补强：无 RO 时挂一个（节流的）`window.resize` 监听调 `syncPaneActionRows`，或按量集把 CSS 兜底补到 ≤399。
- 自测记录第八节第 7 条已如实记录此遗留，不是隐瞒。

#### S2　CSS 359 规则在本仓不是"首帧兜底"，而是 ≤359 的实际判据；注释与实现不符

- 位置：`client-src/lib/panel-css.js:1633-1640`（注释称"留作脚本首帧/无脚本兜底"）、`:1629-1632`（标记规则）
- 实测（探针 `critical` / `firstframe`）：
  - 容器 359（zh 与 en 都测）：`flexWrap=wrap` 但 `mark=false` —— JS 量到的是"已被 CSS 换行后"的布局（`scrollWidth == clientWidth == 359`），它在 ≤359 永远不会挂标记；真正让 ≤359 换行的是 CSS 容器查询。
  - **首帧不是问题**：en 380 从第 1 个出现动作栏的帧（t=115ms）起就是 `mark=true / h=53 / clipped=0`，43 个采样帧里 0 帧被裁、0 帧未换行；因为 `ref` 在提交阶段同步执行，量测发生在首次绘制之前。所以"首帧被裁、下一帧才换行"的担心未复现，CSS 359 兜底在本仓也不是首帧所需。
  - **脚本禁用路径**：面板整体由 React 在运行时创建（`panel.js` 的 `h('section', { className: 'dsl-panel' })`），脚本禁用时 `.dsl-panel` 根本不存在，CSS 规则没有作用对象——"脚本禁用时退化为上一轮行为"也不成立，实际是"什么都不显示"。
- 风险：两套判据并存，且 CSS 在 ≤359 事实上取得控制权；将来若窄度量集需要"≤359 也单行"，JS 无法把它摘回来。建议改注释（"≤359 由 CSS 定，JS 只负责 360 以上"），或删掉重复的 CSS 规则让 JS 单点负责（此时必须重做 359/360 回归）。

#### S3　两条新用例锁实现文本，且漏掉三条真实契约分支

- 位置：`test/client.test.mjs:894-912`（用例①）、`:914-929`（用例②）
- 变异结果（每条都 `node scripts/build-client.mjs` 重建后只跑 `node --test --test-isolation=none test/client.test.mjs`；每条跑完逐字节还原并校验 `git hash-object`）：

| 编号 | 变异 | 结果 |
| --- | --- | --- |
| M0 | 无变异基线 | 43/43 绿 |
| M1 | 标记规则体去掉 `flex-wrap: wrap` | 42/1 红（新用例①） |
| M2 | 兜底阈值 359→320 | 42/1 红（上一轮 320 用例） |
| M3 | `scrollWidth > clientWidth` → `> 439` | 42/1 红（新用例①） |
| M4 | `ref: watchPaneActionRow` → `ref: undefined` | 42/1 红（新用例②） |
| M5a | `removeAttribute` 那行改成 `if (false) node.removeAttribute(…)`（死代码，行为已坏） | 43/43 **绿** |
| M5b | 整行删掉 `removeAttribute` | 42/1 红（新用例①） |
| M6 | 常量 `ACTION_ROW_WRAP` 改名 `WRAP_ATTR`（行为完全等价的重构） | 42/1 红（新用例①） |
| M7 | 删掉 `panel.js` 的面板根 `ref`（切语言包后不再重量） | 43/43 **绿** |
| M8 | 删掉 `panel.js` 每次渲染后的 `syncPaneActionRows` | 43/43 **绿** |
| M9 | 把 `ResizeObserver` 守卫改成 `if (true) return;`（观察器永不启用） | 43/43 **绿** |

- 结论：① 用 `/scrollWidth > node\.clientWidth/`、`/removeAttribute\(ACTION_ROW_WRAP\)/` 断言**源码字面量**——M6 一次空等价改名就红，M5a 把逻辑写成永假反而绿；② 只断言 `typeof row.props.ref === 'function'`，任何函数（包括空函数）都算过。真正决定这次修复能否生效的三条契约——**每次渲染后重量**（M7/M8）、**无 RO 分支**（S1）、**卸载时 cleanup**（B1/M9）——都没有用例。
- 建议补（允许等价重构，不锁文本）：
  1. `measurePaneActionRow` 行为单测：假节点 `{scrollWidth, clientWidth, attrs:Set, hasAttribute, removeAttribute, setAttribute}`，断言 400/399 挂标记、400/400 不挂、且每次先清标记；
  2. 卸载契约：断言 ref 返回的清理函数被调用 / 观察器数不随开关会话增长（正好兜 B1）；
  3. `syncPaneActionRows(root)` 在两个节点的 `querySelectorAll` 上各量一次（兜 split-v 与面板级同步）；
  4. 把 ①② 的文本断言换成上面 1–3。

#### S4　`measurePaneActionRow` 的导出没有消费者

- 位置：`client-src/ui/terminal-view.js:283`
- 事实：全仓（含 `test/*.mjs`）只有 `terminal-view.js` 内部调用它；真正需要导出的是 `syncPaneActionRows`（`panel.js` 用）。自测记录写"导出来给测试用"，但没有任何测试引用。
- 建议：收回成模块内函数，或补上 S3-1 的行为单测让它名副其实。

#### S5　每次渲染都同步量一次：实测开销可忽略，可选优化

- 位置：`client-src/ui/panel.js:499-503`（`useEffectSafe` 无依赖数组）
- 实测（探针 `extra`）：静置 1s 内 `scrollWidth` 读取 **0** 次；同一任务里连续 10 次模型变更只合成 1 次渲染 → 1 次量测（是"每渲染一次"，不是"每帧一次"）；一次「摘标记 + 读 scrollWidth + 挂标记」的强制布局代价 **0.006 ms**（200 次均值，换行态最坏情况）。
- 结论：不阻断。只是日志高频刷新时大多数渲染是白跑一趟（宽度与文案都没变）。可选：把量测挂到依赖 `[locale, layout, railCollapsed]` 的 effect，或缓存上次 `clientWidth/scrollWidth` 相同就跳过。不做也能接受。

#### S6　第 8 点口径疑点核实：「恒为 3 的越界」是量测口径问题，不是缺陷（但开发给的原因不完整）

- 位置：`deliverables/evidence/fix-pane-actions-i18n-split/harness/measure.mjs:220-230`（把 `rect.left < 0` 也算进 `outsideRightCount`，字段名却叫 `outsideRight`）
- 核实（探针 `extra` + 4 份 measure json 逐元素比对）：
  - 15 个 key（`single-en hidden 721/1024/1440`、`split-v en hidden 780–1024`、`split-h en hidden 780–1024`）恰好 3 个元素：1 个 14px `<svg>` + 它内部 2 个 `<path>`；祖先链 `.dsl-btn`（宽 22）→ `.dsl-session-body` → `.dsl-session.dsl-expanded`（宽 2、`overflow:hidden`）→ `.dsl-session-list`（宽 0）；三者 `left=-7.469`；**整条祖先链 `visibility:hidden`**，折叠态 rail 宽 2px；`closest('[data-dsl-pane-actions]') === null`（与动作栏无关）；`elementFromPoint` 命中的是 `div.dsl-app`，不是它们（不可见、不可点）。中文同宽度为 0（中文卡片文案短，不溢出）。
  - 改前/改后这 15 个 key 的 3 个元素，坐标、class、祖先链 **逐字段完全相同**（JSON 相等）。
  - 结论：**是口径问题，应修量测脚本**（右越界只算 `right > viewportRight`，并跳过 `visibility:hidden`／被祖先裁掉的子树），不是本卡缺陷，也不需要改 rail 卡片布局。开发"被祖先 overflow:hidden 裁掉"方向对，但真正根因是整条链 `visibility:hidden`、rail 宽只剩 2px；建议把这条写进量测脚本注释，下一轮把该基线清零，免得每轮都要解释一遍。
  - 附：这 3 个元素所在的两张截图（en hidden 720/721）与改前有 **13 个像素**差（卡片圆角抗锯齿，区域 x 116..121 / y 125..131），所有几何字段一致；见 S7。

#### S7　自测记录的措辞需要收紧（不影响结论）

- 自测记录 C 节"560 / 677 / 720 / 1024 / 1440 · 两态 · en 逐像素一致"不严谨：`single-en-session-hidden-720`、`-721` 与改前有 13 px 抗锯齿差异，几何字段全同。
- 136 张 png 逐张 sha256 的实际情况：**116 张与改前字节相同；20 张不同——18 张是本次预期的换行变化，另 2 张就是上面那 13 px。**

## 三、复核记录（实跑命令与输出摘要）

### (1) 工作区与哈希

```
$ git log --oneline -1   → c2da613 fix(panel): 极窄容器下让工具栏换行，不再裁掉右侧图标按钮
$ git status --porcelain →  M client-src/lib/panel-css.js / panel.js / terminal-view.js / client.js / test/client.test.mjs
$ git hash-object …      →  f43da2a3 / ed85754b / 78668fbf / 5af48c9a / fc3062e2（与 diff 头一致）
$ Get-FileHash … -SHA256 →  与自测记录第九节的 5 个 sha256 逐一相同（client.js = F0AD90CF0857644C13B7B1E7894906870C26533368622980198DE630D4A6B0EF）
```

### (2) 构建幂等

```
$ node scripts/build-client.mjs  → client.js generated regions already up to date
$ Get-FileHash client.js         → F0AD90CF…（未变，无 diff）
```

### (3) 全量回归（对比基线 c2da613）

```
本次（5 个改动文件在位）      : tests 690 / pass 686 / fail 4
基线（把 5 个文件逐字节换回 c2da613）: tests 688 / pass 684 / fail 4
失败项名称两边完全相同：
  architecture: the documented L0 list matches the real core
  client.js embeds an exact copy of host/esp-log.js
  locale metadata is complete in English and Chinese and points at the detail document
  docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary
（差的 2 条 = 新增用例，全绿；跑完 5 个文件已逐字节还原，git hash-object 与第 (1) 步一致）
```

> 说明：本沙箱里 `git stash` / `git checkout` 不可用（`.git` 在工作区外，写 `index.lock` 权限拒绝），基线对比改用「备份 → 覆盖 → 还原 → 哈希校验」，还原后 `git status` 仍是 5 个 `M`。

### (4) 渲染实测（自建探针，与开发自测同一套 fixture）

口径：真实 React 19（npm 生产构建）+ 真实 `client.js` + 宿主替身（46px 顶栏 + 挂载槽 + 22 个令牌）；Edge headless + CDP；`--allow-file-access-from-files`；压掉过渡（`Emulation.setEmulatedMedia`）。
方法论修正一处：每个场景用**新文档导航**而不是 `Page.setDocumentContent`——后者会复用同一个 window/realm，实测偶发"app.js 执行了但 React 面板没渲染"的空量测（开发那批 136 个 key 我看过，没有空量测，说明他们的运行环境没触发；但这条坑对复跑者是真实存在的）。宽度写进文档（`#slot` 定宽）而不是靠 `Emulation.setDeviceMetricsOverride`，因为后者在导航后要晚一拍生效，会把"宽度 × 量集"整体错一位。

- **判据语义**：`scrollWidth` 含两侧 padding（合成例：100 宽、`padding:0 10px`、内含 200 宽子元素 → `scrollWidth=220=10+200+10`，`clientWidth=100`）；真实行 `sum(children)+gap*(n-1)+padding=400.969` 与 `scrollWidth=400` 差 0.969（= 一个 `display:none` 的 RX 指标占位的 1px gap），口径一致；`clientWidth` 同样是 padding box，两边同口径。⇒ `scrollWidth > clientWidth` 等价于"内容超出自身 `overflow:hidden` 的裁剪边"，不是代理指标。动作栏自身 `overflow:hidden` 见 `client-src/lib/panel-css.js:860`。
- **判据边界**：en 419（pane 399）清标记后 `sw=400 > cw=399` → 挂标记（正是上一轮被裁的那个宽度）；把 pane 精确调到 400（`=need`）→ `nowrap / clipped=0`，clear 按钮右边界 406 == 裁剪边 406；399 → 换行。
- **抖动**：pane 宽度以 0.4 / 0.6 / 1.2px 步长在临界点来回扫 13 次，MutationObserver 数 `data-dsl-pane-actions-wrap` 翻转：**每次真实跨过整像素边界只产生一次"摘+挂"（累计 2→3→4），同一宽度停留期间 0 次**；zh/en × 379/380 静置 1.2s 翻转 0 次。`clientWidth`/`scrollWidth` 都是整数，0.6px 变化只在跨整数时被 RO 看到，未出现同一宽度反复。
- **首帧**：en 380 共 43 个采样帧，`clipped>0` 的帧 0、`mark=false` 的帧 0；第一帧就是 `mark=true / h=53`。zh 379 第一帧 `wrap / mark=false`（CSS 生效），zh 380 单行。⇒ "首帧被裁"未复现。
- **降级**：见 S1。补充：无 RO 时直接以 pane 360 挂载 → `mark=true / h=53 / clipped=0`，首挂路径不依赖 RO。
- **泄漏**：见 B1。
- **回归（自己重量）**：32 个单栏（zh/en × 16 宽，显）+ 16 个 split-v（zh/en × 8 宽，隐）。按 `clientWidth` 与开发证据对齐后，**行高 / `clippedIcons` / 三个按钮坐标全部逐值相同**（48 组 `iconsIdentical=true`），`clipped` 全 0，`horizontalOverflow` 全 false，页面/控制台报错 0。抽样：zh cw=360 → nowrap/h=34；en cw=360..399 → wrap/h=52–53；en cw=400 → nowrap/h=34；split-v zh 820/860/900 → h=55、940 → h=34；split-v en 820 → h=53.391、860–940 → h=55。
- **回归底线**：320 显隐两态 越界 0 / 被裁 0 / 三按钮坐标 `78.047..102.047 | 103.047..127.047 | 128.047..152.047` 与改前逐值相同；677 隐藏 卡片 `107..1032`、pane `10..667`、按钮 `580..605 | 608..633 | 636..661` 不变；379/380（容器 359/360）中文 换行(h=53)/单行(h=34) 不变；zh/en × 560/677/720/721/1024/1440 × 两态：动作栏越界 0、横向溢出 false、报错 0（en hidden 的 3 是 S6 假阳性）。
- **宿主拖侧栏（有 RO）**：pane 400 → 拖到 360（不触发渲染）→ 500ms 内自动变 `wrap / h=53 / clipped=0`；拖回 400 → 恢复 `nowrap / h=34`。⇒ RO 路径本身有效。

### (5) 开发证据复核

- 4 份 measure json 共 136 key，**无空量测**（`paneRows` ≥1、`icons` >0、`pane` 非 null）。
- 改前/改后逐 key：`clippedIcons>0` 的 18 个 key 改后全为 0；`horizontalOverflow` / `overlappingControls` / `pageErrors+consoleErrors` 全 0；`outsideRightCount` 非 0 的 15 个 key 全是 S6 假阳性（3→3），另 `single-en-session-shown-721` 由 2→0（越界元素是动作栏内的 `dsl-pane-action-group` 与 clear 按钮，右边界 723.969 超出 pane 右边界 705）。
- 136 张 png 逐张 sha256：116 张字节相同、20 张不同（18 预期换行 + 2 张 S7 的 13px 抗锯齿）。

### (6) 变异验证

见 S3 表（M0–M9）。每条变异都实跑 `build-client.mjs` + `node --test --test-isolation=none test/client.test.mjs`，跑完逐字节还原并核对 `git hash-object`；记录在 `review/mutations.txt`。

### (7) 临时改动还原

- 所有基线覆盖/变异都从 `$env:TEMP` 备份逐字节还原；最终 5 个文件 `git hash-object` 与开始时一致（`f43da2a3 / ed85754b / 78668fbf / 5af48c9a / fc3062e2`），`client.js` sha256 `F0AD90CF…` 未变，`git status` 只剩 5 个 `M`。
- 一次性脚手架 `_selftest/`（fixture、探针、变异脚本）评审结束后已删除，未进入交付；探针与输出存到 `deliverables/evidence/fix-pane-actions-i18n-split/review/` 供复跑。

## 四、逐条核对（任务卡 1–11）

| # | 必核点 | 结论 |
| --- | --- | --- |
| 1 | 判据在真实渲染里成立吗 | **成立**。动作栏自身 `overflow:hidden`；`scrollWidth` 含两侧 padding 且与 `clientWidth`（padding box）同口径，等价于"内容是否越过自身裁剪边"；清标记后再量能拿到单行布局（en 419：400>399 恰为被裁宽度）；真机 48 组组合 `clipped>0` 全 0。整数取整使 <0.5px 裁切判不出（实测 zh 的 359.33 量集由 CSS 兜住），可接受。每次量测 0.006ms、每渲染一次、静置 0 次读取。 |
| 2 | 来回抖风险 | **未复现**。379/380 × zh/en 静置 1.2s 翻转 0；0.4/0.6/1.2px 来回扫 13 次，每次真实跨整数边界只翻一次（2→3→4），停留期间 0。守卫在这套布局下足够（换行只改高度、宽度取整），结构上真正防抖的是"量前先摘标记"。 |
| 3 | 泄漏 | **必须 disconnect**。B1：观察器从不离断，卸载后仍回调、仍强持有已卸载动作栏，4 轮开关会话累积 5 个。 |
| 4 | 降级（无 RO / 无脚本） | **无 RO 时仍复现缺陷**（拖窄到 pane 360 → `clipped=2`、右边界 405.969；强制渲染后恢复），只在"不触发渲染的宽度变化"路径不达标；首挂路径正常。无脚本时面板整体不存在，CSS 兜底无作用对象。见 S1 / S2。 |
| 5 | CSS 与 JS 两套规则打架吗 | **不打架，但 JS 在 ≤359 是旁观者**：359（zh/en）`wrap` + `mark=false`，两条规则指向同一结果，不存在"CSS 换行 → JS 摘标记 → 再换行"的循环（JS 摘的是自己的属性，摘不掉容器查询）。潜在冲突是"CSS 在 ≤359 无条件赢、JS 无法否决"。 |
| 6 | 回归底线（自己重量） | 见 (4)：320 两态、677 隐藏、379/380 临界、zh/en × 560/677/720/721/1024/1440 × 两态 全部守住。 |
| 7 | 范围外行为变化（en 721 显） | **同根因的合理副产品**：pane 377 < en 单行所需 400，与本卡修的是同一判据；改后 0/0（改前 2 越界 / 1 被裁，clear 右边界 723.969 > pane 右边界 705）。自测记录 C 节已列出，建议在变更说明里单独点名；zh 721 未变，不需要立项。 |
| 8 | 「恒为 3」口径疑点 | **口径问题，不是缺陷**（S6）；开发给的原因不完整——真根因是整条祖先链 `visibility:hidden` + rail 宽 2px，不是单纯 `overflow:hidden` 裁切。应改量测脚本。 |
| 9 | 测试质量 | 见 S3：3 条红色变异（M1/M3/M4）、1 条"等价改名就红"（M6）、3 条真实契约分支全绿（M7/M8/M9）、1 条死代码变绿（M5a）。属锁实现细节；RO 缺失路径与卸载路径无覆盖。 |
| 10 | 四条铁律 | 3 个函数职责单一、无过度封装（但 `measurePaneActionRow` 导出无消费者，S4）；注释基本只讲"为什么"，只有 CSS 那条"首帧兜底"的理由与实测不符（S2）；无范围外改动——`panel.js` 的根 ref + 每次渲染后同步是"渲染后重量"的最小接线（`locale/layout/rail` 变化不换 DOM 节点，只有面板级 effect 能补量），不能更小。 |
| 11 | 全量回归 + 构建 | 690/686/4 对基线 688/684/4，失败项名称完全相同；`node scripts/build-client.mjs` 无 diff、幂等。 |

## 五、未覆盖项与剩余风险（评审侧）

1. **真实 DSH Electron 宿主未测**：宿主仍是替身（46px 顶栏 + 挂载槽 + 令牌），横向几何与项目既有 `measure-after-v2.json` 对齐；我的复跑也基于同一替身。
2. **无 `ResizeObserver` 的宿主不满足验收 1、2**（S1），这是本次改动新增的已知遗留，必须在交付说明里写明，别让下游误以为全环境已修。
3. **<0.5px 的裁切判不出**（`scrollWidth`/`clientWidth` 取整）；当前 0.33px 量集由 CSS 兜住，未来若出现 0.4px 级临界需要别的办法。
4. **只测 zh/en 两个语言包**，未测 125%/150% 缩放、字体回退、Linux；判据与文案无关、理论自适应，无实证。
5. **高频日志流下"每渲染量一次"的端到端开销未压测**（单次量测 0.006ms，但真实刷新频率未模拟）。
6. **SSH 终端分支（无搜索框/开关/过滤）未单独量**：控件更少，风险低。
7. **B1 的"泄漏"未用堆快照证明回收时机**：结论建立在"观察器不离断 + 仍强持有已卸载节点 + 数量随挂载线性增长 + 仍在回调"四条实测上。
8. **无脚本/首帧**：本仓面板是纯客户端渲染，脚本禁用属于"面板不出现"，不是"退化布局"；如果产品别处有 SSR/静态首屏，需要另行验证。

---
评审人：苟德拜
复核产物：`deliverables/evidence/fix-pane-actions-i18n-split/review/`（`probe.mjs`、`probe-out-a/c/d/e.json`、`mutations.txt`）

# 第二轮复核（v2，返工后）

> 上面 §一～§五 是针对 v1 的原评审，**结论「退回」保留不改写**。本节是开发按退回意见返工后的第二轮复核。

## 第二轮的结论

**通过（0 条阻断、0 条必修）。** B1（泄漏）真闭环；测试有效性改到位（我自建的 11 组变异里，上一轮漏掉的 M5a/M7/M8/M9 等价变异现在全红，等价改名仍绿）；S1 选「已知限制」的取舍**成立且写得足够明确**；S2 注释与实测一致；S6 新口径**不会漏掉真越界**（我塞了合成元素验证）；S7 的数字与像素差**逐项对得上**；回归底线与全量都守住。剩 3 条不阻断的残余风险（本节 5.2），不构成退回理由。

## 5.1 逐条核对（对应本轮复核清单 1–9）

| # | 复核项 | 结论 | 我这边的实测证据 |
| --- | --- | --- | --- |
| 1 | B1 真闭环 | **通过** | 自己跑探针（真实 React 19 + v2 `client.js`）：单次卸载 → `created=1 / disconnected=1 / live=0`，卸载后再把孤儿节点放回 body 改宽（300→200），`callbacks 1→1` **不再回调**、`heldByObserver=false`（观察器不再持有它）；4 轮「关会话→重拉」→ `created 1→2→3→4→5`、`disconnected 1→2→3→4`、close 后 `live=0`、remount 后 `live=1`；**快速连续卸载**（关会话+重拉背靠背、60ms 间隔 ×8 轮）每步都满足 `created − disconnected == live == rows`（终态 `9/8/1`）、`window.__errors` **0 条**。重复挂载走 `actionRowWatch.get(node)` 复用同一 cleanup、cleanup 后重新挂载建新观察器，二次 `disconnect()` 是幂等 no-op，未观察到漏断或报错。 |
| 2 | 测试是否守得住 | **通过** | 自建 11 组变异（不照抄开发的 MA–MI）：基线 47/47 绿；`MA` 不返回 cleanup → 46/1 红（卸载用例）、`MB` cleanup 只 disconnect 不删表 → 红、`MC` 量前不摘标记（死代码） → 红（**v1 这里绿**）、`MD` 观察器永不启用 → 红（**v1 绿**）、`ME` 删每次渲染后的 sync → 红（**v1 绿**）、`MF` 删面板根 ref → 红（**v1 绿**）、`MH` 判据退回常量 439 → 43/4 红、`MI` CSS 标记规则去掉 `flex-wrap` → 红、`ML` 给 sync effect 加 `[]` 依赖 → 红（正是"切语言包不再重量"那个真实 bug）、`MM` 删挂载时那次量测 → 44/3 红；`MG` 等价改名 `ACTION_ROW_WRAP→WRAP_ATTR` → **47/47 绿**。锁实现细节的只剩 3 处轻微耦合（见 5.2 R2/R3），不构成阻断；`400/399` 这组数字是**输入对**不是期望阈值（规则是 `>`，将来量集变了这组数不用改），判它合理。 |
| 3 | S1 的取舍 | **成立** | 「`window.resize` 覆盖不了宿主拖侧栏」这个理由**技术上对**：拖的是面板内部的侧栏/pane，窗口尺寸不变，`resize` 事件不触发；能覆盖它的信号只有 `ResizeObserver`（即现有的按行观察器），所以加 `resize` 监听确实是"看起来支持、实测仍红"。已知限制写得够明确：触发条件（无 RO 宿主 + 不触发渲染的宽度变化，如拖侧栏/窗口变窄）、表现（英文 380–419 与 split-v 窄栏保持被裁，`clipped=2`、`clear` 右边界 405.969）、恢复办法（下一次 React 渲染：切语言包/切分栏/收起 rail）三样齐全，并有行为用例 5 钉住（我跑 `degrade2` 复现了这条限制：400→360 不渲染仍 `nowrap/clipped=2`，强制渲染后 `wrap/h=53/clipped=0`）。 |
| 4 | S2 注释与实测 | **通过** | 代码里分工确实如此：`watchPaneActionRow` 在 ≤359 时量到的是 CSS 换行后的布局，永不挂标记；实测 zh 379 / en 379 都是 `flexWrap=wrap / mark=false / scrollWidth==clientWidth==359`，zh 380 `nowrap`、en 380 `mark=true`。首帧可复现：en 380 第一帧（t=67ms）就是 `mark=true / h=53 / clipped=0`，49 帧里被裁 0 帧、未换行 0 帧。注释已从"首帧/无脚本兜底"改成"≤359 是实际判据、JS 只负责 ≥360"，与代码一致。 |
| 5 | S6 新口径会不会漏真越界 | **通过** | 我把新口径那段逻辑原样搬进页面，塞三个合成元素：**可见**且 `right=1890 > 视口 1800` → 被抓到（`outsideCount=1`）；`visibility:hidden` 且越界 → 只进留档（`invisibleCount=1`）；可见但 `left=-60` → 不计（按字段语义 `outsideRight` 只算右侧，设计如此）。再跑开发更新后的 `measure.mjs` 复核：en 隐藏 721/1024 `outside=0 / invisible=3`、split-v en 隐藏 820 `outside=0 / invisible=3`、en 显示 721 `h=53 / clip=0`；4 份交付 json 里 `outsideRightCount` 非 0 的 key **0 个**，`invisibleRightCount=3` 恰好 15 个 key，`clippedIcons>0` **0 个**。`invisibleRightCount` 只做留档：验收口径（自测记录 §二 的"越界 0"、本节上表）用的是 `outsideRightCount`，没有被当成通过指标。 |
| 6 | S7 表述 | **通过** | 我自己逐张 sha256：136 对里 **117 字节相同 / 19 不同**，与开发口径一致；19 = 18 张预期换行（正好是坐标变化的 18 个 key）+ `single-en-session-shown-1024`。那张的像素差我用 System.Drawing 逐点核对：**13 px，区域 x434..439 / y131..137**，与开发写的区域完全一致；该 key 的 `card/pane/paneRows/icons/outside/clipped/overflow/errors` 全字段逐值相同。可比性也成立：同配置连跑两次（`aa1`/`aa2`）4 张图 sha256 全同，且 `aa1` 与交付的 `after-*` png **逐字节相同**（说明交付证据能从当前 build+harness 复现）。 |
| 7 | 回归底线（自己重量） | **通过** | 单栏 32 组合 + split-v 16 组合：`clippedIcons` 全 0（48/48）。320 显隐两态：`pane 10..310 / h=53 / clip=0`、按钮 `78.047..102.047 / 103.047..127.047 / 128.047..152.047`（与改前同值）；677 隐藏：卡片 `107..1032`、pane `150..1030`、日志 `184..993`、按钮 `580..605 / 608..633 / 636..661`（与改前同值）；379（pane 359）`wrap/h=53`、380（pane 360）`nowrap/h=34`。有 RO 时拖 pane 400→360 不渲染 → 500ms 内 `wrap/h=53/clip=0`，拖回恢复单行。 |
| 8 | 全量 | **通过** | `npm test` 本次 **694 / 690 / 4**，基线 c2da613（把 5 个文件逐字节换回后跑）**688 / 684 / 4**，同样 4 条失败且名称相同（`architecture: the documented L0 list…`、`client.js embeds an exact copy of host/esp-log.js`、`locale metadata …detail document`、`docs/DETAIL.md exists …`）；多的 6 条就是新增用例，全绿。`node scripts/build-client.mjs` 连跑两次都 `already up to date`，`client.js` sha256 `9C96E396…` 不变（无 diff）。跑完已逐字节还原，`git hash-object` 与 v2 开始一致。 |
| 9 | 四条铁律 | **通过（未过度设计）** | 源码 +48 行（3 个函数，两个各 1 行体 + cleanup 8 行）、CSS +15（1 条规则 + 两段 why 注释）、panel +9；用例 +155 行/6 条，配比合理。三个导出都有消费者（用例直接驱动），不再是死导出。注释都是"为什么"（含"为什么不按宽度缓存""为什么量前摘标记"）；唯一带历史数据的一条注释（B1 的 4 轮计数）也是在解释 cleanup 的必要性。没有范围外改动：`panel.js` 只加根 ref + 每渲染后同步这一条最小接线，CSS 359 规则本体没动。 |

## 5.2 残余风险与提醒（不阻断，不构成退回）

- **R1（文档）React 19 依赖没写进已知限制**：B1 的修法依赖 React 19 的 ref cleanup；代码注释里写了"返回 React 19 的 ref cleanup"，但自测记录 §八「已知限制」没列。若哪天宿主退化到 React 18（ref cleanup 不会被调用），泄漏会**静默回归**而不报错。建议在 §八 加一条"此修复要求宿主 React ≥19；若宿主仍是 18，需要改成 Set 遍历 + effect cleanup 的兜底"。
- **R2（用例小耦合）**：用例 3 的假 root 用 `selector === '[data-dsl-pane-actions]'` 精确匹配选择器字符串，数据属性改名会误红（数据属性是 CSS/JS/用例三方契约，现实里不会随手改，可接受）。写成 `selector.includes('data-dsl-pane-actions')` 更稳。
- **R3（用例小耦合）**：用例 6 断言"恰有一个无依赖数组的 effect"，将来面板再加一个合法的无依赖 effect 会误红；它同时断言了"执行它会把两条栏各量一次"（真正的契约），前一条可以放宽。
- **R4（发布说明）**：无 RO 宿主不满足验收 1、2 已写进自测记录，需要在发布说明/交付清单里对下游点名，别让使用方误以为全环境已修。

## 5.3 本轮实跑命令与输出摘要

```
$ git status --porcelain → M ×5（panel-css.js / panel.js / terminal-view.js / client.js / client.test.mjs）
$ git hash-object        → 965db529 / efe1d79f / 908d1227 / 5fa1a745 / d58ebad5
$ Get-FileHash -SHA256   → 与自测记录 v2 表逐一相同（client.js = 9C96E3960CD3F4685D25AE436B5A1C5F9346A11B2077A9581A767814E8BE6409）

$ node scripts/build-client.mjs（×2） → already up to date；client.js sha256 不变
$ node --test --test-isolation=none test/client.test.mjs → 47 / 47 / 0
$ npm test → 694 / 690 / 4；基线 c2da613 → 688 / 684 / 4（同 4 条名称）

# 渲染探针（Edge headless + CDP，v2 build，同一套 fixture）
$ node _selftest/probe.mjs --only leak,leak2,drag,degrade2,firstframe,critical,coverage
  leak（卸载后再改宽）        : disconnected=1、live=0、callbacks 1→1、heldByObserver=false
  leak2（4 轮关会话→重拉）    : created 1→5、disconnected 1→4、close 后 live=0、remount 后 live=1
  drag（有 RO，400→360）      : mark=true / wrap / h=53 / clip=0；拖回 400 → nowrap / h=34
  degrade2（无 RO，400→360）  : mark=false / nowrap / clip=2（右边界 355.969/380.969/405.969）；强制渲染 → wrap / h=53 / clip=0
  firstframe（en 380）        : 49 帧、首帧 t=67 即 mark=true / h=53、被裁 0 帧、未换行 0 帧
  critical（379/380 两语言）  : zh/en 379 wrap+mark=false；zh 380 nowrap；en 380 mark=true；静置 1.2s 翻转 0 次
  coverage（32 单栏 + 16 split-v）: clipped>0 的行 0 个
$ node _selftest/probe.mjs --only s6check   → 可见右越界被抓（1）、不可见只留档（1）、可见左越界不计（0）
$ node _selftest/probe.mjs --only rapid     → 8 轮快速关/拉：created−disconnected==live==rows 每次成立，errors 0
$ node _selftest/measure.mjs --widths 721,1024 --locales en --layouts single → outside=0 / invisible=3；aa1==aa2==交付 png
$ node _selftest/measure.mjs --widths 820 --locales en --layouts split-v    → outside=0 / invisible=3
$ node _selftest/measure.mjs --widths 320,379,380,677 --locales zh          → 320/677/359/360 底线与改前同值

# 变异（自建，非开发脚本；每条后逐字节还原）
   MA/MB/MC/MD/ME/MF/MH/MI/ML/MM → 红；MG（等价改名）→ 47/47 绿；M0 基线 → 47/47 绿
```

交付证据复核（只读）：4 份 measure json 共 136 key，`outsideRightCount≠0` 的 key 0 个、`invisibleRightCount=3` 的 key 恰好 15 个、`clippedIcons>0` 的 key 0 个；136 对 png 逐张 sha256 → 117 相同 / 19 不同（18 预期换行 + 1 张 13px 抗锯齿）。

本轮复核产物：`deliverables/evidence/fix-pane-actions-i18n-split/review/` 追加 `r2-probe.json`、`r2-s6check.json`、`r2-leak2.json`、`r2-rapid.json`、`r2-mutations.txt`，`probe.mjs` 补了 `s6check` / `rapid` 两个探针。

## 5.4 临时产物还原

`_selftest/`（fixture、探针、变异脚本、临时备份）复核结束后已删除；产品代码只做"覆盖→还原"，最终 5 个文件 `git hash-object` 与 v2 开始一致（`965db529 / efe1d79f / 908d1227 / 5fa1a745 / d58ebad5`）、sha256 与自测记录 v2 表一致，`git status` 只剩 5 个 `M`。

---
第二轮评审人：苟德拜（结论：通过）

