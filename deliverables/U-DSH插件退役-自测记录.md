# U-DSH 插件退役 · 自测记录

- 日期：2026-12-16
- 分支：`retire-dsh-plugin`
- 基线：`main` = `5fa7775`（tag `dsh-plugin-final`），`git merge-base main HEAD` = `5fa7775`
- 结论：**通过（收缩范围）**。DSH 不再加载本插件：插件入口、注册表补丁、四个 `register*` 接线段、`package.json` 的 `dsh` 段与对应映射、旧入口测试全部删除；MCP 面、桌面壳、本机 CLI 通道未动。
- 范围裁定：协调者确认 `host/rpc.js` 与 `host/serial-cli-bridge.js` 属主机基建（桌面壳与本机 CLI 在用），不是 DSH 入口层，**原样保留**，不随本卡删除。

## 一、删除清单（文件 + 行数）

| 文件 | 行数 | 内容 |
|---|---:|---|
| `index.js` | 194 | DSH 插件入口：`apply(ctx)`、Fetch 路由/别名、两条 upgrade 流、xterm 资产、四个工具注册 |
| `cordis.patch.yml` | 3 | DSH bundle 的 `- insert: serial-log` 补丁行 |
| `test/dsh-03-contract.test.mjs` | 209 | 旧入口契约（3 例，import `../index.js`） |
| `test/dsh-030-compat.test.mjs` | 210 | DSH 0.3.0 兼容（3 例，import `../index.js`） |
| `host/agent-tool.js` | −39 | `registerSerialLogTool`（含 JSDoc） |
| `host/flash-tool.js` | −38 | `registerSerialFlashTool`（含 JSDoc） |
| `host/session-tool.js` | −30 | `registerSerialSessionTool`（含 JSDoc） |
| `host/ssh-tool.js` | −38 | `registerSshTerminalTool`（含 JSDoc） |

同轮调整的清单/守卫（只删旧入口断言，不放宽其余规则）：

| 文件 | 改动 |
|---|---|
| `package.json` | 删 `exports["."]`、`files` 的 `index.js`/`cordis.patch.yml`、整个 `dsh` 段、`build.files` 的 `index.js` |
| `test/manifest.test.mjs` | 删 `cordis.patch.yml` 行断言、`dsh.bundle`/`dsh.client.*` 断言、`index.js` 导出断言；exports/files 期望值同步 |
| `test/architecture.test.mjs` | 扫描集去掉根 `index.js`（G3、G4、BOM 无关的词汇表/存储入口扫描、loopback 扫描）；G3 债务注释同步 |
| `test/architecture-guards.mjs` | `COMPOSITION_ROOT_DEBT` 删 `index.js` 两格（`SerialLogService` ×1、`SshConnectService` ×1） |
| `test/encoding.test.mjs` | BOM 扫描与 `.gitattributes` 样本去掉 `index.js` |
| `test/host-contract.test.mjs` | `host/*` 收码扫描去掉根 `index.js` |
| `.gitattributes` | 删 `cordis.patch.yml text eol=lf` |
| 四个工具的测试 | 删注册用例（agent-tool 2、flash-tool 1、session-tool 1、ssh-tool 2）；`host-rpc.test.mjs` 删「旧入口注册全部 Fetch 路由与两条流」1 例 |

合计（代码/测试/配置，不含本记录）**删除 1147 行、新增 15 行**（`git diff --stat HEAD`：20 files changed, 15 insertions(+), 1147 deletions(-)）。

## 二、依赖证据

### 2.1 `host/serial-cli-bridge.js` 的 import 方

生产代码：

- `scripts/serial-cli.mjs:24` —— import 五个纯函数：`isInstanceDiscoveryFileName`、`isProcessAlive`、`probeHostHealth`、`resolveStableDiscoveryDirectory`、`stripAnsi`。删除桥文件会直接断掉 CLI 的模块加载。
- `index.js`（本轮已删）—— 唯一构造 `createSerialCliBridge(...)` 的宿主。
- `app/announce.mjs:9` 仅注释说明四个纯函数「从 `host/serial-cli-bridge.js` 原样搬来」；`app/` 不 import 桥。
- `host/operation-result.js:7`、`host/actions.js:1445` 仅注释提及。

