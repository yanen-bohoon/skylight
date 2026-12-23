# GPU 日志视口验证报告（明窗 Skylight 0.4.0）

- 验证对象：item 112「日志视口 GPU 光栅成本验证」。只做隔离验证与候选对照，**不把任何候选合并进产品**。
- 产品：`@local/skylight 0.4.0`（productName `Skylight`）；产品代码 `f1630e0252bc4f6054f33adf46f40b464a3259e3`（B，阶段 0–4 收口）；交付时 main `a9c398c51d1bc736a1f89589a476b79b4025f80b`。
- 版本核对：`version-check.json` 记录 `productTreeEqual=true`、`productWorkingTreeClean=true`、`snapshotsMatchProduct=true`；`git diff f1630e0..a9c398c -- app host mcp shell client-src client.js package.json package-lock.json` 为空。
- 执行环境：Windows 10 企业版 LTSC 10.0.19044；AMD Ryzen Threadripper 1950X（16C/32T）、31.88 GiB；Electron `44.12.2`、Chromium `152.0.7977.169`、Electron 内 Node `24.23.0`、控制器 Node `24.15.0`；ANGLE D3D11（AMD Radeon R5 430，驱动 `27.20.11044.3005`）、`skiaBackendType=GaneshGL`。
- 运行时间：2026-12-18 UTC 05:07–05:18（12 轮串行）；05:23–05:25 重跑 2 个失焦无效轮并归档原轮。
- 隔离与边界：每轮独立临时 home；`SKYLIGHT_HOME`、`HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`TEMP`、`TMP` 全部指向临时目录；不设 `DSH_*`；不读写真实 `%LOCALAPPDATA%\skylight`、`%APPDATA%\Skylight`、`~/.dsh`；未安装/替换 Skylight，未操作真实串口/SSH/凭据/设备；未修改产品代码、测试、接口、数据模型、安装目录。
- 证据根：`deliverables/evidence/runtime-gpu-log-viewport/`；脚本：`scripts/runtime-gpu-log-viewport/`。

> **结论先行**
>
> 1. **只改视口外预渲染行数，没有检出稳健的 GPU 进程/专用显存、帧间隔或空白帧可重复信号。**
>    进入日志视口并注入 1000 行时，GPU 进程私有增量在 overscan 0/8/128 和重复字符四组都稳定在
>    **63.99–65.16 MiB**（专用显存增量四组都是 **62.3 MiB**）；在固定窗口尺寸和固定负载下，这部分对 overscan 不敏感。idle→feed 含空会话建立，不能据此证明就是视口大小决定的光栅分配。
>    滚到底停稳后的 GPU 私有/专用读数有 **26–33 MiB 的离散档位跳变**（每轮 2–5 次，发生在空闲、注入、
>    重置到顶部、滚动等不同阶段）。overscan 128 的底部 GPU 私有三对全正、组间范围不重叠，但幅度只有
>    +9.0 私有/+8.0 专用（基准自身范围 23.2 MiB、档位跳变同量级），只能写作**弱上升信号、机制未明**；
>    其余组范围重叠，不判可重复信号。
> 2. **出现一个可重复信号，但只在 overscan 128 的 renderer/整树内存，不在 GPU 进程。**
>    滚到底停稳：renderer 私有 +**24.4 MiB**（配对 +27.9/+30.7/+22.8），整树私有 +**35.5 MiB**
>    （+40.6/+59.9/+27.7），整树工作集 +**25.6 MiB**；顶部停稳 renderer 也 +12.4 MiB。
>    这是“视口外预渲染行本身”的 DOM/renderer 成本，**不是 GPU 光栅收益**。
> 3. **重复字符 vs 不同字符没有可重复差异。** 同 1000 行、同行列/字体/80 字节，重复字符（78 个 `A`）
>    与不同字符（`B`+8 位序号+68 个 `x`）的 GPU、renderer、整树、帧间隔、空白帧配对差方向不一致、
>    范围重叠。两组字符集都很小，不能据此排除字形/图集因素，也不能把 GPU 差异归因字形/图集。
> 4. **帧/空白帧：12 轮全部 p50 16.7 ms、p95 16.8 ms、空白帧/缺行帧/断行帧 0。**
>    overscan 128 的 2/3 轮出现 2 和 4 个 >33 ms 的偶发帧（最大 33.9/49.7 ms），但 p95 未变、方向不一致，
>    不判可重复帧退化，列为未决项。rAF 和缺行检查只覆盖当前固定滚动轨迹（40 ms/270 px），不能外推到所有滚动速度和屏幕呈现。
> 5. **建议：停止微调，不改产品，保留默认 overscan 8。** 降到 0 没有可重复的 GPU/整树收益；
>    升到 128 主要增加 renderer/整树内存（GPU 私有仅边界 +9 MiB），帧/空白帧无收益。若 owner 仍要机制验证，下一步最小验证是
>    overscan 1/2/4 + 更快滚动看空白帧，以及用固定前台/设备卡状态的短 Paint/Layout/RasterTask trace
>    解释档位跳变；**不需要先查字形图集/瓦片**。这些建议本轮均未实施。

## 1　版本与固定条件

### 1.1 快照与变体

| 项目 | 值 |
|---|---|
| 产品 commit / tree | `f1630e0252bc4f6054f33adf46f40b464a3259e3` / `2151c50daf5d81fc033fff279928c211297b62b5` |
| 快照 archive SHA256 | `03997ef33d82db3cff7e98f3e225b4e5ac1f3de8926104758720f237787cec81` |
| 快照文件数 | 163（只读；每轮前后复算全部文件哈希） |
| 基线 client.js SHA256 | `5dbeba5d73755141c4c94b223a8325f4254e2b6200e3c6055df0b93092a8b309` |
| `B-overscan0` client.js SHA256 | `78c9af9650505db6db38126c2cc31d758b1ef2135297861b11a6b8dfe4a839cc` |
| `B-overscan128` client.js SHA256 | `732cd625976c36630cb3650057a51a382d0136a97fdff132e8b6da587bdda154` |
| 期望 main / 实际 main | `a9c398c` / `a9c398c`（运行前；worker 提交不影响产品树） |

候选只在可写快照副本的已构建 `client.js` 中替换一处常量（`variant.json` 记录改前/改后 SHA256、行号与前后行）：

```js
const LOG_OVERSCAN_ROWS = 8;   // 基线 B 原样
const LOG_OVERSCAN_ROWS = 0;   // B-overscan0
const LOG_OVERSCAN_ROWS = 128; // B-overscan128
```

- 锚点出现次数必须为 1，替换后必须只差这一行（`prepare.mjs` 断言）；其余 163 个快照文件与 `f1630e0` 逐字节一致。
- 产品仓库、`client-src`、测试、安装目录均未修改；`snapshot.json`、`snapshots/<label>/variant.json` 保留完整 diff/哈希。

### 1.2 固定条件（12 轮逐轮实测）

| 条件 | 值 |
|---|---|
| 窗口内容像素 | `1280×820`，`contentBounds`/`bounds` 均为 `x=320,y=110,w=1280,h=820`（12/12） |
| 页面 | `innerWidth/innerHeight=1280/820`、`devicePixelRatio=1`、`visibilityState=visible`；所有测量阶段 `hasFocus=true`（12/12） |
| 显示器 | 主屏 1920×1080，workArea 1920×1040，`scaleFactor=1`，单屏 |
| 图形后端 | ANGLE D3D11（`displayType=ANGLE_D3D11`、`glRenderer=ANGLE (AMD, AMD Radeon R5 430 … Direct3D11 …)`、`skiaBackendType=GaneshGL`、`inProcessGpu=false`、`sandboxed=true`） |
| GPU feature status | `gpu_compositing=enabled`、`rasterization=enabled`、`webgl=enabled`、`skia_graphite=unavailable_off`、`direct_rendering_display_compositor=disabled_off_ok` |
| 前台 | 启动后 `Page.bringToFront` + 壳 `focus()`；12 轮所有 `idle/empty-log/feed/top/scroll` 阶段均 `hasFocus=true`、`visible` |
| 日志输入 | 1000 行 × 80 字节（含 CRLF）；行高 27 px、日志矩形 `978×553.16`、字体 `12px/19.8px ui-monospace,…`、列宽 158 字符（12/12 一致） |
| 注入时长 | 1000 行实测 14.90–15.18 s（2 ms/行 + Host 处理）；UI 行数 1000 在注入结束后约 0.2 s 内到位（12/12） |
| 滚动轨迹 | `scrollTop=0` → 每 40 ms 固定 +270 px → 到底（98 步，max 26451）→ 停稳 2 s |

- 字体/行高/列宽/日志矩形另版本化在 `scripts/runtime-gpu-log-viewport/font-profile.json`；12 轮实测 `fontFamily/fontSize/lineHeight/rect/columns/rowHeight` 完全一致。

### 1.3 可见内容与轨迹一致性证据

同一循环内，只有 overscan 改变 painted 区间；可见区间、可见文本、字体/矩形/列宽/行高不变：

| 循环 | 状态 | base-ov8 painted | ov0 painted | ov128 painted | repeat painted | 可见区间 |
|---:|---|---|---|---|---|---|
| 1 | 顶部 | 0–29（29 行） | 0–21（21 行） | 0–149（149 行） | 0–29（29 行） | 0–21（21 行） |
| 1 | 底部 | 971–1000（29 行） | 979–1000（21 行） | 851–1000（149 行） | 971–1000（29 行） | 979–1000（21 行） |
| 2 | 顶部/底部 | 同上 | 同上 | 同上 | 同上 | 同上 |
| 3 | 顶部/底部 | 同上 | 同上 | 同上 | 同上 | 同上 |

- **可见文本 SHA256**：同循环 `base/ov0/ov128` 在顶部和底部完全一致（6/6 状态组）；`repeat` 与 `base` 不同（6/6）。
- **字体/几何**：`fontFamily/fontSize/lineHeight`、日志矩形、`data-dsl-log-columns=158`、`rowHeight=27` 在四组间完全一致。
- **滚动轨迹**：12 轮的 step 目标序列 SHA256 唯一、实际序列 SHA256 唯一（`1a9dd7…`）；98 步、max/targetEnd 均为 26451。
- **截图**：全部 1280×820；`base/ov0/ov128` 的像素差最大 **0.0013%**（14 个像素，位于 `[316,795,317,809]` 的窄竖线，疑似滚动条/焦点痕迹），日志内容区域逐像素一致；`repeat` 与 `base` 在日志区相差 6.52–6.66%，证明重复字符内容确实生效。
- **行数完整性**：每轮注入 `deliveredBytes=80000`、`injectedBytes=80000`，DOM 行数 1000；顶部 `paintedStart=0`、底部 `paintedEnd=1000`、最后可见行号 999；12/12 validation 通过。

### 1.4 运行清单与无效轮

矩阵为 3 个循环 × 4 个条件，循环间轮转顺序（拉丁方）：

| 循环 | 顺序 |
|---:|---|
| 1 | `base-ov8` → `ov0` → `ov128` → `repeat` |
| 2 | `ov0` → `ov128` → `repeat` → `base-ov8` |
| 3 | `ov128` → `repeat` → `base-ov8` → `ov0` |

- 12 轮全部退出码 0，逐轮 validation 通过；`run-order.json` 记录实际顺序、退出码、轮前后噪声。
- **2 个失焦无效轮**已归档到 `attempts/`，不进入 3 次重复：
  - 原 `ov0-r2`：`ready` 后窗口失焦（`focused=false`、`hasFocus=false`），底部 GPU 348.0 MiB；同配置重跑（前台 12/12 阶段 `hasFocus=true`）后底部 **317.5 MiB**。
  - 原 `repeat-r1`：`scroll-measure-end`/`run-end` 失焦；重跑后底部 318.4 MiB。
  - 这说明 GPU 读数对前台/渲染历史敏感，不能把单轮高值归因于 overscan；`replacements.json` 记录替换原因与原始值。

## 2　基线日志视口成本（B 原样，overscan 8）

### 2.1 阶段窗口

| 阶段 | 说明 | 汇总窗口 |
|---|---|---|
| idle | 会话已创建、尚未点击会话行 | 空闲末段约 5 s |
| empty-log | 点击会话行、空日志视口 | 停稳后 2 s |
| feed-settle | 注入 1000 行、UI 反映 1000 行后 | 停稳后 2 s |
| top | `scrollTop=0` 停稳 | 3 s |
| bottom | 固定步长滚到底、停稳 2 s 后 | 3 s |

### 2.2 逐条件中位（3 次中位；单位 MiB）

| 条件 | 阶段 | GPU 私有 | GPU 专用 | GPU 共享 | GPU 工作集 | renderer 私有 | 整树私有 | 整树工作集 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| base-ov8 | idle | 201.1 | 127.4 | 18.3 | 131.9 | 52.0 | 442.8 | 485.7 |
| base-ov8 | empty-log | 227.3 | 153.9 | 18.4 | 132.3 | 52.3 | 470.3 | 487.1 |
| base-ov8 | feed-settle | 262.7 | 188.4 | 19.4 | 137.6 | 111.5 | 557.2 | 548.9 |
| base-ov8 | top | 289.0 | 214.9 | 19.4 | 137.5 | 111.5 | 581.2 | 548.8 |
| base-ov8 | **bottom** | **318.2** [295.7–318.9] | **242.9** [220.2–244.4] | 19.4 | 137.8 | **109.2** [102.9–109.8] | **609.0** [584.7–610.2] | 546.9 |
| ov0 | bottom | 305.6 [293.4–317.5] | 231.2 [217.9–242.2] | 19.4 | 137.8 | 108.2 [103.5–108.9] | 594.6 [583.1–600.8] | 546.1 |
| ov128 | bottom | 327.2 [325.6–327.6] | 250.9 [249.9–252.2] | 19.4 | 138.3 | **133.5** [132.0–137.7] | **644.5** [636.7–650.8] | **572.4** |
| repeat | bottom | 318.4 [278.2–319.9] | 243.2 [203.2–244.9] | 19.4 | 138.3 | 108.1 [104.4–113.2] | 603.1 [566.0–605.6] | 546.6 |

- GPU 进程私有/专用在底部出现宽范围（base 295.7–318.9、ov0 293.4–317.5、repeat 278.2–319.9），是下文的档位跳变，不是 overscan 的稳定差值。
- GPU 工作集只有 131.9→137.8 MiB，远小于私有提交；专用显存与私有两套账不能相加。

### 2.3 条件增量（中位；单位 MiB）

| 条件 | idle→empty | **idle→feed（进入日志视口 +1000 行）** | feed→top | top→bottom | idle→bottom |
|---|---:|---:|---:|---:|---:|
| base-ov8 | +26.1 | **+64.1**（专用 +62.3） | +27.3 | +28.9 | +116.9 |
| ov0 | +27.2 | **+65.2**（专用 +62.3） | +27.3 | +26.6 | +105.6 |
| ov128 | +27.3 | **+64.2**（专用 +62.3） | +27.2 | +34.3 | +124.5 |
| repeat | +27.3 | **+64.0**（专用 +62.3） | +27.3 | +27.6 | +118.9 |

- **最干净的基线口径是 idle→feed**：四组 GPU 私有增量 63.99–65.16 MiB、专用 62.3 MiB，差异 ≤1.2 MiB；renderer 增量 59.5–60.6 MiB（ov128 71.2，见 §3）；整树 +115.7–119.9 MiB（ov128 +128.0）。这与既有 GPU 专项报告的日志视口条件增量 **47.9–66.2 MiB** 同量级（本轮落在上沿）。
- `feed→top`、`top→bottom` 的增量不是每个 run 都发生：它们对应一次或多次 **~26–33 MiB 的离散档位跳变**；base/ov0/repeat 都有 0 次或 1 次的 run，因此不能当作稳定的“滚动成本”。

### 2.4 GPU 档位跳变（机制未定位）

对每轮 idle-start 之后、scroll-measure-end 之前的逐 tick GPU 私有值，|Δ|≥15 MiB 记为一次跳变：

| 轮 | 条件 | 正跳变合计 MiB | 典型跳变阶段 |
|---|---|---:|---|
| base-ov8-r1 | base | 107.8 | idle-end +26.1；feed-start +28.6；feed-settle-end +25.5；scroll-start +27.6 |
| base-ov8-r2 | base | 87.8 | idle-end +27.3；feed-start +33.4；scroll-start +27.1 |
| base-ov8-r3 | base | 108.6 | idle-end +26.1；feed-start +26.1；top +27.3；scroll-start +29.1 |
| ov0-r1 | ov0 | 80.6 | idle-end +27.3；feed-start +27.3；scroll-start +26.0 |
| ov0-r2（重跑） | ov0 | 112.3 | idle-end +27.3；feed-start +26.1；top +26.1 等 |
| ov0-r3 | ov0 | 81.9 | idle-end +27.3；feed-start +27.3；top +27.3 |
| ov128-r1 | ov128 | 112.3 | idle-end +27.4；feed-start +27.3；top +26.1；scroll-start +31.5 |
| ov128-r2 | ov128 | 120.9 | idle-end +27.3；feed-start +32.1；top +27.3；scroll-start +34.2 |
| ov128-r3 | ov128 | 125.3 | idle-end +27.3；feed-start +36.5；top +27.3；scroll-start +34.2 |
| repeat-r1（重跑） | repeat | 116.4 | idle-end +27.3；feed-start +31.7；top +27.3；scroll-start +28.0 |
| repeat-r2 | repeat | 115.8 | idle-end +27.3；feed-start +33.2；top +27.3；scroll-start +28.0 |
| repeat-r3 | repeat | 59.0 | idle-end +27.3；feed-start +31.7 |

- 跳变发生在不同阶段，每轮 2–5 次；四组都能出现高/低档。**档位次数与 overscan 没有单调关系**。
- 失焦无效轮 `ov0-r2` 原值底部 348.0 MiB（比重跑高 30.5 MiB），说明前台/渲染历史本身就能改变档位。
- 本轮没有做 memory-infra/驱动级追踪，**档位机制未定位**；只把它当作测量噪声来源，不写成“设备卡成本”或“overscan 成本”。

### 2.5 帧与空白帧（12 轮）

| 条件 | rAF p50 | rAF p95 | max（3 轮） | >33 ms 帧数（3 轮） | 空白帧 | 缺行帧 | 断行帧 |
|---|---:|---:|---|---|---|---|---|
| base-ov8 | 16.7 ms | 16.8 ms | 17.0 / 16.9 / 16.9 | 0 / 0 / 0 | 0 | 0 | 0 |
| ov0 | 16.7 ms | 16.8 ms | 16.9 / 16.8 / 17.0 | 0 / 0 / 0 | 0 | 0 | 0 |
| ov128 | 16.7 ms | 16.8 ms | 17.0 / 33.9 / 49.7 | 0 / 2 / 4 | 0 | 0 | 0 |
| repeat | 16.7 ms | 16.8 ms | 17.0 / 17.0 / 16.9 | 0 / 0 / 0 | 0 | 0 | 0 |

- 固定轨迹（40 ms/270 px）下，**overscan 0 也没有空白帧**；默认 8 行的“防一帧空白”在这个速度下没有被观测到必要性。该检查只覆盖这一条固定滚动轨迹，不能外推到更快滚动或所有屏幕呈现。
- overscan 128 的 2/3 轮有少量 >33 ms 帧，但 p95 不变、方向不一致（r1 为 0 个），按本轮门槛**不判可重复帧退化**，列为未决项。

## 3　预渲染行数（overscan）变体：配对结果与重复性

### 3.1 配对差（variant − base-ov8；3 个循环）

| 指标（bottom 停稳） | base 中位[min,max] | ov0 配对差（r1/r2/r3） | ov0 信号 | ov128 配对差（r1/r2/r3） | ov128 信号 |
|---|---:|---|---:|---|---:|
| GPU 私有 MiB | 318.2 [295.7, 318.9] | −25.5 / +21.8 / −12.6 | 否 | +8.8 / +29.8 / +9.0 | 否（边界） |
| GPU 专用 MiB | 242.9 [220.2, 244.4] | −26.5 / +22.0 / −11.8 | 否 | +7.8 / +29.8 / +8.0 | 否 |
| GPU 共享 MiB | 19.4 | 0 / 0 / −0.4 | 否 | 0 / 0 / 0 | 否 |
| GPU 工作集 MiB | 137.8 [137.6, 138.6] | +0.7 / −0.4 / +0.1 | 否 | +0.4 / −0.2 / +0.7 | 否 |
| **renderer 私有 MiB** | **109.2 [102.9, 109.8]** | −0.9 / +0.7 / −1.0 | 否 | **+27.9 / +30.7 / +22.8** | **是** |
| browser 私有 MiB | 85.9 [81.5, 86.4] | −0.9 / −4.7 / −0.9 | 否 | −1.5 / −0.9 / −1.8 | 否 |
| Host 私有 MiB | 88.3 [83.0, 88.3] | +0.3 / +0.2 / −0.1 | 否 | +5.6 / +0.1 / −2.4 | 否 |
| **整树私有 MiB** | **609.0 [584.7, 610.2]** | −27.1 / +16.1 / −14.5 | 否 | **+40.6 / +59.9 / +27.7** | **是** |
| **整树工作集 MiB** | **546.9 [546.8, 547.6]** | −0.8 / −4.2 / +0.3 | 否 | **+29.7 / +24.9 / +21.8** | **是** |
| CPU（% 单核） | 10.0 [9.8, 18.3] | +8.6 / −9.7 / −0.3 | 否 | +6.1 / −7.3 / +1.4 | 否 |
| rAF p50 / p95 | 16.7 / 16.8 ms | 0 / 0 | 否 | 0 / 0 | 否 |
| 空白帧 / 缺行帧 / 断行帧 | 0 / 0 / 0 | 0 / 0 / 0 | 否 | 0 / 0 / 0 | 否 |

顶部停稳同样：renderer 私有 ov128 +11.3/+18.2/+10.6（信号），整树工作集 +13.5/+12.4/+12.4（信号）；GPU 私有 ov0 −23.7/+23.3/+3.5、ov128 +3.9/+23.7/+3.8，均不满足方向一致/范围不重叠，不判信号。

### 3.2 重复性判断

- **ov0 vs base：没有可重复的 GPU/整树收益。** 底部 GPU 配对差 −25.5/+21.8/−12.6（方向翻转），范围重叠；renderer/整树配对差也在 ±27 MiB 内翻转。失焦无效轮曾把 ov0 推到 348.0，重跑后 317.5，进一步说明单轮高低不是 overscan 效应。
- **ov128 vs base：GPU 私有/专用为“边界”而非稳健信号。** 三次配对均为正，底部范围 [325.6,327.6] 与 base [295.7,318.9] 不重叠，按 8 MiB 字面分辨率私有 +9.0 仅高出 1.0 MiB、专用 +8.0 未过门槛；但 base 自身 3 次范围 23.2 MiB，且 GPU 以 26–33 MiB 档位跳变，故本轮把它列为**弱上升信号、机制未明**，不作为可操作信号。
- **ov128 vs base：renderer/整树是稳健信号。** 配对差全部同向、范围不重叠、幅度 24–36 MiB，明显超过 8 MiB；顶部也复现。它的方向是“预渲染行越多，renderer/整树内存越高”，是成本，不是收益。
- **CPU 无信号**：四组底部中位 9.3–11.4%，范围 7.4–18.4%，方向不一致。
- **帧/空白帧无信号**：p95 全部 16.8 ms；空白/缺行/断行 0；ov128 仅偶发 >33 ms 帧，p95 不变。

### 3.3 预渲染行数确实只改了 painted 区间

| 状态 | base/ov0/ov128/repeat 可见文本 SHA | 字体/矩形/列/行高 | painted 差 |
|---|---|---|---|
| 顶部 | base=ov0=ov128；repeat 不同 | 完全一致 | base 29、ov0 21、ov128 149、repeat 29 行 |
| 底部 | base=ov0=ov128；repeat 不同 | 完全一致 | base 29、ov0 21、ov128 149、repeat 29 行 |

- 可见区间（不含 overscan）在四组都是顶部 0–21、底部 979–1000；截图 varied 三档像素差 ≤0.0013%。
- 因此底部 GPU/renderer 的差异不是“可见内容不同”或“字体不同”造成的；唯一变化是视口外预渲染行数。

## 4　重复字符 vs 不同字符（字形对照）

内容（同 1000 行、同行列/字体/80 字节，含 CRLF）：

| 内容 | 每行文本 | 字节 | 可见字符 | 字形 |
|---|---|---:|---:|---|
| varied（不同字符） | `B` + 8 位序号 + 空格 + 68 个 `x` | 80 | 78 | `B`、数字、`x`、空格 |
| repeat（重复字符） | 78 个 `A` | 80 | 78 | 仅 `A` |

- 同 overscan 8；`repeat` 的可见文本 SHA 与 base 不同（顶部/底部 6/6），截图日志区相差 6.52–6.66%，说明内容样式生效；字体/矩形/列宽/行高完全一致。
- 配对差（repeat − base-ov8，同 overscan 8，3 个循环）：

| 指标（bottom） | base 中位[min,max] | repeat 配对差（r1/r2/r3） | 信号 |
|---|---:|---|---|
| GPU 私有 MiB | 318.2 [295.7, 318.9] | −0.5 / +24.2 / −40.0 | 否 |
| GPU 专用 MiB | 242.9 [220.2, 244.4] | −1.3 / +24.8 / −39.8 | 否 |
| renderer 私有 MiB | 109.2 [102.9, 109.8] | −5.4 / +5.2 / +4.1 | 否 |
| 整树私有 MiB | 609.0 [584.7, 610.2] | −4.6 / +18.4 / −43.1 | 否 |
| rAF p95 / 空白帧 | 16.8 ms / 0 | 0 / 0 | 否 |

- 顶部同样无可重复差异（GPU 私有 +0.7/+24.3/−25.5，renderer −5.6/+5.7/+1.6）。
- **结论：重复字符没有降低 GPU 或 renderer 内存；差异方向不一致、范围重叠。两组字符集都很小，不能据此排除字形/图集因素，也不能把本轮的 GPU 差异归因字形/图集。** 字形对照只覆盖 overscan 8；overscan 128 + 重复字符未测（见 §5）。

## 5　信号、证据强度与未测项

| 结论 | 证据 | 强度 |
|---|---|---|
| 只改 overscan，GPU 进程私有/专用、共享、工作集无稳健可重复信号 | 3 组 ×3 次；idle→feed 增量 63.99–65.16/62.3 MiB（固定尺寸/负载下对 overscan 不敏感）；ov0 方向/范围不满足；ov128 底部仅 +9.0 私有/+8.0 专用（弱上升、机制未明，幅度与 23.2 MiB 档位范围同量级）；GPU 档位跳变四组都有 | **强（3 次重复 + 增量稳定）；ov128 底部为弱上升，不判稳健信号** |
| 进入日志视口 +1000 行的 GPU 增量约 64 MiB，与既有专项 47.9–66.2 同量级 | 12 轮 idle→feed 中位 63.99–65.16；专用 62.3 | **强（12/12 方向一致）** |
| 滚到底停稳的 GPU 读数有 26–33 MiB 离散档位跳变，每轮 2–5 次 | 逐 tick 序列；失焦无效轮 348.0 vs 重跑 317.5 | **强（现象）；机制未定位** |
| overscan 128 增加 renderer/整树内存 | 底部 renderer +24.4（+27.9/+30.7/+22.8），整树 +35.5（+40.6/+59.9/+27.7），整树工作集 +25.6；顶部 renderer +12.4 | **强（3 次配对同向、范围不重叠）** |
| overscan 0 vs 8 无可重复 GPU/整树收益 | 底部配对方向翻转、范围重叠；失焦轮与重跑差 30.5 | **强（3 次；方向不一致）** |
| 重复字符 vs 不同字符无可重复差异 | GPU/renderer/整树/帧配对方向不一致、范围重叠 | **中（3 对；仅 overscan 8；字符集小，不能排除字形/图集）** |
| 帧 p50/p95、空白/缺行/断行无差异 | 12 轮全部 16.7/16.8 ms、0/0/0 | **强（12/12）** |
| overscan 128 偶发 >33 ms 帧（2/4 个） | 2/3 轮；p95 不变、r1 为 0 | **弱/未决** |
| 档位跳变的具体分配器/触发源 | 未做 memory-infra/驱动追踪；未单独控制设备卡 | **未测/未定位** |
| overscan 128 + 重复字符、overscan 1/2/4、更快滚动、>60s soak、其他 DPI/GPU、真实设备 | 未做 | **未测/不外推** |
| 短 Paint/Layout/RasterTask trace | 未做（可重复信号不在 GPU/字形；按需项未触发） | **未测** |

- **信号指向哪一层？** 可重复信号只在 overscan 128 的 **renderer/整树**，对应“视口外预渲染行本身的 DOM/布局/渲染进程内存”；不在 GPU 进程私有/专用。本轮没有指向字形图集/瓦片的证据，但两组字符集很小，不能排除字形/图集因素。GPU 的 26–33 MiB 跳变是 **其他层/测量噪声**（前台/渲染历史敏感），本轮没有把它归因到 overscan。
- **是否需要下一步查图集/瓦片？** **不需要**。字形对照本轮无信号（字符集小，不能完全排除），且可重复信号不在 GPU；先查图集/瓦片不会解释 renderer 的 +24 MiB。若继续，先做 §6 的最小验证。
- **未测项**：>60 s soak、其他 DPI/窗口尺寸/GPU、真实设备/多会话、memory-infra/驱动分配器、设备卡隔离对照、overscan 128+repeat、overscan 1/2/4、更快滚动轨迹、截图之外的交互回归。

## 6　下一步建议（只建议，不实施）

### 6.1 本轮结论对应的动作

1. **不改产品，停止微调，保留默认 overscan 8。**
   - 降到 0：没有可重复的 GPU/整树收益；固定轨迹下也没有空白帧差异。
   - 升到 128：主要增加 renderer/整树内存（+24/+35 MiB；GPU 私有仅边界 +9 MiB、专用 +8 MiB），帧/空白帧没有收益，且 2/3 轮偶发 >33 ms 帧。
   - 默认 8 落在两者之间；本轮没有证据支持改大或改小。
2. **不把 `--disable-gpu-rasterization` / `--disable-gpu-compositing` 当产品修复**：它们只用于解释来源，本轮也没有使用。
3. **不削减保留历史、不关闭 GPU 加速、不改产品代码/测试/安装**。

### 6.2 若 owner 仍要继续，最小验证建议（未实施）

- **预渲染档位细化**：只加 `LOG_OVERSCAN_ROWS=1/2/4` 三档，同 1000 行、同字体/轨迹，3 次配对；看 renderer/整树是否随行数近似线性，以及 GPU 档位是否仍随机。
- **更快滚动**：把 270 px/40 ms 提高到 540 px/40 ms 或 270 px/20 ms，专门看 overscan 0 是否开始出现空白帧；这是判断默认 8 是否必要的最小实验。
- **GPU 档位机制**：只对 base/ov128 各 1 次跑短窗口 `Paint`/`Layout`/`RasterTask` trace，并固定前台与设备卡状态（可复用既有 hide-card 变体，但只作机制解释，不作产品候选）；不先做 memory-infra/驱动级追踪。
- **不需要**先查字形图集/瓦片：重复字符对照已排除字形相关性；可重复信号在 renderer/整树。
- 以上均未在本轮执行；本轮不生成候选、不改产品。

## 7　复跑方法与原始数据清单

### 7.1 复跑（Windows Node 24 / PowerShell 5.1）

```powershell
node scripts/runtime-gpu-log-viewport/prepare.mjs `
  --config scripts/runtime-gpu-log-viewport/config.json `
  --out C:\Users\Administrator\AppData\Local\Temp\skylight-gpu-log-viewport `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-log-viewport\deliverables\evidence\runtime-gpu-log-viewport `
  --runtime-perf scripts/runtime-perf `
  --node-modules C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-log-viewport\node_modules

node scripts/runtime-gpu-log-viewport/suite.mjs `
  --config scripts/runtime-gpu-log-viewport/config.json `
  --snapshots C:\Users\Administrator\AppData\Local\Temp\skylight-gpu-log-viewport `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-log-viewport\deliverables\evidence\runtime-gpu-log-viewport `
  --runtime-perf scripts/runtime-perf

node scripts/runtime-gpu-log-viewport/summarize.mjs --config scripts/runtime-gpu-log-viewport/config.json --evidence deliverables/evidence/runtime-gpu-log-viewport
node scripts/runtime-gpu-log-viewport/version-check.mjs --config scripts/runtime-gpu-log-viewport/config.json --repo . --evidence deliverables/evidence/runtime-gpu-log-viewport
node scripts/runtime-gpu-log-viewport/manifest.mjs --evidence deliverables/evidence/runtime-gpu-log-viewport
node --test test/encoding.test.mjs
```

