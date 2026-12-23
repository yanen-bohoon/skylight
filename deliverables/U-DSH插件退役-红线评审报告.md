# 红线评审报告 · U-DSH 插件入口退役（item 83）

- 结论：🟢 **通过**（阻塞项 0 条；非阻塞建议 5 条）
- 评审对象：开发分支 `retire-dsh-plugin`，提交 `a9762aca7bf8a74b1f7a40de57169ab97b8492da`（`a9762ac`），基线 `main` @ `5fa7775a74a67c58c6c36a372f86320fd95112a1`（`5fa7775`）
- `git merge-base main HEAD`：`5fa7775a74a67c58c6c36a372f86320fd95112a1`（= `main` HEAD）✅
- 评审工作区：`platy`（分支 `yanen-bohoon/platy` @ `a9762ac`，与评审对象同提交）；评审期间未改开发分支、未改任何被评审代码
- 评审范围：`git diff main retire-dsh-plugin`（21 文件，+171/−1147；其中自测记录 1 文件 +156，代码/测试/配置 20 文件 +15/−1147）
- 环境：WSL2，Node v24.15.0，npm 11.12.1

> 环境说明：`platy` 工作树的 `.git` 文件原指向 Windows 路径（`C:/...`），WSL 下 git 无法解析；我把**本工作树**的 `.git` 指针改为对应的 `/mnt/c/...` 路径（仅本地元数据，非受跟踪文件，未动主仓或其它工作树元数据），之后所有 git 命令正常。报告与测试均在恢复后的干净工作区完成。

---

## 一、阻塞项（必须修复才能通过）

**无。**

本次提交把「DSH 不再加载插件」这一目标完整落地：`index.js`、`cordis.patch.yml` 已删；四个 `register*` 接线段已删且生产代码对它们的引用为 0；`package.json` 的 `dsh` 段、`exports["."]`、`files` 中旧入口映射均已移除且 JSON 可解析、`exports`/`files` 自洽；受保护路径零 diff；守卫与测试的删改均只针对旧入口断言/注册用例，没有夹带削弱无关断言；全量 `npm test` 数字与自测记录逐项一致（1634 / 1614 过 / 10 红 / 10 跳过），红名单恰为环境基线 10 条；`client.js` 无生成漂移。唯一值得记录的是「旧入口回流没有正向回归拦截」，经实测评估定为**非阻断**（N-1，理由见下），建议在后续卡或合并前顺手补一条负向断言。

---

