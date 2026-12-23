# 合入/替代准备基线证据（merge-prep）

> 日期：2026-12-19　分支：`rune-recon`　对象：`fa2b64e2`（本目录所在提交的父提交）
> 用途：item 134 从“合入独立原型”更正为“Rune 正式替代当前前端”时，复用已完成的基线验证。
> **边界**：这些是原型（fixture 场景）与只读 Host 接入的基线证据，**不是替代验收**；替代验收必须按
> `deliverables/U-Rune替代前端-实施报告.md` 的批次逐项补齐后另出。

## 内容

| 路径 | 内容 |
|---|---|
| `tests/baseline-npm-test.txt` | main `73120cf4` 全量 `npm test`：1872 tests / 1863 pass / 5 fail / 4 skipped（Windows Node v24.15.0，301.5 s） |
| `tests/merge-npm-test.txt` | `rune-recon` `fa2b64e2` 全量 `npm test`：1882 / 1874 / 4 / 4（309.5 s）；新增 10 个隔离测试；main 基线的 encoding 红（ENAMETOOLONG）因测试改用 `git check-attr --stdin` 转绿；其余 4 红同名同因 |
| `tests/cargo-build.txt` | `cargo build --target-dir D:\rune-target`（命令行显式传）：exit 0，9m30s，7 个既有应用警告 |
| `tests/cargo-test.txt` | `cargo test --offline --target-dir D:\rune-target --bin rune-skylight-prototype`：34 passed / 0 failed |
| `tests/exe-sha.txt` | 调试 exe 96,129,024 B，SHA256 `fe6e02a2…fa8a45` |
| `headless/` | `--scene idle / log-active / device-drawer` 的 1280×820 headless PNG + `--tree` JSON + 采集日志 |
| `tree-verify.txt` | 从三份元素树提取：`device-card` 命中 0；`log-active` 的 `tabs`/`tab-active`/`session-row`/`log-area` 存在；`log-area` rect `(302,115,978,668)` 与 R5 后基线一致 |
| `host-mode/` | 真实隔离 Host（`host-isolated.ps1`，`D:\rune-merge-host\home`，实例 `mergeprep`）启动后，原型以只读方式接入的截图/元素树；树文本含 `HOST 只读`；`host-start/stop.txt` 证明 Host 正常启停且 `-Clean` 删除隔离 home |
| `window/` | 真实窗口（`Skylight Prototype`）三场景截图：`window.png` 为原始捕获（含 DWM 阴影边），`window-crop.png` 按 `(8,4,1280,820)` 裁剪便于阅读；`window.run.txt` 记录窗口标题/矩形/关闭结果 |
| `capture-*.log`（headless） | 各场景 `rune:` GPU/首帧日志 |

## 复跑命令（Windows）

```powershell
# 全量测试（在仓库根）
npm test

# 原型构建/测试（C 盘空间不足，必须显式 target）
Set-Location deliverables\rune-prototype\app
cargo build --target-dir D:\rune-target
cargo test --offline --target-dir D:\rune-target --bin rune-skylight-prototype

# headless 截图/元素树
D:\rune-target\debug\rune-skylight-prototype.exe --snap log-active.png --tree log-active.json `
  --scene log-active --size 1280x820 --scale 1 --settle

# 真实隔离 Host + 只读接入（不接设备、不碰生产 Host）
powershell -File ..\scripts\host-isolated.ps1 start -HostHome D:\rune-merge-host\home -Instance mergeprep
$env:SKYLIGHT_SOURCE='host'; $env:SKYLIGHT_HOME='D:\rune-merge-host\home'; $env:SKYLIGHT_INSTANCE='mergeprep'
& D:\rune-target\debug\rune-skylight-prototype.exe --snap host-idle.png --tree host-idle.json --scene idle --size 1280x820 --scale 1 --settle
powershell -File ..\scripts\host-isolated.ps1 stop -HostHome D:\rune-merge-host\home -Instance mergeprep -Clean
```

## 注意

- `window.png` 的原始捕获包含 DWM 阴影区（窗口矩形 1296×828 vs 客户区 1280×820），裁剪图为阅读辅助；
  布局以 headless 1280×820 PNG 与 `--tree` 为准。
- 没有运行性能矩阵；性能数据只引用既有 `evidence/r3/`。
- 没有接真实设备/串口/SSH/OpenOCD；隔离 Host 为空会话。
