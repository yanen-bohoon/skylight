# 红线评审报告 · 改名 Skylight 与首次启动数据迁移（item 83 第二步）

- 结论：🟢 **通过**（阻塞项 0 条；非阻塞建议 4 条）
- 评审对象：开发分支 `yanen-bohoon/glaucus`，提交 `3a272dbcb8ce6d1efa9e31e7335b2b034ea2ffd0`（`3a272db`），基线 `main` @ `ed556013ef5f03b8981999230cf917dc54f40690`（`ed55601`）
- `git merge-base main HEAD`：`ed556013ef5f03b8981999230cf917dc54f40690`（= `main` HEAD）✅
- 评审工作区：`hippocamp`（分支 `yanen-bohoon/hippocamp` @ `3a272db`，与评审对象同提交）；评审期间未改开发分支、未改任何被评审代码（临时变异均原样回滚，见 §四）
- 评审范围：`git diff main yanen-bohoon/glaucus`（63 文件，+1208/−309；其中代码/测试/配置/文档 61 文件 +955/−305，交付记录 2 文件 +253/−4）
- 环境：WSL2，Node v24.15.0，npm 11.12.1

> 环境说明：`hippocamp` 工作树的 `.git` 文件指向 Windows 路径，所有 git 命令统一带 `GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/hippocamp`、`GIT_WORK_TREE=$PWD`；未修改任何 `.git` 元数据。

---

## 一、阻塞项（必须修复才能通过）

**无。**

本次改名与首次启动迁移的核心红线全部满足：两处迁移（CLI 启动器偏好、Electron userData）都落在真实启动路径上，只告警不阻断、不覆盖已有新数据、可幂等重入；改名后的管道名、发现目录/文件、鉴权头、IPC 通道、`window.skylight`、环境变量两端一致；`host/rpc.js` 零 diff（N-3 未夹带），存储根 `~/.dsh/storages/io-workbench/`、`DSH_HOME` 语义、`repository.url`、打包分支均未触碰；N-1 断言组与迁移测试都经变异红证实证有效且回滚干净；独立全量测试与自测记录逐项一致（1649 / 1629 过 / 10 红 / 10 跳过），红名单恰为环境基线 10 条。剩余 4 条均为文档精度、兼容说明与调用点测试补强类建议，不构成功能缺陷。

---

## 二、非阻塞建议（可选优化，不阻塞合并）

