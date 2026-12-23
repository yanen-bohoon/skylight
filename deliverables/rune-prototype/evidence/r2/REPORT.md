# R2 整改报告：S2 视觉重新对照与差异修复 + S3 真实交互 + 最小终端回放

日期：2026-12-18（WSL 驱动，Windows 工具链：PowerShell 5.1 / Node v24.15.0 / cargo 1.100.1）
工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-recon`，分支 `rune-recon`，基线 `f04ac09`（R1）。
范围：只做 **S2（视觉重新对照/分类度量/真实差异修复）**、**S3（搜索、暂停、清空、复制、HEX/过滤、追尾、禁用未实现、最小终端回放）**；
S1 性能口径与 Standards 拆分按要求留后续批，未越界。
所有构建/测试使用 `cargo ... --target-dir "D:\rune-target"`；仅隔离夹具与 TEMP 目录，未合 main、未替换安装、
未接真实设备/私钥/生产数据、未重启/升级任何生产 Host。

证据根目录：`deliverables/rune-prototype/evidence/r2/`（旧 `evidence/p1p2..p5`、`r1` 全部保留未改）。

---

## 0. 结论速览（先看这一段）

- **S2 视觉差异修复**：按 0.4.0 源码 CSS/DOM 逐条重建令牌、字体、图标路径、盒模型与禁用/焦点态，
  并补齐 `img-diff.py` 的文字/非文字分类与掩膜并集口径（13 条 Python 单测通过）。
  - 整体 t8 差异（掩膜 `1142,0,138,40`）：9 个界面全部显著下降，例如 idle 2.42%→**0.30%**、
    设置深 6.87%→**0.71%**、设置浅 11.18%→**0.75%**、新建会话 5.38%→**0.46%**、
    设备抽屉 3.06%→**0.49%**、烧录中 11.55%→**4.57%**、活跃日志 9.46%→**5.11%**。
  - **整体闸门（≤2%）**：5 个界面通过（idle / settings / settings-light / new-session / device-drawer）；
    4 个日志密集界面 4.57%–5.22% **未过**，差异几乎全在字形子像素栅格（`text_changed` 占 93–98%）。
  - **非文字闸门（03 计划 §4.3，原复核记录引用 `:235`，暂定 ≤0.1%）**：4 个界面通过（idle 0.0573%、settings 0.0916%、
    new-session 0.0862%、device-drawer 0.0649%）；5 个界面略超（settings-light 0.1168%、
    log-active 0.1733%、flashing 0.1746%、log-light 0.1857%、log-scrolled 0.1895%），
    残差主要是图标抗锯齿/亚像素覆盖与控件边框 1px 覆盖差异，明细见 §1.3/§1.4。
  - **没有放宽任何暂定阈值**；是否修改暂定阈值（或把图标 AA 从非文字硬指标单列）**待 owner 明确**。
- **S3 真实交互**：搜索高亮（不筛选，对齐 0.4.0 `splitSearchText`）、暂停/继续（冻结可见行并继续累计待显示）、
  清空视图、复制（跨行、Ctrl+A 全文 1000 行、工具栏复制、滚动离开后冻结复制、2000 行溢出跨虚拟挂载复制）、
  HEX 字节视图、手动滚离关闭 `auto_scroll`/回底恢复追尾、未支持动作全部禁用并标注「原型未实现」。
  全部有定向脚本回放与断言证据（headless `--tree` + 真实窗口 `--window-script` 剪贴板）。
- **S3-13 最小终端回放**：交付固定 `host/terminal-screen.js` 的 `TerminalScreen` 快照录制
  （`app/fixtures/terminal-screen-recording.json`，可复跑生成脚本）、`terminal-replay` 场景、
  文本断言与像素断言均 PASS；**完整终端能力（PTY/VT 解析/输入/altScreen/SSH 页）明确延期**，不宣称已实现。
- **验证**：cargo 29 passed；readonly 4 passed；overflow 1 passed；python img-diff 13 passed；
  Node 10 / 6 / 65 / 50 passed；`npm test` 结果见 §4（既有 4 红，无新增红）。

---

## 1. S2 视觉重新对照与修复

### 1.1 审查原文 → 处理

| 复核要求（rune-review-72916 / Skylight-joint-review-122） | 处理 |
|---|---|
| 参考可能处于 hover/focus，首先是不配对状态，不能直接怪字体 | 逐界面核对指针/hover/focus/选中/滚动/主题/画布/数据并统一：见 §1.2 探测表（全部 MATCH）。 |
| 修真实差异（非字体）：新会话按钮纯色区 1520px、图标/字重/基线；恢复真实图标路径 | 见 §1.2 修复清单；所有图标改为 `glyphs.js`/`window.html` 原文路径（含多路径/填充/非缩放描边），不是近似图形。 |
| 文字与非文字分开统计；非文字 ≤0.1% 硬指标；文字差异逐项可解释 | `img-diff.py` 新增 `--tree/--text-box/--text-pad/--text-mask-out/--max-nontext-ratio`，输出 TEXT/NONTEXT 分组；每界面保存 `text-breakdown/*.txt` 与 `nontext-breakdown/*.txt`；结论见 §1.3/§1.4。 |
| `img-diff.py:59` 多块掩膜重叠会重复扣分母；补重叠/全遮/越界测试；热图口径与文档一致 | 掩膜改位图并集计数；新增 13 条单测；热图实现改为「相同像素压暗原图 20% + 不同像素纯红」，与文档一致。见 §1.5。 |
| 复验命令必须如实跑；不得自行放宽阈值；仍超就如实报 | 专家命令在 idle 上 exit 0（0.2985%，原 2.4228% exit 1）；其余界面度量见 `metrics/`。阈值未改；未达标项如实列出并附拆解。 |
| 重拍/重算更新 evidence（新 r2 目录为主） | 所有 9 场景重拍至 `proto/`，并排/热图/文字掩膜/度量在 `side/ diff/ textmask/ metrics/`；旧证据保留。 |

### 1.2 统一对照状态（复核 S2-1）

- 画布：参考与原型均 1280×820、DPR1、scale1、深/浅主题按场景一致。
- 状态：静态场景 headless 不注入指针事件；参考图逐点核对为**默认/选中/焦点**状态而非 hover：
  - 新会话按钮：参考纯色 RGB(67,69,74)=`#43454A`（`--sh-bg-4` 默认），不是 hover `#353638`；浅色 (233,237,242)=`#E9EDF2`；
  - 选中会话行：两侧均为 `interactive-hover` 8% 白叠加色 `(45,45,46)` / 浅色 `(241,241,242)`；项目行保持侧栏底 `(27,27,28)`；
  - 设置：弹层 `(44,44,46)`、选中外观卡 `(67,69,74)`；浅色 `(245,246,247)`、未选中卡 `(235,238,242)`；
  - S04/S05/S12：发送输入框为**焦点态**（1px 主色边框 `(122,170,255)` / 浅色 `(37,99,235)`），原型 `send_focused=true` 与之配对；
    其余输入/按钮为默认态；
  - 滚动：S04 顶部（首行 B00000000，`下方还有 979 行 · 跳到底部`）、S05/S12 底部（`上方还有 979 行`，B00000999 在底）；
  - 数据：夹具同形 1000 行（78 字符/行）；S10 参考显示 `RX 78 B/s`，原型场景显式设 `rx_bps=78`（原 0）；
  - 主题：S07/S01/S04/S05/S08/S09/S10 深色；S11/S12 浅色。
- 证据：`state/probes.txt`（49 个像素探针全部 MATCH，delta 0–1）、`state/data-and-controls.txt`
  （各场景挂载行/首末行/提示条/控件与 78 B/s 数据）。

### 1.2.1 真实差异修复清单（非字体类）

1. **令牌与字体**（`app/src/tokens.rs`）
   - 区分面板/壳语义色：面板 `success_ink` 深 `#67D690` / 浅 `#1C6232`（68% 状态色 + 32% 一级文字）；
     壳芯片 `shell_success_ink` 深 `#4ED17E` / 浅 `#166534`；`accent_ink` 深 `#A3C4FE` / 浅 `#234FAD`；
     修正 `warn_soft` 等面板 12% 与壳 14% 的区别（原都写成 14%）。
   - 字体栈改为本机实际命中的 `Microsoft YaHei` / `Consolas`（参考栈里 Inter/HarmonyOS/PingFang、
     Cascadia/JetBrains 均未安装；Rune 会以内置 Inter 兜底导致拉丁字形宽度偏离，见 `text-breakdown/`）。
   - 按 CSS 补齐字阶（UI 11/12/13/14/16/18、mono 11/12、紧行高徽标/切换钮）。
2. **图标路径**（`app/src/icons.rs`）：全部换回参考 SVG 原文并按元素尺寸缩放描边
   （`stroke-width * size / viewBox`）：新建会话 `NewChatGlyph`（16×16、1px）、空态 `TerminalGlyph`
   （24 视框、42px、1.8、opacity .45）、品牌 36 视框四层路径、`SerialLogIcon`、文件夹开/合两态、
   `Search/History/FolderPlus/Settings(滑杆)/Copy/Pause/Play/Clear/Filter/Close/Chevron/LayoutCycle/
   DeviceToggle/Theme(浅/深/跟随系统)/TriDown`。原近似图形全部移除。
3. **壳层布局**
   - 顶栏：`padding 0 12`、`gap 12`；切换键 28×28@x12、图标 17px/1.7；设置文字键 26px、`padding 0 12`、14/20。
   - 侧栏：`width 302`、右边 0.5px `border-l1`、顶部 6px 内边距；品牌行 40px、左内边距 16、`gap 5`，
     品牌图标整体下沉 1px（`translateY(1px)`）；`PANE` 徽标 18px 高、`padding 0 7`、r4、11/700、tracking .08em；
     主机芯片 18px 高、`padding 0 7`、r9、11/500、`margin-left 2`、壳 success ink。
   - 新会话按钮：`277×38 @ x12,y92`（原 286×38 贴边）、r12、`#43454A` 底、0.5px `border-l3`、
     图标 `NewChatGlyph` 16、文字 14/500/22、`gap 6`。
   - 侧栏段头 36px、左 20/右 13、`工作区` 14/400 `text-3`、三图标键 28×28 间距 4；
     侧栏底部 36px 行：设备键高 36 r12、布局圆键 36×36、r18、0.5px `border-l3`。
4. **内容区**
   - 设备状态卡：满宽 95px、r12、0.5px `border-l1`、`padding 8 13 9`、标题 13/500、副标题 13/400；
     重试键 30px 高、0.5px `border-l4`、r8、13px 文字（`.dsl-panel button` 继承 13px 的真实效果）。
   - 空态终端图标 42px / 描边 1.8 / `text-3` / opacity .45，居中并上移 1px（`pb2`）。
   - 标签栏 41px（含 0.5px 底线）、激活 tab 30px 高 r8 `#353638` 底 0.5px `border-l3`、
     2px 主色下划线在 167–168 行、名称截断为 8 字符+…（`BENCH-SI…`）、关闭键 24×24 图标 11。
   - 动作行 34px（含 0.5px 底线）：RX/行数为 12px（粗体值）；自动滚动/HEX 开关按参考实际渲染
     12/400（CSS `.dsl-panel button{font:inherit}` 覆盖 11px 规则）与 23px 高、24/65/41px 宽；
     HEX 未按 r.55 透明度、按下态颜色/边框混色；搜索框 240×26 r8 0.5px `border-l4`、`padding` 与 13px 图标；
     过滤摘要 67×25；复制/暂停/清空键 25×25、图标 14。
   - 日志：视口 `#232324` + `padding-bottom 4`（修复底部行整体错位）；行高 27px、`padding 0 10`、
     0.5px 行底线、12px Consolas；上下提示条 20px，**底部提示是 button → 实际 13px/20 UI**（按 `.dsl-panel
     button{font:inherit}` 修正，宽度 173px 与参考一致）；滚动条宽 10、滑块 6×11 `#9F9F9F`。
   - 发送栏：37px（0.5 顶线 + 36 内容）；输入 28px、焦距 1px 主色/默认 0.5px `border-l4`、
     placeholder 12px UI 且垂直居中（Rune 输入框顶部对齐，用 padding 修正）；模式段 73×28、
     选中键 35×24 带 0.5px 外环阴影；CRLF/UTF-8 下拉 62×28、13px（panel select 继承 13px）、实心主色下拉三角；
     发送键 42×28、13px、`padding 0 8`。
   - 烧录中：顶部横幅 30px、`warn 12%` 底、下边线 `(125,88,27)`；源行 `烧录` 标签 18px 高 `success 12%` 底+
     `success_ink`、MONO 12/600/18；workflow 行 agent 9% 底；禁用态发送输入/下拉整体 opacity .7、
     发送键 `(51,59,75)` 底（对齐参考 disabled 颜色）；工作流行/烧录行布局与参考对齐。
   - 设置弹层：屏幕居中 `y92`、总高 636、r28、三项 elevation prominent 阴影（0.5 描边 + 3/8/4% + 0/20/5%）；
     头部 30px/mb10、关闭键 30×30 图标 17；外观段 `padding 16 0 17` 底 0.5px **`border-l2`**（原 l1），
     三卡 81px 高 r20、选中/未选中/悬停色与 20px 内边距、文字 13px（同 button 继承）；
     字段 `156px + 8 + 1fr`、控件 29px、0.5px `border-l4`、r8；输入/占位 13px UI 且垂直居中；
     复选框按原生外观复刻（13px 暗 `#99C8FF`+深勾、浅 `#0075FF`+白勾；14px 守卫用主色 `#7AAAFF`/
     `#2563EB`；未选暗 `#3B3B3B`/`#858585`、浅白底 `#767676` 边）；守卫段上边线 + 标题/选项顺序
     **文字在前、复选框在后**，`gap 6 / 14`；footer 移出 body（`margin-top 10`），保存键 13px、
     `padding 0 11` 宽 74。
   - 遮罩：`backdrop_blur(2.0)` + `scrim`（CSS `backdrop-filter: blur(2px)`）——参考在遮罩下确实有
     2px 背景模糊（新会话按钮/顶栏/内容边框在 S07/S11 被抹开）；不加模糊会整片偏差。
   - 新建会话卡：285×162、外 0.5px 主色、r12、`pt 1`（补偿 Rune 边框不占布局）、头 45px `#2C2C2E` 底+
     半透明线、下 8px 间距；卡内 18px 图标、文字与参考 x/y 对齐；取消键 30px、13px 字。
   - 设备抽屉：`x6,y452,289×320`、r16、`border-l3` 外框 + 内部 0.5px `border-l2` 内环、`shadow-1`
     （y8/24/35%）与 `padding 5`；复刻参考里 `.sh-device-pane` 未解析 `--dsl-*` 的真实形态
     （透明底/无项边框/无点、继承 14/20 标题与 12/20 端点、11/500 动作文字）。

### 1.3 文字 / 非文字分类与前后对比（S2-3）

**分类方法（已在工具与 `metrics/*.txt` 固化、可复验）**：
- 文字区 = `--tree` 中带非空 `text` 的元素的 `(rect.x, rect.y, textSize.w, textSize.h)` 按 1px 外扩的并集；
  `role=textbox` 且 `textSize.w>0` 的输入框按 `x+8`（`.dsl-input` 内边距）与垂直居中定位；
  `text_input` 的 placeholder 不在 `--tree` 文本节点里，按固定字形框显式传入 `--text-box`
  （log-active/log-scrolled/log-light：搜索 `906,183,100,18`、发送 `312,791,110,20`；
  flashing：`905,214,102,18`、`312,791,162,20`；settings/settings-light：`544,571,44,20`）。
- 非文字区 = 窗口有效像素 − 掩膜并集 − 文字区并集（**图标属于非文字区**，因此图标形状/颜色差异会被计入）。
- 掩膜并集：`--mask 1142,0,138,40` 按字节位图计数（重叠不重复扣、裁剪越界）。

**t8 前后对比（同一最终工具/同一分类口径；before = 整改前 `evidence/p3/proto-*.png`，after = `evidence/r2/proto/`）**：

| 场景 | 整体 before | 整体 after | 文字 changed before→after | 非文字 before | 非文字 after | 整体≤2% | 非文字≤0.1% |
|---|---:|---:|---:|---:|---:|:---:|:---:|
| idle (S01) | 2.4228% | **0.2985%** | 4776→2524 | 1.9829% | **0.0573%** (593/1,034,699) | PASS | PASS |
| log-active (S04) | 9.4555% | **5.1091%** | 63600→52015 | 4.4227% | **0.1733%** (1328/766,515) | FAIL | FAIL |
| log-scrolled (S05) | 8.9934% | **5.0052%** | 61344→50927 | 4.3605% | **0.1895%** (1331/702,202) | FAIL | FAIL |
| settings (S07) | 6.8666% | **0.7052%** | 16700→6437 | 5.3938% | **0.0916%** (926/1,010,561) | PASS | PASS |
| settings-light (S11) | 11.1840% | **0.7523%** | 16246→6675 | 9.8964% | **0.1168%** (1180/1,010,561) | PASS | FAIL |
| new-session (S08) | 5.3785% | **0.4620%** | 8979→3936 | 4.5805% | **0.0862%** (888/1,030,031) | PASS | PASS |
| device-drawer (S09) | 3.0585% | **0.4876%** | 6788→4423 | 2.4416% | **0.0649%** (668/1,028,793) | PASS | PASS |
| flashing (S10) | 11.5520% | **4.5717%** | 66440→46475 | 7.1980% | **0.1746%** (1257/720,017) | FAIL | FAIL |
| log-light (S12) | 8.5363% | **5.2171%** | 62361→53167 | 3.5507% | **0.1857%** (1304/702,202) | FAIL | FAIL |

- `metrics/SUMMARY.txt` 为机读汇总；每场景完整输出含 `MAX_DELTA/MEAN_DELTA/TEXT_*/NONTEXT_*` 与退出码。
- **文字差异拆解（逐项可解释）**：`text-breakdown/<scene>.txt` 对每个文字元素给出 changed/box、参考与候选的
  字形 ink bbox、核心色；结论：
  1. **主要项 = 同几何、同字体、同字重的子像素栅格差**。例如日志行：参考/候选 `rect/textSize` 完全相同
     （`x312, 514.63×18`，Consolas 12），字芯颜色均为面板成功绿系（`#67D690` / 浅 `#1C6232`），
     差异集中在 ClearType 彩色边纹/覆盖范围（每行 1778 px、最大通道差 234）。用 Rune 的
     `--font-smoothing` 全部模式对比（`clear-type/direct-write/windfoil-chromium/windfoil/windfoil-rgb/slug/hinted-gpu`），
     **ClearType 已是差异最小**（例如整图 text_changed 51,818 vs 其余 ≥55,783），保留 ClearType。
     这类差异不能也不应通过放宽阈值掩盖。
  2. **中英文回退宽度 / 内联布局**：原字体栈含未安装的 Inter/Cascadia 时 Rune 用内置 Inter 导致拉丁字形偏离；
     已切到本机实际命中的 Microsoft YaHei/Consolas，仍残留 1px 级 advance/baseline 差
     （如 `… 上方还有 979 行` 参考 y213–224 vs 候选 y215–225；`新建会话` 左边界 1–2px；
     设备抽屉 11px/500 动作文字 `连接/删除` 略宽 2–4px；`PANE` 徽标字比参考高 2px；
     `设备状态` 500 字重 1px 基线；`100000` 数字框 13px 光栅差异）。均为可定位的字形度量差，
     非控件缺失/错位（所有结构的矩形误差在 ±1–2px，见 `state/probes.txt` 与 tree）。
     `text-breakdown/*.txt` 用 t25 ink 口径逐元素列出差异：`flagged structural` 在各界面为
     idle 0、settings 2、settings-light 2、new-session 2、device-drawer 8、log-active 27、
     log-scrolled 28、log-light 31、flashing 24；其成因分两类已逐个核对：
     (a) `BBOX_DELTA>1` 均为字形 1–2px 垂直/字宽基线（如 `… 上方还有 979 行`、`新建会话`、`取消`）；
     (b) `CORE_COLOR_DIFF` 的 `core` 是框内「最常见的非背景像素」而非设计字色：参考 Chromium 用
     LCD 子像素彩边（如设备抽屉 COM20 区出现 `(249,237,198)` / `(136,44,46)` / `(44,135,198)` 等彩边），
     候选为灰度覆盖（`(149,149,151)` 等）；两侧最亮/实心字色均为同一 `#F9FAFB`/`#67D690` 设计色，
     无设计字色缺失。参考与候选的 `rect/textSize` 与控件几何完全相同。
     这是渲染方式差异而非「字体」一词可概括的——逐元素证据见各 `text-breakdown/`。
  3. **placeholder**：原被归到非文字区（`926+384px` 等）；现已按固定字形框单列为文字区。
  4. **非文字残差拆解**：`nontext-breakdown/<scene>.txt`。以 log-active 为例 1328px：
     顶栏切换图标 117、项目文件夹 90、复制 89、暂停 76、清空 75、历史 64、过滤 56、
     模式段左缘 54、设备图标 51、侧栏搜索 46、文件夹加号 44、下拉三角 43×2、
     品牌徽标/芯片边缘 ~100、其他图标/边角 <30 若干；**几何/纯色块/文字排版残差≈0**
     （idle/settings/new-session/drawer 已过闸；其余仅图标 AA/亚像素与 1px 控件边缘）。
     是否把「图标 AA 覆盖差」仍按 0.1% 硬指标要求、或微调阈值/口径，**需 owner 拍板**；
     本批没有自行放宽。

