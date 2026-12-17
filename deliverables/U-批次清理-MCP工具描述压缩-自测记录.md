# U-批次清理 · MCP 工具描述压缩 · 自测记录（item 88）

- 日期：2026-12-17
- 分支：`batch-cleanup-mcp-desc`（自 `main` = `5f321e2` 切出；提交前 `git merge-base main HEAD` = `5f321e2`）
- 范围：只改 `host/mcp-face.js`、`test/mcp-face.test.mjs`、新增 `docs/MCP-TOOLS.md` 与本记录；未动 README、工具名、参数名/必填/枚举/默认值、`TOOLS` 结构、`SERVER_INFO`。
- 结论：**通过**。12 个工具描述全部压到 ≤900 字符（最长 887），`JSON.stringify(TOOLS)` 从 20419 字节降到 11791 字节（−42.3%，约 5000 → 约 2890 token 的同口径估算）。新增预算守卫（每工具 ≤1200 字符、JSON ≤12KB），变异实验红/绿符合预期。全量：**1714 总 / 1697 过 / 7 红 / 10 跳过**，相对基线 1713/1696/7/10 为 **+1 总 +1 过**，7 红名单不变。

## 一、分支与基点

```text
$ git merge-base main HEAD
5f321e2e3bf5686b22ca42710ce0f9faa15dc831   # 本卡基点 5f321e2
$ git rev-parse --abbrev-ref HEAD
batch-cleanup-mcp-desc
```

WSL worktree 的 Git 元数据按卡片要求显式指定：

```text
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/seadragon
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/seadragon
```

## 二、改动文件（`git diff --numstat`，不含本记录与已暂存的新文档行数）

| 文件 | +/− | 说明 |
|---|---:|---|
| `host/mcp-face.js` | +95 / −120 | 12 个工具描述改为「一句话职责 + 关键限制 + 一行示例」；schema 属性描述同步压短；`serial_flash` 短描述改由 `mcp-face.js` 提供（字段表仍 import `FLASH_PARAMETERS`，未改 `flash-parameters.js`） |
| `test/mcp-face.test.mjs` | +17 / −0 | 新增「描述预算守卫」一条；既有 12 工具名集合、required/属性顺序、枚举、错误码映射、描述语义断言全部保留并通过 |
| `docs/MCP-TOOLS.md` | 新增 667 行 | 12 个工具的完整参数、返回形状、错误码与典型流程（中文） |
| `deliverables/U-批次清理-MCP工具描述压缩-自测记录.md` | 新增 | 本记录 |

`git status` 只出现上述文件；`README.md` 未改，`wrasse`/`packaging` 未碰。

## 三、压缩前后逐工具字符数

统计口径：`tool.description.length`（运行时字符数，不是源码转义后长度）。

| 工具 | 压缩前 | 压缩后 | 变化 |
|---|---:|---:|---:|
| `serial_status` | 792 | 349 | −443 |
| `serial_list` | 514 | 207 | −307 |
| `serial_open` | 789 | 461 | −328 |
| `serial_write` | 325 | 183 | −142 |
| `serial_read` | 1140 | 595 | −545 |
| `serial_close` | 177 | 157 | −20 |
| `ssh_open` | 396 | 276 | −120 |
| `ssh_exec` | 354 | 253 | −101 |
| `ssh_close` | 137 | 135 | −2 |
| `serial_flash` | 1557 | 883 | −674 |
| `serial_wait` | 1793 | 881 | −912 |
| `serial_raw_read` | 1238 | 887 | −351 |
| **合计** | **9212** | **5267** | **−3945（−42.8%）** |

总额与 token 估算（与卡片同口径：20.3KB ≈ 5000 token）：

| 指标 | 压缩前 | 压缩后 | 变化 |
|---|---:|---:|---:|
| `JSON.stringify(TOOLS)` | 20419 B | **11791 B** | −8628 B（−42.3%） |
| 估算 token | ≈5000 | ≈2890 | ≈−42.3% |
| 最长单条描述 | 1793 | **887** | ≤900 |
| 描述预算守卫阈值 | — | 1200 字符 / 12KB | 实测余量：313 字符 / 497 B |