| # | 位置 | 问题 | 证据 | 建议 |
|---|---|---|---|---|
| N-1 | `app/main.mjs:596-602`、`scripts/serial-cli.mjs:142-157,619`、`shell/main.mjs:619-629` | 三个迁移**调用点**没有直接自动化测试：`createMainHost` 调用 `launcherMigration`、`serial-cli.mjs` `main()` 调 `migrateLauncherPrefsOnce`、`createElectronShell` 调 `migrateUserDataDirectory` 均只由实现代码保证；现有 `test/client-registry.test.mjs:75`、`test/host-events-snapshot.test.mjs:42`、`test/host-lock.test.mjs:905,930,980,1042`、`test/shell-window-show.test.mjs:64` 反而都传 `launcherMigration: null` 隔离；`createElectronShell` 仓库本无单测，WSL 下真实 Electron userData 迁移也未实际跑过 | 迁移函数本体有 13 例真实文件系统测试 + 变异红证（M1/M2），但调用点若未来被挪到锁之后、参数改错或漏调，现有测试不会变红；`scripts/serial-cli.mjs` 的 `DSH_SERIAL_LAUNCHER_PREFS` 跳过迁移分支也无测试 | 建议补 3 条轻量测试：`createMainHost` 注入 spy `launcherMigration` 断言在 `migrate` 之后、`acquire` 之前以 `{ env, warn }` 调用一次；用假 electron 模块测 `createElectronShell` 断言 `setName('Skylight')` → 迁移 → `whenReady()` 顺序；CLI 用临时 HOME / `DSH_SERIAL_LAUNCHER_PREFS` 覆盖各跑一次 `main()` 验证迁移在 `readPrefs` 前发生且覆盖时跳过 |
| N-2 | `README.md:474,476` | 本分支把 `.gitattributes` 里 `cordis.patch.yml` 相关表述从 5 个文件改为 4 个，但同段两处残留旧计数 | `README.md:474`：「本卡钉住的是这 4 个：`.gitignore`、`icon.svg`、`package.json`、`package-lock.json`；更早的检出里可能不止这 **5** 个」；`README.md:476`：「实测那 **5** 个文件 `git diff` 为空」 | 两处「5」改为「4」（或改为「不止这几个」「这些文件」） |
| N-3 | `host/serial-cli-bridge.js:63-68`、`scripts/serial-cli.mjs:10-13`、`README.md:233,241,249,301` | 过渡双写/老 CLI 兼容说明与实现不一致：注释与 README 称 `%TEMP%\skylight-cli.json` 是「还没升级的老 CLI 只读」的位置，但改名前的旧 CLI 实际读 `%TEMP%\dsh-serial-log-cli.json`、固定目录是 `%LOCALAPPDATA%\dsh-serial-log\`（见 `main:host/serial-cli-bridge.js:64-68`、`main:scripts/serial-cli.mjs:32,125`） | 新宿主写 `%LOCALAPPDATA%\skylight-cli\` + `%TEMP%\skylight-cli.json`，新 CLI 读这两处，新旧两端内部一致（卡片正是要求 `%TEMP%\skylight-cli.json` 两处一致、`resolveStableDiscoveryDirectory`→`skylight-cli`）；但跨版本而言旧 CLI 找不到新宿主、新 CLI 也找不到旧宿主，「过渡双写（老 CLI 兼容）」这一节名不副实；自测记录 §1 第 54/55 行也记录了这次改名，但 §2 保留旧键表未提旧 temp 文件名 | 二选一：若要保留跨版本过渡，在宿主双写与新 CLI 候选里**额外**兼容旧文件名/旧固定目录 `dsh-serial-log`；否则把注释与 README 改为「改名后新旧 CLI/宿主需一起升级，过渡双写只服务本版本内的旧位置策略」，并同步自测记录说明。因卡片明确规定了新文件名且新宿主/新 CLI 两端一致，定为非阻塞 |
| N-4 | `README.md:218,407` | 旧 launcher 偏好迁移来源只写了 Windows 路径 `%LOCALAPPDATA%\dsh-serial-log\launcher.json`，未写非 Windows 旧位置 `~/.dsh-serial-log/launcher.json`（实现见 `app/migrate.mjs:289`） | `README.md:218` 给了新位置的两平台路径，但括号里旧位置只有 Windows 一条；`README.md:407` 同样只列 `%LOCALAPPDATA%\dsh-serial-log\launcher.json` | 补一句「其它平台旧位置 `~/.dsh-serial-log/launcher.json`」，与 `test/skylight-migration.test.mjs:38-61` 的路径断言对齐 |

---

## 三、红线检查项逐条证据

### A. 首次启动数据迁移（核心红线）✅

**(1) CLI 启动器偏好迁移**

- 实现 `app/migrate.mjs:275-420`：
  - `resolveLauncherPrefsFile`（`:275`）：Windows `%LOCALAPPDATA%\skylight-cli\launcher.json`（无 `LOCALAPPDATA` 时 `home/AppData/Local`），其它平台 `~/.skylight-cli/launcher.json`。
  - `resolveLegacyLauncherPrefsFile`（`:289`）：Windows `%LOCALAPPDATA%\dsh-serial-log\launcher.json`，其它平台 `~/.dsh-serial-log/launcher.json`。
  - `migrateLauncherPrefs`（`:312`）：新文件存在 → `skipped-new-exists` 不覆盖；旧文件不存在 → `absent`；否则 `mkdir` + `rename` → `moved`；`rename` 抛错 → `mkdir` + `copyFile` 保留旧文件 → `copied` 并告警；`copyFile` 再失败 → `failed` 告警；`report()` 内捕获 `warn` 自身抛错；全程不抛出，幂等（移动后旧文件消失，下次因新文件存在跳过）。
- 调用点：
  - `app/main.mjs:596-602`：在 `migrate` 告警之后、`// ② 锁` 之前调用 `launcherMigration({ env, warn })`，`createMainHost` 参数默认 `migrateLauncherPrefs`（`:501`），外层 try/catch 只告警继续启动。
  - `scripts/serial-cli.mjs:142-157,619`：`migrateLauncherPrefsOnce()` 记忆化；`DSH_SERIAL_LAUNCHER_PREFS` 覆盖时直接跳过；`warn` 写 stderr 自身也 try/catch；`.catch(() => null)` 兜底；`main()` 在 `parseArgs`/`readPrefs` 之前 `await migrateLauncherPrefsOnce()`。`prefsFile()`（`:134-137`）读取路径 = `resolveLauncherPrefsFile`（即迁移目标），与 `app/migrate.mjs` 同一实现（import 自 `../app/migrate.mjs`）。