测试：`test/close-timeout-copy.test.mjs`、`test/serial-cli-mcp-gaps.test.mjs`、`test/serial-cli-bridge.test.mjs`、`test/serial-cli-launcher.test.mjs`、`test/serial-open-vocabulary.test.mjs`、`test/write-data.test.mjs` 共 6 个文件 import `createSerialCliBridge` / `execOutputText` / `stripAnsi`。

### 2.2 `host/rpc.js` 的 import 方与用例

生产代码只有 `index.js`（已删）构造 `createSerialLogRpcHandler` / 注册 `SERIAL_LOG_ROUTES`。`host/actions.js:577`、`host/operation-result.js:5` 仅注释引用。

直接 import 的测试文件 **12 个、175 例**：

| 文件 | 例数 | 使用的旧端点 |
|---|---:|---|
| `test/host-rpc.test.mjs` | 31 | `ports/list`、`session/open|close|current|list|write`、`ssh/terminal/open|active` |
| `test/log-persist.test.mjs` | 34 | `logs/prune`、`logs/read` |
| `test/log-viewer.test.mjs` | 24 | `logs/prune|read|sessions|settings` |
| `test/project-isolation.test.mjs` | 24 | `session/close|current|list|write`、`ssh/terminal/input|resize` |
| `test/operation-result.test.mjs` | 20 | `ssh/terminal/input` |
| `test/ssh-terminal-rpc.test.mjs` | 8 | `ssh/terminal/open|input|resize`、`session/close` |
| `test/intermittent-rpc.test.mjs` | 7 | `session/open|close|list|write` |
| `test/session-rpc-scope.test.mjs` | 7 | 旧端点全集（含已退役 `session/current`、`ssh/terminal/active`） |
| `test/close-timeout-copy.test.mjs` | 7 | `session/open`、`session/close`、`serialLog/session/list`（:163 路由 mock） |
| `test/write-data.test.mjs` | 6 | `session/write`、`ssh/terminal/input` |
| `test/serial-open-vocabulary.test.mjs` | 5 | `session/open` |
| `test/close-timeout-end-to-end.test.mjs` | 2 | `session/close`、`session/list` |

其中**旧端点断言**集中在 `host-rpc.test.mjs`（整个旧 handler 分段）、`session-rpc-scope.test.mjs`（含 `session/current`、`ssh/terminal/active` 的 scope 行为）、`project-isolation.test.mjs`（`session/current`）；其余文件是把旧 handler 当作进程内驱动器来测服务/日志/超时行为。另有 2 个结构守卫只引用路径字符串：`test/architecture.test.mjs:524,573`（`ENTRY_FILES` / `FAMILY_ENTRIES`）、`test/encoding.test.mjs:137`（`.gitattributes` 样本）。这些测试本轮全部原样保留并通过。

## 三、删掉 `index.js` 后，本机 CLI 的宿主是谁

结论：**`scripts/serial-cli.mjs` 当前依赖 DSH 宿主；独立主机 `app/main.mjs` 不启动 CLI 桥，也不写同款发现文件。** 本轮删除 `index.js` 后，CLI 在真实环境里已无宿主可连。

核实证据：

1. `app/` 中没有 `createSerialCliBridge` 的 import 或构造；全仓生产目录中该函数只在 `host/serial-cli-bridge.js:407` 定义，构造方原本只有 `index.js`。
2. 独立主机只写 `host-<pid>-<token8>.json`（`app/announce.mjs:183-186`、`app/main.mjs:268-273`）；CLI 只读 `cli-<pid>-<token8>.json` 与旧版临时目录里的 `dsh-serial-log-cli.json`（`scripts/serial-cli.mjs:10-12,85-97,125-128`）。两侧发现文件名不同，互不相认。
3. 鉴权头不同：CLI 发 `x-serial-log-token`（`scripts/serial-cli.mjs:547,569`；桥的默认头在 `host/serial-cli-bridge.js:72`），独立主机 `/rpc` 读 `x-io-workbench-token`（`host/protocol.js:48`，`host/host-server.js:74-86`）。
4. 请求体形状不同：CLI 发扁平 `{ action: 'status', ... }`（`scripts/serial-cli.mjs:618` 起），独立主机 `/rpc` 走动作面 `{ action, params, client }`（`host/actions.js` 的 dispatcher）。
5. CLI 的 `tail` 走桥的 `/stream`（`scripts/serial-cli.mjs:568`），独立主机的事件/串口流是 `/events` 与 `/serialLog/stream` upgrade。
6. CLI 启动宿主仍执行 `host open --app desktop`，即拉起 DSH 桌面（`scripts/serial-cli.mjs:37`）。