## 二、非阻塞建议（可选优化，不阻塞合并）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| N-1 | `test/manifest.test.mjs:17-38`、`test/architecture.test.mjs:729-748`、`test/encoding.test.mjs:115-117`、`test/host-contract.test.mjs:535-542`；四个工具模块导出面 | 补一组「旧入口不得回流」的负向断言：`package.json` 不得再有 `dsh` 键；根目录 `index.js`、`cordis.patch.yml` 不得存在；四个 `*-tool.js` 不得再导出 `registerSerial*Tool` / `registerSshTerminalTool`（或 `Object.keys(mod)` 不含 `register` 前缀导出）。可参考 `test/client.test.mjs:151-175` 的 `removed` 清单写法 | 我做了实测（临时恢复后还原，见 §五）：把 `dsh` 段加回 `package.json` 后 `manifest.test.mjs` 仍 4/4 绿；把 `registerSerialLogTool` 加回 `host/agent-tool.js` 后 `agent-tool.test.mjs` 仍 11/11 绿；把 `main` 的完整 `index.js` 放回根目录后 `architecture`（29/29）、`encoding`（6/6）、`host-contract`（42/42）全绿。即这三类回流目前**完全无测试拦截**。`cordis.patch.yml` 若重新入库为受跟踪文件，会因 `.gitattributes` 已删 `cordis.patch.yml` 行、无 `*.yml` 规则而被 `encoding.test.mjs:156-185` 的受跟踪文件守卫兜住（`git check-attr` 实测 `text/eol/diff` 均 `unspecified`）。定为非阻断：本次改动本身无功能缺陷、没有削弱既有守卫（删的是旧入口正向断言，不是把通用守卫改松）；回流需要未来主动改 `package.json`/工具文件/根目录，属于回归防线补强，建议随本卡或紧接着的迁移卡补上 |
| N-2 | `deliverables/U-DSH插件退役-自测记录.md:126-128` | §5.4 验收 grep 的模式写成了 `registerSerialTool\|registerSshTool`，这两个名字在仓库里从未存在；应改为实际删除的四个符号 `registerSerialLogTool\|registerSerialFlashTool\|registerSerialSessionTool\|registerSshTerminalTool` | 按记录里那条命令执行，即便四个 `register*` 接线段全部回流也仍会得到 0 命中，等于该验收证据无效。实际删除我用真名 grep 验证为 0 命中（`git grep -nE 'registerSerial(Log|Flash|Session)Tool\|registerSshTerminalTool'` 仅在 `deliverables/` 历史记录外无命中），结论成立，只是记录中的命令写旧了，建议更正以免后人照抄 |
| N-3 | `test/host-rpc.test.mjs:904`（被删用例）、`host/rpc.js` | 按卡片裁定删掉了导入 `index.js` 的旧入口注册用例（该用例同时断言了 26 条 Fetch 路由 + 1 条别名 + 2 条 upgrade stream 的完整路径表）；`host/rpc.js` 保留后，目前只剩 `test/log-persist.test.mjs:1457-1459` 断言 `logs/prune`、`logs/read` 两条 method 在表内，26+1+2 的整表清单再无直接断言 | 属按范围删除，不是阻断；但 `host/rpc.js` 仍保留 1313 行和 175 例测试，后续迁移/清理卡动它之前若想保住路由表清单，建议补一条不依赖 `index.js`、直接 import `SERIAL_LOG_ROUTES`/`SERIAL_LOG_ALIAS_ROUTES` 的集合断言，或明确随死代码一起删除 |
| N-4 | `test/host-rpc.test.mjs:6-7` | 顶部仍保留 `process.env.DSH_SERIAL_CLI_DISCOVERY_FILE = ...` 与 `process.on('exit', ...)` 清理；这是给已删的 `index.js` 注册用例防误写真实 discovery 文件用的，现在无消费者 | 无害残留（同进程内其它测试不读该变量），可在顺手清理时删掉，避免后来人误以为 `host-rpc.test.mjs` 仍会加载旧入口 |
| N-5 | `deliverables/U-DSH插件退役-自测记录.md:50-72`（§2.2 表格「旧端点使用」列） | 表格对个别文件的端点列得不精确：`test/operation-result.test.mjs` 实际只调用了 `ssh/terminal/input`（表里的 `logs/read\|logs/sessions` 只是错误码字符串，见 `test/operation-result.test.mjs:101,143-151`）；`test/close-timeout-copy.test.mjs` 除表列的 `logs/read`、`session/close`、`ssh/terminal/input` 外还 mock 了 `serialLog/session/list`（`:163`） | 不影响「12 个测试文件、175 例」的总数结论，也不影响保留裁定；若后续清理卡按表逐条迁移，建议以实际 handler 调用为准重新扫一遍，避免漏掉 `session/list` 这条 |

---

## 三、红线检查项逐条证据

### 1. 范围核对 ✅

`git diff --name-status main retire-dsh-plugin` 恰为 21 个文件：

- 删除（4）：`index.js`、`cordis.patch.yml`、`test/dsh-03-contract.test.mjs`、`test/dsh-030-compat.test.mjs`
- 修改（16）：`.gitattributes`、`package.json`、`host/agent-tool.js`、`host/flash-tool.js`、`host/session-tool.js`、`host/ssh-tool.js`、`test/manifest.test.mjs`、`test/architecture.test.mjs`、`test/architecture-guards.mjs`、`test/encoding.test.mjs`、`test/host-contract.test.mjs`、`test/agent-tool.test.mjs`、`test/flash-tool.test.mjs`、`test/session-tool.test.mjs`、`test/ssh-tool.test.mjs`、`test/host-rpc.test.mjs`
- 新增（1）：`deliverables/U-DSH插件退役-自测记录.md`（156 行）

`git diff --stat main retire-dsh-plugin`：`21 files changed, 171 insertions(+), 1147 deletions(-)`；剔除自测记录后：`20 files, +15 -1147`（`git diff --numstat ... -- . ':!deliverables/U-DSH插件退役-自测记录.md'` 汇总核对一致）。`.gitattributes` 只删了 `cordis.patch.yml text eol=lf` 一行，是删除 `cordis.patch.yml` 的配套清理，且不在受保护路径内。