**(2) Electron userData 迁移**

- `shell/main.mjs:40` `migrateUserDataDirectory`：参数非法/空串 → `skipped-invalid` 告警跳过；新目录存在 → `skipped-new-exists`；旧目录不存在 → `absent`；否则 `rename` 整目录 → `moved`；`rename` 抛错（EBUSY/EXDEV 等）→ 告警 `failed` 继续；`report()` 捕获 `warn` 抛错；不抛出。
- 启动接线 `shell/main.mjs:619-629`：`app.setName?.(PRODUCT_NAME)`（`PRODUCT_NAME='Skylight'`）之后、`await app.whenReady()` 之前，用 `app.getPath('appData')` 取父目录，以 `oldName: 'dsh-pane'`、`newName: PRODUCT_NAME` 调用；`appData` 非法跳过；外层 try/catch 只告警。生产入口 `shell/main.mjs:819` 走 `createElectronShell`。
- localStorage 旧键未改：`dsh.serial-log.*`、`io-workbench.shell.*` 保持原样（见 B 节与残留扫描）。

**(3) 测试与变异红证**

- `test/skylight-migration.test.mjs` 13 例（`test(` 行号 38–308）：路径解析 3 例（win32/linux/win32 回退）、运行时路径 1 例、环境变量 1 例、launcher 迁移 5 例、userData 迁移 5 例。
- 真实文件系统覆盖充分：launcher 用真实临时目录与真实文件做 `rename`/`copyFile`（`:106`、`:130`、`:145`、`:155`、`:192`）；userData 真实建 `dsh-pane/Local Storage/leveldb.txt` 并断言整目录搬到 `Skylight`、幂等、新目录存在跳过、旧目录不存在跳过（`:224`、`:244`、`:259`）；仅异常注入用假 `fs`（EXDEV/EACCES/EBUSY 与 warn 抛错），降级后仍走真实 `copyFile`（`:155`）。不全是假 fs。
- 变异红证至少两处：M1（launcher 新文件存在判断失效）与 M2（userData 新目录存在判断失效）均使对应真实迁移测试变红，回滚干净（详见 §四）。

### B. 改名一致性 ✅