说明：卡片的总量目标是 ≤10KB；实测 11.52KB，未达 10KB。剩余体积主要来自**冻结且不许改动的 schema**：
`FLASH_PARAMETERS` 的字段描述 972 字符（随工具序列化一次）、12 份 `project` 属性描述 348 字符、
schema 空结构 4537 字符，以及为保住卡片要求的事实（游标、`include`/`eof`、错误码、烧录直传等）
必须保留的语义文本。继续压到 10KB 只能删事实或越界改 `flash-parameters.js`，故按「以最终实测为准」
停在 11.52KB，守卫阈值 12KB 留 497B 余量。

## 四、契约与事实保持清单

- **未动**：12 个工具名与顺序、`inputSchema` 参数名、`required` 顺序、枚举值、默认值、`TOOLS` 结构、`TOOL_ACTIONS`、`SERVER_INFO`、`INSTRUCTIONS`、错误码映射表。
- `serial_flash` 的 schema 仍是 `withProject(FLASH_PARAMETERS)`（测试 `deepEqual` 仍通过），参数原样直传动作层；描述里写明「parameters pass straight through」。
- 描述保留的事实：
  - `project` 必填且按字面匹配（`projectSchema`：`Required literal project key.`；`INSTRUCTIONS` 与文档保留完整表述）；
  - 游标不透明、`nextCursor` 回传（`serial_read`）；
  - `serial_raw_read.byteOffset` 是 `raw.bin` 文件偏移、`nextOffset`/`eof` 翻页；
  - `serial_wait` 只等 presence 事件、不建会话、不打开端口，`afterCursor` 用 `event.cursor` 而非 `serial_read.nextCursor`；
  - `serial_flash` 参数直传、raw `.bin`、显式 offset、`verify`/`--no-verify`、挂起/恢复、默认复位；
  - 错误码：`host-not-running`、`host-launch-failed`、`device/ambiguous`、`session/not-found`、`session/cursor-expired`、`session/validation-failed`、`session/closed` 等均仍在工具描述或文档中；宿主自动拉起一次失败为 `host-launch-failed`；
  - `serial_read.include` 三值语义与 `maxBytes` 整行预算/UTF-8 截断。

## 五、`docs/MCP-TOOLS.md` 目录

```text
# MCP 工具面：12 个工具的参数、返回与错误码
1. 通用约定（显式 project / 游标 / 返回与错误信封 / Host 未运行 / 错误码映射）
2. 工具总览
3. 工具详解
   serial_status / serial_list / serial_open / serial_write / serial_read / serial_close
   ssh_open / ssh_exec / ssh_close
   serial_flash / serial_wait / serial_raw_read
4. 典型流程（串口 open→write→read→close / 间歇设备 / SSH / 烧录 / 原始字节分页）
5. 错误码总表
```

每个工具节包含：完整参数表（类型、必填、默认/枚举）、返回 JSON 形状、错误码、最小示例；
长流程示例与完整错误码长表从工具描述移到这里，未改 README。

## 六、预算守卫与变异实验

新增用例（`test/mcp-face.test.mjs`）：

```js
test('tools: description budget stays compressed (≤1200 chars each, TOOLS JSON ≤12KB)', () => {
  // 每工具描述 ≤1200 字符；JSON.stringify(TOOLS) ≤ 12 * 1024 字节
});
```

工具名集合与参数必填契约复用既有两条用例（`tools: exactly 12 names in v3 order`、
`tools: required arrays and enums are identical to the frozen contract for all 12`），未重复添加。

变异实验（临时改 `host/mcp-face.js` 的 `serial_status` 描述，跑守卫，再从备份还原）：

