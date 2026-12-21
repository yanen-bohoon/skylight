# B8 证据：全量回归与替代验收（item 134）

日期：2026-12-21（Asia/Shanghai）
分支：`rune-recon`
开工/收尾 HEAD：`875ce8f`（B7）；main 对照：`1ba8fb3`（`git merge-base main HEAD` = `1ba8fb3`，main 为直系祖先）。
平台：Windows 10.0.19044（x64）+ WSL2 工作区；Windows Node v24.15.0；Rust `cargo 1.100.1`；
构建只用 `--target-dir D:\rune-target`。
边界：不接真实硬件/串口/SSH/OpenOCD；不覆盖本机现有安装；不 push、不合 main、不跑 worktree 命令；
不做性能实验。详见 `boundary.txt`。

本目录是 B8 的可复跑原件：main 与最终树全量测试日志、逐名对红、Rust 测试/release 构建/守卫、
12KB 工具预算实测、正式包 SHA256、九项隔离 E2E 的窗口脚本/截图/动作日志、安装/卸载/回滚证据。
按报告 §6.6，`evidence/**` 仅留 `rune-recon` 分支，不随合入 main。

---

## 1. 结论与数字

| 项 | 结果 | 证据 |
|---|---|---|
| main `1ba8fb3` 全量 `npm test` | **2028 tests / 2018 pass / 4 fail / 6 skipped**（281.1 s） | `main-npm-test.txt` |
| 最终树 `875ce8f` 全量 `npm test` | **2039 tests / 2029 pass / 4 fail / 6 skipped**（343.3 s） | `final-npm-test.txt` |
| 逐名对红 | 两树共同红：`host-composition`、`intermittent-tools`；main 独有红 `encoding` 在最终树已绿；最终树另 2 条红为全量连跑负载波动，单跑均绿（§2） | `test-compare.json`、`*-alone.txt` |
| 跳过项 | 两树 **6 条同名同因**（POSIX 模式 ×2、真实串口 ×2、真实 SSH ×2） | `test-compare.json` |
| Rust 单测 | **74 passed / 0 failed** | `cargo-test.txt` |
| release 构建 | 成功（既有 12 warning） | `cargo-build.txt` |
| 编码/架构守卫 | **37 passed / 0 failed** | `guards.txt` |
| 12KB 工具预算 | **12,287 B / 12,288 B**（17 工具，最长描述 406 字符，余量 **1 B**） | `tool-budget.json` |
| 正式包 | **1045 文件 / 181,583,900 B**；`明窗.exe` SHA-256 `12c658f5…`，`runtime/node.exe` `3331e1ff…`，LICENSE `8efdacdc…`；包清单逐文件哈希在 E2E 中全部通过 | `package-sha.txt`、`install/package-manifest.json` |
| 最终树 release 产物 | SHA-256 `12c658f5…b9193958b`，与正式包 payload `明窗.exe` **逐字节一致** | `package-sha.txt` |
| 安装/卸载/回滚 E2E | **87/87 checks passed**；隔离安装 1042 文件（payload 1041 + install-manifest），卸载保留用户数据，回滚恢复旧树 | `install/b7-e2e.json`、`install/install-file-list.txt` |
| 九项隔离 E2E | 全部通过：B2 两轮、B3 两轮、B4 两轮、B5 两轮、B6 19/19 + 36/36、B7 安装 87/87、headless 三场景 | §4 |
| 性能 | 不新增实验；引用既有 `evidence/r3`（见 §6） | `../r3/summary.md` |

最终树的 4 条红没有一条可归因于 B7 的 `package.json`/Host/`shell` 改动：
`host-composition`、`intermittent-tools` 是 main 与最终树共同的既有红；
`shell-smoke` 是已知的全量连跑 45 s 超时波动（单跑绿）；
`debug-openocd-adapter` 是负载下的 examination 期限竞态（单跑绿），该文件 B7 未改。
最终树相对 main **新增 11 个测试**（B7 打包契约 1 + 实例隔离/管道 10），无新增稳定红。

## 2. 全量对红（命令与逐名结果）

命令（Windows Node，串行；工作区各自跑，不并发）：

```powershell
# main 工作区 C:\Users\Administrator\Documents\projects\dsh-io-workbench（只读跑测试）
cmd /c "set DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST&& npm test > D:\rune-b8\main-npm-test2.txt 2>&1"
# 最终树 C:\Users\Administrator\...\rune-recon
cmd /c "set DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST&& npm test > D:\rune-b8\final-npm-test.txt 2>&1"
# npm test = node --test --test-isolation=none "test/*.test.mjs"
```