### 1.4 img-diff.py 修正与单测（S2-4）

- 掩膜实现改为 `bytearray` 位图：`build_mask` 对每个块裁剪到画布（`w/h<=0` 或完全越界忽略），
  置位并集，`masked` = 位图 1 的个数——多块重叠不再重复扣分母。
- 新增 `--tree`（文字框，textbox 输入值用 +8px/垂直居中）、`--text-box`、`--text-pad`（默认 1）、
  `--text-mask-out`、`--max-nontext-ratio`；输出兼容原 `SIZE/TOTAL/CHANGED/RATIO/...` 行并追加
  `TEXT_*`/`NONTEXT_*`；`--max-ratio` 仍为整体闸门，`--max-nontext-ratio` 给了才参与退出码。
- 热图：`write_heatmap` 现在严格按文档——不同像素标纯红 `(255,0,0)`，相同像素取参考图压暗到 20%。
- 测试：`scripts/test-img-diff.py` 13 条全部通过（重叠掩膜并集、重复块、越界裁剪、零/负面积忽略、
  坏掩膜报错、全遮分母 0、文字/非文字分区、掩膜优先于文字框、尺寸不一致、textSize/pad 提取、
  热图口径、CLI 退出码 0/1/2 与掩膜输出）。输出：`tests/python-img-diff.txt`。