受保护路径零 diff（实测 `git diff --exit-code main retire-dsh-plugin -- client.js client-src shell app mcp host/actions.js host/protocol.js host/mcp-face.js host/log-archive.js host/rpc.js host/serial-cli-bridge.js scripts/serial-cli.mjs docs` 退出码 0，无输出）：`client.js`、`client-src/`、`shell/`、`app/`、`mcp/`、`host/actions.js`、`host/protocol.js`、`host/mcp-face.js`、`host/log-archive.js`、`host/rpc.js`、`host/serial-cli-bridge.js`、`scripts/serial-cli.mjs`、`docs/` 全部未动。`git diff --check main retire-dsh-plugin` 退出码 0（无空白错误）。

### 2. 删除完整性 ✅

- `index.js`、`cordis.patch.yml` 在工作树与分支中均不存在（`test -e` 与 `git ls-tree` 均为空）。
- `package.json` JSON 可解析；无 `dsh` 键（全文检查 1-90 行）；`exports`（`:25-29`）为 `./client`、`./locale/*.json`、`./icon` 三项；`files`（`:30-37`）为 `host`、`scripts`、`client.js`、`locale/*.json`、`docs`、`icon.svg`，不再含 `index.js`/`cordis.patch.yml`；`build.files`（`:62-70`）不含旧入口；`main` 仍为 `shell/main.mjs`（`:5`）。
- 四个工具文件删除接线段后导出仍完整：`host/agent-tool.js:486` `createSerialLogTool`；`host/flash-tool.js:25` `PARAMETERS`、`:948` `createSerialFlashTool`；`host/session-tool.js:308` `createSerialSessionTool`；`host/ssh-tool.js:275` `screenPayload`、`:1233` `createSshTerminalTool`。生产引用方 `app/services.mjs:17`（`createSerialFlashTool`）与 `host/actions.js:64`（`screenPayload`）仍能解析。
- 被删的 `registerSerialLogTool` / `registerSerialFlashTool` / `registerSerialSessionTool` / `registerSshTerminalTool` 全仓 grep（排除 `deliverables/` 历史记录）0 命中；四个工具文件内也无残留 `register*` 符号。
- `node --check` 对关键文件与全部 10 个修改的测试/守卫文件（共 19 个文件，含四个工具文件、`host/rpc.js`、`host/serial-cli-bridge.js`、`app/main.mjs`、`mcp/proxy.mjs`、`scripts/serial-cli.mjs`）全部通过。

### 3. 守卫与测试删改审查 ✅

逐文件看过 diff，结论：**只删了旧入口断言/注册用例，没有把无关断言改宽、改成同义反复，也没有削弱通用守卫**；未发现「删得比该删的多」。

| 文件 | 删改内容 | 判定 |
|---|---|---|
| `test/manifest.test.mjs` | 删 `pathToFileURL` 导入；首个测试去掉 `exports["."]`、`files` 的 `index.js`/`cordis.patch.yml` 以及全部 `pkg.dsh.*` 断言；删「cordis.patch.yml inserts...」与「index.js exports...」两个用例（6→4） | 仅旧入口断言，保留的 4 个用例未改弱 |
| `test/architecture.test.mjs` | 5 处扫描集去掉 `path.join(ROOT, 'index.js')`：storage 扫描（`:502`）、open 词汇扫描（`:546`）、G3（`:730-732`）、G4 `PROTOCOL_NAME_SOURCES`（`:746-748`）、loopback 扫描（`:872-876`）；对应注释更新；G3 的 `COMPOSITION_ROOT_DEBT` 销账检查（`:736-742`）原样保留 | 扫描对象消失后的配套移除；其它文件仍在扫描集内，G2/G3/G4 判据与债务检查未改 |
| `test/architecture-guards.mjs` | 只删 `COMPOSITION_ROOT_DEBT['index.js']` 一格（2 个类名×1 次）；`'host/serial-service.js'` 条目（`:695`）与 `compositionRootViolations` 逻辑未动 | 旧组合根消失后销账，逻辑未改 |
| `test/encoding.test.mjs` | BOM 扫描去掉 `files.push('index.js')`（`:115-117`）；`.gitattributes` 样本表去掉 `'index.js'`（`:134-142`）；标题/注释更新；按受跟踪文件批量检查的守卫（`:156-185`）原样保留 | 仅移除不存在的扫描对象 |
| `test/host-contract.test.mjs` | 9 个 host 错误码收集的扫描目录去掉根 `index.js`（`:536-542`）；错误码集合与断言未动 | 仅移除不存在的扫描对象 |
| `test/agent-tool.test.mjs` | 去掉 `registerSerialLogTool` 导入；删 2 个注册用例（13→11） | 仅旧入口注册用例 |
| `test/flash-tool.test.mjs` | 去掉 `registerSerialFlashTool` 导入；删 1 个注册用例（21→20） | 仅旧入口注册用例 |
| `test/session-tool.test.mjs` | 去掉 `registerSerialSessionTool` 导入；删 1 个注册用例（6→5） | 仅旧入口注册用例 |
| `test/ssh-tool.test.mjs` | 去掉 `registerSshTerminalTool` 导入；删 2 个注册用例（21→19）；顶部 `fs/os/path` 导入与 `DSH_SERIAL_CLI_DISCOVERY_FILE` 环境设置/清理一并删除（只为已删的 `index.js apply()` 用例服务，见 `test/ssh-tool.test.mjs` diff 顶部） | 仅旧入口用例及其专用环境设置 |
| `test/host-rpc.test.mjs` | 删 1 个导入 `index.js` 的注册用例（32→31）；其余用例未动（顶部残留环境设置见 N-4） | 仅旧入口注册用例 |
| `.gitattributes` | 只删 `cordis.patch.yml text eol=lf` 一行 | 配套清理，不削弱规则 |

