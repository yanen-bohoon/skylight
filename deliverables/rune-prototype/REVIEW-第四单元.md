# 独立红线评审 · 第四单元（Host 只读隔离 + 2000 行修复 + release 性能）

- **结论：🟢 通过**（无阻塞项；4 项非阻塞风险：2 中低 + 2 低，另有 2 项建议，均不要求本批返工）
- 评审对象：分支 `rune-recon`，HEAD `ed211b1`（`ed211b178154d57313b9d237de81a35bd8ada0f3`）
- 实际评审范围：`35a3b36..ed211b1`（52 文件，+16159 −77；任务写的 `73120cf..ed211b1` 含前三单元，逐文件 diff 以父提交 `35a3b36` 为准）
- 方式与边界：只读评审；未修改/提交任何已提交代码；三次变异均已 `git checkout --` 还原，评审结束时除本 REVIEW（未跟踪、不提交）外 `git status --porcelain` 为空；cargo 全部显式 `--target-dir "D:\rune-target"`；隔离 Host 只用独立 `SKYLIGHT_HOME`（`D:\rune-review\host-home`）+ 唯一 `--instance=review1`；未触碰/重启生产 Host（评审期间本机无生产 Host 在跑）。

---

## 一、逐项检查结果

| # | 检查项 | 结果 | 关键证据 |
|---|---|---|---|
| 1 | Host 默认行为逐字节不变 | 🟢 | 代码 + 50/50 + 2/2 复跑；变异① |
| 2 | 隔离彻底性 / 不泄漏生产 | 🟢（按交付用法）⚠️ | 隔离 e2e 实测；3 条遗漏见问题清单 |
| 3 | 输入校验 | 🟢 ⚠️ | 边界探针 + 真实退出码；`..`/前缀解析见问题清单 |
| 4 | 只读接入 / shutdown 只作用隔离实例 | 🟢 ⚠️ | stub Host 动作录制探针 + 真实隔离 Host 实跑；无自动化守卫 |
| 5 | 2000 行修复根因/正确性 | 🟢 | 单测复跑 1 passed；`log-overflow.json` 解析复核 |
| 6 | 变异红证（≥2） | 🟢 | 3 组红证，见第四节 |
| 7 | 证据可信（SHA256/性能/既有红） | 🟢 | 32/32 校验；CSV↔summary↔trace 复算；4 红在 `35a3b36` 复现 |
| 8 | 编码守卫修复 | 🟢 | `node --test test/encoding.test.mjs` 6/6 |
| 9 | 报告一致性 | 🟢 ⚠️ | 数值逐项一致；3 处文档小瑕疵 |

### 1. 默认行为逐字节不变（🟢）

- `createMainHost` 新增 `instance = ''`（`app/main.mjs:502-503`），只传给 `resolveLockPaths({ directory, instance })`（`app/main.mjs:534`）。
- `pipePathFor` 在 `instance === ''` 时 suffix 为空串（`app/announce.mjs:156-161`）；`resolveLockPaths` 的 `directory`/`lockFile` 不读 `instance`（`app/announce.mjs:171-177`）。`app/announce.mjs` 本提交未改。
- 默认路径代码路径与 `35a3b36` 逐字一致（仅多传一个默认空参数），无其它默认分支改动（`git diff` 复核）。
- 复跑（Windows node v24.15.0）：
  - `node --test test\host-instance.test.mjs` → **2 pass / 0 fail**（`host-instance-tests.txt` 2/2 复现）。
  - `node --test test\host-lock.test.mjs test\host-rpc.test.mjs` → **50 pass / 0 fail**（72.6s，与 `host-default-regression.txt` 50/50 一致）。
- 变异①（去掉 `.NAME` 后缀）后 host-instance 立即变红，反证默认/实例两条路径确由该公式区分（见第四节）。

### 2. 隔离彻底性（🟢 按交付用法；有遗漏）

实测（本评审独立执行，非引用报告）：

```
powershell -File scripts\host-isolated.ps1 start -HostHome D:\rune-review\host-home -Instance review1
→ RUNNING pid=18980 url=http://127.0.0.1:56864 state=running version=0.4.0
host.lock.json: pipe=\\.\pipe\skylight.73d43c3e9117.review1, discoveryFile=D:\rune-review\host-home\skylight\host-18980-dblfmq2d.json
Get-ChildItem \\.\pipe\ | ? Name -like 'skylight*' → 只有 skylight.73d43c3e9117.review1
进程命令行 → node ...\app\main.mjs --shell=never --instance=review1
/health → {"ok":true,"pid":18980,...,"version":"0.4.0"}
host.status / sessions.list → 正常，sessions 空
stop -Clean → SHUTDOWN_REQUESTED {"ok":true,"value":{"accepted":true,"total":0}}；进程退出；D:\rune-review\host-home 已删除
```

