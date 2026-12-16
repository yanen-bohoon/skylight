# 日志视口渲染 · 自测记录（修订版 v3，回应评审定点确认 R1–R5）

- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/virtual-viewport`（基线 `025b8b5`）
- 交付路径（同一份）：`C:/Users/Administrator/Documents/projects/dsh-io-workbench/deliverables/U-log-virtual-viewport-自测记录.md`；
  工作区内：`deliverables/U-log-virtual-viewport-自测记录.md`（评审可直接读）
- 本轮处理评审 5 条残留里的 **R1、R2、R4（改代码）** 与 **R3、R5（写清口径/风险）**。

## 0. 本轮结论

| 编号 | 处置 | 证据 |
| --- | --- | --- |
| **R1** parsed/hex 偏移丢字 | 偏移只用来定位「行 + 行内位置」，文本一律取模型；parsed 单元格按「同尾消息段」做 DOM→模型偏移映射，无法映射（前缀/hex）按行边界；空结果绝不写剪贴板 | 整行：模型 25 字 / 单元格 24 字 → 复制 **25 字**（以前 24，丢末尾 1 字）；反向选到时间戳列 → **6 字**（以前空串冲掉剪贴板）；hex 部分选中 → **25 字整行原文**（以前空串/错子串）；空选区 → **0 次 setData** |
| **R2** 分数行高被取整 | `computeLogViewport` 不再 `Math.floor` 行高，垫块也用同一分数值 | 27.4px、scrollTop 500000：首行 **18248**（取整成 27 会落到 18518，**差 270 行**） |
| **R4** 面板接线无守门 | 把 effect 里的循环抽成 `syncLogScrollWriteBacks(sessions, logRefs, trimTokens)`，effect 只剩一句调用 | 新用例：真写 / token 记账 / 元素缺失留待重试 + 源码断言「layout effect 里必须调用它」 |
| **R3** 过滤态仍 O(缓冲) | 只在记录里写准（见 §4） | 本机 `buildSessionView`（include 过滤）2000 行 0.96ms / 20000 行 **5.30ms**；评审端到端 3.58 / **27.53ms** |
| **R5** hex 横向滚动条压字 | 作为剩余风险写明（见 §5） | 只推翻视觉结论，不推翻选区/复制/尺寸这类可执行逻辑 |

本轮新增/改写用例 3 条（26 条总数，比上轮 23 多 3），三组新变异全红。

## 1. R1 · 复制映射不再按「DOM 文本」推模型文本

### 1.1 现在的取数方式

`client-src/lib/log-copy.js`：

1. **行号**：端点 `closest('[data-dsl-line]')` → `data-dsl-index`（绝对行号）。
2. **行内位置**：只在 `[data-dsl-msg]` 消息单元格里用 `Range` 量出 DOM 偏移；**文本从不取自 DOM**——每一行的内容都用模型的 `plainText(line.text)`。
3. **DOM 偏移 → 模型偏移**：
   - `cellText === modelText`（raw/未解析行）→ 照抄；
   - **被重排过**（parsed：`I (1234) TAG: hello world` → 单元格 `(1234) TAG:  hello world`）→ 找「与模型同尾」的消息段（`cellText.slice(cut)` 是 `modelText` 的后缀）：`cut` 之后线性映射到模型尾部；`cut` 之前是 deviceTime / tag 前缀，**映射不了就按行边界取**（起点→行首、终点→行尾）；
   - **hex 行**：消息单元格带 `data-dsl-hex="true"`（字节展开与模型字符没有一一对应），端点直接按行边界；
   - 量不到（没有 Range、端点落在时间/级别列、单元格缺失）同样按行边界。
4. **单调性**：同一行内偏移前后颠倒（反向选择、重排后）取两端包住的区间。
5. **空结果绝不接管**：同一行两端真量到同一位置 → 返回 null；拼出来是空串 → 返回 null，`onCopy` 直接 `return`（不 `preventDefault`、不写 `clipboardData`）。

原则：**宁可多给一段，不静默丢字；宁可不处理，不拿空串冲掉用户的剪贴板。**

### 1.2 三条用例的实测（`npm test` 会打印）

```
[copy-bench] parsed 整行：模型 25 字 / 单元格 24 字 → 复制 25 字
[copy-bench] parsed 反向选到时间戳列：复制 6 字（不是 0）
[copy-bench] hex 部分选中：复制 25 字（整行原文，不是 0/错子串）
[copy-bench] 模型 37999 字符 / 1000 行；DOM 里只有 31 行；复制得到 37999 字符 / 1000 行
```

用例覆盖：
- **整行**（parsed）：`assert.equal(复制, 模型原文)`，25/25 字（旧实现 24/25，末尾 `d` 丢失且开头多了 DOM 里没选中的 `I `）；
- **反向选到时间戳列**：终点落在消息单元格之前（真实 DOM 里 `Range` 会抛错）→ 按行尾补齐，复制 6 字、**非空**；
- **hex 部分选中**：单元格标 `data-dsl-hex` → 整行原文，非空；
- **空选区**：两端同一位置 → `setData` 调用次数 **0**；
- 另外保留：1000 行 Ctrl+A（37999 字 == 模型全文）、跨行偏移、行外端点夹到缓冲两端、整段在日志外不接管。

### 1.3 变异

| 变异 | 结果 | 红项 |
| --- | --- | --- |
| MR1 `modelOffset` 直接返回 `domOffset`（= 拿 DOM 偏移推模型文本） | **红** | 「复制范围解析…文本一律来自模型」、「onCopy：parsed 整行不丢字…」 |

## 2. R2 · 分数行高保留

`computeLogViewport` 里 `Math.floor(options.rowHeight)` 去掉了：行高来自真实 DOM
`getBoundingClientRect().height`（模型里存两位小数），垫块、首行下标、可见行数都用同一个分数值。

同时把模型的采纳阈值从「偏差 > 0.5px」收到 **0.01px**：27.4 与常量 27 只差 0.4px，
旧阈值会把它当噪声丢掉，等于 R2 没修。现在只要实测值与当前值有实质差异就采纳（0.01px 死区只用于挡浮点噪声），同值不引起重算。

用例「分数行高不被取整：27.4px 下 500000px 处仍是同一行」：

- `visibleStart = floor(500000 / 27.4) = 18248`，画出的第一行是 `18248 − 8 = 18240`；
- 若取整成 27：`floor(500000 / 27) = 18518`，**差 270 行**（用例把这个差写成了断言）；
- 垫块按 27.4 算，`padTop + rows × 27.4 + padBottom = 20000 × 27.4`（1px 容差内成立）。

变异 MR2（把 `Math.floor` 加回去）→ 该用例**红**。

## 3. R4 · 面板 effect → 写回函数的接线

- `client-src/ui/log-view.js` 新增 `syncLogScrollWriteBacks(sessions, logRefs, trimTokens)`：
  遍历会话 → token 没变就跳过 → 元素没挂载就**不记账**（下一帧重试）→ 否则记账并 `applyLogScrollWriteBack`（返回是否真写了）。
- `panel.js` 的 layout effect 现在只剩一句：`syncLogScrollWriteBacks(logSnapshot.sessions, logRefs.current, trimTokens.current)`。
- 用例「面板 effect → 写回函数的接线有守门（评审 M10）」：
  ① 真写（`element.scrollTop` 5000）、token 记账；② 同 token 再来不写（不抢用户滚动）；③ 元素缺失不记账、下帧重试；
  ④ 源码断言 `useLayoutEffectSafe(() => { … syncLogScrollWriteBacks( …`（M10 就是删掉这一句）。
- 变异 MR4（删掉 effect 里的调用，= 评审 M10）→ 该用例**红**（上一轮这组是绿的）。

## 4. 「成本与缓冲无关」的适用范围（评审 R3，写准）

**成立的部分**：**无过滤**时 `visibleLines` 恒等返回缓冲（不拷贝、不重建），所以
- 可见行投影：20000 行 0.01ms；
- 整帧（投影 + 日志视图渲染）：200 行 0.160ms vs 20000 行 0.112ms；
- 真实链路（临时抬 `MAX_LOG_LINES=20000`、真模型 + 整棵树）：每帧 median 0.826ms / p95 2.285（模型的发布部分），滚动 0.413ms / p95 0.714（几何发布部分）；评审同口径的整棵树实测 1.61 / 3.72 与 0.704 / 1.875，差的正是面板其余部分的渲染。
- 洪水（上限 2000）：重绘 avg 0.764 / worst 2.289，占空比 2.13%。

**不成立的部分（必须说清）**：`include / tag / level` 任一过滤生效时，**每帧缓冲引用都会变，过滤缓存必然失效，可见行投影退化为全表过滤**：

| 缓冲 | 过滤态 `buildSessionView`（本机，include 过滤） | 评审端到端（每帧，含 append + 整棵树） |
| --- | --- | --- |
| 2 000 行 | 0.96 ms | **3.58 ms** |
| 20 000 行 | **5.30 ms** | **27.53 ms** |

- 滚动侧仍凭缓存保持 ~0.40ms（缓冲引用在两次滚动之间不变）；
- **这不是本卡引入的回归**：基线同样是全表过滤（本卡只是没把它优化掉），过滤态优化属于另一张卡；
- 搜索（`search`）不改变 `visibleLines`，所以**不受影响**；
- 因此「成本与缓冲无关」只在**无过滤**这个前提上成立；有过滤时应说「绘制与缓冲无关，可见行投影仍是 O(缓冲)」。

## 5. R5 · hex 横向滚动的剩余风险

- `.dsl-log-virtual .dsl-log-hex { overflow-x:auto; white-space:pre }` 让 hex 行可以横向读完字节，行高仍是 27px；
- **风险**：行盒 19.8px（12px × 1.65）+ 约 10px 横向滚动条已超过 27px，滚动条可能**压住行内文字**（或触发纵向裁切）。这一条**没有真机截图**，只能算「CSS 推断可行」；
- 另外 `formatHexBytes` 的 **2048 字节上限**是既有行为：超长行即便横向滚动也只显示前 2048 字节（复制仍取模型全文）；
- **判断边界**：「没有真实浏览器截图」只能推翻**视觉表现**类结论（滚动条压字、提示条是否挤压面板、焦点环/RO/sticky 实机行为），**不能**推翻「选区映射 / 复制内容 / 尺寸计算 / 滚动几何」——这些是 harness 里可执行代码，本轮 R1 正是用假 DOM 复现真实单元格文本才抓到的。所以本轮只把 hex「能横向读到全部字节」留在**未验证（视觉）**，其余结论不受影响。

## 6. 上一轮的 4 条阻断 + 9 条应补（复核已确认，保留要点）

| 项 | 落地 |
| --- | --- |
| B1 关自动滚动空白 | 窗口只由 `scrollTop` 决定；`logFollowing`（`autoScroll && logFollow && !paused`）是贴尾与渲染共用的唯一判据；关掉后 25 行内视口缺行 0/15 |
| B2 拖选/Ctrl+A | 容器 `onCopy` + `lib/log-copy`（本轮又修了 parsed/hex 偏移，见 §1） |
| B3 成本两半 | `visibleLines` 恒等、`buildSessionView` 去掉三处全表扫描、滚动只换单条视图、append 先拼再 capLines |
| B4 记录两处 | 见文首 |
| N1–N9 | 写回 `useLayoutEffect`；快照夹紧 `scrollTop`；`ResizeObserver`；行高 CSS 断言 + 实测兜底；提示条移出滚动容器；hex 横向滚动；全行省略号；删 `logAnchorId`/`logTrimmedLines`；`trimmedScrollTop` + `applyLogScrollWriteBack` + 接线守门（本轮 R4） |

## 7. 变异汇总

评审 12 组 + 本轮 3 组（MR1 / MR2 / MR4）**全部变红**；评审判绿的 M10 现在由 R4 的用例守门。

| 变异 | 结果 |
| --- | --- |
| M1 overscan=0 / M2 跟随分支关掉 / M3 padTop=0 / M4 行高 27→26 / M5 计数含 overscan / M6 画全部行 / M7 去掉裁行补偿 / M8 复制走 DOM 文本 / M9 去掉 scrollTop 写回 / D1 跟随忽略 autoScroll / D3 去掉恒等快路径 / D7 提示放回滚动容器 | 红（评审复核） |
| **M10 面板不再调用写回函数** | **红（本轮 R4 之后）** |
| **MR1 `modelOffset` 返回 domOffset** | **红** |
| **MR2 行高 `Math.floor`** | **红** |
| **MR4 删掉 effect 里的 `syncLogScrollWriteBacks(`** | **红** |

## 8. 回归

- `npm test`：**829 条 / 826 通过 / 3 失败**，失败三条与基线同名同因（`docs/ARCHITECTURE.md`、`docs/DETAIL.md`、locale detail 目标——`docs/*` 在 `.gitignore` 里，本工作区只有两张 png）。
- 有一次整跑多红了一条 **`serial-cli host: 老位置与固定目录里的死文件…`**（`test/serial-cli-launcher.test.mjs`，Host 侧启动器）：单独跑该文件 49/49 通过，重跑整跑也恢复 3 条基线失败；与本卡的 client-only 改动无关（`git status -- host` 为空），属于该测试对文件系统/pid 的偶发依赖。
- 本卡文件 `test/log-render-budget.test.mjs`：**26 条全绿**（上一轮 23 条 + 3 条新用例）。
- `node scripts/build-client.mjs` 幂等，`client.js` 与源码一致（drift 测试通过）；`host/**` 未碰。

## 9. 仍未验证 / 行为变化

- 真实 DSH 渲染器里没有跑（任务禁止对真实设备读写/重启桌面端）：hex 横向滚动条压字、提示条挤压、RO/sticky 的实机表现**只有 harness 级断言**（见 §5 的判断边界）。
- 过滤态仍是 O(缓冲)（§4），本卡不优化、只写清。
- 2 万行「真实链路」数字来自临时把 `MAX_LOG_LINES` 抬到 20000 后的一次测量（跑完已还原并重建）。
- parsed 行的偏移映射按「与模型同尾的消息段」对齐；若将来 ESP 解析器改写消息内容（不是重排），映射会退化成「整行」——仍不丢字，但会多给。
- 视口里所有行固定 27px 不折行（省略号可见）；hex 行横向滚动；「展开全部」已随 200 行窗口删除。

## 10. 复现

```sh
node scripts/build-client.mjs
npm test                                                          # 829 条
node --test --test-isolation=none test/log-render-budget.test.mjs # 26 条 + 打印数字
node scripts/bench-log-render.mjs 5 900 1000                      # 洪水
```

「2 万行真实链路」：临时把 `client-src/lib/model-constants.js` 的 `MAX_LOG_LINES` 改成 20000 → 重建 → 跑 harness（真模型 + 真帧 + `renderPanel`）→ 改回 2000 → 重建。