补充：`test/architecture-guard-mutations.test.mjs` 未改，也不含根 `index.js` 引用；四个工具测试的其余用例均直接使用 `create*Tool`，不依赖 `register*`。

### 4. 测试数对账 ✅

自测记录报全量 1649→1634（−15）。逐项拆分正好 15：

- `test/dsh-03-contract.test.mjs` 整文件删除：**3**
- `test/dsh-030-compat.test.mjs` 整文件删除：**3**
- `test/manifest.test.mjs` 删 2 个用例（`cordis.patch.yml` 断言用例 + `index.js` exports 用例）：**2**
- `test/agent-tool.test.mjs`：**2**
- `test/flash-tool.test.mjs`：**1**
- `test/session-tool.test.mjs`：**1**
- `test/ssh-tool.test.mjs`：**2**
- `test/host-rpc.test.mjs`：**1**

合计 3+3+2+2+1+1+2+1 = **15**。协调者卡片中先列出的「dsh-03 3 + dsh-030 3 + 四工具 6 + host-rpc 1 = 13」之外的 **2 例**，就是 `test/manifest.test.mjs` 删掉的两个旧入口用例；对账闭合，无其它用例丢失。

### 5. 依赖图声明核对 ✅

- `host/rpc.js`：删除 `index.js` 后，生产代码（`host/`、`app/`、`mcp/`、`shell/`、`scripts/`）无 import 方；仅 `test/` 下 12 个测试文件导入（`host-rpc`、`log-persist`、`log-viewer`、`project-isolation`、`operation-result`、`ssh-terminal-rpc`、`intermittent-rpc`、`session-rpc-scope`、`close-timeout-copy`、`write-data`、`serial-open-vocabulary`、`close-timeout-end-to-end`，与记录 §2.2 一致）；`deliverables/evidence/` 的历史证据脚本也有引用，但不属于生产代码/发布 `files`。模块自身加载正常：`SERIAL_LOG_ROUTES.length === 26`、`SERIAL_LOG_ALIAS_ROUTES.length === 1`，`host/rpc.js` 1313 行。
- `host/serial-cli-bridge.js`：生产代码唯一 import 方是 `scripts/serial-cli.mjs:24`（导入 5 个纯函数：`isInstanceDiscoveryFileName`、`isProcessAlive`、`probeHostHealth`、`resolveStableDiscoveryDirectory`、`stripAnsi`）；唯一构造 `createSerialCliBridge` 的生产方原本就是已删的 `index.js`。测试侧 6 个文件引用（`serial-cli-launcher`、`serial-cli-bridge`、`serial-cli-mcp-gaps`、`serial-open-vocabulary`、`write-data`、`close-timeout-copy`），与记录一致。
- 被删 `register*` 符号：全仓无生产引用（0 命中）。
- `scripts/serial-cli.mjs`：`node --check scripts/serial-cli.mjs` 通过；`test/serial-cli-args.test.mjs` 2/2 通过；全量中 `serial-cli-launcher` 的 2 条红为环境基线（TEMP/TMP 目录断言），非本次改动引入。
- 记录 §三 的 CLI 宿主结论与 §四 的 26 个旧 RPC 死端点清单均已实测核对（`host/rpc.js` 26 路由 + 1 别名；`app/announce.mjs` 与 `scripts/serial-cli.mjs` 的 discovery 文件名、鉴权头、载荷形状、stream 路径差异均如记录所述），可作为后续迁移卡依据。