### 1.5 专家复验命令实跑（S2-5）

```
python3 scripts/img-diff.py screenshots/S01-main-dark-empty-0.4.0.png evidence/r2/proto/idle.png \
  --threshold 8 --max-ratio 0.02 --mask 1142,0,138,40 --out evidence/r2/diff/expert-idle-diff.png
```
结果（`metrics/expert-command.txt`）：
`CHANGED 3117 / 1044080 = 0.2985%`，`EXIT 0`（整改前 25,296 = 2.4228%，exit 1）。
**说明**：该命令只带整体 `--max-ratio 0.02`；非文字闸门需配合 `--tree/--text-box`（见 §1.3）。
其余界面按附录命令全部重跑并保存 `diff/`（热图）、`textmask/`（文字区掩膜）、`side/`（并排）。
**未放宽阈值**；未过项与原因见 §0/§1.3，**待 owner 明确暂定阈值/口径**。

---

## 2. S3 真实交互

> 交互脚本（可在 `scripts/r2-interaction-*.json` 与 `evidence/r2/interactions/scripts/` 找到）均为回放用 JSON：
> `a) headless --script` 验证状态/tree/snap；`b) --window-script` 验证真实窗口剪贴板（PowerShell `Get-Clipboard`）。
> 所有断言输出在 `interactions/*-assert.txt` / `clipboard-*-summary.txt`；剪贴板全文保存。
> 一次真实窗口 4s 脚本后强制关闭本次启动的原型进程，不涉及 Host。
> **回放场景映射（复验用）**：`pause`/`resume`/`follow-off`/`follow-back` 用默认启动态
> （活跃日志 + 每 350ms 追加，不带 `--scene`）；`search`/`hex`/`clear`/`freeze-roundtrip`/`crossline`
> 用 `--scene log-active`；`copy-overflow-all` 用 `--scene log-overflow`；真实窗口复制脚本用
> `--scene log-active`（overflow 用 `log-overflow`）。headless 命令形如
> `exe [--scene S] --script <json> --snap out.png --tree out.json --size 1280x820 --scale 1 --settle`。