- **展示层**：`locale/en.json`、`locale/zh.json` 的 `meta.title`/描述，`client-src/lib/i18n.js`、`no-model.js`、`model/serial-log-model.js`、`shell/window.html` `<title>Skylight</title>`、`scripts/u36/capture/main.mjs` 标题均为新名；残留扫描无外部可见旧名。
- **包/安装**：`package.json` `name=@local/skylight`、`productName=Skylight`、`build.appId=local.skylight`、`build.productName=Skylight`、`build.nsis.shortcutName=Skylight`、`description` 已更新；`package-lock.json` 顶层与 `packages[""].name` 同步为 `@local/skylight`；`repository.url` 保持 `https://github.com/yanen-bohoon/dsh-pane.git` 未动（受保护项）。
- **MCP**：`host/mcp-face.js:398` `SERVER_INFO = Object.freeze({ name: 'skylight', version: MCP_SERVER_VERSION })`（0.3.0）；`mcp/proxy.mjs:126` `allowProjectsOf`：`SKYLIGHT_ALLOWED_PROJECTS` 优先，空/纯空白视为未设（`textOf` trim），仅在主名未设时回退 `DSH_IO_WORKBENCH_ALLOWED_PROJECTS`；新名胜出、空白按未设，测试覆盖。
- **运行时路径**：`app/announce.mjs` `HOST_DIRECTORY_NAME='skylight'`；`pipePathFor`（`:178`）Windows `\\.\pipe\skylight.<sha256(home)[:12]>[.<instance>]`、其它平台 `tmpdir()/skylight.<hash>[.<instance>].sock`；`resolveStableDiscoveryDirectory`（`:30`）两分支均 `skylight-cli`，与 `host/serial-cli-bridge.js:23` 同名同逻辑；`%TEMP%\skylight-cli.json` 在宿主 `resolveLegacyDiscoveryFile` 与 CLI `DISCOVERY_NAME='skylight-cli.json'` 两处一致（跨旧版本兼容说明见 N-3）；`hostStorageBase`（`:153`）`SKYLIGHT_HOME` 主、`IO_WORKBENCH_HOME` 回退，测试 `test/skylight-migration.test.mjs:85`。
- **内部协议**：`host/protocol.js:48` `TOKEN_HEADER='x-skylight-token'`；全仓 `x-io-workbench-token` 0 命中，`x-skylight-token` 11 命中（协议、宿主校验、代理、壳客户端、测试）；`x-serial-log-token` 仅保留在 CLI 桥自身路径（`host/serial-cli-bridge.js` `DEFAULT_TOKEN_HEADER`、`scripts/serial-cli.mjs` 与对应测试），属保留项。
- **IPC 通道与 `window.skylight`**：`shell/main.mjs`、`shell/preload-kernel.mjs`、`shell/host.mjs`、`shell/theme.js`、`client-src/*`、`client.js`、`scripts/u36/capture/*`、相关测试统一 `skylight:*`（`skylight:window`、`skylight:window-command`、`skylight:titlebar-theme`、`skylight:host-failed`、`skylight:host`、`skylight:events-query`、`skylight:rpc`、`skylight:subscribe`、`skylight:stream:<id>`、`skylight:events`）；`io-workbench:*` IPC 0 命中（`io-workbench:` 仅剩 SSH 公钥注释 3 处）。`shell/preload.mjs` 暴露 `window.skylight`，`shell/host.mjs`、`shell/theme.js`、`client-src/lib/ssh-terminal-viewport-constants.js`、u36 `preload-u36.mjs` 消费一致。自测所述事故点：`shell/host.mjs` 内部全局 `window.ioWorkbenchShell`（`:297`）、`window.ioWorkbenchShellTheme`（`shell/theme.js:157`）、`window.ioWorkbenchEntries`、`window.requireForIoWorkbench`、`window.__ioWorkbench*` 均保留，`shell/host.mjs` 仅 3 行改动（注释 + `var shellSeam = window.skylight;`）；`test/shell-mount.test.mjs` 等挂载测试通过，外部 `window.skylight` 与内部旧全局边界干净。`scripts/build-client.mjs` 仅 4 行改动（注释 + `const seam = window.skylight;`），合理；`node scripts/build-client.mjs` 输出 up to date，`git diff --exit-code -- client.js` 退出码 0，无漂移。
- **保留旧键清单**：逐项对照自测记录 §2 与代码——`io-workbench-default`（`app/migrate.mjs` 导出常量、`host/project-scope.js`、`host/rpc.js`）、`io-workbench-ssh-secret-v1`、`io-workbench:` 公钥注释、`authorized_keys.io-workbench.$$`、`io-workbench-${keyId}` / `io-workbench` 密钥作用域、`dsh.serial-log.*`、`io-workbench.shell.*`、`data-dsh-serial-log-header`、`DSH_SERIAL_*`、`DSH_AGENT_NAME`、`DSH_RPC_CHANNEL`、`IO_WORKBENCH_HOME`、`DSH_IO_WORKBENCH_ALLOWED_PROJECTS`、`DSH_IO_WORKBENCH_PROJECT`、`IO_WORKBENCH_SHELL_SPAWN`、`DSH_HOME`/`~/.dsh/storages/io-workbench/`、`APP_NAME='DeepSeek Harness'`、`repository.url`、内部全局与测试/u36 夹具——均与代码一致；未发现该改未改的持久化键，也未发现被误改的保留键（`host/ssh-storage.js`、`host/ssh-key-store.js`、`host/ssh-bootstrap-service.js`、`host/log-archive.js`、`host/project-scope.js`、`host/rpc.js` 全部未改）。
- **残留旧名扫描**：独立执行见 §六。

