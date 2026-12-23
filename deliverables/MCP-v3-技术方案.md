# MCP v3 技术方案（契约冻结草案）

> 状态：契约冻结草案，待 §7 的 owner 决策项拍板后进入实现。
> 基线：`main` `b5bd49d`（worktree `chiton` 已 ff 到同一提交）。
> 日期：2026-12-16。
> 范围：只给契约与拆分方案；**不改生产代码、不改测试、不改 owner 的 Codex 配置**。
> 关联：owner 对 Codex ESP32-S3 实测的 5 条反馈；以及 owner 对第 5 条（项目归属，item 75）的追加裁定——**删掉默认未分组配置，强制 agent 显式传项目名**。

---

## 0. 结论摘要

| # | 反馈 | 冻结结论 | 主要契约面 |
|---|---|---|---|
| 1 | P0：`serial_flash` 接入 MCP | 新增第 10 个工具 `serial_flash`，直接复用现有 `host/flash-tool.js` 与 `serial.flash` 动作；字段 schema 抽到 L0 `host/flash-parameters.js` 唯一一份；保留 `/rpc serial.flash` 原样结果，只在 `mcpResult` 对 `serial_flash` 成功结果做信封归一 | MCP 工具 + 动作面不变（`serial.flash` 已存在） |
| 2 | P1：`serial_read` 事件 | 保留 `text`，新增 `events`；每个事件至少含 `cursor`、`timestamp`（ISO-8601 带 `Z`）、`clock:"host"`、`kind`、`port`、`source`、`text`；事件只描述本次实际返回的行，`events.length === lineCount` | `/rpc serial.read` 与 MCP `serial_read` 的返回新增字段 |
| 3 | P1：`serial_wait` | 新增动作 `serial.wait`（动作面 39→40）与 MCP 工具 `serial_wait`；按 `sessionId` 或 `stableId` 等 `online/offline/ambiguous/suspended`；复用/泛化 `waitForOnline` 的等待器，不写第二套等待循环；四种（current/event/timeout/closed）结局用 `status` + 错误码区分 | 动作面 + MCP 工具 + `SerialSession` |
| 4 | P2：原始字节导出 | Host 在会话日志目录旁落 `raw.bin` + `raw.index.ndjson` + `raw.meta.json`，只记 RX 字节；`serial_read.raw` 返回摘要与不透明 `fileRef`，新增 `serial_raw_read` 工具/`serial.raw.read` 动作按 `byteOffset/maxBytes` 分页读 base64（显式 `mode:"file"` 时返回宿主本地路径，见 §4.4 与修订记录）；丢失计数/缺口显式上报 | 归档 + `SerialSession` 采集钩子 + MCP/动作面 |
| 5 | P2：项目归属（owner 已裁定） | MCP 面**取消隐式默认项目**：去掉 Codex 配置里的 `--project uncategorized`；所有 MCP 工具显式必填 `project`；proxy 用 root token 按请求项目换项目级令牌，Host 校验 `projectKey` 提示与令牌作用域一致；Host 保留 `uncategorized` 仅作非 MCP 兼容默认 | MCP 工具 schema + proxy + `/client/register` + `/rpc` mcp 校验 |

**建议的版本决定**：`MCP_SERVER_VERSION` 从 `0.2.0` 升到 `0.3.0`（工具面从 9 个变 12 个，且新增必填 `project`，属 MCP 面破坏性变更）；`PROTOCOL_VERSION` 建议保持 `2`（既有 39 个 `/rpc` 动作与 15 个事件对 shell/CLI 不变，新增动作/字段为追加；`mcp` kind 的收紧在 MCP 入口层）。若 owner 认为 `/rpc` 动作面冻结本身也必须升主协议版本，则升 `3` 的改动清单见 §7 D6。

**建议的工具表顺序**（旧 9 个顺序不动，新工具追加在后）：

```text
serial_status, serial_list, serial_open, serial_write, serial_read, serial_close,
ssh_open, ssh_exec, ssh_close, serial_flash, serial_wait, serial_raw_read
```

---

## 1. `serial_flash` 接入 MCP（P0）

### 1.1 现状事实（基线 `b5bd49d`）

- `host/flash-tool.js` 已有完整工具：`name:'serial_flash'`、`TOOL_DESCRIPTION`、`PARAMETERS`（`flash-tool.js:20-68`）、`execute()`；支持 `probe`/`plan`/`flash`/`erase`，单飞（`inFlight`，冲突返回 `flash/port-busy`），要求调用方 scope 内有活动串口会话，经 `SerialLogService.withFlashSuspended` 暂停共享会话、esptool 输出写入同一日志（`source:'flash'`）、结束后恢复会话或处理掉线。
- 动作面已有 `serial.flash`（`host/actions.js:1048-1066`），把 `ctx.params` 原样交给 `flash-tool.execute`，**成功结果原样返回**（不包 `value`），失败为 `{ok:false,error}`；`test/host-contract.test.mjs:716` 把它登记为 `null`（原样透传），`:1548-1610` 钉住逐字转发与结果形状。
- MCP 面目前只有 9 个工具（`host/mcp-face.js:21-31`），`TOOL_ACTIONS`（`:183-193`）没有 `serial.flash`；旧守卫 `test/mcp-face.test.mjs:238-266` 明确断言「serial.flash is not among them / MCP 面永不开第 10 个工具」。该守卫按 owner P0 要求**替换**，不是删除（见 §6.2）。
- `host/mcp-face.js` 是 L4，但只允许 import L0（`protocol.js`、`operation-result.js`、`serial-open-options.js` 等）；不能直接 import `flash-tool.js`（它拉 `node:child_process`/`node:fs`，stdio 代理也会被拖进去）。
- **信封不匹配（必须解决）**：`mcpResult(result, toolName)`（`mcp-face.js:349-361`）成功时做 `{ ok: true, ...result.value }`。`serial.flash` 成功结果没有 `value`，若直接映射，MCP 只得到 `{ok:true}`，所有 `action/plan/port/verification/...` 丢失。
- **实现缺口（必须在契约里写清并修）**：
  - `verify` 目前只影响 `plan.verify` 与返回的 `verification:'passed'|'skipped'`；esptool 命令行（`flash-tool.js:683-686`）没有把 `verify:false` 转成 `--no-verify`，`commandPreview` 也忽略 `verify`。因此现状下 `verify:false` 仍执行 esptool 默认校验却报 `skipped`。
  - 没有显式 reset 参数/命令；`write_flash`/`erase_flash` 的复位取决于 esptool 自身默认行为，Host 只在 esptool 退出后 `resumeAfterFlash()` 重新打开共享会话。
  - `readFirmware` 只检查「存在、普通文件、非空」并算 SHA-256，不做固件格式/magic 校验；`firmwarePath` 原样交给 esptool `write_flash <offset> <firmwarePath>`。
- MCP 工具描述必须覆盖 owner 点名的语义：**下载固件**、**烧录到 COM19**、支持的固件格式、verify/reset 行为、与面板共享会话、烧录期间挂起并在结束后恢复原会话/日志/游标。

### 1.2 工具定义（冻结）

- 名称：`serial_flash`（与 DSH 工具、flash-tool 一致）。
- 位置：`TOOL_NAMES` 旧 9 个之后追加；`TOOL_ACTIONS.serial_flash = ACTION_NAMES.SERIAL[4]`（不写字面量）。
- 描述（英文，保留现有 MCP 面语言；必须包含 `Example:`，并覆盖中文语义关键词）：

```text
Download firmware to an ESP32 device through the Host's shared serial session: probe the chip,
build a plan, flash a raw .bin image to an explicit offset (for example, flash to COM19 at
0x10000), or erase flash. Supported firmware format: one raw binary .bin image passed to
esptool write_flash with an explicit offset; .elf, .hex, Intel HEX conversion, partition
merging and offset inference are not supported. The tool validates the explicit firmware,
port, chip and offset, suspends the shared Serial Log session while esptool runs, streams
esptool output into the same log, and restores the original session, log lines and cursor
afterwards. verify defaults to true; verify:false requests esptool verification to be skipped
and reports verification:"skipped". There is no separate Host reset option: esptool's default
post-operation reset behavior applies, then the Host reopens the shared session. Requires an
active Host serial session in the caller's project (portPath defaults to that session's path)
and never opens a second COM handle. Example: serial_flash({project:"C:\\work\\demo",
action:"plan", firmwarePath:"C:\\build\\app.bin", offset:"0x10000"}) →
{ok:true, action:"plan", port:"COM19", firmware:{path,size,sha256}, verify:true, ...}; then
serial_flash({project:"C:\\work\\demo", action:"flash", portPath:"COM19",
firmwarePath:"C:\\build\\app.bin", offset:"0x10000"}) →
{ok:true, action:"flash", verification:"passed", ...}.
```

> 说明：描述里写「for example, flash to COM19」满足「烧录到 COM19」的检索/语义要求；字段名沿用 `PARAMETERS` 的 `portPath`，**不新增 `port` 别名**（避免第二个字段名和第二次映射）。`project` 参数见 §5。

### 1.3 `inputSchema` 唯一来源：L0 `host/flash-parameters.js`

**问题**：`PARAMETERS` 现在在 `host/flash-tool.js`（带 node 依赖的 L4 工具模块）；`mcp-face.js` 不能 import 它，否则 proxy/主机 MCP 层被拖进 child_process/fs，并破坏 L4→L0 约束。直接在 `mcp-face.js` 手抄一份字段表，会立刻产生第二个漂移点（动作层 `P_SERIAL_FLASH` 已靠启动期断言盯 `PARAMETERS`，MCP 再抄一份就多一个失配面）。

**冻结方案**：

1. 新建 L0 纯数据模块 `host/flash-parameters.js`：
   - 只依赖 L0（可从 `serial-open-options.js` 取 `DEFAULT_BAUD_RATE`；不 import node 内置、不 import 服务）。
   - 导出 `FLASH_ACTION_VALUES = ['probe','plan','flash','erase']`（冻结数组）和 `FLASH_PARAMETERS`（就是现在的 `PARAMETERS` 对象：`type:'object'`、`additionalProperties:false`、`required:['action']`、9 个属性及其默认值/描述）。
2. `host/flash-tool.js` 改为 `import { FLASH_PARAMETERS } from './flash-parameters.js'`，并 `export const PARAMETERS = FLASH_PARAMETERS;`（既有 import 与测试继续成立；`host/actions.js` 的 `FLASH_PARAMETERS` 也改从 L0 模块 import）。
3. `host/mcp-face.js` import `FLASH_PARAMETERS`，用统一的 `withProject(schema)` 组合出 `serial_flash.inputSchema`：

```js
const serialFlashSchema = withProject(FLASH_PARAMETERS);
// withProject 只做：properties = { project: projectSchema, ...schema.properties }
//                  required = ['project', ...schema.required]
//                  additionalProperties / 其它键原样保留
```

   - 不复制 9 个烧录字段的任何定义；`serial_flash.inputSchema.properties` 中除 `project` 外，逐键等于 `FLASH_PARAMETERS.properties`（测试用引用/深等值钉住）。
   - `additionalProperties:false` 保留；工具层 `argumentProblem` 只校验顶层必填与基础类型（`project`、`action` 字符串；其余字段类型与 schema 一致）。`action` 枚举与跨字段/业务校验由 `flash-tool.parseArgs` 负责：非法 `action` 返回 `flash/invalid-plan`（`isError:true`），不把枚举再抄进 MCP 校验。
4. 守卫同步：
   - `test/architecture.test.mjs` 的 `L0_MODULES` 加入 `host/flash-parameters.js`，并新增/沿用 L0 纯度断言（L0 只 import L0）。
   - `test/mcp-face.test.mjs` 新增：`TOOLS.find('serial_flash').inputSchema` 的烧录字段与 `FLASH_PARAMETERS` 同一来源（建议同时断言 `properties` 深等值与 `required`/`additionalProperties`，并在 `mcp-face` 源码守卫里禁止再出现字面量烧录字段清单/枚举数组）。
   - `docs/ARCHITECTURE.md` 的 L0 清单补 `host/flash-parameters.js`，`host/mcp-face.js` 行改为「12 个工具，只依赖 L0（含 flash-parameters/project-scope）」。
5. 兼容旧导出：`host/flash-tool.js` 继续导出 `PARAMETERS`（同一对象引用），`test/host-contract.test.mjs:1541-1562` 的「动作参数表 == PARAMETERS.properties」断言不改语义。

### 1.4 参数映射与动作映射

- `TOOL_ACTIONS.serial_flash = ACTION_NAMES.SERIAL[4]`。
- `rpcRequest('serial_flash', args)` **不重命名任何烧录字段**：`action`、`portPath`、`firmwarePath`、`offset`、`expectedChip`、`baudRate`、`verify`、`timeoutMs`、`waitForDeviceMs` 原样进入 `params`；`project` 按 §5 映射为 `params.projectKey` 并删除原键；`agent`/`scope`/`projectKey` 仍由代理/`rpcRequest` 剥掉，不接受工具参数自报身份。
- 动作层 `P_SERIAL_FLASH` 继续与 `FLASH_PARAMETERS.properties` 启动期双向校验；`runSerialFlash` 继续把 `ctx.params` 原样交给 `tool.execute(ctx.params, {scope: ctx.signal, signal})`，不改写参数、不重造结果。
- 共享会话行为沿用现有 `flash-tool`：
  - `portPath` 缺省取调用方 scope 内活动串口会话路径；无活动会话 → `session/not-found`；
  - `plan` 只读文件、算 SHA-256、不启动进程；`probe` 走 `chip_id`（可 `partial:true, timedOut:true`）；`flash` 走 `write_flash`，给了 `expectedChip` 时先在同一挂起窗口内 probe 并比对；`erase` 走 `erase_flash`；
  - 全程 `withFlashSuspended`：暂停活动会话 → esptool 输出进同一日志（`source:'flash'`）→ 结束 `resumeAfterFlash()`（保留原日志、订阅者、缓冲与游标；掉线走 `noteDeviceLost`）；resume 失败且原操作成功 → `flash/resume-failed`；
  - 审计：`runSerialFlash` 仍经 `recordFlashAudit` 写 `host-audit.json`（`details` 不含固件路径/偏移/端口）；单飞冲突 `flash/port-busy`。

### 1.5 `/rpc` 与 `/mcp` 结果/错误信封对齐

**冻结原则**：`/rpc serial.flash` 的成功/失败形状**不变**（CLI、既有契约测试、shell 读取方依赖原样透传）；只在 MCP 结果整形处做 `serial_flash` 的成功信封归一，不改动作层、不改 `flash-tool` 返回值。

现状：