| 树 | tests | pass | fail | skipped | 红项（逐名） |
|---|---:|---:|---:|---:|---|
| main `1ba8fb3` | 2028 | 2018 | 4 | 6 | `encoding`（ENAMETOOLONG）、`host-composition`、`intermittent-tools`、`userdata-migration-electron`（波动） |
| 最终树 `875ce8f` | 2039 | 2029 | 4 | 6 | `debug-openocd-adapter`（波动）、`host-composition`、`intermittent-tools`、`shell-smoke`（波动） |

逐条分类（完整机器可读结果见 `test-compare.json`）：

- `encoding`（main 独有）：`git check-attr` 的 argv 在 Windows 超过命令行上限 `ENAMETOOLONG`。
  本分支 `test/encoding.test.mjs` 已改走 `--stdin`，**最终树该测试绿**；属测试工具修复，语义断言未放宽。
- `host-composition` / `intermittent-tools`：两树同名同断言红（注册动作依赖/projectKey 组合；串口
  `presence` 选项与多 agent/scope），B8 未改 Host 行为，维持既有红。
- `userdata-migration-electron`（main，波动）：全量连跑时真实 Electron 迁移出现“目标已存在”告警；
  单跑 `node --test --test-isolation=none test\userdata-migration-electron.test.mjs` → **3/3 pass**
  （`main-userdata-alone.txt`）。最终树全量里该测试通过。
- `debug-openocd-adapter`（最终树，波动）：负载下 `device/outcome-unknown` vs `device/target-absent`
  的 examination 期限竞态；单跑 → **14/14 pass**（`final-debug-openocd-alone.txt`）。该文件不在 B7 改动内。
- `shell-smoke`（最终树，波动）：整树连跑时真实 Electron 窗口 45 s 超时；单跑 →
  **1/1 pass**（`final-shell-smoke-alone.txt`）。B1 已记录同类连跑波动；B7 只把 `window-show` 从
  `shell/main.mjs` 移到 `app/` 并保留 re-export，`shell-smoke` 单跑通过、契约未变。

跳过项（两树逐名一致）：`audit: file is 0600`、`B-1 真实 EACCES`、`@real-device ×2`（无真实串口）、
`@real-ssh ×2`（无真实 SSH 凭据）。跳过不等于通过，验收缺口见 §7。

## 3. Rust、守卫、12KB 与包校验

```powershell
Set-Location deliverables\rune-prototype\app
cargo test --target-dir D:\rune-target          # 74 passed / 0 failed
cargo build --release --target-dir D:\rune-target  # Finished；12 warning（既有）
Set-Location ..\..\..
node --test --test-isolation=none test\encoding.test.mjs test\architecture.test.mjs  # 37/37

# 12KB 实测（与 test/mcp-face.test.mjs、test/driver-contract.test.mjs 同口径）
node -e "import('./host/mcp-face.js').then(f=>{const b=Buffer.byteLength(JSON.stringify(f.TOOLS));console.log(f.TOOLS.length,b,b<=12288)})"
```

- **12KB 预算当前只有 1 B 余量**：17 个工具 `JSON.stringify` = 12,287 B（上限 12,288 B），
  最长描述 406 字符。任何工具描述再增 1 字节都会破预算；B8 如实记录为风险（报告 §5/§7）。
- 包校验：`install/b7-e2e.json` 的 package 段对 `package-manifest.json` 中 **1045 个文件逐个
  SHA-256 复核，badEntries=[]**；最终树 release 可执行文件与包内 `明窗.exe` 哈希一致。
- 包本体在 `D:\rune-b7-release\明窗 0.4.0 正式包`（不入库）；清单与安装目录清单已复制到本目录。

## 4. 九项隔离 E2E（无硬件；独立于 B7 自测重跑）

全部使用真实 Rune 二进制（debug 或正式包）+ 隔离假 Host/模拟探针；串口/SSH/烧录/Debug 均为内存或
回环替身，没有真实设备/网络。除安装项外，每批都是 B8 新跑的两轮（B5 round1 因 UI 负载延迟使用了一个
只改变测试节奏的 B8 场景，见下）。

