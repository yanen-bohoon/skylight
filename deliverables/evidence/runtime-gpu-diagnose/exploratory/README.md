# 探索性单次对照（不属于 29 轮最终矩阵）

这些目录来自同一台机器、同一天、同一隔离夹具的**单次**补充实验，用于解释“设备状态卡为什么触发大块 GPU 光栅分配”和“日志视口的光栅增量是否按行增长”。
它们不是最终矩阵的重复确认数据；报告只在“组件/图层”与“证据强度”两节引用，并明确标注单次。

每个目录保留 `run.json`（含变体 CSS、改前/改后 `shell/window.html` SHA256、阶段、facts）与 `samples.ndjson`（逐 PID 原始采样），
部分目录带 `facts/`、`screenshots/`。变体只改可写快照副本的 `shell/window.html`（注入一段 CSS），产品 JS/数据未改。

| 目录 | 变体/用途 |
|---|---|
| hide-sidebar-single | `.sh-sidebar { display:none }` |
| hide-content-single | `.sh-content { display:none }` |
| hide-topbar-single | `.sh-topbar { display:none }` |
| card-visibility-hidden-single | `[data-sh-device-summary] { visibility:hidden }`（保留布局，不画） |
| card-height-zero-single | 卡片高度压 0 |
| card-bg-off-single | 卡片背景透明、圆角 0（文字/按钮仍在） |
| card-text-zero-single | 卡片文字 font-size:0（按钮仍在） |
| card-button-hidden-single | 只隐藏按钮（文字仍在） |
| card-opacity-zero-single | 卡片 opacity:0 |
| card-empty-single | 卡片保留布局，子元素全部 visibility:hidden、背景透明 |
| card-bg-only-single | 只画卡片背景，子元素全部 visibility:hidden |
| card-button-only-single | 只画按钮，文字隐藏 |
| card-no-span-no-button-single | 文字与按钮都隐藏 |
| layer-tree-single | `LayerTree` 域抓取（只有 4 个 1280×820 层，无卡片层） |
| device-subtree-styles-single | 设备卡子树计算样式（grid/无 transform/filter/backdrop-filter） |

结论只用于机制解释：卡片“被绘制”才触发；单隐藏背景/文字/按钮之一都不移除；隐藏全部子元素或 `visibility:hidden` 才移除。

## 日志补充（单次，B 版本）

| 目录 | 条件 | 稳态/阶段读数（GPU 私有 / 专用 MiB） |
|---|---|---|
| log-hide-card-single | 首屏前隐藏设备卡；打开会话；1000 行 | idle 201.8/129.1；feed-end **242.5/169.1**；hold 239.3/166.0；与 A r1 242.9/170.1 相同 |
| log-raster-off-single | `--disable-gpu-rasterization`；1000 行 | idle 66.3/23.8；feed-end **81.5/27.4**；renderer 仍到 112.8；证明 GPU 日志增量是光栅资源 |
| log-100-lines-single | 只注入 100 行 | idle 200.2/127.4；feed-end **265.0/190.9**；与 1000 行 r1 266.6/190.9 相同，renderer 只到 55.4 → 视口大小饱和，不按行累计 |