| 面 | 成功 | 失败 |
|---|---|---|
| `flash-tool.execute` / `/rpc serial.flash` | `{ ok:true, action:'probe'|'plan'|'flash'|'erase', ... }`（无 `value`） | `{ ok:false, error:{code,message,details?}, ...extra }` |
| `/rpc` 标准信封（其它动作） | `{ ok:true, value:{...} }` | `{ ok:false, error:{...} }` |
| 当前 `mcpResult` 对 `{ok:true}` 无 `value` | 只产出 `{ok:true}`（**丢字段**） | 正确映射为 `failure(mcpErrorCode(code), message, {details})`，`isError:true` |

**实现契约**（`host/mcp-face.js`）：

```js
// 只在 mcpResult 里做；不改变 /rpc 返回。
// serial_flash 的成功结果是工具级结果对象（没有 value 包装）。
const isRawFlashSuccess = toolName === 'serial_flash' && result?.ok === true && result.value === undefined;
const payload = result?.ok === true
  ? (isRawFlashSuccess ? { ok: true, ...result } : { ok: true, ...result.value })
  : failure(mcpErrorCode(error.code), error.message, { details: error.details });
```

- `serial_flash` 成功时 MCP `content[0].text` 的 JSON 就是 `{ok:true, ...flashResult}`（字段不丢、不重复 `ok`、不额外包 `value`）；无 `isError`。
- 失败时与其它工具一致：MCP `isError:true`，payload `{ok:false,error:{code,message,details?}}`；`flash/*`、`device/*`、`session/not-found` 等码经 `mcpErrorCode` 原样透传（`host/start-*` 映射不适用于 flash）。
- `/rpc` 失败 HTTP 状态沿用 `actionHttpStatus`（非授权类失败 400；`host/internal` 500）；`/mcp` HTTP 仍是 200 JSON-RPC 响应，工具失败通过 `isError:true` 表达。
- `serial_flash` 结果若自身带 `warnings` 字段，沿用 `mcpResult` 现有规则「payload 有 `warnings` 才归一为 `[]`」；当前 flash 结果不带，故不凭空加 `warnings`。
- 目标 JSON 示例（MCP `tools/call` 的 `content[0].text` 内容，除注明外；`/rpc` 的 `result` 是同一个 JSON 对象）：

```json
// plan 成功（MCP payload；/rpc 同形，无 value 包装）
{
  "ok": true,
  "action": "plan",
  "firmwarePath": "C:\\build\\app.bin",
  "firmware": { "path": "C:\\build\\app.bin", "size": 262144, "sha256": "…" },
  "size": 262144,
  "sha256": "…",
  "hash": "…",
  "firmwareSize": 262144,
  "firmwareHash": "…",
  "port": "COM19",
  "chip": "esp32",
  "baudRate": 115200,
  "offset": "0x10000",
  "verify": true,
  "command": { "command": "python", "args": ["-m", "esptool", "--chip", "esp32", "--port", "COM19", "--baud", "115200", "write_flash", "0x10000", "C:\\build\\app.bin"] },
  "commandPreview": "python -m esptool --chip esp32 --port COM19 --baud 115200 write_flash 0x10000 C:\\build\\app.bin"
}
```

```json
// probe 成功（完整；超时但已解析到 chip 时额外有 partial:true, timedOut:true）
{
  "ok": true,
  "action": "probe",
  "port": "COM19",
  "chip": "ESP32-S3",
  "mac": "aa:bb:cc:dd:ee:ff",
  "flashSize": "8MB",
  "exitCode": 0,
  "stdout": "…",
  "stderr": "",
  "outputTruncated": false
}
```

```json
// flash / erase 成功（erase 的 plan.offset 为 null、verification 为 null）
{
  "ok": true,
  "action": "flash",
  "plan": { "port": "COM19", "chip": "esp32", "baudRate": 115200, "offset": "0x10000", "verify": true, "firmwarePath": "C:\\build\\app.bin", "size": 262144, "sha256": "…" },
  "port": "COM19",
  "exitCode": 0,
  "durationMs": 2310,
  "verification": "passed",
  "stdout": "…",
  "stderr": "",
  "outputTruncated": false
}
```

```json
// 失败（/rpc 为 {ok:false,error:{...}} 且 HTTP 400；MCP 为 isError:true，content text 如下）
{
  "ok": false,
  "error": {
    "code": "flash/firmware-missing",
    "message": "Firmware not found: C:\\build\\missing.bin"
  }
}
```

```json
// MCP 工具层参数缺失/类型错（工具层直接拒，不落主机）
{
  "content": [{ "type": "text", "text": "{\"ok\":false,\"error\":{\"code\":\"tool/invalid-arguments\",\"message\":\"serial_flash: missing required argument project\"}}" }],
  "isError": true
}
```

**`verify`/reset 的实现要求（冻结契约）**：

- `verify:true`（默认）：esptool `write_flash` 使用默认校验；成功后 `verification:'passed'`。
- `verify:false`：实现单元必须在 `write_flash` 的 esptool 参数中追加 `--no-verify`（`command`/`commandPreview` 同步体现），成功后 `verification:'skipped'`。若实际解析到的 esptool 不支持 `--no-verify`，`plan`/`flash` 必须返回 `flash/invalid-plan`（不得仍执行校验却报 `skipped`）。测试用假 `processRunner` 断言参数和结果。
- 没有 Host 单独 reset 命令/参数；`flash`/`erase` 后复位由 esptool 默认行为负责，Host 随后恢复共享串口会话；`probe`/`plan` 不改变会话。描述必须如实写明这一点。
- 固件格式：单个 raw `.bin` 镜像 + 显式 `offset`；不解析 `.elf`/`.hex`、不做多段合并、不推断 offset；`plan`/`flash` 必须给 `firmwarePath` 与 `offset`；`probe`/`erase` 不需要固件。

### 1.6 版本与工具面

- `MCP_SERVER_VERSION`：`0.2.0` → `0.3.0`；`initializeResult` 结构不变（`protocolVersion` 仍是日期串、`capabilities.tools.listChanged:false`、`serverInfo:{name:'dsh-pane-serial',version:'0.3.0'}`），`INSTRUCTIONS` 更新补充 `serial_flash`/`serial_wait`/raw 与显式 `project` 要求。
- `TOOL_NAMES`/`TOOLS`：旧 9 个顺序不变，追加 `serial_flash`、`serial_wait`、`serial_raw_read`（顺序固定，`tools/list` 原样交 `TOOLS`）。
- 更新 `test/mcp-face.test.mjs`（9→12、init 版本、旧守卫替换）、`test/host-entry.test.mjs:231-268`（冷启动工具表 12 个、名称排序）、`test/mcp-proxy.test.mjs`（`tools/list` 与 `TOOLS` 深等值，动态表已覆盖；单项目注册次数断言按 §5 调整）。

---

## 2. `serial_read` 事件（P1）

### 2.1 返回形状（只增不改）

`serial.read` 动作与 MCP `serial_read` 在既有字段上**追加** `events` 与 `raw`（`raw` 见 §4；SSH 无此字段）：

```json
{
  "ok": true,
  "text": "boot ok\ntemp=31.2C\n[agent] 设备重新上线，路径 COM19 → COM19",
  "nextCursor": 4,
  "lineCount": 3,
  "totalLines": 3,
  "dropped": 0,
  "events": [
    {
      "cursor": 1,
      "timestamp": "2026-12-16T08:12:34.567Z",
      "hostTime": 1797408754567,
      "clock": "host",
      "kind": "rx",
      "port": "COM19",
      "source": "device",
      "text": "boot ok"
    },
    {
      "cursor": 2,
      "timestamp": "2026-12-16T08:12:34.568Z",
      "hostTime": 1797408754568,
      "clock": "host",
      "kind": "rx",
      "port": "COM19",
      "source": "device",
      "text": "temp=31.2C"
    },
    {
      "cursor": 3,
      "timestamp": "2026-12-16T08:12:34.600Z",
      "hostTime": 1797408754600,
      "clock": "host",
      "kind": "online",
      "port": "COM19",
      "source": "agent",
      "text": "设备重新上线，路径 COM19 → COM19"
    }
  ],
  "raw": {
    "available": true,
    "fileRef": "raw://serial-1/raw.bin",
    "streamBytes": 184320,
    "persistedBytes": 184320,
    "lostBytes": 0,
    "lostChunks": 0,
    "gaps": []
  }
}
```

> `/rpc serial.read` 返回 `{ok:true,value:{...上述字段}}`；MCP 工具返回 `{ok:true,...上述字段}`（`mcpResult` 扁平化）。现有 `text`/`nextCursor`/`lineCount`/`totalLines`/`dropped` 名字与含义不变。

**`include`（可选，默认 `"both"`，成本优化 item 78）**：`serial.read` 与 MCP `serial_read` 新增可选参数 `include`，取值 `"text" | "events" | "both"`。`"both"` 与旧回包逐字节相同；`"text"` 只省略 `events`，保留 `text`/`nextCursor`/`lineCount`/`totalLines`/`dropped`/`raw`；`"events"` 只省略顶层 `text`，`events[].text` 照旧每行一个事件，其余字段不变。裁剪只在出口进行（等待循环仍按完整结果推进）。非法值：动作层 `session/validation-failed`（`P_SERIAL_READ.include`），MCP 工具层 `tool/invalid-arguments`（`argument include must be one of text, events, both`）。

### 2.2 事件字段表（冻结）

| 字段 | 类型 | 必填 | 语义 |
|---|---|---|---|
| `cursor` | integer | 是 | 该行在会话内的**绝对行号**（从 1 起），与 `serial_read` 的 `cursor` 输入/`nextCursor` 同一游标空间：本次返回的每一行 `seq`；顶层 `nextCursor = 最后一行 seq + 1`（无行时沿用现有 `from`）。事件 `cursor` 就是该行 `seq`（不是下一个游标）。 |
| `timestamp` | string | 是 | ISO-8601 时间戳，**带时区**；本方案固定用 UTC 的 `Z` 形式：`new Date(hostTime).toISOString()`，例如 `2026-12-16T08:12:34.567Z`。 |
| `hostTime` | integer | 是 | Host 观测时间，Unix epoch 毫秒（与 `timestamp` 同一来源）。行缺少 `hostTime` 时以本次读取时刻兜底。 |
| `clock` | string | 是 | 固定 `"host"`，明确该时间是 **Host 观测到该行的时间**，不是设备时钟/协议内时间。 |
| `kind` | string | 是 | 归一化事件类型，取值见 §2.3。 |
| `port` | string | 是 | 该事件归属的会话端口路径（取本次读取时会话当前 `path`；无路径时为空串 `""`，永不为 `null`）。注意：路径迁移后同一历史行也报当前路径（行对象本身不记录历史端口）；如需历史路径见行文本/日志。 |
| `source` | string | 是 | 归一化来源：`device`、`flash`、`human`、`agent`。RX 行缺省 `source` 时归一为 `device`；TX 行按行 `source`（缺省 `human`）；工作流/烧录见 §2.3。 |
| `text` | string | 是 | 该行文本（与顶层 `text` 中对应行一致；若单行被 `maxBytes` 截断，则为截断后的文本）。 |
| `truncated` | boolean | 否 | 仅当该行被截断时为 `true`（`LineAssembler` 的 `truncated:true` 或 `maxBytes` 单行截断）。 |
| `detail` | string | 否 | 原始行 `kind`（例如 `event` 类事件的 `plan`/`success`/`failure`/旧 `presence`）；用于保留细分语义，不参与归一化判定。 |

### 2.3 `kind` 归一化（唯一映射表，不解析文本）

| 输入行特征 | `kind` | `source` | 说明 |
|---|---|---|---|
| `line.source === 'flash'` | `flash` | `flash` | esptool 输出 |
| `line.kind === 'tx'` 或 `line.direction === 'tx'` | `tx` | 行 `source`（`human`/`agent`，缺省 `human`） | 人工/agent 写入回显 |
| `line.source === 'agent'` 且 `line.eventKind` 为 `online`/`offline`/`ambiguous`/`suspended` | 对应 presence 值 | `agent` | 新生产者显式标记（见下） |
| `line.source === 'agent'` 且 `line.kind === 'offline'` | `offline` | `agent` | 现有间歇离线工作流行 |
| `line.source === 'agent'` 且 `line.kind === 'online'` | `online` | `agent` | 预留/新生产者 |
| `line.source === 'agent'` 且 `line.kind === 'ambiguous'` | `ambiguous` | `agent` | 预留/新生产者 |
| `line.source === 'agent'` 且 `line.kind === 'suspended'` | `suspended` | `agent` | 预留/新生产者 |
| `line.source === 'agent'` 且 `line.kind === 'start'` | `suspended` | `agent` | 烧录挂起工作流行（`withFlashSuspended`） |
| `line.source === 'agent'` 且 `line.kind === 'resume'` | `online` | `agent` | 烧录恢复成功后的工作流行 |
| 其它 `line.source === 'agent'`（`plan`/`probe`/`success`/`failure`/`event`/旧 `presence` 等） | `event` | `agent` | `detail` 保留原始 `line.kind` |
| 其余（设备 RX；含缺省 source 的行） | `rx` | `device` | `LineAssembler` 输出 |

- **生产者显式标记**（避免解析文本）：`SerialSession.appendWorkflowEvent(text, kind, { eventKind } = {})` 增加可选 `eventKind`，只接受 `online|offline|ambiguous|suspended`，写入行对象 `eventKind` 字段（UI 忽略未知字段，日志格式 `lines.ndjson` 不变）。现有两处 `DEVICE_REAPPEAR_EVENT_KIND='presence'` 调用改为：
  - 重新上线行：`kind:'presence'` 保留（UI 本地化/样式依赖 `presence`），`eventKind:'online'`；
  - 歧义行：`kind:'presence'` 保留，`eventKind:'ambiguous'`。
  - 离线行 `kind:'offline'` 已可直接归一，无需改；烧录 `start`/`resume` 由归一表映射。
- 旧归档/旧行若只有 `kind:'presence'` 无 `eventKind`：归一为 `kind:'event', detail:'presence'`（不猜文本）；新产生的行带显式标记。`serial_read` 只读当前会话缓冲，不读归档；归档读取仍走 `logs.read`。
- 归一化函数放在新的纯 L0 模块 `host/serial-event.js`（`lineEventOf(line, { port, fallbackHostTime })`），动作层与测试共用；不依赖 node/服务。

### 2.4 与 `text` / `maxBytes` / `maxLines` / `cursor` / `dropped` 的一致性

**冻结规则**：`events` 只描述本次响应实际返回的行；`events.length === lineCount`；`events[i].cursor` 是返回行对应的绝对行号；`events[i].text` 与顶层 `text` 中第 i 行一致（按 `\n` 连接）。具体：