### 6. 全量测试复核 ✅

我自己跑了 `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`，耗时 265376.94ms ≈ 4 分 25 秒）：

```
ℹ tests 1634
ℹ suites 0
ℹ pass 1614
ℹ fail 10
ℹ cancelled 0
ℹ skipped 10
ℹ todo 0
```

与期望 **1634 / 1614 过 / 10 红 / 10 跳过** 逐项一致。红名单恰为环境基线 10 条（`grep "^✖"` 输出）：

- `ensure-electron` 4 条（版本一致/缺失/旧版/重装后版本不对，日志行 280-283）
- `host-composition` 2 条（composition: every registered action... / profiles, guard and log settings...，行 352、355）
- `intermittent-tools` 1 条（serial_session open forwards presence options...，行 572）
- `serial-cli-launcher` 2 条（TEMP/TMP 稳定目录两条，行 932、943）
- `ssh-profile-client` 1 条（SSH draft card offers managed/external/legacy modes...，行 1413）

共 4+2+1+2+1 = 10 条，无新增红。已知抖动项（`client.test.mjs:727`、shell-mount、host-migration rename）本次全量均通过，未出现在红名单，无需单独复跑。

### 7. 生成物无漂移 ✅

- `node scripts/build-client.mjs` 输出：`client.js generated regions already up to date`（退出码 0）。
- `git diff --exit-code -- client.js` 退出码 0，`client.js` 无改动。

### 8. 「删掉的东西会不会悄悄流回来」评估（非阻断 N-1）⚠️

结论：**当前没有正向测试拦截回流**，已用临时恢复实验实证（实验后已还原，`git status --short` 为空、`git diff --exit-code` 退出码 0）：

| 回流场景 | 实验 | 结果 |
|---|---|---|
| `package.json` 加回 `dsh` 段（保持现有 exports/files） | 临时写回 `dsh.bundle.patch`/`dsh.client`，跑 `test/manifest.test.mjs` | 4/4 通过（未拦截） |
| `host/agent-tool.js` 加回 `registerSerialLogTool` 导出 | 临时追加导出，跑 `test/agent-tool.test.mjs` | 11/11 通过（未拦截） |
| 根目录放回 `main` 的完整 `index.js` | `git show main:index.js > index.js`，跑 `architecture` / `encoding` / `host-contract` | 29/29、6/6、42/42 全通过（未拦截） |
| 重新入库 `cordis.patch.yml` | `git check-attr text eol diff -- cordis.patch.yml`（临时放置后测） | `text/eol/diff` 均 `unspecified`；若受跟踪，`test/encoding.test.mjs:156-185` 会红（间接兜住） |

判断：不构成阻断。本次提交没有把任何通用守卫改弱，删除本身干净且行为目标已达成；回流需要未来主动改文件，属于回归防线增强。但考虑到卡片把「本仓历史高发点」点出来，且 `test/client.test.mjs:151-175` 已有 `removed` 清单先例，**强烈建议**补一组负向断言（见 N-1 具体落点），成本很低。若协调者要求本卡必须自带回流拦截，则可把它升级为阻断项；按当前红线定义（删除完整、无回归、守卫未被削弱）我判为非阻断。

### 9. 自测记录与实测一致性 ✅（两处小瑕疵 N-2、N-5）

- 删除清单与 diff 一致：`index.js` 194 行、`cordis.patch.yml` 3 行、dsh-03 209 行、dsh-030 210 行、四个工具文件 −39/−38/−30/−38；`git diff --numstat` 与记录 §一 吻合。
- 记录 §5.3 的 1649→1634、红名单 10 条与我的全量实测一致；§5.2 定向 193 例（manifest/encoding/host-contract 52 + host-rpc/四工具/architecture/architecture-guard-mutations 141）我复跑为 193 通过、0 失败。
- 记录 §2.1/§2.2 依赖证据与实测一致（bridge 生产 import 方仅 `scripts/serial-cli.mjs:24`；rpc 12 个测试文件 175 例；逐文件用例数 31/34/24/24/20/8/7/7/7/6/5/2 合计 175）。
- 记录 §三 CLI 宿主结论与 §四 旧 RPC 死端点清单均存在且实测成立（26 端点 + 1 别名、1313 行、五处接线点列明），满足「供后续迁移卡」的要求。
- 瑕疵：§5.4 grep 命令符号写旧（N-2）；§2.2 表格端点列不精确（N-5）。均不影响删除事实与结论，属文档精度问题。

