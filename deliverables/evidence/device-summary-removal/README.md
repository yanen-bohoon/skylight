# 设备摘要栏移除 · 证据

- 报告：`deliverables/U-移除设备摘要栏-报告.md`
- 基线：`yanen-bohoon/debug-product` @ `4f74a5b6f287343436d63961f22e7c59018ce5f4`；工作分支 `devicebar-electron`
- 窗口证据：真 Electron 44.12.2 + `scripts/u36/capture/main.mjs` 剧本主机（隔离假数据，无生产 Host、无真机、无串口）。基线截图用 `--root` 加载 `4f74a5b` 的临时副本（`client.js` + `shell/`），改动后用当前 `client.js`；两边同一剧本、同一 1440×900 视口、独立 `--user-data-dir`。

## 文件

| 路径 | 内容 |
|---|---|
| `before/`、`after/` | 8 个场景的前/后真实窗口截图（1440×900）、`report.json`（步骤/测量/调用）、`log.txt` |
| `dom-before.json`、`dom-after.json` | 从报告提取的 DOM 探针（`data-sh-device-summary` 数量/文本/HTML、每 pane 的 chip/hint/presence/日志高度、树行在线点、Host 调用序列） |
| `targeted-tests.txt` | 定向测试原始输出（device-status-ui、panel/split/presence、R2 S11、隔离/漂移/架构、i18n 文案） |
| `encoding.txt` | `encoding.test.mjs` 原始输出（含 WSL `.git` 路径说明与基线 offender 说明） |
| `polling-audit.txt` | 旧/新模型 10s 模拟请求计数（空窗口/空闲/调试中/窗口隐藏） |
| `mutations.txt` | 两条变异红证原始输出（M1 常驻摘要回流、M2 绑定退回 activeSessionId） |
| `full-test.txt` | 全量 `npm test` 原始输出 |
| `SHA256SUMS` | 本目录除自身外全部文件的 SHA-256 |

## 复跑窗口证据（Windows Node/Electron 口径）

```powershell
# 基线页面副本
git archive 4f74a5b6f287343436d63961f22e7c59018ce5f4 | tar -x -C .u36-probe\base-app
# 改动后页面副本
mkdir .u36-probe\after-app; copy client.js .u36-probe\after-app\; xcopy /E /I shell .u36-probe\after-app\shell

# 基线
node_modules\electron\dist\electron.exe --no-sandbox --disable-gpu ^
  --disable-features=CalculateNativeWinOcclusion,UseEcoQoSForBackgroundProcess ^
  --user-data-dir=%CD%\.u36-probe\ud-before --disable-breakpad ^
  scripts\u36\capture\main.mjs --root .u36-probe\base-app ^
  --scenarios scripts\device-summary-removal\scenarios.mjs ^
  --out .u36-probe\before --report .u36-probe\before\report.json --log .u36-probe\before\log.txt

# 改动后
node_modules\electron\dist\electron.exe --no-sandbox --disable-gpu ^
  --disable-features=CalculateNativeWinOcclusion,UseEcoQoSForBackgroundProcess ^
  --user-data-dir=%CD%\.u36-probe\ud-after --disable-breakpad ^
  scripts\u36\capture\main.mjs --root .u36-probe\after-app ^
  --scenarios scripts\device-summary-removal\scenarios.mjs ^
  --out .u36-probe\after --report .u36-probe\after\report.json --log .u36-probe\after\log.txt
```