单轮调试与 `--only`/`--keep-going` 参数见 `scripts/runtime-gpu-log-viewport/README.md`。

### 7.2 证据清单

`deliverables/evidence/runtime-gpu-log-viewport/`：

```
run-order.json                 计划/实际顺序、退出码、轮前后噪声、快照/变体摘要
replacements.json              2 个失焦无效轮的归档/重跑记录
snapshot.json                  快照/变体 commit、tree、archive、client.js 前后 SHA
snapshots/<label>/             .baseline-source.json、version-marker.json、variant.json
runs/<12 轮>/run.json          阶段、feed、滚动摘要、状态摘要、校验、截图元数据
runs/<12 轮>/samples.ndjson    逐 tick 逐 PID 采样（LF 规范化；原哈希记录在 samples.originalSha256）
runs/<12 轮>/scroll.ndjson     98 个 step 目标/实际 scrollTop、逐 rAF painted/visible 区间
runs/<12 轮>/log-states.json   各阶段完整视口状态（含可见行文本）
runs/<12 轮>/facts/*.json      主进程事实（display/window/GPU info/app metrics）
runs/<12 轮>/screenshots/*.png top/bottom CDP 截图
logs/<12 轮>.log               控制器 stdout/stderr
series/<12 轮>.csv             逐样本逐进程展开
attempts/                      2 个失焦无效轮原始数据（不计入配对）
screenshot-pixel-diff.json     varied/repeat 截图逐像素差（Pillow，补充证据）
summary.json / summary.md      窗口统计、配对差、重复性、内容/轨迹一致性、信号判定
version-check.json             产品树/快照/worker HEAD 核对
scripts-manifest.json          脚本/配置/共享脚本/报告哈希
sha256-manifest.json           证据包逐文件 SHA256（清单自身不列入）
manifest-verify.json           逐文件复算校验结果
report.sha256.txt              本报告 SHA256
```

- `sha256-manifest.json` 覆盖证据包文件（不含清单自身与校验器自身的 `manifest-verify.json`）；`manifest-verify.json` 逐文件复算 `bytes/sha256`，结果应为 `ok=true`、`problems=[]`。
- 报告 SHA256 以 `report.sha256.txt` 为准（报告正文不自我引用哈希）。
- 证据文本统一 LF（`samples.ndjson`/`shell-stderr.log` 原始为 CRLF，已在入库前转换；`run.json.samples.originalSha256` 保留转换前哈希，`lineEndingNormalized='CRLF->LF'`）。
- 2 个失焦无效轮保留在 `attempts/`，不进入 `summary.json` 的 3 次配对；这是“失败轮不静默剔除”的证据，而不是把失败写成通过。
- 编码守卫：`node --test test/encoding.test.mjs` 在提交内容上 **6/6 通过**，输出在 `deliverables/evidence/runtime-gpu-log-viewport/encoding-guard.txt`；产品路径 `git status` 为空，未修改产品代码/测试/配置/安装。