| # | 验收项 | 命令/驱动 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | 会话分栏：多会话、切换、恢复 | `b2-window-e2e.ps1` ×2（假 Host 3 会话：A/B 串口 + S SSH） | 两轮通过；三会话项目分组/标签/独立缓冲；切 B、开分栏、改名 A→`板卡 A-主控`、重试 S、关 B 回退 SSH 占位；重启后改名/会话/订阅/日志恢复 | `e2e/b2/run1`、`run2`（截图、actions.log、b2-window.json） |
| 2 | 终端顶部无常驻设备摘要栏 | `rune-skylight-prototype.exe --snap … --tree … --scene idle|log-active|device-drawer --size 1280x820 --scale 1 --settle` | 三场景 **device-card=0**；`log-active` 内容区仍为 `tabs, pane-actions, log-area, send-bar`，`tabs=(302,40,978,41)`、`log-area=(302,115,978,668)`；`device-drawer` 有 COM20/COM19/设备管理 | `e2e/headless/*.json/.png`、`.log` |
| 3 | 串口发送、输入、读取、仲裁边界 | `b3-window.ps1 -Round 1|2`（内存回环 + 假 Host） | 两轮通过；`serial.open`、两次 `serial.write`（`hello\r\n`、`41 42 0d 0a`）、read/snapshot/wait/raw.read、close；回显 `RX hello [68656c6c6f0d0a]`、`RX AB [41420d0a]`；VT/ALT 屏/尺寸切换。串口无 agent 租约契约，窗口只以 shell 身份写入（见 §7） | `e2e/b3/round1`、`round2` |
| 4 | SSH 输入、仲裁、守卫/黑名单 | `b4-window.ps1 -Round 1|2`（内存 PTY + 正式仲裁器/守卫） | 两轮通过；档案/主机密钥失败、agent 租约排队、人工抢占 `revoked=true`、`terminal/busy`、`custom:blocked-demo` 与 A10 拦截、100×30 resize/中断/等待/关闭；动作仅 ssh.* 与只读查询 | `e2e/b4/round1`、`round2` |
| 5 | 烧录：计划/确认、进度、日志、有界输出 | `b5-window.ps1` 两轮（内存假烧录传输） | 两轮通过；计划/确认、`flash/write-failed`、严格与间歇设备丢失、安全点取消 `session/aborted` 与同 operationId 重放、写入中取消未生效、`huge.bin` 8 KiB 尾部截断（**省略 58,797 字符**）、队列溢出、日志 `烧录`/`AI` 来源标记 | `e2e/b5/round1`、`round2`、`round1-scenario-b8.json` |
| 6 | Agent Debug 只读观测（v1.3） | `b6-e2e.mjs --round 1|2`（真实 Host `/mcp` 驱动 + 模拟探针） | **round1 19/19、round2 36/36**；四场景（Agent 未发起/无人点击/结束后查看/对话停止）；双窗隔离；跨最近 16 条滑出仍固定展开、到期下一拍撤回正文并保留 op/snapshot；两轮窗口侧 **`debug.*` shell 请求 = 0**；历史/归档硬件动作 = 0 | `e2e/b6/round1`、`round2`（summary.json、actions.log、mcp.log、截图） |
| 7 | 历史回看（不新增硬件请求） | 随 B6 轮次（`logs.sessions/read/settings`、`ssh.archive.get`；prune/now 未点击） | 历史对话框读取既有存储根；归档引用 `snap-2` 正文可用、`snap-1` 失效保留 operationId/snapshotId 并提示正文不可用；打开历史期间无串口/SSH/OpenOCD/`debug.*` 动作 | `e2e/b6/round*/history-*.png`、`summary.json` |
| 8 | 正常入口/启动（正式包） | `b7-e2e.ps1` 隔离安装后启动 + 正式 payload 重拍 | 正常入口（无开关/无 `--scene`/无 `--instance`）拉起随包 `runtime\node.exe app\main.mjs --shell=never`；PATH 仅 System32（无系统 Node）；MCP initialize/tools/list **17** 工具 + `serial_status` ok；CLI `status` ok；原生 ABI（serialport/koffi/ssh2/ws，cpu-features/sshcrypto）加载；`electron` 不可解析；关窗 Host 退出 | `install/startup.json`、`install/startup-recapture.json`、`install/install-start.png`、`install/mcp-stdio.jsonl`、`install/cli-status.log`、`install/native-abi.json` |
| 9 | 安装/卸载/回滚 | `b7-e2e.ps1`（`-PackageRoot` 正式包，`-InstallRoot D:\rune-b8-install`） | **87/87**；安装 1042 文件 + 快捷方式；卸载删安装产物/快捷方式、保留用户数据；`-Force` 备份旧树、`rollback.ps1` 恢复并消费备份；既有日志/SSH 档案原地读取且运行前后逐字节一致 | `install/b7-e2e.json`、`install/install-file-list.txt`、`install/uninstall.json`、`install/rollback.json`、`install/history-existing-data.png` |

### 4.1 B5 测试脚本的最小维护（非产品行为）