1. 取行流程与现有 `runSerialRead` 一致：`firstSeq = totalLines - snapshot.lines.length + 1`；`from = cursor>=1 ? cursor : 1`；`visible = lines.filter(seq >= from)`；`limited = maxLines === undefined ? visible : visible.slice(0, maxLines)`。`events` 只从最终 `returned` 行生成。
2. `dropped = Math.max(0, firstSeq - from)` 含义不变（请求起点之前已从环形缓冲挤掉的行数）；`events` 不包含被挤掉的行，也不为 `dropped` 造事件。
3. `maxBytes`（冻结修正）：当前实现是先把整段 `text` 按字节截断，可能切在半行/半个 UTF-8 字符上；v3 改为**整行预算**：
   - 行间分隔符 `\n` 计入字节预算；
   - 依次加入完整行，直到下一行加入会超过 `maxBytes`；
   - 如果第一行本身就超过 `maxBytes`：返回该行按 UTF-8 字符边界截断到 `maxBytes` 字节的文本，`lineCount=1`，该事件 `truncated:true`，`nextCursor = 该行 seq + 1`（保证调用方不会卡死；该行剩余部分仍在会话缓冲/归档中）；
   - 否则只返回已容纳的完整行，不切行；`nextCursor = 最后返回行 seq + 1`；无返回行时 `nextCursor = from`。
   - `maxBytes` 未给/`<=0` 时不做字节截断（保持现有宿主行为）；MCP schema 仍写默认 8192（由调用方/代理按既有语义传值；本方案不改默认注入策略）。
4. `maxLines`：宿主动作 `P_SERIAL_READ` 已支持；MCP `serial_read` schema **新增可选 `maxLines`（integer，>0）**，与宿主一致；`TOOL_PARAMETERS.serial_read` 变为 `['project','sessionId','cursor','maxBytes','maxLines','waitMs','include']`（`project` 见 §5）。`events` 只覆盖 `maxLines` 截取后的行。
5. `waitMs`：仅等到有行（`lineCount > 0`）或到点；返回的 `events` 与 `text` 描述同一批行；等待期间会话 `disconnected/error` 仍按现有 `session/aborted` 返回。
6. `lineCount` 等于返回行数（含单行截断的 1 行）；`totalLines` 为会话累计行数；`nextCursor` 语义不变。
7. `serial.snapshot`、`ssh.*`、日志归档格式、面板渲染**零改动**；`serial_read` 的既有字段不重命名、不删除。旧调用方只读 `text`/`nextCursor` 等字段不受影响；新增 `events`/`raw` 为可选读取。
8. `/rpc serial.read` 的 `events` 与 MCP 的 `events` 同形；SSH 的 `ssh.read` 不返回 `events`/`raw`。
9. `include`（item 78）：MCP schema 与 `P_SERIAL_READ` 都新增可选枚举 `include`（`text`/`events`/`both`，默认 `both`）；`include:"text"` 只去 `events`，`include:"events"` 只去顶层 `text`（`events[].text` 不变），`both` 与旧回包逐字节相同；`raw` 摘要、`nextCursor`、`lineCount`、`totalLines`、`dropped` 在三种取值下不变。

### 2.5 测试/守卫要点（详见 §6）

- 事件字段必填、`timestamp` 以 `Z` 结尾且等于 `hostTime` 的 ISO 表示、`clock:"host"`、`port` 当前路径、`kind` 归一表逐行覆盖（含 `flash`/`tx`/`agent` 工作流/`truncated`）。
- `events.length === lineCount`；`events[i].cursor === 返回行绝对 seq`；`cursor` 跳读、`maxLines`、`maxBytes` 整行预算、单行超预算截断、`dropped` 计数；`events` 不包含未返回行。
- `include` 三值：缺省与 `both` 同旧回包；`text` 无 `events`；`events` 无顶层 `text` 且 `events[].text` 逐行完整；非法值 `session/validation-failed`（动作层）/`tool/invalid-arguments`（MCP 层）。
- 零影响断言：旧调用方读到的 `text`/`nextCursor`/`lineCount`/`totalLines`/`dropped` 与既有用例一致（除 `maxBytes` 整行修正用例）；`serial.snapshot` 形状不变；`ssh.read` 不出现 `events`。

---

## 3. `serial_wait`（P1）

### 3.1 工具/动作定义

- MCP 工具名：`serial_wait`（追加在 `serial_flash` 之后；`TOOL_ACTIONS.serial_wait = ACTION_NAMES.SERIAL[5]`）。
- 宿主动作：新增 `serial.wait`（`ACTION_NAMES.SERIAL` 末尾追加，索引 5；`ROWS_SERIAL` 追加第 6 行；`HANDLER_NAMES` 加 `runSerialWait`）。**动作面 39→40**（若同时采纳 §4 的 `serial.raw.read`，则为 41，见 §6.2 清单）。
- 工具描述要求：按 `sessionId` 或 `stableId` 等待 `online`/`offline`/`ambiguous`/`suspended` 事件；说明 `afterCursor`、超时、四种结局（含 `status:'current'`），以及 MCP 客户端可走的两步流程：设备可能尚无会话时先用 `serial_open`（`presencePolicy:"intermittent"` + `stableId`）建立间歇会话，再 `serial_wait`；`serial_wait` 本身从不创建会话（`serial_session wait-online` 是 DSH 宿主入口，不在 MCP 工具面上）；必须带 `Example:`。

**MCP inputSchema**（`withProject` 后 `project` 必填）：

| 参数 | 类型 | 必填 | 默认/范围 | 说明 |
|---|---|---|---|---|
| `project` | string | 是 | — | 见 §5；精确项目键 |
| `sessionId` | string | 条件 | 与 `stableId` 二选一 | 目标串口会话 id（必须在调用方项目内） |
| `stableId` | string | 条件 | 与 `sessionId` 二选一 | 稳定设备标识；在调用方项目内查找既有会话 |
| `event` | string | 否 | 默认 `online`；枚举 `online`/`offline`/`ambiguous`/`suspended` | 要等待的 presence 事件 |
| `afterCursor` | integer | 否 | ≥0；省略=从当前时刻起 | 事件游标，严格大于该值的事件才算；见 §3.4 |
| `timeoutMs` | integer | 否 | 默认 `30000`；范围 `1..60000` | 等待上限；`0`/负数/超上限由宿主拒（`session/validation-failed`）；MCP schema 写 default/maximum 提示 |

- 跨字段规则放在 `toolArgumentProblem`（与 `serial_open` 的 port 规则同一处）：
  - `sessionId` 与 `stableId` 必须**恰好一个**非空字符串；两者都给/都不给 → `tool/invalid-arguments`（`serial_wait: exactly one of sessionId or stableId is required`）。
  - `event` 枚举检查（非法值 → `tool/invalid-arguments`）；`afterCursor` 非负整数；`timeoutMs` 整数且在范围内（宿主动作层再校验一次，直接 `/rpc` 调用者也受保护，失败码 `session/validation-failed`）。
- 宿主动作 `serial.wait` 参数表 `P_SERIAL_WAIT`：`sessionId`（可选非空字符串）、`stableId`（可选非空字符串）、`event`（枚举/默认 online）、`afterCursor`（可选非负整数）、`timeoutMs`（可选整数 1..60000）；`needsObject:true`。`hintOf`/`authorize` 不变；`scope` 由令牌绑定（MCP 侧由 §5 的 `project` 决定项目令牌）。
- `stableId` 查找复用 `SerialLogService.findSerialSession({stableId, scope})`；若同 scope 下多个会话命中同一 `stableId`，返回 `device/ambiguous`；未命中 → `session/not-found`（不泄露其它项目）；`sessionId` 不在 scope 内/不存在同 `session/not-found`。不隐式创建会话（MCP 客户端要等尚无会话的设备，先用 `serial_open` 的 `presencePolicy:"intermittent"`+`stableId` 建会话，再 `serial_wait`；DSH 宿主仍可用 `serial_session wait-online`）。

### 3.2 事件来源与等待器复用

**事件源是会话 presence 状态迁移，不是日志行**（与 §2 的 `serial_read.events` 是不同层：前者是会话状态事件，后者是已记录行的事件视图；两者可能互相印证但互不依赖）。

- 在 `SerialSession` 内新增有界 **presence 事件日志**（每会话最多保留最近 256 条，`#presenceEvents`），当内部状态变化导致「可等待 presence」变化时追加一条：
  - `cursor`：会话内单调事件游标，从 1 起递增（**独立于行游标**；`serial_wait` 的 `afterCursor` 只用这个游标，见 §3.4）；
  - `type`：`online` / `offline` / `ambiguous` / `suspended`；
  - `hostTime`、`state`、`presence`、`port`（当前 `path`）、`reason`（状态帧 `code`，若有）；
  - 同时记录 `lineCursor`（事件发生时会话的 `stats.totalLines + 1`）供排障/关联，不用于 `afterCursor`。
- 内部状态 → 可等待 presence 映射（唯一表，放在 `host/serial-event.js` 或 `host/session-state.js` 旁，动作层不另写）：

| `SerialSession` 内部状态 | 可等待事件 |
|---|---|
| `connected` | `online` |
| `waiting-device`、`reconnecting`、`error` | `offline` |
| `ambiguous` | `ambiguous` |
| `flashing`、`resuming` | `suspended` |
| `connecting` | 无（未就绪；等 `online` 会等到 `connected`） |
| `disconnected` | 不是事件；等待方以 `session/closed` 结束（§3.3） |

  - 仅当映射后的 presence 相对上一次非空值发生变化时记事件；初始 `connected` 记为 `online`。记录日志**不追加任何文本行**，不影响 `lines.ndjson`/UI/缓冲。
- **等待器复用 `waitForOnline`**：
  - 将 `SerialSession` 现有 `#onlineWaiters` 的集合/定时器/abort/清理/状态 settle 逻辑**泛化**为一个 presence waiter 原语（`#presenceWaiters` + `waitForPresence({event, afterCursor, timeoutMs, signal})`）；`waitForOnline` 保留现有签名/错误语义，内部委托同一原语（或原语与 `waitForOnline` 共用同一 settle/cleanup 函数），**不写第二套轮询/定时器**。
  - `serial.wait` 的 handler 调用 `session.waitForPresence(...)`，不自行 setInterval/轮询快照。
  - 保持既有 `waitForOnline` 语义（供 `serial_session wait-online`、`flash-tool`、`serial_log wait` 使用）：`connected` 立即 resolve；`ambiguous` 抛 `device/ambiguous`；`disconnected` 抛 `session/closed`；`error` 抛 `device/offline`/`device/timeout`；超时 resolve `{online:false,timeout:true,state,lastSeen}`；abort 抛 `session/aborted`。
  - `waitForPresence` 的语义见 §3.3：目标 `online` 在已 `connected` 时立即返回 `status:'current'`（不伪造 event）；目标其它 presence 按当前/未来匹配；`disconnected`/关闭 → `session/closed`；进入 `ambiguous` 且目标不是 `ambiguous` → `device/ambiguous`（与 `waitForOnline` 一致，避免死等）；超时 resolve timeout 结果。
- **与 `serial_read` 的 `kind` 对齐**：`serial_wait` 返回的 `event.type` 与 §2.3 的 `kind` 同名同义（`online/offline/ambiguous/suspended`）；`serial_read.events` 中的这些事件来自已记录的工作流行，`serial_wait` 来自状态迁移日志；两者 `cursor` 命名空间不同（行游标 vs 事件游标），文档和工具描述必须写明。

### 3.3 结果形状与四种结局（冻结）

宿主动作 `serial.wait` 成功走标准 `ok(value)`（`/rpc` 为 `{ok:true,value:{...}}`，MCP 扁平为 `{ok:true,...}`）；会话关闭/不存在/参数错走 `failure(...)`。MCP `mcpResult` 对 `{ok:true}` 直接展开，对失败加 `isError:true`。

1. **当前态命中**（`ok:true`，`status:'current'`；仅在省略 `afterCursor` 且当前 presence 已等于目标 `event` 时）：

```json
{
  "ok": true,
  "status": "current",
  "observedAt": "2026-12-16T05:51:33.918Z",
  "elapsedMs": 0,
  "state": "connected",
  "presence": "online",
  "session": { "id": "serial-1", "path": "COM19", "state": "open", "presence": "online" }
}
```

- `observedAt` 是本次调用的 Host 观测时刻（ISO-8601 UTC `Z`），不是迁移时间；两次连续调用可以不同。
- 不出现 `event` 字段（不伪造迁移），不出现 `timeout`；`elapsedMs` 恒为 0；顶层 `state` 是会话内部状态（与 timeout 结局一致），`presence` 是映射后的 presence，`session` 取 `#presenceSession()`（`state` 为公开映射值）。

2. **事件发生**（`ok:true`，`status:'event'`）：

```json
{
  "ok": true,
  "status": "event",
  "event": {
    "cursor": 7,
    "type": "online",
    "timestamp": "2026-12-16T08:12:34.567Z",
    "hostTime": 1797408754567,
    "clock": "host",
    "port": "COM19",
    "state": "connected",
    "presence": "online",
    "reason": null,
    "lineCursor": 43
  },
  "elapsedMs": 1820,
  "session": { "id": "serial-1", "path": "COM19", "state": "open", "presence": "online" }
}
```

3. **等待超时**（`ok:true`，`status:'timeout'`；与 `waitForOnline`/`serial_session wait-online` 的「超时不是错」一致；MCP 无 `isError`）：

```json
{
  "ok": true,
  "status": "timeout",
  "timeout": true,
  "elapsedMs": 30000,
  "state": "waiting-device",
  "presence": "offline",
  "session": { "id": "serial-1", "path": "COM19", "state": "open", "presence": "offline" }
}
```

4. **会话关闭**（`ok:false`，错误码 `session/closed`，`details.status:'session-closed'`；MCP `isError:true`）：

```json
{
  "ok": false,
  "error": {
    "code": "session/closed",
    "message": "Session serial-1 is closed",
    "details": {
      "status": "session-closed",
      "elapsedMs": 5400,
      "sessionId": "serial-1",
      "state": "disconnected"
    }
  }
}
```

其它失败：

| 码 | 场景 | 面 |
|---|---|---|
| `session/not-found` | `sessionId` 不存在/不在项目 scope；`stableId` 无匹配 | `/rpc` 400 / MCP `isError` |
| `device/ambiguous` | 等待非 `ambiguous` 事件时会话进入 `ambiguous`；或 `stableId` 命中多个会话 | 同上 |
| `session/aborted` | 调用方取消（`ctx.signal`/abort） | 同上 |
| `session/validation-failed` | 参数非法（如 `timeoutMs` 越界、两者都给/都不给、`afterCursor` 超出当前事件游标） | 同上 |
| `session/cursor-expired` | `afterCursor` 早于保留窗口（见 §3.4） | 同上 |