真实用户目录前后清单完全一致（内容+mtime 哈希）：

```
%APPDATA%\skylight(Roaming)  FILES=82 BYTES=15298862 HASH=8c5c1d42…（前后相同，与报告 82/15,298,862 一致）
%LOCALAPPDATA%\skylight      FILES=0  BYTES=0        （前后相同）
%LOCALAPPDATA%\skylight-cli  MISSING                  （前后相同）
%LOCALAPPDATA%\dsh-serial-log FILES=12 BYTES=1247 HASH=92c51d87…（前后相同）
```

- 存储侧确认：`resolveSshDataDirectory`/`resolveLogArchiveDirectory` 都走 `resolveStorageRoot`（`host/storage-paths.js`），`SKYLIGHT_HOME` 设置时 `ssh/`、`logs/`、`skylight/`（发现+锁）全部落在隔离根下。
- token：只出现在隔离目录的 discovery 文件（0600 语义）与进程内存；原型证据中已脱敏。
- 临时文件/事件目录：Host 启动无额外全局临时落点；事件总线在内存；租约清理用隔离 `logsDir`。
- **遗漏（非阻塞，详见问题清单）**：
  1. `--instance` 单独使用时锁文件/发现目录仍在 `SKYLIGHT_HOME\skylight`（`app/announce.mjs:171-177`），同 home 并行会互相覆盖锁；关闭时 `app/main.mjs:809` 会无条件 `rm(host.lock.json)`，可能删掉生产 Host 的锁。文档明确「不支持」，但入口无警告/拒绝。
  2. 启动期 launcher 偏好迁移写 `%LOCALAPPDATA%\skylight-cli\launcher.json`（`app/migrate.mjs:290-315`，由 `app/main.mjs:623-626` 无条件调用），不经 `SKYLIGHT_HOME`；若旧 `dsh-serial-log\launcher.json` 存在而新位置不存在，隔离实例会写生产目录。本机该旧文件不存在，实测无影响；证据清单也未覆盖这两个目录。
  3. `host-isolated.ps1 -Clean` 无条件 `Remove-Item $HostHome -Recurse -Force`，且按 pid 文件 `Stop-Process -Force` 不校验进程身份（PID 复用风险），见 `scripts/host-isolated.ps1:69-81`。

### 3. 输入校验（🟢）