### C. 文档 ✅

- `README.md`：标题 `Skylight（明窗）`、独立设备工作台定位；无「DSH 插件形态」章节；安装/启动 `npm start` 标题 Skylight；MCP 接入指南覆盖 Claude Code（`.mcp.json`）、Codex（`~/.codex/config.toml`）、Cursor（`.cursor/mcp.json`），入口名 `skylight`、`node` + `mcp/proxy.mjs`、`--agent-name`、显式 `project`、`SKYLIGHT_ALLOWED_PROJECTS` 及旧名回退；数据路径准确并如实标注 `~/.dsh/storages/io-workbench/` 未迁；测试数 1649 与实际一致（`README.md:530`）；仅 N-2/N-3/N-4 所列小瑕疵。
- `CONTEXT.md`、`docs/ARCHITECTURE.md`、`docs/DETAIL.md`、`docs/agents/domain.md`：diff 为产品名/独立形态/env 变量说明/DETAIL 限制项（旧 DSH 插件入口退役）的机械同步，未改历史事实与架构判据。
- 历史 `deliverables/`：除 `deliverables/U-DSH插件退役-自测记录.md` 两处修正（§2.2 表格 `operation-result.test.mjs` → `ssh/terminal/input`；`close-timeout-copy.test.mjs` 补 `session/open`、`session/close`、`serialLog/session/list`（:163 路由 mock）；§5.4 grep 改为四个真实符号 `registerSerialLogTool|registerSerialFlashTool|registerSerialSessionTool|registerSshTerminalTool` 并加说明）外无任何历史交付物被改；新增 `deliverables/U-改名Skylight-自测记录.md`。

### D. 前次评审非阻塞项闭环 ✅

- **N-1**：`test/manifest.test.mjs:97` 新增「已删旧插件入口不得回流」断言组，覆盖：`package.json` 无 `dsh` 键；`exports["."]` 不存在；`files` 与 `build.files` 均不含 `index.js`/`cordis.patch.yml`；仓库根无 `index.js`/`cordis.patch.yml`；`.gitattributes` 无 `/cordis/i` 行；四个 `*-tool.js` 不导出对应 `register*Tool` 且无任何 `register` 前缀导出。变异红证 M3–M6 全部变红（见 §四）。
- **N-2**：自测记录 §5.4 已改为四个真实符号（实测仓库中这四个符号在 `deliverables/` 外 0 命中，命令有效）。
- **N-4**：`test/host-rpc.test.mjs` 顶部 8 行残留（`fs/os/path` 导入、`DSH_SERIAL_CLI_DISCOVERY_FILE` 环境设置、`process.on('exit', ...)` 清理）已删；该文件 `test(` 仍 31 例未损；`DSH_SERIAL_CLI_DISCOVERY_FILE` 在该文件 0 命中。
- **N-5**：自测记录 §2.2 端点两处已按实际 handler 修正（见 C 节）。
- **N-3**：26 个死 RPC 端点清理未夹带——`host/rpc.js` 相对 `main` 零 diff（`git diff --exit-code main glaucus -- host/rpc.js` 退出码 0），26 路由 + 1 别名原样保留；自测记录 §7 也明确列为本卡未做。

### E. 边界与守卫 ✅

见 §七受保护面核对与 §五全量测试复核。

---

## 四、变异红证记录（临时变异 → 跑测试 → 原样回滚）

所有变异前先将原文件备份到 `/tmp`（工作区外），回滚用 `cp` 还原（M5 为删除新建的 `index.js`）；每次回滚后 `git diff --exit-code` 退出码 0、`git status --short` 为空。全部变异回滚并完成全量复核后，干净复跑 `node --test --test-isolation=none test/skylight-migration.test.mjs test/manifest.test.mjs` 得 **18 tests / 18 pass / 0 fail**（551.75ms）。