- **四种结局可区分性**：当前态 = `ok:true,status:'current'`（带 `observedAt`，无 `event`）；事件 = `ok:true,status:'event'`（带真实迁移记录 `event`）；超时 = `ok:true,status:'timeout',timeout:true`；会话关闭 = `ok:false,error.code:'session/closed'` 且 `details.status:'session-closed'`。不把当前态伪装成事件，不把关闭混进 timeout，不把 timeout 变成异常。
- 返回的 `session` 投影取 `session.getInfo()` 的 `{id,path,state,presence}`（状态为公开映射后的值；路径可能已迁移，取返回时最新值）。

### 3.4 `afterCursor` 语义（冻结）

- `cursor` 命名空间：`serial_wait` 使用**会话 presence 事件游标**（`SerialSession` 内部单调递增，从 1 起；每次 presence 迁移 +1），**不是** `serial_read` 的行游标/`nextCursor`。工具描述必须写明「`afterCursor` 来自上一次 `serial_wait` 返回的 `event.cursor`；不要传 `serial_read.nextCursor`」。
- **省略 `afterCursor`**：从当前时刻起——
  - 若当前会话的可等待 presence 已等于目标 `event`（例如已 `connected` 等 `online`，或已 `waiting-device` 等 `offline`），**立即返回** `status:'current'` + `observedAt`（本次调用的 Host 观测时刻），不伪造 `event`；`event` 的时间戳/游标只来自真实迁移记录；
  - 否则等待下一次进入目标 presence 的迁移；期间的其它 presence 迁移不结束等待。
- **给定 `afterCursor`**：只认事件游标**严格大于** `afterCursor` 的匹配事件：
  - 先扫保留窗口内满足 `cursor > afterCursor && type === event` 的最早事件，命中立即返回；
  - 否则注册等待，未来迁移满足条件时返回；
  - 当前 presence 即使等于目标，但若保留窗口内没有 `cursor > afterCursor` 的匹配事件，也继续等到下一次迁移（调用方传了游标就按事件流语义）。
- 边界：
  - `afterCursor < 0` 或非整数 → `session/validation-failed`（MCP 层先拒 `tool/invalid-arguments`）；
  - `afterCursor > 当前事件游标` → `session/validation-failed`（details 带当前游标；防止无意义长等）；
  - 事件日志保留最近 256 条；若 `afterCursor` 小于「最老保留事件游标 - 1」（更早的事件可能已被淘汰，无法判断是否漏匹配）→ `session/cursor-expired`（details 带 `oldestCursor`）；`afterCursor === oldestCursor - 1` 仍可安全扫描。
- 说明：若 owner 要求 `afterCursor` 必须直接复用 `serial_read` 的行游标，则需要把 presence 事件与行号绑定（会引入「同游标多事件」或额外工作流行，改动日志/UI），本方案不推荐；见 §7 D3。

### 3.5 并发、关闭、项目隔离与超时上限

- **并发**：同一会话可同时挂多个 waiter（不同目标/游标/超时）；每个 waiter 独立 timer/abort/cleanup；事件到达时按注册顺序/游标匹配分别 settle；不阻塞读线程、不改变会话状态。每次 settle/超时/abort/关闭都从 waiter 集合删除并 `clearTimeout`；timer 用 `unref()`。
- **关闭**：会话显式关闭/移除/进入 `disconnected` 时，所有 waiter 以 `session/closed` 结束（`details.status:'session-closed'`）；已命中但尚未返回的事件优先返回？冻结：状态迁移与关闭同一 tick 时，先记录的 presence 事件若满足条件可 settle；否则关闭失败。`closing` 过程中不新记录 presence 事件。
- **项目隔离**：`serial.wait` 的 `sessionId`/`stableId` 查找必须带 `ctx.scope`（项目令牌）；跨项目 id 视为 `session/not-found`；不返回其它项目会话/端口/事件。
- **超时上限**：`timeoutMs` 默认 30000、最大 60000、最小 1；宿主动作校验（超限 `session/validation-failed`）；MCP schema 标注 default/maximum；`timeoutMs=0` 不接受（避免 `waitForOnline` 里 duration=0 无定时器悬挂）。不设「无超时」模式。
- **Abort**：`ctx.signal` 触发 → `session/aborted`；清理 waiter 与 timer。
- **错误语义**：等待 `online` 时进入 `ambiguous` → `device/ambiguous`（复用 `waitForOnline` 语义）；等待其它目标时进入 `ambiguous` 也返回 `device/ambiguous`（不会自动恢复）；`error` 状态算 `offline` 事件（可等 `offline`），不算会话关闭；`disconnected` 才算关闭。

### 3.6 动作面 39→40 影响清单（`serial.wait`）

| 位置 | 改动 |
|---|---|
| `host/protocol.js` | `ACTION_NAMES.SERIAL` 追加 `'serial.wait'`（索引 5）；`ACTION_LIST` 变 40；注释/数量说明更新；`MCP_SERVER_VERSION` 升 `0.3.0` |
| `host/actions.js` | 新增 `P_SERIAL_WAIT`；`ROWS_SERIAL` 追加 `{P: P_SERIAL_WAIT, needsObject:true, run: runSerialWait}`（与 SERIAL 顺序对齐：open/write/read/snapshot/flash/wait）；`HANDLER_NAMES` 加 `runSerialWait`；实现 `runSerialWait`（调用 `session.waitForPresence`，不写等待循环） |
| `host/mcp-face.js` | `TOOL_NAMES`/`TOOLS`/`TOOL_ACTIONS` 加 `serial_wait`；`withProject` 后 schema；描述/示例；`toolArgumentProblem` 加 sessionId/stableId/event/afterCursor/timeoutMs 规则；`rpcRequest` 透传字段（`project`→`projectKey`） |
| `host/serial-session.js` / `host/serial-service.js` | presence 事件日志 + `waitForPresence`（与 `waitForOnline` 共用原语）；`findSerialSession` 已有，必要时加 stableId 多匹配检测 |
| `host/serial-event.js`（新，L0） | presence 状态映射/事件归一纯函数；加入 `L0_MODULES` 与文档 L0 清单 |
| 测试 | `test/host-contract.test.mjs`：`SPEC_ACTION_NAMES` 加 `serial.wait`、总数 39→40、family 计数 `SERIAL:5→6`、`SPEC_ACTION_PARAMS`/`SPEC_ACTION_RETURNS` 加行、相关「39」断言/注释；`test/architecture.test.mjs:764` 数量文案；`test/architecture-guard-mutations.test.mjs:303/325/333` 的「第 40 个动作」示例改为 41/42（或用 `ACTION_LIST.length+1` 动态构造）；`test/mcp-face.test.mjs` 12 工具/参数/必填/顺序；`test/host-entry.test.mjs` 工具表；新增 `test/serial-wait.test.mjs`；`test/serial-events.test.mjs`（§2） |
| 文档 | `README.md:290/298/404` 工具/动作数；`docs/ARCHITECTURE.md:36/105/107`；`docs/DETAIL.md`；`CONTEXT.md`；`docs/INTERMITTENT-DEVICE.md`（见 §6.4） |

若同时落地 §4 的 `serial.raw.read`：SERIAL 再追加索引 6，动作面 41（`SERIAL:7`），`SPEC_ACTION_NAMES`/计数/文档再 +1，MCP 工具 12 个（旧 9 + flash + wait + raw）。`serial.wait` 不写主机审计（非写设备动作）；`host-audit` 的 `AUDITED_VERBS` 不变。

---

## 4. 原始字节导出（P2）

### 4.1 目标与边界

- 目的：LoRa 接收端会发送热成像数据包 + JPEG 等二进制流；文本日志（`lines.ndjson`）按行解码/可能被 `LineAssembler` 截断，不能可靠重组二进制。Host 需要额外保存**设备→Host 的原始 RX 字节**，MCP 返回可读引用、字节范围与丢失计数；人类文本日志保持不变。
- 范围冻结：
  - `raw.bin` **只包含 RX 原始字节**（`transport.onData` 收到的 `chunk` 原样，未解码/未换行/未截断）；不包含 Host 写入的 TX、esptool 的 `flash` 输出、工作流行。
  - 文本日志继续按现有 `lines.ndjson` 生成与归档；`raw` 写入不改变行装配、环形缓冲、UI、`serial.snapshot`/`serial.read.text`。
  - raw 捕获默认开启与否、容量上限是 owner 决策（§7 D1）；关闭时 `serial_read.raw.available=false`，`serial_raw_read` 返回 `logs/raw-unavailable`。

### 4.2 存储布局与生命周期

**位置**：与现有会话日志同一目录，复用 `SerialLogArchive` 的目录分配、项目 hash 隔离、租约与清理：

```text
<logs>/<sha256(projectKey) 前 16 hex>/<sessionId>[~n]/
  meta.json              # 既有：sessionId/kind/path/baudRate/createdAt/closedAt（不改格式）
  lines.ndjson           # 既有：{"t":ms,"s":"rx|tx|flash|sys","x":"line\n"}（不改格式）
  lines.ndjson.gz + index # 既有：关闭压缩产物（不改）
  raw.bin                # 新：RX 原始字节，按到达顺序追加
  raw.index.ndjson       # 新：分块索引，一行一条
  raw.meta.json          # 新：raw 统计/缺口/状态
  .writing               # 既有租约（由既有 writer 维护）
```

- **`raw.bin`**：只追加持久化字节；`fileOffset` 从 0 递增。
- **`raw.index.ndjson`**：每个持久化批次一条记录（紧凑字段与既有日志风格一致）：
  ```json
  {"t":1797408754567,"o":0,"f":0,"l":4096}
  ```
  - `t`：Host 收到该批的观测时间（epoch ms，取批次首 chunk 的 `hostTime`）；
  - `o`：该批在**逻辑 RX 流**中的起始字节偏移（`streamOffset`，累计接收字节，包含丢失字节）；
  - `f`：该批在 `raw.bin` 中的文件偏移（`fileOffset`）；
  - `l`：该批持久化字节数。
- **`raw.meta.json`**：`{version:1, sessionId, enabled, streamBytes, persistedBytes, lostBytes, lostChunks, gaps:[{streamOffset, bytes}], createdAt, updatedAt, closedAt}`；其中 `gaps` 由相邻索引记录的 `streamOffset` 跳变与丢块记录派生（见 §4.3）。
- **写入时机**：在 `SerialSession.#handleData(chunk)` 里，`#receivedBytes` 累加后、`LineAssembler.push` 之前，调用 `rawPersister.append(chunk)`（同步入队，绝不阻塞串口读；未成行/二进制块也照样进入 raw）；`raw` 写队列异步批量写 `raw.bin` 并追加索引。`attachLogPersister` 在 `session.open()` **之前**同时挂 line persister 与 raw persister，避免漏掉开流首包。
- **与行日志关系**：独立 writer/队列，但共用同一 session 目录、同一会话生命周期、同一项目容量与清理；`closeSession` 先/后按序排空并 fsync 两个 writer，raw 不做 gzip 压缩（随机范围读需要），文本 `lines.ndjson` 仍按既有配置压缩。
- **容量/轮转/清理**：
  - 会话内**不轮转** `raw.bin`（保持 `fileOffset` 单调，便于引用与重读）；
  - 每会话 raw 上限：`DSH_SERIAL_RAW_MAX_BYTES_PER_SESSION`（建议默认 256 MiB；达到后停止 raw 写入，后续 chunk 计入 `lostBytes`/`lostChunks`，`raw.meta.json` 标记 `truncated:true`；文本日志照常）；
  - 项目总容量沿用 `DSH_SERIAL_LOG_PROJECT_MAX_BYTES`（默认 2 GiB，`directFileBytes` 已统计会话目录内所有直接文件，raw 文件自然计入）；清理沿用 `logs.prune` 的保留天数（默认 3 天）与容量淘汰：按既有规则删除整个会话目录（含 raw）；活跃 writer 的会话永不删；raw 文件不单独清理/不单独保留；
  - 会话关闭后 raw 文件保留在会话目录，随归档保留/清理；会话重启产生 `sessionId~n` 目录时各自独立。
- **崩溃一致性**：
  - raw writer 与 line writer 使用相同 fsync 间隔（默认 1000 ms，范围 200..5000），不按 chunk fsync；
  - 打开/恢复已有目录时修复：读 `raw.index.ndjson`，丢弃末尾不完整/非法 JSON 行；校验每条记录 `f + l <= raw.bin 当前大小`，不满足则从该条截断索引；把 `raw.bin` 截断到最后一条有效索引记录末尾（未索引的尾部丢弃并在 `raw.meta.json` 记 `repairedBytes`）；重算 `persistedBytes`/`streamBytes`（`max(o+l)`）；
  - 崩溃窗口与文本日志相同：最多丢最近一个 fsync 窗口的未刷盘字节；已索引且已 fsync 的字节可读；不产生半条索引导致的错位读取。
- **启用开关**：`DSH_SERIAL_RAW_ENABLED`（默认建议 `1`；`0` 关闭）与每会话上限；关闭/打开失败时 raw 不阻塞会话，`serial_read.raw` 返回 `{available:false, reason:'disabled'|'open-failed'}`，文本日志/UI 不变。

### 4.3 字节范围、丢失计数与重组语义

- 逻辑 RX 流偏移 `streamOffset`：会话收到字节的累计偏移（从 0 起，含丢失字节）；`streamBytes = 累计收到的 RX 字节数`（与 `#receivedBytes` 一致）。
- 持久化文件偏移 `fileOffset`：`raw.bin` 中的字节位置；无丢失时 `fileOffset === streamOffset`；有丢失时索引把两者映射起来。
- 丢失来源与计数：
  - **raw 写队列溢出/硬上限**：高水位回压仍不够或达到每会话上限 → 丢弃新 chunk，累加 `lostBytes += chunk.length`、`lostChunks += 1`，并记录一个 gap（`streamOffset` 起点 + 字节数）；
  - **回压丢读**：复用现有 `#reportReadOverflow` 的 `read-paused-overflow` 估计（若发生），同时按估计字节记入 `lostBytes`/`lostChunks`（chunk 数记 1 或按估计块数；冻结：每次溢出事件记 1 个 `lostChunk`，`lostBytes` 为估计丢失字节）；
  - **raw 关闭/打开失败/达到会话上限**：之后到达的字节计入丢失（`lostBytes`/`lostChunks`）；
  - **崩溃修复丢弃的未索引尾部**：记入 `repairedBytes`，不计入 `lostBytes`（但 `streamBytes - persistedBytes` 会体现不可读字节；owner 可见两者）。