### S3-7 搜索（`main.rs:1200–1221` 只写入 `s.search`）
- **处理**：输入 `s.search.text` 在每个日志行上做**大小写不敏感、trim 后**的匹配（与 0.4.0
  `splitSearchText` 相同：不筛选、只高亮）；用 Rune `TextHighlight::new(range, warn24%)` 以绘制高亮
  （不拆分 text 节点，保证选择/复制仍是一整行文本）。
- **证据**：`interactions/search.*`、`search-assert.txt`：输入 `B00000002` 后仍有 62 个挂载日志行
  （0 行被过滤），树中出现 1 个高亮 mark（文本 `B00000002`、底色 `#f59e0b3d`），第 3 行
  （y264..290,x312..460）中满足 `r−b>10 且 g−b>10` 的暖色命中底色像素 451 个（预期 >0）。
  修复前 `s.search` 不参与任何渲染。
- **边界**：仅对已挂载可视行生成 highlight（虚拟窗口内）；未做 0.4.0 的“搜索无结果”计数/跳转。

### S3-8 暂停 / 继续 / 清空 / 工具栏复制
- **处理**（`pane-pause`、`pane-clear`、`pane-copy` 增加 `on_press`）：
  - 暂停：`paused=true`，保留 `lines`，新增 `pending_count`；`visible_count = lines.len()-pending`
    冻结可见行；后续 `append`/Host 追加只增加 `pending_count`；按钮图标换 `Play`、label 换「继续日志」；
    头部「N 行」按 0.4.0 `session.lineCount` 语义显示缓冲总行数（含待显示行）。
  - 继续：清除 pending，全部行恢复可见；触发重建。
  - 清空：清空 `lines`/pending、视图滚动位置与复制状态，`next_seq` 保持单调（不重置行号）。
  - 复制：工具栏按钮 `tx.copy(copy_payload())` 复制可视行以 `\n` 连接并显示「已复制。」（见 S3-9）。