| # | 变异 | 命令 | 红测试与报错 | 回滚确认 |
|---|---|---|---|---|
| M1 | `app/migrate.mjs`：`if (await exists(newFile)) return { status: 'skipped-new-exists', warnings };` 改为 `if (false && await exists(newFile)) ...`（模拟无条件覆盖新文件） | `node --test --test-isolation=none test/skylight-migration.test.mjs` | 退出码 1，tests 13 / pass 10 / fail 3：`launcher migration: moves launcher.json to skylight-cli and leaves transient files alone`（`AssertionError: actual 'absent', expected 'skipped-new-exists'`）；`launcher migration: skips when new launcher.json already exists without overwriting`（`actual 'moved', expected 'skipped-new-exists'`）；`launcher migration: rename failure degrades to copy, keeps old file, warns only`（`actual 'copied', expected 'skipped-new-exists'`） | `cp /tmp/mutate-migrate.mjs.bak app/migrate.mjs`；`git diff --exit-code`=0，`git status --short` 空 |
| M2 | `shell/main.mjs`：`if (await exists(current)) return { status: 'skipped-new-exists', warnings };` 改为 `if (false && await exists(current)) ...`（去掉新目录存在检查） | `node --test --test-isolation=none test/skylight-migration.test.mjs` | 退出码 1，tests 13 / pass 11 / fail 2：`userData migration: moves legacy dsh-pane directory to Skylight`（`AssertionError: actual 'absent', expected 'skipped-new-exists'`）；`userData migration: skips when new directory already exists`（`actual 'failed', expected 'skipped-new-exists'`） | `cp /tmp/mutate-shell-main.mjs.bak shell/main.mjs`；`git diff --exit-code`=0，`git status --short` 空 |
| M3 | `package.json` 写回 `dsh` 插件段（`pkg.dsh = { name: 'x' }`） | `node --test --test-isolation=none test/manifest.test.mjs` | 退出码 1，tests 5 / pass 4 / fail 1：`已删旧插件入口不得回流` — `AssertionError [ERR_ASSERTION]: package.json 不得再声明 dsh 插件段` | `cp /tmp/mutate-package.json.bak package.json`；`git diff --exit-code`=0，`git status --short` 空 |
| M4 | `host/agent-tool.js` 末尾追加 `export function registerSerialLogTool() {}` | `node --test --test-isolation=none test/manifest.test.mjs` | 退出码 1，tests 5 / pass 4 / fail 1：`已删旧插件入口不得回流` — `AssertionError [ERR_ASSERTION]: host/agent-tool.js 不得再导出 registerSerialLogTool`（actual `[Function: registerSerialLogTool]`） | `cp /tmp/mutate-agent-tool.js.bak host/agent-tool.js`；`git diff --exit-code`=0，`git status --short` 空 |
| M5 | 仓库根新建 `index.js`（内容 `export default {};`） | `node --test --test-isolation=none test/manifest.test.mjs` | 退出码 1，tests 5 / pass 4 / fail 1：`已删旧插件入口不得回流` — `AssertionError [ERR_ASSERTION]: 仓库根不得再有 index.js` | `rm index.js`；`git diff --exit-code`=0，`git status --short` 空 |
| M6 | `.gitattributes` 末尾追加 `cordis.patch.yml text eol=lf` | `node --test --test-isolation=none test/manifest.test.mjs` | 退出码 1，tests 5 / pass 4 / fail 1：`已删旧插件入口不得回流` — `AssertionError [ERR_ASSERTION]: .gitattributes 不得再有 cordis 行`（expected `/cordis/i`） | `cp /tmp/mutate-gitattributes.bak .gitattributes`；`git diff --exit-code`=0，`git status --short` 空 |

结论：迁移测试（M1/M2）与 N-1 断言组（M3–M6）都不是同义反复，能真实拦住「覆盖新数据/丢数据/旧入口回流」，且回滚后工作区完全干净。

---

## 五、全量测试独立复核 ✅

在评审工作区 `hippocamp`（与评审对象同提交 `3a272db`）独立执行：

```
GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/hippocamp \
GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/hippocamp \
npm test
```

（`node --test --test-isolation=none "test/*.test.mjs"`，耗时 263261.88ms ≈ 4 分 23 秒，退出码 1——由基线 10 条红导致。）