- `gaps`：`[{streamOffset, bytes}]`，按逻辑流顺序列出已知丢失区间（由索引 `o` 跳变与丢块记录合并）；无丢失为 `[]`。上层重组：按 `streamOffset`/`fileOffset` 读取持久化块，遇到 gap 知道缺了多少字节/在哪。
- 读取计数口径：
  - `streamBytes`：逻辑总接收；
  - `persistedBytes`：`raw.bin` 可读字节数；
  - `lostBytes`：已知丢失（丢弃 + 溢出估计）；
  - `lostChunks`：丢失块/事件数；
  - 校验关系（无崩溃修复时）：`streamBytes ≈ persistedBytes + lostBytes`（回压估计可能为近似值，允许 `estimated:true` 标记；文档写明）。

### 4.4 MCP 工具/字段设计

**冻结推荐**：`serial_read` 增加 `raw` 摘要字段 + 新工具 `serial_raw_read`（新动作 `serial.raw.read`，动作面 41）；默认 `mode:"base64"` 返回不透明 `fileRef`、**绝不返回宿主机绝对路径**；owner 2026-12-16 批准显式 `mode:"file"` 时返回该会话 raw 文件的宿主本地绝对路径（见 §4.4 与修订记录）。

- `serial_read` 的 `raw`（见 §2.1 示例）：
  - `available:boolean`；`false` 时带 `reason`，其余字段可省略或为 0/空；
  - `fileRef:string`：不透明引用 `raw://<sessionId>/raw.bin`（不是文件系统路径；仅作引用/日志/工具参数校验用）；
  - `streamBytes`、`persistedBytes`、`lostBytes`、`lostChunks`、`gaps`。
- 新 MCP 工具 `serial_raw_read`（追加在 `serial_wait` 后；`TOOL_ACTIONS.serial_raw_read = ACTION_NAMES.SERIAL[6]`）：

| 参数 | 类型 | 必填 | 默认/范围 | 说明 |
|---|---|---|---|---|
| `project` | string | 是 | — | §5 精确项目键 |
| `sessionId` | string | 是 | — | 目标会话（活跃或已关闭归档均可，按 scope 查） |
| `byteOffset` | integer | 否 | 默认 0，≥0 | `raw.bin` 文件偏移（0-based），不是行游标 |
| `maxBytes` | integer | 否 | 默认 65536；范围 1..1048576 | 单次读取最大字节数（返回 base64，控制 MCP 报文大小） |
| `mode` | string | 否 | 默认 `base64`；枚举 `base64`/`file` | `base64` 仍是旧分页结构；`file`（显式）不返回 base64 字节，返回宿主本地绝对路径与同一份摘要，供本机 agent 直接读文件 |

  返回（`/rpc` 标准 `ok(value)`；MCP 扁平 `{ok:true,...}`）：

```json
{
  "ok": true,
  "sessionId": "serial-1",
  "fileRef": "raw://serial-1/raw.bin",
  "byteOffset": 0,
  "bytes": "/9j/4AAQSkZJRgABAQAAAQABAAD...",
  "byteLength": 65536,
  "nextOffset": 65536,
  "eof": false,
  "streamBytes": 184320,
  "persistedBytes": 184320,
  "lostBytes": 0,
  "lostChunks": 0,
  "gaps": []
}
```

  - `bytes` 为 base64；`byteLength` 为实际解码后字节数；`nextOffset = byteOffset + byteLength`；`eof` 表示已到 `persistedBytes` 末端（活跃会话仍可能继续增长，`eof:false` 不代表最终结束）；
  - `byteOffset >= persistedBytes` 且非空时返回 `bytes:""`、`byteLength:0`、`eof:true`（不报错）；`byteOffset` 非法/超范围由宿主校验（`session/validation-failed`）；
  - **`mode:"file"`（显式，item 78）**：不返回 `bytes`/`byteOffset`/`byteLength`/`nextOffset`/`eof`；返回该会话目录下 `raw.bin`、`raw.index.ndjson`、`raw.meta.json` 的宿主本地绝对路径与同一份摘要：

```json
{
  "ok": true,
  "sessionId": "serial-1",
  "mode": "file",
  "fileRef": "raw://serial-1/raw.bin",
  "streamBytes": 184320,
  "persistedBytes": 184320,
  "lostBytes": 0,
  "lostChunks": 0,
  "gaps": [],
  "paths": {
    "rawBin": "<宿主本地绝对路径>/raw.bin",
    "rawIndex": "<宿主本地绝对路径>/raw.index.ndjson",
    "rawMeta": "<宿主本地绝对路径>/raw.meta.json"
  }
}
```

    路径只来自已通过项目作用域与 realpath 校验的会话目录（`active.directory` 或归档解析结果），客户端仍不能传路径/目录名；路径仅本地 agent 直接读文件用，MCP 载荷零字节。`mode` 非法：动作层 `session/validation-failed`（`P_SERIAL_RAW_READ.mode`），MCP 工具层 `tool/invalid-arguments`（`argument mode must be one of base64, file`）。
  - 活跃会话读已持久化部分（不强制 flush；未刷盘尾部稍后可见）；已关闭会话从归档目录读；`logs/raw-not-found`（无 raw 文件/已清理）、`logs/raw-unavailable`（raw 关闭/打开失败）、`logs/read-failed`（IO 错）；`session/not-found` 用于 scope 外/不存在会话；
  - `serial_raw_read` 默认 `mode:"base64"` 的响应与**所有错误消息绝不暴露绝对路径**；只有显式 `mode:"file"` 才返回上述三个固定文件路径（`paths`），且仍不读 `lines.ndjson`/任意客户端指定文件；`fileRef` 与 `sessionId` 必须匹配同一会话（若同时给 `fileRef` 仅作校验，不接受客户端传路径/目录名；`directoryName` 不暴露，按最新会话目录解析；同名 `~n` 多目录时以当前会话/最新归档为准，可扩展 `directoryName` 由服务端返回而非客户端传）。
- **备选（更少工具/动作）**：把 `rawOffset`/`rawMaxBytes` 并入 `serial_read`，返回 `raw.bytes`/`raw.nextOffset`，不新增工具与动作（动作面 40、工具 11）。缺点：一次调用同时读文本行与二进制块，语义混杂；`serial_read` 无 cursor 时会带出全部保留行。默认不采用；owner 若要最小表面可选此项（§7 D2）。
- **安全与项目隔离**：
  - 所有 raw 读取必须经项目令牌 + `project` 校验（§5）；Host 用 `scope` 查会话，会话不存在/跨项目 → `session/not-found`；
  - 目录解析沿用 `SerialLogArchive` 的 `projectScopeHash(projectKey)`、`#isOwnSessionDirectory`、`#isVerifiedChild`/realpath 防符号链接/junction/路径穿越；`raw.bin` 只允许会话目录下固定文件名；不接受客户端传 `..`/绝对路径/`fileRef` 任意路径；
  - `fileRef` 是不透明字符串，不含项目路径/主机路径；默认 `mode:"base64"` 结果与错误不泄露日志根目录；显式 `mode:"file"` 只返回该会话自身的三个固定文件名路径（本地 agent 直接读，MCP 载荷零字节）；
  - 已关闭会话读取需同项目 token；归档清理后返回 `logs/raw-not-found`。

### 4.5 流式/背压/性能与零影响

- **采集路径**：`#handleData` 同步 `append(chunk)` 只做入队/计数，不做编码/落盘；异步 writer 批量 `write`；不进入 `LineAssembler`、不改环形缓冲、不触发 `data` 帧/UI 更新、不追加工作流行。
- **队列与回压**：建议与行日志同量级（高水位 256 KiB / 低水位 64 KiB / 硬上限 8 MiB，复用/沿用既有常量风格），通过 `session.holdReading('raw-persist')` 按住串口读、低水位 `releaseReading('raw-persist')`；与 line persister 的 token 独立，任一未排空都不会放开读取；硬上限/每会话上限触发丢弃并计数，不阻塞文本日志、不让队列无限增长。
- **性能**：每字节只做一次拷贝与顺序写；fsync 1 s 批量；读取按 `maxBytes` 分块，base64 上限 1 MiB 防止单次 MCP 响应过大；不整文件读入内存；`raw.meta.json` 低频更新（如每秒/关闭/关键事件），索引随批次追加。
- **失败隔离**：raw 打开失败/写失败只影响 raw 可用性（`raw.available:false`/`lostBytes` 增加），不失败会话打开/不失败文本日志、不向文本日志注入错误行（零 UI/文本影响）；诊断可走 `raw.meta.json`/服务诊断。
- **与文本日志关系**：文本日志仍是人类可读来源；二进制/无换行流在文本侧仍可能被 `LineAssembler` 截断（既有行为），raw 侧保留完整字节；同一 chunk 同时进入两条独立管线，顺序互不阻塞。

### 4.6 原始字节 JSON 示例（MCP `serial_read` + `serial_raw_read`）

```json
// serial_read 的 raw 摘要（有 1 次丢失）
"raw": {
  "available": true,
  "fileRef": "raw://serial-1/raw.bin",
  "streamBytes": 184320,
  "persistedBytes": 184000,
  "lostBytes": 320,
  "lostChunks": 1,
  "gaps": [{ "streamOffset": 65536, "bytes": 320 }]
}
```

```json
// serial_raw_read 读第二段（byteOffset=65536，文件偏移；跳过 gap 后的持久化字节布局由索引决定）
{
  "ok": true,
  "sessionId": "serial-1",
  "fileRef": "raw://serial-1/raw.bin",
  "byteOffset": 65536,
  "bytes": "<base64>",
  "byteLength": 32768,
  "nextOffset": 98304,
  "eof": false,
  "streamBytes": 184320,
  "persistedBytes": 184000,
  "lostBytes": 320,
  "lostChunks": 1,
  "gaps": [{ "streamOffset": 65536, "bytes": 320 }]
}
```

```json
// serial_raw_read 显式 mode:"file"：不搬字节，只回宿主本地路径（本地 agent 直接读文件，MCP 载荷零字节）
{
  "ok": true,
  "sessionId": "serial-1",
  "mode": "file",
  "fileRef": "raw://serial-1/raw.bin",
  "streamBytes": 184320,
  "persistedBytes": 184000,
  "lostBytes": 320,
  "lostChunks": 1,
  "gaps": [{ "streamOffset": 65536, "bytes": 320 }],
  "paths": {
    "rawBin": "<宿主本地绝对路径>/raw.bin",
    "rawIndex": "<宿主本地绝对路径>/raw.index.ndjson",
    "rawMeta": "<宿主本地绝对路径>/raw.meta.json"
  }
}
```

> 注：`byteOffset` 是 `raw.bin` 文件偏移；当存在 gap 时，文件偏移与逻辑 `streamOffset` 的对应由 `raw.index.ndjson` 给出（上层可按 `gaps` 对齐）。如果 owner 希望接口直接按逻辑 `streamOffset` 读，实现单元可在 `serial_raw_read` 增加 `offsetMode:'stream'|'file'`（默认 `file`），本草案不默认启用。
> 注：`serial_read` 的 `include` 只裁剪顶层 `text`/`events`，`raw` 摘要与游标/行数在三种取值下都保留；`serial_raw_read` 默认 `mode:"base64"` 的响应与所有错误消息不含宿主路径，`paths` 只在显式 `mode:"file"` 时出现。

---

## 5. 项目归属（P2 + owner 追加裁定：删默认未分组，强制显式项目）

### 5.1 事实（只读核对，基线 `b5bd49d`）

- Owner Codex 配置 `/mnt/c/Users/Administrator/.codex/config.toml:217-224`：

```toml
[mcp_servers.dsh-pane]
command = 'C:\Program Files\nodejs\node.exe'
args = [
  'C:\Users\Administrator\Documents\projects\dsh-io-workbench\mcp\proxy.mjs',
  '--project', 'uncategorized',
  '--agent-name', 'codex',
]
startup_timeout_sec = 30
```

  `--project uncategorized` 显式把 proxy 的项目键钉在未分组。
- Proxy（`mcp/proxy.mjs`）：
  - `resolveProject({flag, env, cwd})` 顺序 `--project` > `DSH_IO_WORKBENCH_PROJECT` > `cwd`（`:75-80`）；
  - 首次连主机用 root token 调 `/client/register {kind:'mcp', project, agent, pid}` 换一把项目级令牌，进程内只注册一次（`:206-231`）；
  - `IDENTITY_ARGUMENTS = ['project','projectKey','agent','scope']` 在 `withoutIdentity` 中剥掉（`:56`, `:494`），工具 schema 不含 `project`；
  - 主机 `/rpc` 请求 `client:{kind:'mcp'}`，权限由令牌作用域决定。
- Host：
  - `ClientRegistry` 只认令牌：root → `{level:'global'}`；项目令牌 → `{level:'project', projectKey}`；`authorize(token, hint)` 把 `params.scope.level/projectKey` 与 `params.projectKey` 当提示，与绑定冲突抛 `session/scope-required`（`host/client-registry.js:183-206`）；
  - `/client/register` 缺 `projectKey`/`project` 时 `resolveProjectKey` 落 `uncategorized`（`host/host-server.js:459-466`，`host/project-scope.js:23,57`）；
  - `resolveProjectKey` 的 `uncategorized` 默认还被 shell/CLI/DSH agent 工具/`logs.prune`/迁移/UI「未分组」等使用；`serial.open` 对 root（壳）允许 `params.projectKey` 显式选项目（`host/actions.js:929-936`），项目令牌永远用绑定项目。
- 结论：当前 Codex MCP 所有调用都在 `uncategorized`，`serial_open` 无法指定项目；根因是配置 + proxy 默认回退 + 工具面没有显式项目参数，不是 `serial_open` 单点问题。

### 5.2 Owner 裁定与删除范围

Owner 裁定：**不要默认未分组，要强制 agent 显式传入项目名。**