- **证据**：`pause-assert.txt`（2s 后 label=继续日志、最后可见行仍 B00000999、头部计数 1,008）、
  `resume-assert.txt`（label=暂停日志、最后可见 B00001007）、`clear-assert.txt`（日志行 0、计数 0）、
  单测 `pause_freezes_visible_rows_and_resume_releases_pending` / `clear_resets_view_but_keeps_sequence_monotonic`。
- **边界**：0.4.0 暂停时“待显示 N 条”在空态/摘要上的文案未单独渲染（非空时按 0.4.0 只换图标/按钮语义）；
  工具栏复制不追加时间戳（夹具无 hostTime）。

### S3-9 复制（跨行 / 跨虚拟挂载 / Ctrl+A 全文 / 滚动选择冻结）
- **处理**：
  - 日志 `log-rows` 容器 `.selection_group(true)`；视口 `.freeze_while_selected(true)`；
    每行 text `selectable(true)`；行 key 改为稳定 `log-row-{seq}`（内层旧下标 key 移除），
    虚拟 key 为 `log-{seq}`，额外行 `log-workflow` / `log-flash-{percent}`。
  - 容器 `.virtual_document_copy(log_revision, …)`：按逻辑 `(row_index, byte_offset)` 拼全文，
    跨未挂载行不构建中间行；`log_revision` 在追加/清空/snapshot 时递增。
  - 工具栏复制与 Ctrl+C 均走模型文本，无行号/ANSI 污染。