- `b5-window.ps1` 的动作白名单新增 `devices.list`：B6 起窗口每 2 s 只读轮询设备，原白名单只覆盖
  B2–B5 动作，重跑会把合法的只读轮询误判为“Unexpected action”。
- 同一脚本新增可选参数 `-ScenarioPath`/`-ShotMs`（默认值与原有完全一致），用于 B8 在负载较高的机器上
  给最后一步 `huge.bin` 留出更长的 UI/确认时间；B8 使用 `round1-scenario-b8.json`（只延后最后
  plan/确认与截图时间，不改变任何产品代码或动作）。这是测试节奏修正，不是绕过断言。
- 未改 `b2-fake-host.mjs`、`b3/b4/b5` 产品路径、`app/src/**` 或 `host/**`。

## 5. 安装/卸载/回滚（隔离目录）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-e2e.ps1 `
  -PackageRoot 'D:\rune-b7-release\明窗 0.4.0 正式包' `
  -InstallRoot 'D:\rune-b8-install' `
  -EvidenceOut '<repo>\deliverables\rune-prototype\evidence\b8\install'
```

- 安装目标：`D:\rune-b8-install\明窗 安装验证`（中文+空格路径），快捷方式在隔离的 `desktop`/`startmenu`；
  `install-file-list.txt` 记录 **1042 个文件**的字节数/SHA-256。
- 启动：`startup.json` 记录 Host 由 `<安装>\runtime\node.exe` 以 `<安装>\app\main.mjs --shell=never`
  拉起；`startup-recapture.json` 为同一正式 payload 的补拍记录（E2E 原始 `install-start.png` 被前台其他
  窗口遮挡，已保留为 `install-start-e2e-occluded.png`；补拍窗口在前台后显示正常 Rune 界面）。
- 卸载：安装目录与快捷方式移除，预置用户数据（日志会话/SSH 档案）保留。
- 回滚：先造带 `old-version.txt` 的旧树，`-Force` 安装保留旧树备份，`rollback.ps1` 恢复旧树并消费备份。
- 未覆盖本机现有安装（按授权禁止）；真实用户环境的升级/回滚仍需替代执行时另行验证。

## 6. 性能（只引用既有数据，不新增实验）

引用 `deliverables/rune-prototype/evidence/r3/summary.md`（2026-12-19，8/8 轮，同负载交替）：
Rune release 对比 Electron 0.4.0 安装版，整树 WorkingSet 中位 **353.8 MB vs 807.9 MB**、
整树 CPU **48.8% vs 67.5%**（单核百分比）、帧间隔 p50 **50.0 ms vs 116.6 ms**、前端 Private
**215.9 MB vs 560.3 MB**。B8 未重跑性能，未做新的专项实验；数字只用于替代验收引用。

## 7. 未验 / 缺口（如实）

1. **真实硬件**：真实串口/开发板/OpenOCD/esptool、真实 USB 设备丢失/重新枚举、真实烧录校验与超时
   （`flash/timeout`、`flash/chip-mismatch` 仅有单测标签）未验。
2. **真实 SSH**：未连真实远端，未验生产 Host 完整鉴权、真实网络重连、远端密钥安装/主机指纹比对；
   守卫/黑名单/仲裁为正式代码 + 内存 PTY 验证。
3. **真实 Agent CLI**：B6 为真实 Rune 窗口 + 真实 Host `/mcp` + 测试驱动，未使用真实 Agent CLI；
   Electron 线通过不作为 Rune 验收依据。
4. **安装边界**：未覆盖本机现有安装；未验真实用户数据升级、签名/公证、企业分发策略；
   安装/卸载/回滚只在隔离目录。
5. **竞争/故障**：未验强杀/断电、多进程真实竞争、Host 长时间断连重连下的多订阅恢复；
   烧录取消仍依赖“断开 + 同 operationId 重放”（Host 无取消动作），写入开始后取消不生效。
6. **历史/归档**：`logs.prune` 与 `ssh.archive.now` 控件已接入但 E2E 未点击；未验跨重启/淘汰后的
   正文持久化（本期明确不要求，归档只承诺持久引用）。
7. **串口仲裁**：Host 契约只有 SSH PTY 的 agent 租约/撤销；串口写入按会话串行化，窗口以 shell 身份
   提交，未验串口 agent 抢占/租约（无此契约）。
8. **12KB 余量**：12,287/12,288 B，仅 1 B 余量；后续任何工具描述变更都可能破预算。
9. **全量测试波动**：`shell-smoke`、`debug-openocd-adapter`、`userdata-migration-electron` 在整套连跑
   的负载下会偶发红，单跑均绿；CI 需要隔离/重试策略，不能把连跑红直接当产品回归。

## 8. 合入准备（待 Owner 授权，本批不执行）

- **拟随合入**（沿用报告 §6.6，B8 增量）：
  - 源码/脚本：`deliverables/rune-prototype/scripts/b5-window.ps1`（白名单 + 可选 scenario/shot 参数，
    测试维护）；B0–B7 已列的全部 app 源码、`host/`、`mcp/`、`scripts/serial-cli.mjs`、`package.json`、
    `package-lock.json`、入口切换与打包脚本。
  - 文档：`deliverables/U-Rune替代前端-实施报告.md`、`deliverables/rune-prototype/*.md`。
  - 视觉基准：`deliverables/rune-prototype/screenshots/**`。
- **不随合入**：`deliverables/rune-prototype/evidence/**`（含本目录 `b8/**` 与批量截图），
  仅保留 `rune-recon` 分支原件至归档验收；正式包本体在 `D:\rune-b7-release`，不入库。
- **合入命令（示例，未执行）**：

  ```powershell
  Set-Location C:\Users\Administrator\Documents\projects\dsh-io-workbench
  git rev-parse HEAD                       # 记录合入前 main（当前 1ba8fb3）
  git merge --no-ff --no-commit rune-recon
  git rm -r --cached deliverables/rune-prototype/evidence   # 按 §6.6 排除原始 evidence
  git commit -m "合入 Rune 替代前端（B0–B8，evidence 不入库）"
  npm test                                 # 合入后复跑
  ```

- **回滚命令（示例，未执行）**：
  - 代码：保留合入前 SHA；未推送时 `git reset --hard <合入前 main>`，已推送时
    `git revert -m 1 <merge-commit>`。
  - 安装：`rollback.ps1 -Target <安装目录>`（使用 `install.ps1 -Force` 保留的旧树备份）。
  - 证据/归档：`rune-recon` 分支原件保留，不合入不删除。
- 实际合 main、推送、覆盖本机安装均需 Owner 明确授权后另行执行。

## 9. 驱动方式与边界（如实）

- 九项 E2E 全部使用真实 Rune 窗口/二进制；Agent Debug 动作经真实 WebSocket `/mcp` 测试驱动，
  窗口输入用 `--window-script` 按控件 key（测试工具，不是产品开关）。
- 假 Host 只监听 127.0.0.1 的随机端口/隔离命名管道，串口/SSH/烧录/Debug 为内存或回环替身；
  没有打开系统串口、SSH 进程、OpenOCD/esptool 进程或真实设备请求。
- 安装 E2E 的 PATH 被限制为 `System32;Windows`，验证不依赖系统 Node；正式包运行时/依赖/原生件
  均来自安装目录。
- 截图由 Windows 屏幕捕获；B8 期间发现 E2E 原 `install-start.png` 被其他前台窗口遮挡，已补拍
  并保留原图作为环境记录。其余截图（B2–B6）使用置顶+前景窗口，画面完整。

## 10. 文件索引

```text
test-compare.json / environment.txt / boundary.txt / package-sha.txt
main-npm-test.txt / final-npm-test.txt
main-userdata-alone.txt / final-debug-openocd-alone.txt / final-shell-smoke-alone.txt
cargo-test.txt / cargo-build.txt / guards.txt / tool-budget.json
e2e/headless/{idle,log-active,device-drawer}.{png,json,log}
e2e/b2/run{1,2}/{b2-*.png,actions.log,b2-window.json,progress.log,rune-*.log}
e2e/b3/round{1,2}/{b2-*.png,actions.log,fake.log,progress.log,b2-window.json}
e2e/b4/round{1,2}/{b2-*.png,actions.log,fake.log,progress.log,b2-window.json}
e2e/b5/round{1,2}/{b2-*.png,actions.log,fake.log,progress.log,rune-out.log,rune-err.log}
e2e/b5/round1-scenario-b8.json
e2e/b6/round{1,2}/{summary.json,actions.log,mcp.log,*.png,host-*.log,screenshots.log}
install/{b7-e2e.json,startup.json,startup-recapture.json,install-start.png,
         install-start-e2e-occluded.png,install-file-list.txt,package-manifest.json,
         mcp-stdio.jsonl,cli-status.log,native-abi.json,uninstall.json,rollback.json,
         history-existing-data.png,existing-data-{before,after}.json,history-rpc.json}
```

证据按 §6.6 口径只留分支，不随合入 main；原始包/安装目录在 D 盘，不入库。