| 项 | 处理 | 说明 |
|---|---|---|
| Codex MCP 配置 `--project uncategorized` | **删掉**（owner 操作，本方案不改文件） | 最终形态见 §5.6 |
| Proxy 的 `--project` > env > cwd 回退 | **从 MCP 工具解析中移除** | 不再用任何隐式默认；`--project` 若仍出现在旧配置里：告警并忽略，不参与作用域；`DSH_IO_WORKBENCH_PROJECT`/cwd 不再作为 MCP 工具的项目来源 |
| MCP 工具参数 | **新增显式必填 `project`**（所有工具） | 未传/空串/非法 → 明确错误；`serial_open`、`ssh_open` 建会话；其它工具也用它选择项目令牌与 scope |
| Host `/client/register`（`kind:'mcp'`） | **收紧**：必须带非空 `project`/`projectKey` | 缺失/空白 → 400 `session/validation-failed`；不再默认 `uncategorized` |
| Host `/rpc`（`client.kind==='mcp'`） | **收紧**：必须项目级令牌 + 非空 `params.projectKey` 提示且与令牌绑定一致 | 缺失/冲突/root 全局令牌 → `session/scope-required`；与既有 `authorize` 同源 |
| Host `resolveProjectKey` 默认 `uncategorized` | **保留**（非 MCP 兼容） | shell root、CLI、DSH agent 工具、`logs.prune` 默认、旧归档/UI「未分组」/迁移继续使用；避免破坏既有契约与历史数据 |
| `/client/register`（`kind:'cli'`）缺项目 | **保留**默认 `uncategorized` | 兼容既有 CLI/测试；只对 `kind:'mcp'` 收紧 |
| `serial.open` root 显式 `projectKey` | **保留**（壳/新会话卡能力） | 项目令牌仍只能用自己的项目；MCP 不走 root |

### 5.3 方案比较与推荐

| 方案 | 做法 | K3/隔离 | 兼容/成本 | 结论 |
|---|---|---|---|---|
| **A. 显式 `project` + proxy 按项目换令牌（推荐，owner 方向）** | 所有 MCP 工具必填 `project`；proxy 提取后用 root token 调 `/client/register` 换该项目的项目级令牌（按项目缓存，同一项目只注册一次）；`/rpc` 带该令牌 + `params.projectKey=project` 提示；Host `authorize` 校验一致；可选 `--allow-project` 白名单 | Host 永不信任自报作用域：每次请求都携带绑定同一项目的项目级令牌，提示不一致即 `session/scope-required`。**但** proxy 持 root token，能按 agent 指定的任意项目换令牌；若不设白名单，MCP 客户端可选任意项目键（见 §5.4 安全边界） | 改动集中在 `mcp-face`/`proxy`/`host-server`/`actions` 校验；项目令牌仍是单一项目；注册次数按项目而非按进程（单项目仍 1 次） | **推荐**；需要 owner 决定是否配置 allowlist |
| **B. 配置单一项目 + 必填匹配参数（最严隔离）** | Codex 配置用真实项目键（替代 `uncategorized`，如 `--project <key>` 或 `--allow-project` 仅一个）；proxy 仍启动时注册一次该项目的令牌；工具 `project` 必填且必须逐字等于配置项目；不一致 `session/scope-required` | 最强：agent 无法切到其它项目；Host 令牌绑定 + 提示一致；无需按请求换令牌 | 一个 MCP server 只能服务一个项目；Codex 多项目需多个 server 配置；owner 仍需在配置里写真实项目键 | 单项目场景可接受；作为 A 的白名单特例 |
| **C. 允许客户端直接传 `projectKey` 给 Host、不换令牌** | 工具透传 `projectKey`，Host 按参数选项目 | **违反 K3**：项目令牌与参数冲突会被 `authorize` 拒，root/global 令牌则会任意选项目；等于客户端自报作用域 | 看似简单，实则破坏隔离/安全契约 | **拒绝** |
| **D. 多项目作用域令牌（令牌可列多个项目）** | 扩展 `ClientRegistry` 发 `{level:'project', projects:[...]}` 或项目列表令牌 | 可限制可访问项目集合，但需改 K3 令牌模型、授权、注册端点、全部作用域测试 | 成本高，超出本次反馈 | 不采用；若 owner 要求强隔离且多项目共享一个 MCP server，可后续演进 |

**推荐落地**：**A + 白名单**。`project` 在工具层必填；proxy 按项目换令牌；Host 校验提示与令牌一致；proxy 提供 `--allow-project`（可重复）/`DSH_IO_WORKBENCH_ALLOWED_PROJECTS`（逗号分隔）白名单，配置后只允许白名单内项目，未配置时按「MCP 客户端可信选择项目」边界运行（owner 决策是否强制白名单，见 §7 D4）。如果 owner 实际只需单一工作区，直接用 **B**（配置真实项目键，工具仍必填且必须匹配），隔离最强、实现更小。

### 5.4 推荐方案 A 的精确契约

#### 5.4.1 工具参数 `project`

- 名称：`project`（MCP 工具参数；不是 `projectKey`）。映射到 `/rpc` 的 `params.projectKey` 提示（Host `hintOf` 已读取该字段）。
- 适用：**所有 12 个 MCP 工具**（`serial_status`、`serial_list`、`serial_open`、`serial_write`、`serial_read`、`serial_close`、`ssh_open`、`ssh_exec`、`ssh_close`、`serial_flash`、`serial_wait`、`serial_raw_read`）。
  - 为什么不是只加在 `serial_open`/`ssh_open`：proxy 是无跨调用会话状态的 stdio 转发器；`serial_status`/`serial_list`/`serial_read` 等也必须选择项目令牌才能过滤/操作会话；按 sessionId 查项目需要 Host 侧无令牌查询，既增加接口又可能泄露跨项目信息。统一必填最简单、最可审计。
- schema：每个工具的 `inputSchema.properties` 第一项为

```json
"project": {
  "type": "string",
  "description": "Required exact project key (workspace key) for this call. The Host compares it literally (no path normalization). Use the key shown by the panel or serial_list; the proxy exchanges it for a project-scoped token bound to this project."
}
```

  且 `required` 包含 `"project"`（与工具原有必填合并，如 `serial_open` 为 `['project','baudRate']`，`serial_flash` 为 `['project','action']`，`serial_wait` 为 `['project']` + 跨字段，`serial_raw_read` 为 `['project','sessionId']`）。
- 校验（唯一规则复用 L0 `mcpProjectKeyProblem`，其底层复用 `projectKeyProblem`，不重抄）：
  - 非空字符串，trim 后长度 1..512，不能是 `__proto__`/`constructor`/`prototype`；MCP 入口还不得是保留名 `uncategorized`（trim 后逐字精确匹配，大小写变体不拒；仅 MCP 受限，CLI 默认保留）；
  - **只 trim，不做路径规范化/大小写折叠**（Host 按逐字比较；`C:\work\a` 与 `C:/work/a` 是不同项目键）；
  - 未传/空白/类型错/保留名（含 `uncategorized`）：MCP 工具层 `toolArgumentProblem` → `tool/invalid-arguments`（消息 `project: projectKey must be a non-empty string`、`project: projectKey is not allowed` 或 `missing required argument project`），不落主机；
  - Host 侧兜底：`client.kind==='mcp'` 时 `params.projectKey` 缺失/空白 → `session/scope-required`；与令牌不一致 → `session/scope-required`（`authorize` 既有行为）。
- 示例（所有工具描述/示例更新）：

```text
serial_open({project:"C:\\work\\demo", port:"COM19", baudRate:115200})
serial_read({project:"C:\\work\\demo", sessionId:"serial-1", cursor:0})
serial_flash({project:"C:\\work\\demo", action:"flash", portPath:"COM19", firmwarePath:"C:\\build\\app.bin", offset:"0x10000"})
serial_wait({project:"C:\\work\\demo", sessionId:"serial-1", event:"online", timeoutMs:30000})
```

- 旧守卫替换：`test/mcp-face.test.mjs` 原先断言「no tool has project/projectKey/agent/scope」→ 新断言：
  - 每个工具的 `inputSchema.required` 都含 `project`，且 `properties.project` 为 string；
  - 没有任何工具暴露 `projectKey`/`agent`/`scope` 参数（这些仍不可由工具参数自报）；
  - `rpcRequest` 把 `project` 映射为 `params.projectKey` 并从 params 删除 `project`/`projectKey`/`agent`/`scope`（防 `/mcp` HTTP 直连注入身份字段）。

#### 5.4.2 Proxy 行为（`mcp/proxy.mjs` + `mcp/host-client.mjs`）

1. **提取**：`projectOf(args)` 读取 `args.project`，trim 校验；无/空 → 返回 `tool/invalid-arguments`（`createMcpServer` 已在 `toolArgumentProblem` 拒；`host.callTool` 直接调用时再兜底）。`--project`/`DSH_IO_WORKBENCH_PROJECT`/`cwd` **不再参与**；`--project` 若存在仅告警忽略。
2. **白名单（可选/建议）**：`--allow-project <key>`（可重复，解析所有出现）或 `DSH_IO_WORKBENCH_ALLOWED_PROJECTS`（逗号分隔，trim 后逐字）；配置后 `project` 必须逐字命中，否则返回 `session/scope-required`（不向主机注册）。未配置时允许任意合法项目键（边界见 §5.5）。
3. **按项目换令牌**：`ensureProjectToken(target, project)`：
   - 缓存 `Map<url + '\0' + project, token>`；同一连接同一项目只注册一次；并发调用共享同一 in-flight Promise（按项目键去重，不阻塞其它项目）；
   - `POST /client/register {kind:'mcp', project, agent, pid}` 使用发现文件里的 root token（沿用现有 `client.register`）；拿到项目级令牌后只用于 `/rpc`，**root token 绝不用于 `/rpc`**；
   - 缓存设上限（建议 32 项 LRU；防止 agent 用随机项目键耗尽内存）；主机重启/`host/unauthorized` 时清空全部缓存、重读发现文件、重新注册当前项目并只重试一次（沿用现有 `exchange` 的 tokenExpired 逻辑，重试一次）；
   - 令牌失效与旧 `forget()` 语义兼容。
4. **请求映射**：`rpcRequest` 把 `project` → `params.projectKey`，删除 `project`/`projectKey`/`agent`/`scope`；其余参数照旧映射（`port→path` 等）。`callTool` 用该项目令牌调用 `/rpc`，请求体 `client:{kind:'mcp', pid}` 不变。
5. **结果**：`serial_status` 特殊包装保持 `{host:{running}, sessions}`；可追加 `projectKey`（从参数/令牌回显）便于确认；`serial_list` 已有 `projectKey` 字段。

#### 5.4.3 Host 侧校验与兼容

- `/client/register`（`host/host-server.js:459-480`）：
  - `kind:'mcp'`：`project`/`projectKey` 必须非空且通过 `mcpProjectKeyProblem`——通用规则之外，trim 后逐字等于保留名 `uncategorized` 也返回 `projectKey is not allowed`（大小写变体不拒；仅 MCP 受限，`kind:'cli'` 默认保留），否则 400 `session/validation-failed`；成功响应仍是 `{clientId, token, scope:{level:'project', projectKey}}`；
  - `kind:'cli'`：保留缺省 `uncategorized`（`resolveProjectKey` 默认），兼容既有 CLI/测试；`resolveProjectKey` 与 `UNCATEGORIZED_PROJECT_KEY` 不删除。
- `/rpc` / dispatcher（`host/actions.js` 的 `dispatch`）：
  - `client.kind === 'mcp'` 时，在 `authorize` 后、handler 前增加校验：
    - 令牌必须是项目级（`scope.level === 'project'`）；root/global 令牌 → `failure('session/scope-required', ...)`；
    - `hintOf(params).projectKey` 必须存在且等于 `scope.projectKey`；缺失/不一致 → `session/scope-required`；
  - `serial.open`/`ssh.open` 等项目令牌路径继续用 `ctx.scope`；root（shell）仍可按既有规则显式 `projectKey`；MCP 不再走 root。
  - 直接 `/mcp` HTTP 入口（`callMcpTool`）同样经 dispatcher；因此 `/mcp` 用 root token 或缺少 `projectKey` 的调用会被拒（测试需改为项目令牌/带 project 参数）。
- `serial_status`/`serial_list` 等结果只含令牌作用域内会话；跨项目 `sessionId` 操作返回 `session/not-found`。

### 5.5 安全边界（必须写进方案/评审）

- **K3 保证的是**：Host 不把 `params.projectKey`/`params.scope` 当作授权依据；每次调用必须持有一个由 `/client/register`（仅 root 可调）签发的项目级令牌，且提示必须与令牌绑定的项目逐字一致。客户端不能只改 payload 里的 `projectKey` 就访问别的项目（不一致 → `session/scope-required`）。
- **方案 A 不保证的**：proxy 进程持有 root token；它按 agent 传入的 `project` 去换对应项目级令牌。因此**能调用该 MCP 代理的 agent 可以选择任意合法项目键**并获得对应项目令牌；项目隔离是「每次请求作用域一致/不串项目」，不是「把 agent 限制在某个工作区」。如果 MCP 客户端/agent 不可信，必须配置 `--allow-project` 白名单（推荐）或采用方案 B（配置单一项目且工具参数必须匹配）。这是 owner 需要明确接受或收紧的安全边界。
- **其他边界**：白名单匹配逐字、不规范化；root token 只在 proxy 内存/发现文件；不写日志/错误消息；`fileRef` 不含路径；Host 错误不回显其它项目会话。

### 5.6 Codex 配置最终形态（owner 执行，本方案不改文件）

去掉 `--project uncategorized`。**最小配置**（接受 §5.5 信任边界，agent 可显式选择任意项目）：

```toml
[mcp_servers.dsh-pane]
command = 'C:\Program Files\nodejs\node.exe'
args = [
  'C:\Users\Administrator\Documents\projects\dsh-io-workbench\mcp\proxy.mjs',
  '--agent-name', 'codex',
]
startup_timeout_sec = 30
```

**推荐严格配置**（单项目/多项目白名单；owner 填真实项目键，必须与面板/DSH 使用的键逐字一致）：

```toml
[mcp_servers.dsh-pane]
command = 'C:\Program Files\nodejs\node.exe'
args = [
  'C:\Users\Administrator\Documents\projects\dsh-io-workbench\mcp\proxy.mjs',
  '--agent-name', 'codex',
  '--allow-project', '<真实项目键，例如 C:\Users\Administrator\Documents\projects\your-project>',
]
startup_timeout_sec = 30
```

> 若 owner 只需要一个项目且要求最强隔离：可用 `--allow-project` 只列该键（等价于方案 B 的单项目白名单）；工具调用仍必须显式传同一个 `project`，缺失/不一致均拒绝。旧 `--project uncategorized` 不要保留（即使保留也会被告警忽略，且工具缺 `project` 仍报错）。

### 5.7 对现有 token/scope 契约与测试的影响