- 规则：1..64 位 `[A-Za-z0-9._-]`（`app/main.mjs:862`），空/超长/含 `/`、`\` 全部 `TypeError`。
- 真实入口退出行为：`node app\main.mjs --shell=never --instance=bad/name` → stderr `[host] app/main.mjs --instance needs 1..64 of [A-Za-z0-9._-] (got "bad/name")`，`EXITCODE=1`，未启动 Host、未写任何文件。
- 边界探针（`instanceFrom` 直接调用）：`--instance=`、`--instance`（无值）、64 位（OK）、65 位（ERR）、`bad/name`、`bad\name` 均符合预期；`--instance p4-fixture`、`--instance=a.b_c-1` 正常。
- 观察：`--instance=..` 与 `.` 会被接受，但值只作为管道名后缀拼接（分隔符已被正则拒绝），**不构成路径穿越**；`--instancefoo bar` 因前缀匹配会把 `bar` 当作实例名（`app/main.mjs:858-861`），是解析宽松，不是注入。

### 4. 只读接入与 shutdown 隔离（🟢）

- 代码级：`host_source.rs` 只发 `host.status`、`sessions.list` 两条 RPC（`:98/:115/:152/:248`），只连 `/events`（`:133`）与 `/serialLog/stream`（`:191`）；全文无 `serial.open`/`serial.write`/`sessions.close`/`host.shutdown`/`sessions.activate`。
- 行为级（评审自建 stub Host 录制探针，干净二进制）：
  - 请求：仅 `POST /rpc`；动作序列 `host.status, sessions.list, host.status, sessions.list`（`sessions.reset` 后刷新一次）。
  - WS：`/events?token=…`、`/serialLog/stream?sessionId=serial-1&token=…`；无其它路径。
  - `extraActions=[]`、`badPaths=[]`、`pass=true`（`D:\rune-review\probe-clean-after-revert.json`）。
- 真实隔离 Host 实跑：`SKYLIGHT_SOURCE=host` + 指向上面的隔离 discovery，原型 `--snap` 运行 exit 0；Host 会话列表保持空，无 open/write 效果。
- shutdown：原型代码没有任何 shutdown 调用；`host-isolated.ps1 stop` 只读 `$HostHome\skylight` 的 discovery 并对其 URL+token 发 `host.shutdown`，不会指向生产 discovery。实测 accepted(total 0) 只关掉 review1 实例。
- 缺口：**仓库没有只读行为的自动化回归守卫**（Rust 侧只有 overflow 一个测试）。变异②给 `host_source.rs` 加一条 `serial.write` 后 `cargo test` 仍然全绿，只有本评审的录制探针变红（见第四节）。

### 5. 2000 行修复（🟢）

- 根因与旧实现复核（`35a3b36` 源码）：`State.lines: Vec<String>`，虚拟行 key 为 `log-{i}`，超 `MAX_LINES=2000` 时 `lines.remove(0)` → 存活行内容随窗口平移换 key；`overflow-simulation.txt` 的 B00000005：`log-5→log-4→log-3` 与该实现一致。
- 修复：`LogLine { seq, text }` + 单调 `next_seq`（`main.rs:39-43`、`:183-199`），虚拟行 key 取 `log-{seq}`（`main.rs:1363-1366`）；行文本取 `lines[i].text`。
- 复跑（显式 target-dir）：`cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype overflow_keeps_stable_line_keys` → **1 passed / 0 failed**（test profile 0.34s 命中缓存、测试 0.01s）。
- 证据复核：解析 `evidence/p4/overflow/log-overflow.json`，实际挂载虚拟行 key 恰为 `log-5..log-46`（42 行），首个文本 `B00000005 xxxx…`，与 `REPORT-第四单元.md` 描述逐字一致。
- 观察：`virtual_rows` 的 key 闭包对 `i >= lines.len()`（仅 flashing 场景的 3 个追加行）回退为 `log-{i}`；当前 flashing 场景 `seq=0..999`、追加行下标 1000..1002，无碰撞，且该组合不可由交互进入，不构成本批缺陷。

### 6. 变异红证（🟢，3 组，全部还原）

见第四节；①红在仓库测试，②证明「无守卫」并由评审探针红，③红在仓库测试（Host 写动作能力门）。

### 7. 证据可信（🟢）

- `SHA256SUMS.txt` **32/32 OK**（`sha256sum -c`，exit 0）。
- 性能数值逐项复算（不是只对文字）：
  - idle 末样本：private `156,704,768 B`=149.4 MiB、WS `166,830,080`=159.1 MiB、GPU `62,476,288/43,606,016`=59.6/41.6 MiB，CPU `0/10.205s`，与 summary/REPORT 一致。
  - stream 末样本：private `201,285,632`=192.0 MiB、WS `212,869,120`=203.0 MiB、GPU 63.8/44.3 MiB、CPU `4.203/20.612s`=20.4%，一致。
  - startup：135/135/136 → 中位 135 ms；FIRST_SCREEN 155/179/182 → 中位 179 ms；一致。
  - scroll：用 `scroll-trace-*.jsonl` 重算 600 帧，**去掉首帧后 mean=2.0590**、p50=1.4205、p95=6.8904、p99=10.0726、>16.67ms 为 **1/599**，与 summary 的 2.059/1.421/6.890/10.073 逐一吻合；首帧 54.25 ms 即 max。
  - 口径注释（单进程、GPU 进程维度、stream 为等价夹具）成立。
- `npm test` 4 项既有红：
  - 在 HEAD 逐文件复跑 4 个文件：**114 tests / 110 pass / 4 fail**，失败名与 summary 完全一致（host-composition:161→断言 :221；intermittent-tools:95→:110；skylight-migration:611→断言 :648 `'moved' !== 'failed'`；storage-root-migration:1196→断言 :1216 `'copied' !== 'failed'`）。
  - 在 `35a3b36` 干净 worktree（D 盘临时 worktree，node_modules 以 junction 复用，已安全移除）复跑：host-composition **8/9**、intermittent-tools **20/21**，失败原因与 HEAD 相同 → 确属本批之前既有。
- 证据截图抽验：`product-host-empty.png` 显示「HOST 只读 / 新会话（只读）/ 未发现设备 / 只读」；`fixture-host-live-2.png` 显示 `BENCH-SIMULATED·921600·online`、2,000 行、`只读接入：不发送`、日志 B00002063…，与文字证据一致。

### 8. 编码守卫修复（🟢）

- `node --test test\encoding.test.mjs` → **6/6 pass**（含「每个被跟踪文本文件都被钉住」「仓库内存储为 LF」）。修复前该文件在 Windows 因 argv 超长 `ENAMETOOLONG` 失败的说法与改动动机一致。
- `.gitattributes` 仅新增 `*.rs`/`*.toml`/`Cargo.lock`/`*.jsonl`/`*.py` 的 `text eol=lf`，未放宽既有规则；`test/encoding.test.mjs` 改为 `git check-attr --stdin` 走临时文件 fd，断言未削弱，临时文件正常清理。
- 副作用检查：architecture/guard/host-entry 测试 **65/65 pass**，新导出 `instanceFrom` 未触发架构守卫。

### 9. 报告一致性（🟢，3 处文档小瑕疵）

- `REPORT-第四单元.md` 的 Host/性能数值、证据文件名、限制（只读固定第一串口会话、单次性能、4 项既有红）与代码/evidence 实际一致，未发现夸大。
- 小瑕疵（均非阻塞）：
  1. `app/README.md:152` 仍写「只使用确定性夹具（BENCH-SIMULATED），未接 Host / 真实设备」，与同文件上方「Host 只读接入（第四批）」自相矛盾（陈旧行）。
  2. `evidence/p4/REPORT.md:22` 仍写「生产只认 `--shell=never|auto`」，本提交已新增 `--instance`。
  3. `app/main.mjs:839-845` 原属 `shellModeFrom` 的 JSDoc 被新 `instanceFrom` 文档块隔开，现在同时压在 `instanceFrom` 上（`shellModeFrom` 无注释）；仅注释归属错误，无行为影响。

---

## 二、问题清单

| # | 严重度 | 位置 | 问题 | 建议 |
|---|---|---|---|---|
| 1 | 中低 | `app/announce.mjs:171-177`、`app/main.mjs:534` / `:809` | `--instance` 只隔离管道，不隔离 `host.lock.json` 与发现目录；同 `SKYLIGHT_HOME` 并行时后启实例覆盖锁，任一实例退出会无条件删除共享锁文件（可能删生产锁）。文档已声明「不支持」，但入口不警告/不拒绝 | `instance != ''` 且 `SKYLIGHT_HOME` 未设置（或与默认根相同）时打印警告并拒绝启动；或把 lock/discovery 也纳入实例命名空间 |
| 2 | 中低 | `app/main.mjs:623-626`、`app/migrate.mjs:290-315` | 隔离实例启动仍执行 launcher 偏好迁移，目标 `%LOCALAPPDATA%\skylight-cli\launcher.json` 在 `SKYLIGHT_HOME` 之外；若生产旧文件存在，构成对生产目录的写 | `host-isolated.ps1` 启动入口无法传 `launcherMigration:null`，可在 main.mjs 检测隔离实例时跳过，或给脚本加一个 `--no-migrations` 开关；同时把该目录纳入隔离证据清单 |
| 3 | 低 | `deliverables/rune-prototype/scripts/host-isolated.ps1:69-81` | `-Clean` 无条件递归删除任意 `-HostHome`；pid 文件过期时 `Stop-Process -Force` 可能命中复用的 PID | `-Clean` 前校验目录含本脚本写的标记/`skylight` discovery；kill 前校验进程名/命令行或 discovery pid 一致 |
| 4 | 低 | `deliverables/rune-prototype/app/src/host_source.rs`（全文件） | 原型只读没有自动化回归守卫：变异加入 `serial.write` 后 `cargo test` 仍 1 passed | 加一个 stub Host/动作白名单测试（或架构守卫扫描 `host_source.rs` 的 action 常量），把 `host.status`/`sessions.list` 固定下来 |
| 5 | 建议 | `app/main.mjs:858-861` | `startsWith('--instance')` 过宽：`--instancefoo bar` 会把 `bar` 当实例名；`..`/`.` 也被接受（仅管道后缀，无穿越风险） | 只接受 `--instance=` 或独立 `--instance` token；可选拒绝纯 `.`/`..` 以贴合「路径注入」语义 |
| 6 | 建议 | `app/README.md:152`、`evidence/p4/REPORT.md:22`、`app/main.mjs:839-845` | 文档陈旧/注释归属错误（见 9.3 条） | 顺手修正 |

**阻塞项：无。** 上述 1/2 是「按交付脚本用法不会触发、但缺少护栏」的潜在泄漏路径；建议下一批与「写动作/多会话」一起收口。

---

## 三、变异红证记录（全部已还原）

基线提交 `ed211b1`；每组变异后均已还原，变异前后均无已跟踪改动（评审结束时仅本 REVIEW 为未跟踪文件）。

### 变异①：去掉 `.NAME` 管道后缀（模拟隔离失效）

```text
app/announce.mjs:  const suffix = instance === '' ? '' : `.${instance}`;
              →     const suffix = ''; // MUTATION