```text
# 变异 1（长文回填，总量先越线）
serial_status 描述 349 → 962 字符；JSON 11791 → 12404 字节
$ node --test --test-isolation=none --test-name-pattern "description budget" test/mcp-face.test.mjs
✖ tools: description budget stays compressed (≤1200 chars each, TOOLS JSON ≤12KB)
  AssertionError: tools/list 的 JSON 为 12404 字节，超过 12KB 预算

# 变异 2（继续加长，单条也越线）
serial_status 描述 962 → 1268 字符；JSON 12710 字节
✖ tools: description budget stays compressed (≤1200 chars each, TOOLS JSON ≤12KB)
  AssertionError: 每个工具描述必须 ≤1200 字符
  + [ 'serial_status:1268' ]

# 还原
$ cp /tmp/mcp-face.before-mutation.js host/mcp-face.js
$ sha256sum host/mcp-face.js
ea176f7ebb78a5657759cd0881a6463922f46b295526a1762f64f4027fc5b6cd   # 与备份一致
$ node --test --test-isolation=none --test-name-pattern "description budget" test/mcp-face.test.mjs
✔ tools: description budget stays compressed (≤1200 chars each, TOOLS JSON ≤12KB)
ℹ tests 1 / pass 1 / fail 0
```

还原后另修了一处架构守卫问题（描述示例里的 `115200` 字面量改为 `${DEFAULT_BAUD_RATE}` 插值），
守卫与 mcp-face 套件复跑均为绿（见第八节）。

## 七、全量基线对比

```text
$ npm test   # node --test --test-isolation=none "test/*.test.mjs"
ℹ tests 1714
ℹ pass 1697
ℹ fail 7
ℹ cancelled 0
ℹ skipped 10
ℹ todo 0
```

| 指标 | 基线 main `5f321e2` | 本卡 | delta |
|---|---:|---:|---:|
| 总 | 1713 | 1714 | +1（预算守卫） |
| 过 | 1696 | 1697 | +1 |
| 红 | 7 | 7 | 0 |
| 跳过 | 10 | 10 | 0 |

7 红名单与基线一致（均为环境/真实文件相关，未新增）：

1. `ensure-electron`：`版本一致 + 二进制在 → 不调用安装，结果 ok`
2. `ensure-electron`：`dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过`
3. `ensure-electron`：`已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪`
4. `ensure-electron`：`重装后版本仍不对 → 结果失败，原因含实际版本与固定版本`
5. `composition: every registered action reaches a real dependency (no *-unavailable)`
6. `composition: profiles, guard and log settings are real files, not placeholders`
7. `serial_session open forwards presence options and permits an intermittent open without portPath`

## 八、定向自测

```text
$ node --test --test-isolation=none test/mcp-face.test.mjs
ℹ tests 30 / pass 30 / fail 0
# （29 条既有 + 1 条预算守卫）

$ node --test --test-isolation=none test/architecture.test.mjs test/mcp-face.test.mjs
ℹ tests 61 / pass 61 / fail 0
# 含 "architecture: serial open request rules live only in serial-open-options.js"
# 与 "G2 mcp isolation"、"LAYERS" 等守卫
```

描述语义断言（既有测试锁定的正则）全部通过：`Example`、`warnings`、`name`、`stdout`/`stderr`、
`Download firmware`/`raw .bin`/`flash to COM19 at 0x10000`/`verify`/`reset`/`suspend`/`resume`/`--no-verify`、
`events`/`maxLines`/`include`、`mode:"file"`/`local agent`、`presence`/`never creates`/`event.cursor`/
`serial_read.nextCursor`/`serial_open`/`presencePolicy`/`status:"current"`/`observedAt`/`never the call time`，
且 `serial_wait` 描述不含 `serial_session`。

## 九、遗留与说明

1. **总量 11.52KB，未达 10KB 目标**（原因见第三节）；12KB 守卫已生效，后续反弹会被测试拦住。
2. `serial_flash` 的 MCP 短描述放在 `host/mcp-face.js`，`host/flash-parameters.js` 的
   `FLASH_TOOL_DESCRIPTION` 保持原样供 `host/flash-tool.js`（DSH Agent 工具）使用；两者共享同一份
   `FLASH_PARAMETERS` schema，未复制字段表。若要统一两处文案，需要另开卡改 `flash-parameters.js`。
3. 按 owner 决定，本轮**不合并** `serial_status`/`serial_list` 与 `serial_read`/`serial_raw_read`；工具数量仍为 12。
4. 未 push、未开 PR、未改版本号、未打安装包、未启动/停止 DSH/Orca、未接触真实串口/SSH。
