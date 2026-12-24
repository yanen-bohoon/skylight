# 返工第 2 轮基线（修复前 HEAD 7757078）与修复后复跑摘要

- 基线日期：2026-12-24
- 基线 HEAD：`7757078`（分支 `device-lifecycle-stage3`，merge-base main `57fba4d`）
- 专家复审目录：`C:\Users\Administrator\AppData\Local\Temp\dsh-stage3-review-7757078\`
  （只读使用，未修改；复跑副本位于 `/tmp/s3-r2-repro`，验证后已删除）

## 修复前基线（7757078，隔离副本实跑，与专家 evidence 一致）

| 场景 | 结果 |
| --- | --- |
| `rev-b1-b3-cycles.mjs` B1-1 | FAIL：`initialWakeups:1, wakeups:2, complete:1, offlinePhysicalSleep:[true]` |
| `rev-b1-b3-cycles.mjs` B1-2 | FAIL：`wakeups:1, complete:1`，普通换口产生 complete 周期 |
| `rev-b1-b3-cycles.mjs` B1-3a | PASS：`wPlain:1, wReset:1, onlinesAfterPlain:1` |
| `rev-b1-b3-cycles.mjs` B3-1 / B3-2 | PASS |
| `rev-b1-b3-cycles.mjs` NB2-gap | FAIL：`cycle1AtOffline.complete:true`，`afterReconnectCycle1:true` |
| `probe-deepsleep-cause.mjs` | 同端口 `wakeups:2`（首次连接也计）；跨端口 `wakeups:1`（COM9 迁移吞唤醒） |
| `probe-unplug.mjs` | 首次连接 `wakeups:1`；2s 拔插 `wakeups:2, complete:1, offline.physicalSleep:true` |
| `probe-nb7-limits.mjs` | `flashesLen:200, flashesTruncated:false`；`evidenceRefsLen:512, evidenceRefsTruncated:true` |
| `rev-nb-extra.mjs` NB2b | `NB2b gaps: []`（persist-failed 未计入 dropped-lines gap 查询） |
| `rev-nonblock.mjs` | NB1 PASS；NB2a PASS；NB2b FAIL（`gaps:[]`）；NB3 脚本 token 长度错误（脚本自身）；NB4/NB5 FAIL |
| `rev-b2-offsets.mjs` 5 项 / `rev-b4-open.mjs` 4 项 | 全部 PASS |

## 修复后复跑摘要（本次提交）

| 场景 | 结果（日志见同目录） |
| --- | --- |
| `rev-b1-b3-cycles.mjs` | 6/6 PASS：B1-1 `initialWakeups:0, wakeups:0, complete:0, offlinePhysicalSleep:[false]`；B1-2 `wakeups:0, complete:0`；B1-3a `wPlain:0, wReset:0`；B3-1/B3-2 PASS；NB2-gap `cycle1AtOffline.complete:false`, `afterReconnectCycle1:false`，gap `startSeq:2` |
| `probe-deepsleep-cause.mjs` | 同端口与跨端口均 `wakeups:1, complete:1`；跨端口事件 `... offline, migrated(false), boot, wake-boot, wake-boot` |
| `probe-unplug.mjs` | 首次连接 `wakeups:0`；2s 拔插 `wakeups:0, complete:0, offline.physicalSleep:false`，周期 1 `reason:no-deep-sleep-evidence` |
| `probe-flash-timeline.mjs` | reset 后 `wakeups:0, complete:0`，周期 `reset-boundary` 不完整 |
| `probe-nb7-limits.mjs` | `flashesLen:200, flashesTruncated:true, evidenceRefsLen:512, evidenceRefsTruncated:true` |
| `rev-nb-extra.mjs` | NB3 PASS；NB2b `gaps:[{count:10,total:10,archivedLines:0,lostLines:10,...}]`；NB5 PASS |
| `rev-b2-offsets.mjs` | 5/5 PASS（B2 不回退） |
| `rev-b4-open.mjs` | 4/4 PASS（B4 不回退） |
| `rev-nonblock.mjs` | NB1 PASS；NB2a PASS；NB2b PASS；NB3 PASS；NB4/NB5 与 7757078 基线相同（见报告说明，非本轮回归）；NB3-flashesTruncated PASS |
| `rev-reset-not-applied.mjs` / `rev-extra-persistence.mjs` | 通过（复位未生效保留 epoch1 boot；跨 close / 失败 open 证据正确） |