node --test test\host-instance.test.mjs
```

结果：**✖ fail 1 / pass 1, EXITCODE=1**

```text
✖ 默认管道名/存储路径不变；实例只加后缀
  AssertionError: '\\\\.\\pipe\\skylight.73d43c3e9117' !== '\\\\.\\pipe\\skylight.73d43c3e9117.p4'
  at test\host-instance.test.mjs:30:10
```

还原：`git checkout -- app/announce.mjs`，重跑该测试 2/2 绿。

### 变异②：放行写动作（原型只读客户端）

```text
app/src/host_source.rs（fetch_sessions 之前插入）:
  let _ = rpc(&host, port, &discovered.token, "serial.write",
              "{\"sessionId\":\"serial-1\",\"data\":\"00\"}");
cargo build --target-dir "D:\rune-target"        # 53.74s, exit 0
node D:\rune-review\probe-readonly.mjs <exe>     # stub Host 录制探针
```

结果：探针 **红（EXITCODE=2）**

```json
"actions": ["host.status", "serial.write", "sessions.list", "host.status", "sessions.list"],
"extraActions": ["serial.write"], "pass": false
```

同一变异下 `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype overflow_keeps_stable_line_keys` → **1 passed**（仓库测试不覆盖只读，属问题清单 #4）。

还原：`git checkout -- deliverables/.../host_source.rs`，`cargo build` 干净重建（19.34s），探针复跑 **pass=true**（`extraActions=[]`）。

### 变异③：放宽 Host 写动作能力门（`host.shutdown` human-only）

```text
app/main.mjs:196:  if (caller?.capabilities?.shutdownHost !== true) {
              →    if (false && caller?.capabilities?.shutdownHost !== true) {
node --test --test-name-pattern "S2 requires verified human capability" test\host-lock.test.mjs
```

结果：**✖ fail 1, EXITCODE=1**

```text
✖ shutdown: S2 requires verified human capability, otherwise host/human-only
  AssertionError: mcp 不许关主机  (actual true !== expected false)
  at test\host-lock.test.mjs:708:12
```

还原：`git checkout -- app/main.mjs`；`git status --porcelain` 空；`git log -1` 仍为 `ed211b1`。

---

## 四、复验命令与结果汇总

| 命令（Windows node v24.15.0 / cargo 1.100.1，PowerShell） | 结果 |
|---|---|
| `node --test test\host-instance.test.mjs` | 2 pass / 0 fail |
| `node --test test\host-lock.test.mjs test\host-rpc.test.mjs` | 50 pass / 0 fail（72.6s） |
| `node --test test\encoding.test.mjs` | 6 pass / 0 fail |
| `node --test test\architecture.test.mjs test\architecture-guard-mutations.test.mjs test\host-entry.test.mjs` | 65 pass / 0 fail |
| `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype overflow_keeps_stable_line_keys` | 1 passed / 0 failed |
| `sha256sum -c SHA256SUMS.txt`（evidence/p4） | 32/32 OK，exit 0 |
| 4 个既有红文件 @HEAD | 114 tests / 110 pass / 4 fail（与 summary 同名同断言） |
| host-composition @35a3b36（D 盘临时 worktree） | 8/9，fail 1（:161/:221） |
| intermittent-tools @35a3b36 | 20/21，fail 1（:95/:110） |
| 隔离 e2e（`host-isolated.ps1 start/status/stop -Clean`，Home=`D:\rune-review\host-home`，Instance=`review1`） | 启停/健康/两条只读 RPC/shutdown accepted(total 0)/home 删除/真实用户目录不变 |
| 只读录制探针（干净/变异/还原后） | pass / fail(serial.write) / pass |

环境合规：所有 cargo 命令均显式传入 `--target-dir "D:\rune-target"`；临时 worktree、探针与报告中间产物均在 D 盘；C 盘只产生 node 临时小文件。评审新增的唯一仓库文件为本 REVIEW（未跟踪、未提交）。