- `ClientRegistry`：令牌等级/绑定/`authorize` 语义不变；不新增等级；`rotateRootToken` 语义不变。
- `/client/register`：`kind:'mcp'` 新增必填 project 校验，且 `project` 不得为保留名 `uncategorized`（trim 后逐字匹配，仅 MCP；`kind:'cli'` 保留默认 `uncategorized`）。
  - `test/host-contract.test.mjs:1518-1520` 的「缺 project 落 uncategorized」改为 `kind:'cli'` 用例；新增 `kind:'mcp'` 缺 project → 400 `session/validation-failed`；既有 `project` 别名/root-only 用例保留。
- `/rpc`：`client.kind:'mcp'` 新增「项目令牌 + 非空且匹配 projectKey 提示」校验；`hintOf`/`authorize` 既有测试保留并新增缺失/root 用例；非 MCP（shell/cli）行为不变。
- `mcp/proxy.mjs`：
  - 移除 `resolveProject` 的 flag/env/cwd 回退（函数/测试改为显式 project；旧测试若验证 `--project` 优先级需替换为白名单/显式参数测试）；
  - 注册次数从「进程一次」变「每项目一次」：单项目仍 1 次；多项目测试断言两次、各自令牌绑定；401 重注册测试按项目清缓存；
  - `withoutIdentity` 不再丢 `project`（先提取/映射），仍剥 `projectKey`/`agent`/`scope`；
  - `test/mcp-proxy.test.mjs:371` 注册一次断言保留于单项目用例；新增多项目/缺 project/白名单/root-token 不进 `/rpc` 用例。
- `mcp-face`：所有工具 schema/描述/示例加 `project`；`TOOL_PARAMETERS`/`REQUIRED` 更新；旧「无 project 参数」守卫替换为 §5.4.1 新守卫；`serial_open` 跨字段规则不变（`port` 与 intermittent）。
- `test/host-entry.test.mjs` 冷启动用例：proxy 调用 `serial_status` 需带 `project`；工具表 12 个。
- `test/host-scope.test.mjs`：新增 MCP 显式项目隔离用例（项目 A 令牌 + project B → `session/scope-required`/`session/not-found`；项目 A 会话列表不泄露 B）。
- 文档：`README` MCP 配置/示例、`CONTEXT` K3/uncategorized 说明、`docs/ARCHITECTURE.md` K3 段、`docs/DETAIL.md` 项目归属。

---

## 6. 实现拆分、文件归属、测试与变异清单

### 6.1 建议拆成 4 个开发单元（文件归属不重叠）

> 依赖顺序：D1 先冻结协议/工具面契约（可与 D2 并行开发接口）；D2/D3 按冻结接口实现；D4 最后同步文档。**同一文件只归一个单元**；跨单元只通过本文冻结的函数/字段接口交互。若某单元先合并，旧测试可能因数量/契约断言短暂红，需同单元内同步更新所归属的测试文件。

#### D1：协议 / MCP 工具面 / 项目归属（工具面与代理）

**文件（独占）**
- `host/flash-parameters.js`（新，L0）
- `host/flash-tool.js`（只改 import/重导出 `PARAMETERS` + `verify:false` 的 `--no-verify` 修复/commandPreview；不改工具语义）
- `host/protocol.js`（`ACTION_NAMES.SERIAL` 追加 `serial.wait`、`serial.raw.read`；`MCP_SERVER_VERSION='0.3.0'`；数量注释）
- `host/mcp-face.js`（`serial_flash`/`serial_wait`/`serial_raw_read` 工具、`withProject`、`project` 校验、`mcpResult` flash 成功信封、描述/示例/INSTRUCTIONS、`rpcRequest` 映射）
- `host/host-server.js`（`/client/register` `kind:'mcp'` 必填 project；`/mcp` 走统一 `toolArgumentProblem`/`rpcRequest`）
- `mcp/proxy.mjs`、`mcp/host-client.mjs`（显式 project、按项目令牌缓存、白名单、移除默认回退、告警旧 `--project`）
- 测试：`test/mcp-face.test.mjs`、`test/mcp-proxy.test.mjs`、`test/host-entry.test.mjs`、`test/architecture.test.mjs`（L0 列表）、`test/architecture-guards.mjs`（如需新 import 守卫）、`test/architecture-guard-mutations.test.mjs`（数量示例）、`test/flash-tool.test.mjs`（verify 参数修复）
- 不碰：`host/actions.js`、`host/serial-session.js`、`host/serial-service.js`、`host/log-archive.js`、`host/log-persister.js`、`app/services.mjs`、文档（D4）。

**接口输出**
- `FLASH_PARAMETERS` L0 导出；`TOOL_NAMES/TOOLS/TOOL_ACTIONS` 新表；`serial_flash`/`serial_wait`/`serial_raw_read` 的 schema 与错误规则；`mcpResult` flash 归一；`project` 必填规则与 `rpcRequest` 映射；proxy 白名单/令牌缓存行为；`/client/register` mcp 校验。

#### D2：动作层 / 会话事件 / `serial_wait`

**文件（独占）**
- `host/actions.js`（`P_SERIAL_WAIT`/`P_SERIAL_RAW_READ`、`ROWS_SERIAL` 两行、`HANDLER_NAMES`、`runSerialWait`、`runSerialRawRead` 薄接线、`runSerialRead` 的 `events`/整行 `maxBytes`/`raw` 摘要、dispatcher 的 mcp kind 校验）
- `host/serial-session.js`（`appendWorkflowEvent` 的 `eventKind`、presence 事件日志、`waitForPresence` 泛化 `waitForOnline`、`setRawPersister` + `#handleData` 采集钩子——后者只加接口/一行调用，writer 由 D3 提供）
- `host/serial-service.js`（`findSerialSession` stableId 多匹配检查、服务层 raw 读取/描述转发、保持 `withFlashSuspended` 行为）
- `host/session-tool.js`（如需把 `wait-online` 与 `waitForPresence` 共用，保持结果不变；不改变 `serial_session` 契约）
- `host/host-events.js`（仅在需要时补 presence 事件与日志关联；不新增事件名，事件面仍 15）
- `host/serial-event.js`（新，L0：行事件归一 + presence 状态映射 + 事件字段构造）
- 测试：`test/host-contract.test.mjs`（动作计数/参数/返回表、serial.flash 原样、/client/register 兼容、/rpc mcp 校验）、`test/serial-events.test.mjs`（新）、`test/serial-wait.test.mjs`（新）、`test/intermittent-*.test.mjs`/`test/serial-service.test.mjs`/`test/session-tool` 相关适配（若行为边界变化）
- 不碰：`host/mcp-face.js`、`host/protocol.js`、`host/host-server.js`、`mcp/*`、`host/log-archive.js`、`host/log-persister.js`、`app/services.mjs`、文档。

**接口输出**：`serial.wait` 行为与四种（current/event/timeout/closed）结局；`serial.read` 的 `events`/`raw` 摘要（raw 信息来自 D3 服务方法/默认不可用）；`setRawPersister({append(chunk), stats?})` 接口；`serial-event.js` 纯函数。

#### D3：原始字节落盘与读取

**文件（独占）**
- `host/raw-log.js`（新：`RawLogWriter`、索引/元数据、修复、读取、常量）
- `host/log-archive.js`（会话目录内 raw 文件生命周期：openSession 创建/挂接 raw、closeSession 排空、readRaw/rawInfo、prune 统计与保留、`#isOwnSessionDirectory`/安全路径兼容）
- `host/log-persister.js`（`attachLogPersister` 同时挂 raw persister：`session.setRawPersister({append,...})`，回压 token `raw-persist`，失败上报；行日志挂接逻辑不变）
- `app/services.mjs`（raw 开关/上限配置、archive 传入 raw 配置；flash/wait 服务装配如需调整）
- 测试：`test/log-persist.test.mjs`（既有断言兼容 + raw 计数/清理）、`test/raw-bytes.test.mjs`（新）
- 不碰：`host/serial-session.js`（D2 提供钩子）、`host/actions.js`（D2 接线）、`host/mcp-face.js`、`mcp/*`、文档。

**接口依赖 D2**：`session.setRawPersister(persister)`、`#handleData` 调用 `append(chunk)`；D3 的 `attachLogPersister` 用该接口挂 `RawLogWriter`。D2 的 `runSerialRawRead` 调 D3 暴露的 archive/service 读取方法（接口在 §4.4 冻结）。

#### D4：文档、冻结数字与守卫说明同步

**文件（独占）**
- `README.md`、`docs/ARCHITECTURE.md`、`docs/DETAIL.md`、`docs/INTERMITTENT-DEVICE.md`、`CONTEXT.md`（必要时新增 `docs/MCP-v3.md` 不作为契约源）
- 不改代码/测试文件；负责核对并记录全仓 `39/9/15/0.2.0` 等冻结数字、L0 清单、MCP 配置示例、raw 文件格式、安全边界与 owner 决策落档。

**文档更新清单**
- `README.md`：`:73-76` 烧录行为（补 verify/reset/格式/共享会话）；`:80-86` Agent 工具表；`:96` CLI；`:290`「9 个工具」→12；`:298` 39 动作→41（含 raw）/MCP 12 工具；`:404` 主机动作数；`:378` 日志格式/路径补 `raw.bin`/`raw.index.ndjson`/`raw.meta.json`；`:398` viewer 不受影响；新增 MCP 显式 `project` 与 Codex 配置最终形态、raw 导出说明。
- `docs/ARCHITECTURE.md`：`:21` L4 列表；`:36` `host/mcp-face.js` 12 个工具/只依赖 L0；L0 清单补 `flash-parameters.js`、`serial-event.js`；G2/G4 数量（动作 41/若未采纳 raw 则 40）；`:105-107` 守卫表变异示例数字（原「40 动作 / 16 事件」改为 41/42 等）；扩展点；K3/项目归属段。
- `docs/DETAIL.md`：`:13-35`/`:61-69`/`:92-148` 功能列表：MCP 工具从 9→12、serial_flash 经 MCP、serial_wait、raw 字节导出；删除/改写「Binary recording ... not enabled」等旧限制；项目显式参数与默认未分组说明。
- `docs/INTERMITTENT-DEVICE.md`：presence 事件日志/`serial_wait`/`serial_read.events`/raw 离线缺口与恢复。
- `CONTEXT.md`：动作面 39→41（或 40）、事件面仍 15、MCP 工具 9→12、`uncategorized` 仅非 MCP 兼容、raw 字节/事件游标术语。

### 6.2 测试与变异红证清单（按单元）

> 原则：既有守卫**替换/加强**而非删除；所有冻结数量/表驱动断言同步更新；每个关键行为至少一条「改坏就红」的变异验证。

#### D1（协议/MCP/项目归属/flash）

| # | 变异/回归点 | 期望红的测试 |
|---|---|---|
| M1-1 | 从 `TOOLS`/`TOOL_NAMES` 去掉 `serial_flash`，或 `TOOL_ACTIONS.serial_flash` 不映射 `ACTION_NAMES.SERIAL[4]` | `test/mcp-face.test.mjs` 工具表/映射断言（新守卫，替换旧 `serial.flash is not among them`） |
| M1-2 | `serial_flash.inputSchema` 手抄一份字段（改一份默认值/少一个字段），不引用 `FLASH_PARAMETERS` | `mcp-face` schema 深等值/同源断言（及架构守卫若禁止字面量） |
| M1-3 | `mcpResult` 恢复旧逻辑（`{ok:true,...result.value}`）导致 flash 成功字段丢失 | `mcp-face` `serial_flash` 结果形状用例（plan/probe/flash/erase 字段完整） |
| M1-4 | `serial_flash` 描述删掉「Download firmware」/「flash to COM19」/`raw .bin`/verify/reset/Example | `mcp-face` 描述关键词/示例守卫 |
| M1-5 | `verify:false` 不追加 `--no-verify`，仍报 `verification:'skipped'` | `test/flash-tool.test.mjs` 参数/结果用例 |
| M1-6 | `mcpResult` 失败不加 `isError` 或 `mcpErrorCode` 映射错误 | `mcp-face` flash 失败信封用例 |
| M1-7 | 工具 schema 去掉 `project` 必填，或 `toolArgumentProblem` 不校验空串/非法键 | `mcp-face` 全部工具 `project` 必填/校验用例；`host-entry` 缺 project 调用失败 |
| M1-8 | 工具暴露 `projectKey`/`agent`/`scope` 参数，或 `rpcRequest` 未把 `project` 映射为 `projectKey`/未剥身份字段 | `mcp-face` 身份字段守卫与 `rpcRequest` 用例 |
| M1-9 | proxy 在缺 `project` 时回退 `--project`/env/cwd，或仍用 `--project uncategorized` 作用域 | `mcp-proxy` 缺 project 必须报错、忽略旧 flag、两项目不同令牌用例 |
| M1-10 | proxy 用 root token 直接调 `/rpc`，或跨项目复用缓存令牌 | `mcp-proxy` 断言 `/rpc` 使用项目令牌、不同项目令牌不同、白名单拒绝 |
| M1-11 | `/client/register` `kind:'mcp'` 缺 project 仍默认 uncategorized，或显式 `uncategorized` 仍被接受；或 `kind:'cli'` 的兼容默认被误删 | `host-contract`：mcp 缺 project / `uncategorized` 均 400；cli 仍 uncategorized |
| M1-12 | `/rpc` `client.kind:'mcp'` 接受 root 令牌或缺失/不匹配 `projectKey` 提示 | `host-contract`/`host-scope` mcp 校验用例（`session/scope-required`） |
| M1-13 | 版本仍 `0.2.0` / `PROTOCOL_VERSION` 误改（若决定保持 2） | `mcp-face` init 版本用例；`host-contract` 协议版本用例 |
| M1-14 | `tools/list` 返回旧 9 工具顺序/缺新工具；旧 `serial.flash` 未知工具测试仍用 `serial_flash` 作未知名 | `mcp-face` HTTP `/mcp` 用例、`host-entry` 12 工具排序、`mcp-proxy` tools/list |