- **证据**（含真实窗口剪贴板）：
  - 跨行拖选：headless `crossline-headless-assert.txt` 选中 3 行；真实窗口
    `clipboard-crossline.txt` = 158B/3 行（`000 xxxx…`、`B00000001 …`、`B00000`）。
  - Ctrl+A：`clipboard-selectall.txt` = 78,999B/**1000 行**（B00000000…B00000999），与模型全文一致。
  - 工具栏复制：`clipboard-toolbar.txt` = 78,999B/1000 行（sha256 同 Ctrl+A）。
  - 滚动冻结：拖选后滚轮离开视口再 Ctrl+C → `clipboard-freeze-scroll.txt` 仍为选中时的 158B/3 行；
    `freeze-roundtrip-assert.txt` 滚离再回底后 3 个选中元素文本完全不变。
  - 跨虚拟挂载/溢出：`log-overflow`（2000 行）Ctrl+A+Ctrl+C = 157,999B/2000 行（B00000005…B00002004）。
- **边界**：`virtual_document_copy` 的 revision 在内容变化时使跨未挂载行的旧选择失效（文档约定）；
  冻结复制证据覆盖“滚动移出后复制”（已挂载选择快照），未对“选择期间发生溢出驱逐”的性能/一致性做单独回放。

### S3-10 HEX / 过滤
- **处理**：`HEX` 开关实现真实本地视图：每行按 UTF-8 字节输出小写十六进制、空格分隔、2048 字节截断加 `…`，
  颜色 `accent_ink`；按下态绿框/绿字；再次点击还原。`过滤` 按钮禁用并标「过滤（原型未实现）」（浮层属未实现）。
- **证据**：`interactions/hex.*`、`hex-assert.txt`：首行显示 `42 30 30 30 30 30 30 30 30 20 78…`
  （`B00000000 ` 的 UTF-8 字节）；单测 `hex_view_formats_utf8_bytes_like_reference`。
- **边界**：HEX 视图下选择复制走模型原文（0.4.0 对 hex 行另有copy处理，本原型最小实现按模型文本）。

### S3-11 追尾（`on_at_bottom` 空回调）
- **处理**：`log` 视口 `.on_at_bottom(|s, at| …)`：首次布局只记录基线（不破坏 S04 顶部/药丸激活态）；
  状态变化时：滚离底部（`at=false`）且 `auto_scroll` 开 → `auto_scroll=false`、`pin_bottom=false`、
  `follow_suspended=true`；回到底部（`at=true`）且 `follow_suspended` → 恢复 `auto_scroll=true`、
  `pin_bottom=true`。手动关闭自动滚动不会触发“自动恢复”；「跳到底部」按钮恢复追尾并滚动。
- **证据**：
  - `follow-off-assert.txt`：滚轮上滚离开底部后药丸变灰（`#cfd3d6` 关闭态），后续 live 追加使总数 1007
    但视图停在原处（`上方还有 939/下方还有 47`，最后可见 B00000998，不贴底）。
  - `follow-back-assert.txt`：滚回底部后药丸恢复绿色（`#67d690` 按下态）、下方提示消失、
    新追加行可见（最后 B00001008，总数 1,009）。
  - 单测 `at_bottom_transitions_suspend_and_restore_follow`。
- **边界**：Rune `on_at_bottom` 首次回调语义用基线记录规避场景态被改写；程序化 `scroll_to_bottom` 与
  手动滚动共用同一底部状态回调（真实窗口与 headless 均验证）。

### S3-12 未支持动作明确禁用（对照 02 盘点）
- 已实现（真实本地/Mock 行为）：侧栏开合、设置开关/关闭/遮罩、深/浅主题卡、外观选中、范围/发送方式
  本地循环、解析/时间戳/级别/黑名单勾选、数字域本地编辑、新建会话卡开关/取消、设备抽屉开关、
  消息搜索高亮、HEX、自动滚动、复制/暂停/继续/清空、发送输入本地草稿、模式文本/HEX 分段切换、
  发送栏焦点态、跳到底部。
- **明确禁用 + label/help 标「原型未实现」**（`disabled(true)`、`focusable(false)`）：
  - 过滤摘要（过滤浮层）、侧栏树头搜索/历史会话、标签页关闭、布局循环键（分栏/多终端）、
    设备卡「重试」、新建会话类型卡（创建需写 Host）、设备抽屉「连接/删除」、发送键、
    行结束符/编码下拉、设置「保存设置」。
  - 说明：外观/范围/黑名单等表单控件是**本地草稿**（不落 Host、不持久化），标签已注明；
    过滤规则、归档/历史浏览器/查看器、退出主机、SSH 终端页在原型中不存在（未伪造可点按钮）；
    发送键/下拉保留参考外观但语义为禁用（`disabled` + label 注明），未发任何网络/串口写。
- **证据**：`state/data-and-controls.txt` + `grep -n "原型未实现" app/src/main.rs`（见 §4 命令）。

### S3-13 最小终端回放（Ghostty-VT 段）
- **固定录制**：`app/fixtures/terminal-screen-recording.json`，由
  `node scripts/make-terminal-recording.mjs` 使用产品 `host/terminal-screen.js` 的 `TerminalScreen`
  （headless xterm 镜像，80×6、scrollback 0）写入固定字节
  `ESC[2J ESC[H "$ echo skylight-terminal-replay\r\nskylight-terminal-replay\r\n"` 后调用 `snapshot()`
  生成。格式：`{schema, source:{module,class,note,input:{cols,rows,scrollback,utf8,hex},regeneratedBy}, snapshot:{cols,rows,cursor,altScreen,title,lines,lineCount,totalLines,truncatedRows,truncatedChars,truncated}}`。
  不启 Host、不连 SSH/串口、不读真实数据。
- **回放实现**：`app/src/terminal_replay.rs` 解析随 crate 固定的录制（复用 `host_source::parse_json`），
  `display_line()` 取快照最后一条非空可见行；场景 `terminal-replay` 只读绘制一行（MONO 12，`#F9FAFB`）
  并附来源行说明，无输入/PTY/VT 解析/altScreen。
- **证据**：`terminal-replay/{recording.json,terminal-replay.png,terminal-replay.json,assertions.txt}`：
  - 文本断言：fixture 期望 `skylight-terminal-replay` == tree 中 `terminal-replay-line` 文本 → PASS；
  - 像素断言：行区域 654 个 ink 像素（与行背景最大通道差 >25）、bbox `(322,175)-(480,185)` 完整落在行矩形
    `[312,167,958,27]` 内、最大通道亮度 251（`#F9FAFB` 字色） → PASS；
  - 单测 `terminal_replay_recording_loads_and_draws_one_line`。
- **明确延期**：完整终端能力（ANSI/VT 解析、PTY/SSH 连接、键盘/IME 输入、altScreen/resize、光标、
  scrollback、GPU 终端组件、选择/复制终端语义）**不在本原型范围**；当前只是「读固定 TerminalScreen
  录制画一行只读文本」的最小验证，**不能视作 SSH 终端页或 xterm 兼容实现**。

---

## 3. 验证命令与结果

| 命令 | 结果 | 证据 |
|---|---|---|
| `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype`（app/） | **29 passed / 0 failed**（R1 基线 22 + S3 7 个新单测） | `tests/cargo-all.txt` |
| `cargo test ... readonly` | **4 passed / 0 failed**（只读白名单守卫保持） | `tests/cargo-readonly.txt` |
| `cargo test ... overflow_keeps_stable_line_keys` | **1 passed / 0 failed** | `tests/cargo-overflow.txt` |
| `python3 scripts/test-img-diff.py -v` | **13 passed / OK** | `tests/python-img-diff.txt` |
| Node：`host-instance` + `host-isolation` | **10 passed / 0 failed**（Windows Node v24.15.0） | `tests/node-host-instance-isolation.txt` |
| Node：`encoding` | **6 passed / 0 failed** | `tests/node-encoding.txt` |
| Node：`host-entry` + `architecture` + `architecture-guard-mutations` | **65 passed / 0 failed** | `tests/node-host-entry-architecture-mutations.txt` |
| Node：`host-lock` + `host-rpc` | **50 passed / 0 failed**（72.6s） | `tests/node-host-lock-rpc.txt` |
| `npm test`（全量） | 见 `tests/npm-test.txt` 末尾汇总（既有 4 红无新增） | `tests/npm-test.txt` |
| 视觉复验（9 场景） | 见 `metrics/SUMMARY.txt`；专家命令 idle exit 0 | `metrics/`、`state/` |

（npm 全量结果汇总行由运行输出补充在文件末尾。以上 Node 测试用 Windows Node v24.15.0 复跑；WSL Linux Node
下既有 `test/host-isolation.test.mjs:264` 的 `/\.p4$/` 断言会因平台 socket 后缀 `.sock` 报 1 红，不属本批改动。）

---

## 4. 证据文件索引（`evidence/r2/`）

- `proto/<scene>.{png,json}`：9 场景最终原型截图与 `--tree`。
- `side/<scene>.png`、`diff/<scene>.png`、`textmask/<scene>.png`：并排图、红/压暗热图、文字区掩膜。
- `metrics/<scene>.txt`、`metrics/SUMMARY.txt`、`metrics/expert-command.txt`：完整度量与专家命令实跑。
- `text-breakdown/<scene>.txt`：逐文字元素差异、字形 bbox/核心色/结构档位。
- `nontext-breakdown/<scene>.txt`：逐连通域非文字差异像素。
- `state/probes.txt`、`state/data-and-controls.txt`：统一状态/数据/控件的像素与树探针。
- `interactions/`：`scripts/`（13 个 r2 交互 JSON）、`*.png/json`（headless 回放）、`*-assert.txt`
  （断言）、`clipboard-*.txt`（真实窗口剪贴板全文）与 `clipboard-*-summary.txt`。
- `terminal-replay/`：固定录制副本、截图/树、`assertions.txt`（文本+像素断言）。
- `tests/`：cargo/python/node/npm 测试输出。
- 复跑脚本：`scripts/make-terminal-recording.mjs`（生成 TerminalScreen 录制）、
  `scripts/test-img-diff.py`、`scripts/img-diff.py`、交互 JSON；生成器逻辑见本报告附录命令。

---

## 5. 保留边界与未做项

1. **阈值/口径**：未修改 `03-原型实施计划.md` §4.3（原复核记录引用 `:235`）的暂定阈值；整体 ≤2% 与文字无关门（t8）在 4 个日志类
   场景未过（几乎全是文字子像素栅格）；非文字 ≤0.1% 在 5 个场景略超（0.1168–0.1895%，几乎全是图标
   AA 与 1px 覆盖差）。**待 owner 明确是否调整暂定阈值/是否将图标 AA 单列**；本批只如实拆解。
2. **S1**：未重测 900 行/s、1000 字符/行性能；未改性能脚本/口径（留后续批）。
3. **Standards**：未做 `main.rs`/`host_source.rs` 模块拆分与状态投影去重（复核为维护建议，后续批）。
4. **Host 写动作**：新建会话创建、发送、保存设置、设备连接/删除、过滤浮层、归档/历史/查看器、
   退出主机、SSH 终端页未实现，已禁用/标注；只读 Host 接入保持 R1 行为（守卫测试通过）。
5. **终端**：仅最小只读一屏一行回放；VT/PTY/输入/altScreen/选择等完整能力延期。
6. **IME/DPI**：本批未改 IME/DPI 能力；沿用 p3 证据与边界（无候选窗/系统缩放未测）。
7. **交互边界**：搜索无结果计数/跳转、暂停“待显示 N 条”空态文案、HEX 选择复制原文化、
   溢出期间驱逐与选择的并发场景未单独补；保留为后续验收项。