| 项 | 自测记录 | 独立复核 | 一致 |
|---|---:|---:|---|
| 总测试数 | 1649 | **1649** | ✅ |
| 通过 | 1629 | **1629** | ✅ |
| 失败 | 10 | **10** | ✅ |
| 跳过 | 10 | **10** | ✅ |
| cancelled / todo | 0 / 0 | 0 / 0 | ✅ |

红名单逐条比对（与基线 10 条完全一致，无新增红）：

| 文件 | 例数 | 独立复核失败用例（位置） |
|---|---:|---|
| `test/ensure-electron.test.mjs` | 4 | `:59` 版本一致 + 二进制在 → 不调用安装，结果 ok；`:66` dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过；`:75` 已装 45.7.0 / 固定 44.12.2 → npm install ...；`:89` 重装后版本仍不对 → 结果失败，原因含实际版本与固定版本 |
| `test/host-composition.test.mjs` | 2 | `:161` composition: every registered action reaches a real dependency (no *-unavailable)；`:305` composition: profiles, guard and log settings are real files, not placeholders |
| `test/intermittent-tools.test.mjs` | 1 | `:95` serial_session open forwards presence options and permits an intermittent open without portPath |
| `test/serial-cli-launcher.test.mjs` | 2 | `:292` serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录；`:673` serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录，不是会话私有 temp（评审 F1 另一半） |
| `test/ssh-profile-client.test.mjs` | 1 | `:117` the SSH draft card offers managed/external/legacy modes and selecting a profile fills the connection fields |

合计 4+2+1+2+1 = 10，红名单与自测记录 §5 及基线完全一致。跳过 10 条：1 条真实子进程 SKIP、5 条沙箱无命名管道（`named pipes are unavailable in this sandbox`）、2 条 `@real-device`、2 条 `@real-ssh`，与自测说明一致。测试数增量对账：基线 1634 + 迁移 13 + MCP 旧名回退 1 + N-1 断言组 1 = 1649，闭合。

补充验证（独立执行）：

- `node --check` 全部改动的 `.js`/`.mjs` 通过；`package.json`、`package-lock.json`、`locale/*.json` JSON 解析通过。
- `node scripts/build-client.mjs`：`client.js generated regions already up to date`；`git diff --exit-code -- client.js` 退出码 0（无生成漂移）。
- `git diff --check main glaucus` 退出码 0（无空白错误）。

---

## 六、残留旧名扫描独立复核 ✅

独立执行卡片指定正则：

```
git grep -nE 'dsh-pane|dsh-io-workbench|@local/dsh-serial-log|io-workbench|dsh-serial-log' -- ':!deliverables' ':!docs' ':!package-lock.json'
```

结果 **171 行**（自测记录 §6 使用的少一个 `dsh-serial-log` 分支的正则得 **151 行**，与我独立复跑一致；多出的 20 行全部来自 `dsh-serial-log`：`test/skylight-migration.test.mjs` 13、`app/migrate.mjs` 2、`app/main.mjs` 1、`client.js` 1（`data-dsh-serial-log-header`）、`README.md` 1、`scripts/serial-cli.mjs` 1、`test/close-timeout-copy.test.mjs` 1，均为旧迁移路径/保留键/注释/测试夹具）。151 行分类与自测 §6 一致且逐类核对无外部可见残留：