**旧断言替换清单**：
- `test/mcp-face.test.mjs:238-266`（`tools: serial.flash is not among them`）→ 新用例 `tools: serial_flash is exposed via L0 schema and raw envelope`：断言 12 工具、旧 9 顺序 + 新 3、`TOOL_ACTIONS` 映射、`serial_flash.inputSchema` 同源、描述关键词/示例、无 `projectKey/agent/scope` 参数、所有工具 `project` 必填；另保留「没有工具映射到不存在动作」等原有效断言。
- `test/mcp-face.test.mjs:22-62`（`TOOL_NAMES`/`TOOL_ACTIONS`/`TOOL_PARAMETERS`/`REQUIRED`）→ 12 工具、加 `project`、加 `serial_wait`/`serial_raw_read` 字段；`:504` HTTP `tools/list` 断言更新（不再断言无 `serial.flash`）；`:281-288` init 版本 `0.3.0`；`:459` 附近身份字段测试按 §5 更新。
- `test/host-entry.test.mjs:231-268`：工具表 9→12（含 `serial_flash`/`serial_wait`/`serial_raw_read`），冷启动 `serial_status` 调用带 `project`，proxy 启动参数不带 `--project uncategorized`。
- `test/mcp-proxy.test.mjs:371`：单项目注册次数仍 1；新增多项目/白名单/缺 project/重注册用例。
- `test/host-contract.test.mjs:1481-1520`：`/client/register` 缺 project 用 `kind:'cli'` 保留 uncategorized；新增 `kind:'mcp'` 400。
- `test/host-contract.test.mjs:486-499`：若保持 `PROTOCOL_VERSION=2`，仅更新注释/相关数量；若升 3，更新断言与「独立整数」守卫。
- `test/architecture.test.mjs:764`、`test/architecture-guard-mutations.test.mjs:303/325/333`：数量/示例更新。
- `test/host-contract.test.mjs:1548-1610`：`serial.flash` 原样转发/结果断言保留（防被 MCP 需求误改成 `value` 包装）。

#### D2（serial_read events / serial_wait / actions）

| # | 变异/回归点 | 期望红的测试 |
|---|---|---|
| M2-1 | `serial_read` 不返回 `events`，或 `events.length !== lineCount`，或包含未返回行 | `test/serial-events.test.mjs` |
| M2-2 | 事件 `cursor` 偏一位/用窗口下标；`timestamp` 无 `Z`/时区；`clock` 不是 `host`；`port` 硬编码/空；`kind` 把 `flash` 归为 `rx` 或把 `online` 归为 `event` | `test/serial-events.test.mjs` 字段/归一表用例 |
| M2-3 | `maxBytes` 仍按字节切半行/半 UTF-8；`events` 与 `text` 不一致；`maxLines` 未先截取 | `test/serial-events.test.mjs` 预算/一致性用例 |
| M2-4 | `serial_read` 旧字段被改名/删除，或 `serial.snapshot`/`ssh.read` 被加字段 | 既有 `host-contract`/`serial-read` 用例 + 零影响断言 |
| M2-5 | `serial.wait` 未登记（动作 40 缺失/索引错位）或参数表漏字段 | `host-contract` 表驱动/数量/family 计数；`architecture` G4/登记表断言 |
| M2-6 | `afterCursor` 被忽略（省略/给定都返回历史事件或都只等未来）；事件游标回绕/重置 | `test/serial-wait.test.mjs` 游标/省略/过期用例 |
| M2-7 | 超时被报成 `session/closed`，或关闭被报成 timeout，或 timeout 变成 `isError` | `test/serial-wait.test.mjs` 四结局用例（/rpc + MCP） |
| M2-8 | 等待期间会话关闭不 settle waiter（悬挂）；或 `waitForOnline` 被复制成第二套轮询/定时器 | `test/serial-wait.test.mjs` 关闭/abort/并发/无泄漏；代码评审/单测断言 `waitForOnline` 与新原语共用 settle |
| M2-9 | `stableId` 跨项目可见/多匹配未报 `device/ambiguous` | `test/serial-wait.test.mjs` 项目隔离/歧义用例 |
| M2-10 | `timeoutMs` 0/越界被接受，或超时不清理 timer/waiter | 参数校验/并发清理用例 |
| M2-11 | 生产者未写 `eventKind` 导致线上 `online/ambiguous` 归一为 `event`；或为事件追加文本行 | `test/serial-events.test.mjs` + 既有 snapshot/行数零影响断言 |
| M2-12 | dispatcher mcp 校验缺失/错码（与 D1 协同） | `host-contract`/`host-scope` |
| M2-13 | 当前态被报成 `event`（用调用时刻伪造事件时间戳/游标），或 `status:'current'` 同时带 `event`；`observedAt` 缺失/非 ISO-Z；`afterCursor` 给定时也对当前匹配返回 `current` | `test/serial-wait.test.mjs` 当前态与 afterCursor 用例；`test/mcp-face.test.mjs` current 载荷用例 |

#### D3（raw bytes）

| # | 变异/回归点 | 期望红的测试 |
|---|---|---|
| M3-1 | 只采集成行文本、无换行/二进制 chunk 不进 raw；或 raw 混入 TX/flash | `test/raw-bytes.test.mjs` 原始字节逐字节对比/来源用例 |
| M3-2 | raw 写进 `lines.ndjson`/追加工作流行/改变 UI 数据 | 既有 `test/log-persist.test.mjs` 格式断言 + 零影响断言 |
| M3-3 | 队列溢出/上限静默丢字节不计数，或 `lostBytes`/`lostChunks`/`gaps` 不一致 | 溢出/上限用例 |
| M3-4 | 回压不 `holdReading` 导致丢字节；或 hold 后不释放造成卡死 | 回压/排空用例 |
| M3-5 | 崩溃后不修复半条索引/尾部，读取错位 | 损坏索引/截断 raw 恢复用例 |
| M3-6 | raw 文件放在会话目录外导致 prune 不删/容量不计；或活跃会话被清理 | prune/容量/保留用例 |
| M3-7 | `serial_raw_read` 接受路径穿越/符号链接/其它项目会话；默认/base64 响应或错误消息暴露绝对路径；非显式 `mode:"file"` 也出现 `paths` | 安全/隔离用例（`logs/raw-not-found`/`session/not-found`）；`mode` 缺省/非法用例 |
| M3-8 | `byteOffset`/`maxBytes`/`eof`/`nextOffset` 算错；一次读整文件 | 分页/边界/大文件用例 |
| M3-9 | raw 关闭/打开失败导致会话失败或文本日志失败 | 失败隔离用例（`available:false`/`logs/raw-unavailable`） |
| M3-10 | `serial_read.raw` 摘要字段缺失/与 `serial_raw_read` 不一致 | 摘要/读取一致性用例 |

### 6.3 红线评审关注点

1. **K3 不能破**：Host 不得把客户端自报 `projectKey` 当授权；必须项目级令牌 + 提示一致；proxy 不得把 root token 用于 `/rpc`；白名单/安全边界写清；跨项目 `sessionId`/`stableId` 一律不可见。
2. **L0/L4 分层**：`host/flash-parameters.js`、`host/serial-event.js` 纯数据/纯函数、只 import L0；`mcp-face` 只 import L0；`mcp/proxy` 只 import 允许的三张表 + 应用启动模块（G2）；不把 `flash-tool`/`fs`/`child_process` 拖进代理。
3. **单一来源**：flash schema 只有 L0 一份；`PARAMETERS`/`P_SERIAL_FLASH` 启动断言仍生效；MCP 工具表只在 `mcp-face` 一份；不写第二份动作/工具名。
4. **信封兼容**：`/rpc serial.flash` 原样结果不能被 `value` 包装；MCP 成功字段不能丢；失败 `isError`/错误码映射正确；`serial_read` 旧字段不改名。
5. **等待器**：不重复实现等待循环/定时器；所有路径清理 waiter/timer；关闭/超时/abort/歧义语义一致；`waitForOnline` 既有调用方不受影响。
6. **raw 安全与一致性**：只 RX；默认/base64 响应与所有错误不泄露绝对路径（仅显式 `mode:"file"` 返回该会话三个固定文件路径）；符号链接/junction/路径穿越防护沿用归档守卫；崩溃修复不产生错位读；丢失计数诚实；不阻塞文本日志/UI；容量/保留/关闭语义完整。
7. **冻结数量与旧守卫**：39→40/41、9→12、旧 `serial.flash is not among them` 必须替换为加强守卫；`host-contract` 表驱动、architecture G4、mutation 示例全部同步；文档数字与代码一致。
8. **不越权**：本任务不修改 owner Codex 配置；最终配置片段仅给 owner 执行。

---

## 7. 风险、开放问题与 owner 决策清单

### 7.1 必须由 owner 拍板的决策

| 编号 | 决策项 | 推荐 | 备选/影响 |
|---|---|---|---|
| D1 | raw 字节捕获默认开关与每会话上限 | 默认开启（`DSH_SERIAL_RAW_ENABLED=1`），每会话 256 MiB、项目总 2 GiB 共享 | 默认关闭则 agent 需显式开启（或加 `serial_open.captureRaw` 参数）；上限可调 |
| D2 | raw 读取接口：新工具 `serial_raw_read` + 动作 `serial.raw.read`（动作 41）还是并入 `serial_read`（动作 40） | 新工具（语义清晰、不把文本/二进制混在一次调用） | 并入 `serial_read` 可少一个工具/动作，但 `serial_read` 复杂化 |
| D3 | `serial_wait` 的 `afterCursor` 游标空间 | 独立 presence 事件游标（`event.cursor`），省略=当前/未来，给定=严格大于；与 `serial_read` 行游标分离并在描述写明 | 若要求复用 `serial_read` 行游标，需引入工作流行/同游标多事件，改动日志/UI |
| D4 | proxy 是否强制 `--allow-project` 白名单 | 推荐配置白名单（单/多项目键）以落实「不能随便自称项目」；未配置时接受「MCP 客户端可信选项目」边界 | 不配置白名单则任何合法项目键都可被 agent 选择（仅 Host 令牌一致性校验） |
| D5 | `serial_wait` 的 `event` 默认值/是否允许 `any`、超时默认/上限 | 默认 `online`，枚举四个 presence，超时默认 30000/最大 60000；`timeoutMs=0` 拒绝 | 可要求 `event` 必填或支持 `any`；可调上限 |
| D6 | `PROTOCOL_VERSION` 是否从 2 升 3 | 保持 2（`/rpc` 旧动作/事件兼容，新增为追加；MCP 版本单独升 0.3.0） | 升 3 需改 `test/host-contract.test.mjs:486-499`（独立整数守卫）、host-lock/client-registry/文档等；信号更强但改动更大 |
| D7 | `serial_flash` 的 `verify:false` 处理 | 按契约追加 `--no-verify`，不支持则 `flash/invalid-plan` | 若要求零行为改动，则从 schema/描述移除 `verify:false` 承诺并如实说明始终校验 |
| D8 | 项目键的规范形式与来源 | 逐字使用面板/DSH 的 project key（不规范化）；在 `serial_status`/`serial_list` 回显 `projectKey` 便于 agent 确认 | 若需路径规范化/大小写折叠，会改变 K3 逐字比较契约，需单独设计 |
| D9 | 是否只对 `serial_open`/`ssh_open` 要求 `project`，还是全部工具 | 全部工具必填（无状态代理、每次选择项目令牌、列表/读也需项目） | 只对 open 要求会迫使 proxy 维护 sessionId→project 状态或引入无令牌查询，不推荐 |
| D10 | raw 读取的偏移语义 | `byteOffset` 为 `raw.bin` 文件偏移 + `gaps` 逻辑区间；或增加 `offsetMode:'stream'` | 上层重组若只认逻辑流偏移，需补 `offsetMode` |

### 7.2 风险与缓解

- **旧 MCP 客户端/测试破坏**：新增必填 `project`、工具数 9→12、版本 0.3.0 是破坏性变更；通过 `MCP_SERVER_VERSION` 升版、工具描述/示例/INSTRUCTIONS 明确、旧守卫替换为加强版，并在发布说明/README 写明迁移（每个调用加 `project`）。
- **proxy 持 root token 的安全边界**：必须如实告知 owner；默认推荐白名单；Host 侧项目令牌 + 提示校验兜底；不把 root token 用于 `/rpc`；缓存有界。
- **`serial_read.events` 与 `serial_wait` 游标混淆**：两套游标（行游标 vs 事件游标）在工具描述、字段名/文档中明确区分；`serial_wait.event.cursor` 不叫 `nextCursor`；`serial_read.events[].cursor` 与 `nextCursor` 一致。
- **presence 事件与日志行不一致**：`serial_wait` 以状态迁移日志为准，`serial_read.events` 以日志行为准；文档说明 strict 离线等无工作流行的场景只在 `serial_wait` 可见；`eventKind` 为显式标记，不解析文本。
- **raw 磁盘占用/性能**：默认开启需容量上限与 prune 联动；raw 队列回压 token 独立；失败隔离不影响文本日志；监控 `raw.meta.json`/诊断。
- **`verify` 修复与 esptool 版本差异**：实现单元需用真实/桩 esptool 验证 `--no-verify` 支持；不支持时按契约失败而不是假报 `skipped`。
- **冻结数量连锁**：39→40/41、9→12、L0 清单、文档行号、mutation 示例需 D1/D2/D3/D4 同步；建议 D1 合并前先跑全量 `npm test` 并用 §6.2 变异逐条验证。
- **不修改 owner 配置**：最终 Codex 配置片段交 owner 手动应用；旧 `--project uncategorized` 在更新前会被 proxy 告警忽略，工具缺 `project` 会明确报错（不会静默落未分组）。

### 7.3 开放问题（实现前确认）

1. 真实项目键的规范字符串（Windows 路径大小写/斜杠/是否是 DSH workspace key）由 owner 给出并统一到面板/Codex 示例。
2. 是否需要 raw 导出支持 SSH 会话？本方案明确只做串口 RX；SSH 终端归档已有独立机制。
3. `serial_raw_read` 是否需要 `directoryName` 以读取 `~n` 历史目录中的旧会话？建议首版按最新目录解析；如需读历史，追加服务端返回的 `directoryName` 参数（不接受客户端任意目录）。
4. 是否需要在 `serial_read` 结果中回显 `projectKey`/`project`（`serial_list` 已有 `projectKey`；`serial_status` 建议补 `projectKey`），便于 agent 确认显式项目是否传对。

---

## 修订记录

| 日期 | 修订内容 | 理由 |
|---|---|---|
| 2026-12-16 | §2 `serial_read` 新增可选 `include`（`text`/`events`/`both`，默认 `both`，出口裁剪）；§4.4 `serial_raw_read` 新增可选 `mode`（`base64` 默认 / `file` 显式），原「不返回宿主机绝对路径」修订为「默认 base64 与所有错误绝不返回宿主路径，仅显式 `mode:"file"` 返回会话 raw 文件的宿主本地绝对路径」；§4.6 补 `mode:"file"` 示例；§2.5/§6.2/§6.3 同步守卫口径 | MCP v3 第二批成本优化（item 78），owner 2026-12-16 批准：本地 agent 可直接读取会话的 `raw.bin`/`raw.index.ndjson`/`raw.meta.json`，让 MCP 报文零字节；`include` 允许调用方只取 `text` 或 `events` 以降低上下文成本。`include` 默认 `both`、`mode` 默认 `base64` 均与旧行为逐字节相同，契约其余形状与错误码不变。 |