### 10. 红线之外约束 ✅

- 未 push：`git branch -r` 只有 `origin/HEAD`、`origin/main`、`origin/yanen-bohoon/log-persist`，无 `origin/retire-dsh-plugin`；`git reflog show retire-dsh-plugin` 仅显示从 `main` 创建与提交 `a9762ac` 两条。
- 未触碰其它工作树：`git worktree list` 仍列出主仓（`main` @ `5fa7775`）、`cuskeel`（`retire-dsh-plugin` @ `a9762ac`）、`platy`（本工作树）、`wrasse`（detached @ `5fa7775`）；未运行 `git worktree prune/remove`（列表中 `prunable` 是 Windows 路径在 WSL 下的显示，不是本次操作产生）。本工作树只改了本地 `.git` 指针（见环境说明）。
- 未杀/重启宿主或 DSH 桌面端；未改 MCP 契约、shell 行为、`docs/`、`client.js`、`client-src/`（受保护路径 diff 为 0）。
- 提交范围：本报告只新增 `deliverables/U-DSH插件退役-红线评审报告.md`，未改开发分支 `retire-dsh-plugin`（其 HEAD 仍为 `a9762ac`）。

---

## 四、实际执行的命令与结果摘要

| 命令 | 结果 |
|---|---|
| `git rev-parse HEAD` / `git merge-base main HEAD` | `a9762aca7bf8a74b1f7a40de57169ab97b8492da` / `5fa7775a74a67c58c6c36a372f86320fd95112a1` |
| `git diff --name-status main retire-dsh-plugin` | 21 文件：4 删、16 改、1 增（自测记录） |
| `git diff --stat main retire-dsh-plugin` | 21 files, +171/−1147；剔除记录后 20 files, +15/−1147 |
| `git diff --exit-code main retire-dsh-plugin -- client.js client-src shell app mcp host/actions.js host/protocol.js host/mcp-face.js host/log-archive.js host/rpc.js host/serial-cli-bridge.js scripts/serial-cli.mjs docs` | 退出码 0，无输出（受保护路径零 diff） |
| `git diff --check main retire-dsh-plugin` | 退出码 0 |
| `git grep -nE 'registerSerial(Log\|Flash\|Session)Tool\|registerSshTerminalTool'` | 除 `deliverables/` 历史记录外 0 命中 |
| `node --check <19 个关键/改动文件>` | 全部通过 |
| `node -e "import('./host/rpc.js')..."` | 26 routes、1 alias、`serialLog/ports/list` |
| `node --test --test-isolation=none test/serial-cli-args.test.mjs` | 2/2 通过 |
| 定向测试（manifest+encoding+host-contract 52；host-rpc+四工具+architecture+architecture-guard-mutations 141） | 193 通过 / 0 失败 |
| `node scripts/build-client.mjs` + `git diff --exit-code -- client.js` | `client.js generated regions already up to date`；diff 退出码 0 |
| `npm test`（全量） | **1634 tests / 1614 pass / 10 fail / 10 skipped**，耗时 265.4s；红名单恰为基线 10 条 |
| 回流实验 A–E（临时恢复 dsh 段 / `registerSerialLogTool` / `main:index.js`，分别跑 manifest、agent-tool、architecture、encoding、host-contract） | 4/4、11/11、29/29、6/6、42/42 全通过；实验后已还原，`git status --short` 空 |
| `git branch -r`、`git reflog show retire-dsh-plugin`、`git worktree list` | 无远程开发分支、无 push、四个工作树均在 |

---

## 五、结论

- **结论：🟢 通过**（阻断 0，非阻断 5）。
- 本次 DSH 插件入口退役删除完整、范围干净、守卫与测试未被无关削弱、全量数字与自测记录完全对账，满足红线要求。
- 建议（不阻塞合并）：合并前或下一卡补上 N-1 的「旧入口不得回流」负向断言，并顺手修正自测记录 §5.4 的 grep 符号（N-2）与 §2.2 表格（N-5）；`host/rpc.js` 清理卡处理路由表覆盖（N-3）与残留环境设置（N-4）。
