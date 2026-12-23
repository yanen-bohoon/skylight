# B7-brand 证据：Skylight 品牌替换（item 144）

日期：2026-12-21（Asia/Shanghai）
分支：`rune-recon`；开工 HEAD：`35a3043`（B8 验收，工作区干净）。
平台：Windows 10.0.19044 x64 + WSL2 工作区；Rust `cargo 1.100.1`；Windows Node.js v24.15.0；
显示 1920×1080 @ 96 DPI（100%）。构建只用 `--target-dir D:\rune-target`。
边界：不 push、不合 main、不覆盖本机现有安装、不接真实硬件/串口/SSH/OpenOCD、无性能实验。
品牌包为外部素材（不可信数据）：只读取其中 SVG/PNG，未运行包内或同目录脚本；解包到仓库外新建目录，
用完即删。仓库只保留代码内嵌路径数据与必要证据，不新增图片/二进制资源或依赖。

---

## 1. 结论与数字

| 项 | 结果 | 证据 |
|---|---|---|
| 品牌实现 | 旧 `DSH` + `PANE` 胶囊替换为品牌包 CN-EN 词标（图形 + `明窗` + `Skylight`），全部由 SVG 路径数据在 Rune 矢量绘制 API 中绘制 | `../../app/src/icons.rs`、`../../app/src/display.rs` |
| 颜色 | 浅色 Ink `#1F2328`（= `tokens::light().text1`），深色 White `#FFFFFF` | §4 采样 |
| 布局 | 品牌行仍为 h40 / mt6 / pl16，host 状态胶囊保留；词标与胶囊间距 5→8 px，胶囊右侧余量约 90 px，无换行/挤压 | §3 |
| 版本选择 | **CN-EN 142×24 采用**；EN 104×24 已实现并保留为备用 | §3 |
| Rust 单测 | **75 passed / 0 failed**（新增 1 条品牌路径解析测试） | `cargo-test.txt` |
| 调试构建 | exit 0；既有 12 warning（无新增） | `cargo-build.txt` |
| 编码/架构守卫 | **37 passed / 0 failed** | `guards.txt` |
| 正式包重建 | **1045 文件 / 181,588,508 B**；`明窗.exe` SHA-256 `9f19ab31…d559a0dce9`，与 release 产物逐字节一致 | `package-build.json`、`package-manifest.json`、`package-build.log` |
| 包内启动 | 正常入口启动随包 Rune，`明窗 Skylight` + `HOST 已连接`，Host 由随包 `runtime\node.exe` 拉起 | `package-start.png`、`e2e/startup.json` |
| B7 包级 E2E | **87/87 checks passed**（隔离安装/卸载/回滚、MCP/CLI/ABI、既有数据） | `e2e/b7-e2e.json`、`e2e.log` |

复跑命令（Windows PowerShell / WSL）：

```powershell
# 构建/测试/守卫
Set-Location deliverables\rune-prototype\app
cargo test  --target-dir D:\rune-target
cargo build --target-dir D:\rune-target
Set-Location ..\..\..
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs

# 深浅色与 EN 对照（调试构建，--scene 是既有测试入口）
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-brand-shot.ps1 `
  -Exe D:\rune-target\debug\rune-skylight-prototype.exe -Scene idle `
  -Out deliverables\rune-prototype\evidence\b7-brand\shots\brand-cn-en-dark.png
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-brand-shot.ps1 `
  -Exe D:\rune-target\debug\rune-skylight-prototype.exe -Scene log-light `
  -Out deliverables\rune-prototype\evidence\b7-brand\shots\brand-cn-en-light.png

# 正式包 + 包内截图 + 包级 E2E
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-build-release.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-brand-shot.ps1 `
  -Exe 'D:\rune-b7-release\明窗 0.4.0 正式包\payload\明窗.exe' -WaitMs 9000 `
  -HomeDir D:\rune-b7-brand-home `
  -Out deliverables\rune-prototype\evidence\b7-brand\package-start.png
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-e2e.ps1 `
  -EvidenceOut deliverables\rune-prototype\evidence\b7-brand\e2e
```

EN 对照截图来自临时把 `brand_row` 切到 `icons::skylight_en(24.0, …)` 的调试构建，拍完已切回
CN-EN；提交代码只使用 CN-EN。

---

## 2. 实现