| 类别 | 行数 | 位置 | 判定 |
|---|---:|---|---|
| 测试夹具与旧键断言 | 81 | `test/*.test.mjs`、`test/client-harness.mjs`、`test/architecture.test.mjs` | 保留（旧项目键、旧 localStorage 键断言、存储根、迁移测试旧路径、SSH 密钥作用域测试向量） |
| U36 截图驱动夹具 | 36 | `scripts/u36/capture/scenarios.mjs`、`scripted-host.mjs` | 保留（夹具 `projectKey/project: 'dsh-io-workbench'` 与 localStorage 种子） |
| 文档迁移说明/旧键说明 | 5 | `README.md`、`CONTEXT.md` | 保留（迁移来源旧路径、旧 localStorage 键、存储根说明） |
| 内部 localStorage 键 | 7 | `client-src/ui/tree.js`（3）、`client.js`（4） | 保留（`io-workbench.shell.*`） |
| Electron userData 迁移旧名 | 3 | `shell/main.mjs` | 保留（注释/默认参数/`oldName: 'dsh-pane'`） |
| SSH 旧凭据/授权格式 | 10 | `host/ssh-bootstrap-service.js`（4）、`host/ssh-storage.js`（4）、`host/ssh-key-store.js`（2） | 保留（`io-workbench:` 公钥注释、`authorized_keys.io-workbench.$$`、`io-workbench-ssh-secret-v1`、`DEFAULT_SECRET_SCOPE`、`io-workbench-${keyId}`、存储根） |
| 旧项目键迁移常量/注释 | 4 | `app/migrate.mjs`（2）、`host/project-scope.js`、`host/rpc.js` | 保留（`io-workbench-default`） |
| 存储根注释 | 1 | `host/log-archive.js` | 保留（`.../io-workbench/logs`） |
| 内部 localStorage 键（壳） | 3 | `shell/host.mjs`（2）、`shell/theme.js`（1） | 保留（`io-workbench.shell.*`） |
| 远程仓库 URL | 1 | `package.json` | 保留（`repository.url` 待 owner） |

定向检查：`x-io-workbench-token` **0** 命中；`io-workbench:*` IPC 通道 **0** 命中（`io-workbench:` 仅 3 处 SSH 公钥注释）；`dsh-pane-serial` **0**；`window.ioWorkbench*` 仅剩内部全局（`ioWorkbenchShell`/`ioWorkbenchShellTheme`/`ioWorkbenchEntries`/`requireForIoWorkbench`/`__ioWorkbench*`），外部接缝统一 `window.skylight`；`x-skylight-token` 11 命中一致。无外部可见旧名残留。

---

## 七、受保护面与边界核对 ✅

- **`host/rpc.js`**：相对 `main` 零 diff（退出码 0），26 条死路由 + 1 别名未动，N-3 未夹带。
- **`host/serial-cli-bridge.js`**：diff 仅 `resolveStableDiscoveryDirectory` 目录名 `dsh-serial-log`→`skylight-cli`、`resolveLegacyDiscoveryFile` 文件名 `dsh-serial-log-cli.json`→`skylight-cli.json` 与注释；`DEFAULT_TOKEN_HEADER='x-serial-log-token'`、`DSH_SERIAL_CLI_DISCOVERY_FILE` 覆盖、健康探测/进程存活/ANSI 清理/发现文件读写等行为未改。
- **`shell/`**：除改名（`PRODUCT_NAME`、`APP_USER_MODEL_ID`、IPC 通道、`window.skylight` 接缝、标题/注释）与 `migrateUserDataDirectory` 及其启动接线外无逻辑改动；`shell/host.mjs` 仅 3 行；内部旧全局保留。
- **`app/main.mjs`**：仅新增 `migrateLauncherPrefs` 导入、`launcherMigration` 参数与 `migrate` 之后/锁之前的迁移调用块；启动顺序其余未动。
- **存储根与 `DSH_HOME`**：`host/ssh-storage.js`、`host/ssh-key-store.js`、`host/ssh-bootstrap-service.js`、`host/log-archive.js`、`host/project-scope.js` 等均未改，`~/.dsh/storages/io-workbench/` 与 `DSH_HOME` 语义原样；`SKYLIGHT_HOME` 只是新增主名，`IO_WORKBENCH_HOME` 回退保留。
- **`package.json` `repository.url`**：仍为 `https://github.com/yanen-bohoon/dsh-pane.git`，未改。
- **打包分支**：`yanen-bohoon/packaging` 仍在 `0d54bd26318f9fb7c9b2c96edd967b1f03c82c32`，未被本分支触碰。
- **范围核对**：`git diff --name-status main glaucus` 63 文件 = 61 个代码/测试/配置/文档文件 + 2 个交付记录文件（`deliverables/U-DSH插件退役-自测记录.md` M 仅 N-2/N-5 两处修正、`deliverables/U-改名Skylight-自测记录.md` A）；无其它历史 `deliverables/` 改动，无 `.gitattributes`/根入口文件回流。
- **评审工作区状态**：报告提交前 `git status --short` 为空、`git diff --exit-code` 退出码 0（变异备份均在 `/tmp`，工作区外）。
