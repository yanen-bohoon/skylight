# B6 独立复核证据（b6-review，item 134）

日期：2026-12-21（Asia/Shanghai）
复核对象：`rune-recon` HEAD `344f79e`（B6 提交，父 `e462542`）；未参与 B6 实现。
结论：**🟢 通过（隔离 Host + 模拟探针 + 测试 MCP 驱动边界内）**，详见
`deliverables/U-Rune替代前端-B6-独立复核.md`。

本目录是复核 worker 独立复跑的原件，**不改动** `evidence/b6/`（B6 worker 证据）与产品代码：

| 文件/目录 | 内容 |
|---|---|
| `cargo-test.txt` / `cargo-build.txt` | 复核环境独立执行 `cargo test/build --target-dir D:\rune-target` 输出（74 passed / 0 failed；build 成功） |
| `guards.txt` | 复核环境独立执行 `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs`（37 passed / 0 failed） |
| `round1/`、`round2/` | 用未修改的 `scripts/b6-e2e.mjs` 独立复跑的两轮正式入口 E2E：summary/actions/mcp/host/rune 日志、截图、几何、window 脚本、stats、fixture |
| `e2e-repro.txt` | 复跑命令、结果行与结果摘要 |
| `source-audit.txt` | 窗口侧零 `debug.*` 的源码审计（动作白名单、`rpc_envelope` 调用点、生产代码扫描） |
| `scope.txt` | `e462542..344f79e` 变更范围（无 Node Host/Electron/打包改动） |
| `environment.txt` | 复核环境、HEAD、初始工作区状态 |

## 独立复跑结果

```text
B6_E2E round=1 ok=true checks=19 failed=0
B6_E2E round=2 ok=true checks=36 failed=0
```

- round1：四场景（Agent 未发起 / 全程无人点击 / 对话停止 / 结束后查看）、同源正文、
  展开窗口段 4 个设备只读轮询、历史/归档查看；`zeroDebugAudit.shellDebugCalls=[]`。
- round2：双窗隔离、跨最近 16 条（Host `operationsTotal=19` / `returned=16` /
  `truncated=true` / `captureStillListed=false`；到期后 `debug_inspect` 返回
  `expired/snapshot-expired`）、A 窗到期下一拍撤回正文并在截图显示缺失提示与 op/snap 标识、
  B 窗正文仍可用；历史/归档 `hardwareActions=[]`。
- 截图全部 1296×828，窗口在 1920×1080 屏内（`screenshots.log`）；独立复跑的截图内容与
  `evidence/b6/` 对应截图一致（人工比对 `dual-pane.png`、`cross16-expired.png`、
  `after-end-expanded.png`、`history-*.png`）。

## 脱敏与清理

`b6-e2e.mjs` 的 `finishEvidence()` 会把隔离 Host 的临时 loopback token 原样写入
`summary.json` 的 `fixture.token` 与 `fixture.json`。本目录提交前已把该值替换为
`<redacted-loopback-token>`（与 `evidence/b6/` 同口径；其余字段未改）。两轮临时
`SKYLIGHT_HOME`（`D:\rune-b6\run-r*-...`）在成功后由脚本自动清理。

## 未验边界（摘要）

未使用真实 Agent CLI、真实硬件/串口/SSH/OpenOCD；窗口点击由 `--window-script` 注入；
`logs.prune` / `ssh.archive.now` 控件未点击；快照淘汰/作用域不匹配路径未做 E2E；
`Debug 只读引用` 为窗口内存视图（标题“本窗口”），跨重启/关会话引用持久化未验；
最终 v1.3 新树复核归 B8。详见独立复核报告“未验边界与缺口”。