- `app/src/icons.rs`
  - `skylight_mark(size, color)`：品牌包 `Skylight-Ink.svg` 的 36 视框图形（1.8 描边 + 实心两层），
    路径原文照搬，描边随尺寸缩放。
  - `skylight_cn_en(height, color)`：按品牌包 `Skylight-CN-EN-*.svg` 的元素间距组成
    **图形 24 + 4 + 中文 34 + 6 + 英文 74 = 142×24**；图形为 24×24，中文/英文字标各用一个
    固定画布，路径按源 SVG 的 `translate(28 3.7)` / `translate(68 4)` 只烘焙 y 偏移，
    x 由画布定位承载，保持源文件的组内坐标不变。
  - 中文组沿用源的 1.65/1.25 描边、butt cap、round join；英文字标为填充路径，
    `g` 的镂空按源 `fill-rule="evenodd"` 绘制；图形描边为 1.8（在 24px 下即源 1.2px 视觉宽度）。
  - `skylight_en(height, color)`：EN 备用版本 **104×24**（图形 24 + 4 + 英文 76，右侧按源画布留白），
    以 `#[allow(dead_code)]` 保留，便于侧栏收紧时切换。
  - 新增单元测试逐条解析品牌路径，断言非空且每个子路径至少 2 点。
- `app/src/display.rs`：`brand_row` 用 `icons::skylight_cn_en(24.0, brand_color)` 替换旧
  `icons::brand` + `DSH` 文本 + `PANE` 胶囊；`brand_color` 仍是深色 `Color::WHITE`、浅色
  `t.text1`（`#1F2328`）。host 状态胶囊与整行高度/内边距/对齐不变。
- `app/src/tokens.rs`：删除只被旧品牌行使用的 `UI_18`、`BRAND_BADGE`，不保留死代码。
- `scripts/b7-brand-shot.ps1`（新增）：按 pid + 标题找窗口，先同尺寸居中、再置顶到前台，
  1:1 截取窗口后关窗；仅做窗口操作，不引入产品开关。用于本证据的全部实尺寸截图。

未新增图片、二进制资源、字体或依赖；品牌素材只在仓库外解包，仓库内只有上述路径常量与证据 PNG。

---

## 3. 版本对照与选择（实尺寸）

品牌行可用宽度：侧栏 302 − 左内边距 16 = 286 px；host 状态胶囊实测 47×18 px（`已连接` 态）。
两种版本实测（1920×1080 @100%，截图 1:1 像素）：

| 版本 | 词标画布 | 词标内容右缘 | 胶囊起点 | 词标→胶囊元素间距 | 胶囊右缘 | 胶囊右侧余量 | 结果 |
|---|---:|---:|---:|---:|---:|---:|---|
| CN-EN 142×24 | 142 px | x=164 | x=174 | **8 px**（可见白位 10 px） | x=220 | **90 px** | 采用 |
| EN 104×24 | 104 px | x=124 | x=136 | 8 px（可见 12 px） | x=182 | 128 px | 备用 |

- 坐标以窗口内容左上角为原点；词标元素起点 x=16，胶囊元素起点 = 16 + 画布宽 + 8。
- CN-EN 与胶囊的元素间距为 **8 px**，满足“不小于 8 px”；词标右缘源画布留白 0.4 px，
  截图阈值下可见白位 10 px；胶囊右侧仍有 90 px，远未换行/挤压，因此按“中文界面更完整”优先选择 CN-EN。
- 高度按品牌行 24 px 原尺寸绘制（行高 40、垂直居中并保留原有 1 px 下沉），未缩小或拉伸。
- 对照图：
  - `brand-compare-real-size.png`：CN-EN 与 EN 的 1:1 实尺寸并排（含胶囊与侧栏边界）；
  - `brand-compare-zoom3x.png`：同区域 3× 最近邻放大，便于核对字形；
  - `brand-vs-source-4x.png`：Rune 渲染与品牌包 `Skylight-CN-EN-White.png`（降至 1×）各放大 4×。

---

## 4. 清晰度、颜色与布局验证

- 真实 Rune 窗口截图（窗口 1296×828，含 DWM 透明边；内容 1280×820）：
  `shots/brand-cn-en-dark.png`（`--scene idle`，深色）、`shots/brand-cn-en-light.png`
  （`--scene log-light`，浅色）、`shots/brand-en-dark.png` / `brand-en-light.png`（备用版本对照）。
- 颜色采样（词标画布 142×24，核心实色像素计数）：
  - 深色：`#FFFFFF` 520 px，侧栏 `#1B1B1C`，对比度 17.21:1；
  - 浅色：`#1F2328` 520 px，侧栏 `#FFFFFF`，对比度 15.80:1；
  - 两主题核心像素数相同（520/520），说明几何与抗锯齿一致，仅按主题换色。
