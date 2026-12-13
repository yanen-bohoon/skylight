# U36 截图驱动（真 Electron）

按 UI 规格 §10 拍 S01–S48（含 S32/S39/S47 的拆分共 51 张）与 P12 双路径。每张图都来自**真 Electron 整窗**：
`shell/window.html` 原样加载（真 React / 真 `host.mjs` / 真 `client.js`），只把**主机那一侧**换成
`scripted-host.mjs`（按剧本回答冻结动作表里的动作）；`capturePage()` 在 DOM 静默 1 秒后落盘。

## 跑

```powershell
.\node_modules\electron\dist\electron.exe `
  --no-sandbox --disable-gpu `
  --disable-features=CalculateNativeWinOcclusion,UseEcoQoSForBackgroundProcess `
  --user-data-dir="$PWD\.u36-probe\ud" --disable-breakpad `
  scripts/u36/capture/main.mjs `
  --out "deliverables/U-standalone-host-截图" --only S01,S02
```

- `--only` 逗号分隔编号（不写 = 全部 51 张）。
- `--out` PNG 目录，`--report` 每张的尺寸/步骤/主机调用记录，`--log` 过程日志，`--stable` 稳定毫秒（默认 1000）。
- 三个 Chromium 开关是本机的运行前提（不是美化）：userData 必须在工作区内（默认路径在本会话沙箱下起不来）、
  无 GPU、关原生遮挡计算（否则 `capturePage()` 抛 `UnknownVizError`）。

## 图从哪来

| 文件 | 作用 |
|---|---|
| `main.mjs` | 主进程入口：一个窗口、按视口 `setContentSize`、写驱动页、跑步骤、稳定 1 秒、`capturePage` |
| `scenarios.mjs` | §10 的逐行剧本：会话投影 + 主机回答 + 步骤 + `expect`（可打勾项） |
| `steps.mjs` | 在渲染层里"点/敲/等"；`hostEvent` 交给主进程投递（渲染层没有伪造主机事实的能力） |
| `scripted-host.mjs` | 主机替身：`/rpc`、`/events`、两条数据面流；`crash()` 连监听一起关 = 进程级消失 |
| `drive-boot.js` | 驱动页的接缝与探针（`window.ioWorkbench`、`window.__ioWorkbenchDrive`、`__u36OpenSettings/OpenLogViewer`） |
| `preload-u36.mjs` | 与 `shell/preload.mjs` 同形的 kernel，只把 `/rpc`/`/events` 转到主进程的替身 |

驱动页不是"另一份页面"：`main.mjs` 只在 `window.html` 的 React 之前插一行 `drive-boot.js`，其余字节逐字保留。
树/退出键仍挂 `shell.sidebar.tree` / `shell.quit` 两个槽，内容区仍由 `client.js` 装配。

## 加一行

在 `scenarios.mjs` 的 `SCENARIOS` 里加 `{ id, page, state, viewport, sessions, script, streams, steps, expect }`；
文件名由 `main.mjs` 的 `fileNameOf` 统一成 `<编号>-<页面>-<状态>-<视口>.png`（中文括号换成半角）。