下一张迁移卡至少需要补的接线点：

- 在独立主机组合根构造 `createSerialCliBridge`（或等价端点），把服务与旧 RPC handler 接进去；
- 由独立主机发布 `cli-<pid>-<token8>.json`（稳定目录 + 旧版临时副本），或让 CLI 改读 `host-*.json`；
- 统一鉴权头与请求体（`x-serial-log-token`/扁平 payload ↔ `x-io-workbench-token`/`{action,params}`）；
- `tail` 的 `/stream` 与主机流端点对齐；
- CLI 的启动命令从 DSH 桌面改为独立主机（`app/main.mjs`）。

## 四、旧 RPC 死端点清单（供后续清理卡）

`host/rpc.js` 的 handler 仍接受 26 个端点（删掉 `index.js` 后生产环境无挂载方，仅测试使用）：

`ports/list`、`session/open`、`session/close`、`session/current`、`session/list`、`session/write`、`ssh/terminal/open`、`ssh/terminal/input`、`ssh/terminal/resize`、`ssh/terminal/active`、`ssh/terminal/archive`、`ssh/terminal/archive-now`、`ssh/guard/get`、`ssh/guard/set`、`ssh/profiles/list`、`ssh/profiles/create`、`ssh/profiles/update`、`ssh/profiles/delete`、`ssh/profiles/repair`、`ssh/profiles/rotate`、`ssh/host-key/changes`、`ssh/profiles/audit`、`logs/prune`、`logs/read`、`logs/sessions`、`logs/settings`。

配套冻结路由 26 条 `/api/serialLog/<endpoint>`，另加 1 条别名 `/api/ports.list`（`SERIAL_LOG_ALIAS_ROUTES`）。`session/current` 与 `ssh/terminal/active` 在动作面已退役（`test/host-retired-endpoints.test.mjs` 守卫），旧 handler 仍保留它们。

## 五、验证

### 5.1 语法与生成物

- `node --check`：`host/agent-tool.js`、`host/flash-tool.js`、`host/session-tool.js`、`host/ssh-tool.js`、`host/rpc.js`、`host/serial-cli-bridge.js`、`app/main.mjs`、`mcp/proxy.mjs` 及本轮改动的 10 个测试文件全部通过。
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`git diff --exit-code -- client.js` 通过（生成物零漂移）。

### 5.2 定向测试

`node --test --test-isolation=none` 跑 `manifest / encoding / host-contract / host-rpc / agent-tool / flash-tool / session-tool / ssh-tool / architecture / architecture-guard-mutations`：**193 例全部通过（fail 0）**。

### 5.3 全量对照

| | tests | pass | fail | skipped |
|---|---:|---:|---:|---:|
| 基线（改动前 `npm test`） | 1649 | 1629 | 10 | 10 |
| 本轮（改动后 `npm test`） | 1634 | 1614 | 10 | 10 |

差值 −15 例 = 删除的 15 个旧入口/注册用例（dsh-03 3 + dsh-030 3 + manifest 2 + agent-tool 2 + flash-tool 1 + session-tool 1 + ssh-tool 2 + host-rpc 1），无其它用例丢失。

红名单逐条一致（10 条，全部为环境基线）：ensure-electron 4、host-composition 2、serial-cli-launcher 2、intermittent-tools 1、ssh-profile-client 1。无新增红。

### 5.4 验收 grep