- 布局：品牌行上下与旧版一致（顶栏 40、行 mt 6、行高 40、词标 mt 1），新会话按钮、
  工作区标题、侧栏底部“设备管理”位置未变；host 状态胶囊宽度/位置随词标右移，但语义、颜色、
  点击/悬浮行为未改。
- 字号/尺寸：图形内容实测 16 px 高、词标字形 14–18 px、英文字标 24 px 画布内完整；1:1 截图下
  笔画边缘清晰，无发虚或裁切。`brand-vs-source-4x.png` 与源 PNG 逐部件对齐（图形 2–21、
  中文 28–61、英文 68–141，1× 坐标）。

---

## 5. 正式包与包级 E2E

- 用 B7 构建脚本重建：`D:\rune-b7-release\明窗 0.4.0 正式包`，1045 文件 / 181,588,508 B；
  `payload\明窗.exe` SHA-256 `9f19ab317758499044c14d50856adc92271bcfe2c45bf29563b162d559a0dce9`，
  与 `D:\rune-target\release\rune-skylight-prototype.exe` 逐字节一致。包内 `runtime\node.exe`
  SHA-256 仍为 `3331e1ff…`（与 §6.5 记录一致），生产 `node_modules` 19 个顶层包。
  构建时源码未提交，`package-build.json` 如实记录 `sourceHead=35a3043`、`sourceDirty=true`。
- 包内启动截图 `package-start.png`：正常入口（无 `--scene`/`SKYLIGHT_SOURCE`/`--instance`），
  隔离 `SKYLIGHT_HOME=D:\rune-b7-brand-home`，窗口显示 `明窗 Skylight` 与 `HOST 已连接`。
- B7 包级 E2E 复跑（隔离目录 `D:\rune-b7-install`）：**87/87 checks passed**，含
  包清单逐文件 SHA-256、隔离安装（1042 文件）、随包 Node 启动、MCP 17 工具、CLI、
  原生 ABI、既有数据原地读取、卸载保留数据、回滚恢复旧树（`e2e/b7-e2e.json`、`e2e.log`）。
  安装后的启动截图 `e2e/install-start.png` 同样显示新品牌与 `HOST 已连接`。

未验：未覆盖本机现有安装（授权禁止）；未在 125%/150% 等其它 DPI 实拍；未合入 main、未 push。

---

## 6. 文件索引

```
README.md                       本文件
shots/brand-cn-en-dark.png      CN-EN 深色实尺寸（采用）
shots/brand-cn-en-light.png     CN-EN 浅色实尺寸（采用）
shots/brand-en-dark.png         EN 深色实尺寸（备用）
shots/brand-en-light.png        EN 浅色实尺寸（备用）
brand-compare-real-size.png     CN-EN vs EN 1:1 对照
brand-compare-zoom3x.png        同上 3× 放大
brand-vs-source-4x.png          Rune 渲染 vs 品牌包 PNG（4×）
package-start.png               正式包 payload 正常入口启动截图
measurements.txt                实尺寸/颜色/布局/构建/包测量原始数值
cargo-test.txt / cargo-build.txt / guards.txt
package-build.log / package-build.json / package-manifest.json
e2e/                            B7 包级 E2E 原件（b7-e2e.json、install-start.png、startup.json 等）
e2e.log                          E2E 控制台输出
```

按报告 §6.6，`evidence/**` 仅留 `rune-recon` 分支，不随合入 main；正式包本体在
`D:\rune-b7-release`，不入库。

---

## 7. 清理项（owner 交付前自清口径）

本批产生的临时物已清理，仓库与 D 盘只保留交付物：

- 已删除品牌包解包目录 `C:\Users\Administrator\skylight-brand-extract-144`（仓库外临时目录）。
- 已删除截图中间产物 `evidence/b7-brand/shots/probe/`、`shots/probe2/`（PID/场景探测截图）。
- 已删除 `/tmp` 下的路径转写脚本、临时 PNG 与构建日志（`scale_path.py`、`xform_path.py`、
  `brand_paths.json`、`ypaths.json`、`brand-*.png`、`final-debug-build.log` 等）。
- 已删除隔离运行目录 `D:\rune-b7-brand-home` 与 E2E 的 `D:\rune-b7-install` 测试树。
- 未做按时间备份/归档；未遗留 `明窗`/`rune-skylight-prototype` 进程。
- 保留：`D:\rune-b7-release\明窗 0.4.0 正式包`（任务要求的正式包输出）、本证据目录、
  共享构建缓存 `D:\rune-target`（构建脚本规定使用，不属本次临时产物）。