`git grep -nE 'cordis|dsh-client-|admitConnection|registerSerialLogTool|registerSerialFlashTool|registerSerialSessionTool|registerSshTerminalTool|serial-cli-bridge' -- ':!docs' ':!deliverables'`：

- `registerSerialLogTool` / `registerSerialFlashTool` / `registerSerialSessionTool` / `registerSshTerminalTool`：**0 命中**（注册接线段已清零）。
- `cordis` / `dsh-client-`：仅 `client.js`、`client-src/ui/glyphs.js`（生成物与前端素材的来源注释）、`test/client-context-03.test.mjs`（DSH 0.3 上下文语义的测试注释）、`README.md`（历史架构说明）。均非插件入口，保留。
- `admitConnection`：`host/host-server.js:581` 的适配器、`host/stream.js`、`host/ssh-terminal-stream.js` 及对应测试/基准。这是独立主机 WebSocket 准入的现役接口（dsh 0.2.x 兼容分支），不是插件入口，保留。
- `serial-cli-bridge`：`scripts/serial-cli.mjs`、`host/serial-cli-bridge.js` 自身、6 个 CLI 测试、`host/actions.js`/`host/operation-result.js` 注释、`CONTEXT.md`/`README.md` 历史说明。按裁定保留。

`index.js`/`cordis.patch.yml` 的剩余文字命中仅在 `README.md`（架构历史、编码说明）、`docs/`、`deliverables/`、`app/services.mjs:5` 与 `host/serial-transport.js:210` 的注释（`app/` 冻结，`host` 注释说明默认装配）。`CONTEXT.md:26` 仍写「CLI 由插件独占」，属历史文档，未改（卡片冻结文档；迁移卡落地后一并更新）。

## 六、遗留风险

1. **CLI 断宿主**：这是本卡最直接的行为变化。`index.js` 删除后，真实环境里没有进程构造 CLI 桥；CLI 的 49 例 launcher 测试仍用测试替身启动桥，所以测试绿不代表生产可用。需要下一张迁移卡补第三节的五个接线点。
2. **旧 RPC 成为死代码**：`host/rpc.js`（1313 行）与 26 条路由、175 例测试保留，但生产无挂载方。保留是协调者裁定（避免同卡迁移 175 例）；后续清理卡应按第四节清单逐条迁移或删除。
3. **`admitConnection` 常驻**：`host/stream.js` / `host/ssh-terminal-stream.js` 仍支持 dsh 0.2.x 三参数准入分支，独立主机 `host/host-server.js:581` 提供适配器。它不是 DSH 插件层的残留，但会让验收 grep 持续命中，需在架构文档中说明。
4. **文档滞后**：`README.md`、`CONTEXT.md`、`docs/ARCHITECTURE.md`（写着 `index.js` 按 2026-12-13 决定保留）与本轮事实相反；卡片要求冻结文档，未改。建议迁移卡或文档卡统一修订。
5. **包出口变化**：`package.json` 不再有 `exports["."]`，外部若 `import '@local/dsh-serial-log'` 会失败。这是「DSH 不再加载插件」的预期结果；包为 `private`，无发布面。
6. **未推送、未动工作树**：按卡片约束，未 `git push`，未运行 `git worktree prune/remove`，未触碰其它工作树，未重启宿主/桌面。

## 七、验收对照

| 卡片要求 | 结果 |
|---|---|
| 删除 `index.js`、`cordis.patch.yml` | 完成（194 + 3 行） |
| 删四个 `register*` 接线段 | 完成（−145 行，含 JSDoc） |
| `package.json` dsh 段/映射/`files` | 完成，其余 `host`/`scripts`/`client.js`/`locale/*.json`/`docs`/`icon.svg` 原样 |
| 删两个 dsh 测试文件 | 完成（209 + 210 行，6 例） |
| manifest / 架构守卫旧入口断言 | 完成，仅删旧入口相关断言，其余守卫未放宽 |
| 生成物零漂移 | `build-client` 重跑，`client.js` diff 为空 |
| 全量红 ≤ 基线 10 条 | 10 条，逐条同名 |
| 自测记录落盘 | 本文件 |
| 提交（中文、单一意图） | 见 `worker_done` 的 HEAD 与 `git status` 报告 |
