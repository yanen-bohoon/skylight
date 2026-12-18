# 设备卡首绘验证汇总（自动生成）

生成时间：2026-12-18T04:33:30.079Z

结论：**stop-no-intermediate-state** — 首绘到稳定之间没有可观察的卡片中间态绘制：loading DOM 存在，但在窗口可见/首次内容绘制之前已被 ready 态替换；没有候选可改，按 owner 规则停止。

## 逐轮结论

| 运行 | 模式 | loading DOM | ready DOM | 首次卡片绘制 | loading 期间绘制数 | loading rAF 帧 | 首绘后布局数 | 窗口可见 show | 结论 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| B-first-paint-capture-r1 | capture | 591.7 | 649.9 | 868.8 | 0 | 0 | 0 | 863.6 | 无中间态绘制 |
| B-first-paint-r1 | primary | 714.1 | 767.4 | 930.8 | 0 | 0 | 0 | 921.2 | 无中间态绘制 |
| B-first-paint-r2 | primary | 559.8 | 613.8 | 826.1 | 0 | 0 | 0 | 811.8 | 无中间态绘制 |
| B-first-paint-r3 | primary | 570.4 | 623.1 | 836.9 | 0 | 0 | 0 | 832.6 | 无中间态绘制 |
| B-first-paint-r4 | primary | 371.3 | 445 | 508.6 | 0 | 0 | 0 | 500.3 | 无中间态绘制 |
| B-first-paint-r5 | primary | 412 | 475.9 | 542.2 | 0 | 0 | 0 | 537.9 | 无中间态绘制 |

## 逐轮细节

### B-first-paint-capture-r1

- 快照：B `f1630e02`；Electron 44.12.2；inner 1280×820；DPR 1；display scaleFactor 1。
- 状态序列：none@425.2ms  → loading@591.7ms 302×40×978×61 → ready-empty@649.9ms 302×40×978×95。
- trace：6 次 Layout / 7 次 Paint；窗口 ready-to-show 845.6ms，可见 show 863.6ms。
- 绘制区间：loading [591.7, 649.9) 内 paint=0；首次卡片绘制 868.8ms（#document）；首绘后 Layout=0。
- 取证截图：3 张状态截图，SHA 唯一数 2；ready-to-show 截图 SHA ddc3539dca41；状态截图与 ready-to-show 相同=false。

### B-first-paint-r1

- 快照：B `f1630e02`；Electron 44.12.2；inner 1280×820；DPR 1；display scaleFactor 1。
- 状态序列：none@426.8ms  → loading@714.1ms 302×40×978×61 → ready-empty@767.4ms 302×40×978×95。
- trace：6 次 Layout / 9 次 Paint；窗口 ready-to-show 906.2ms，可见 show 921.2ms。
- 绘制区间：loading [714.1, 767.4) 内 paint=0；首次卡片绘制 930.8ms（#document）；首绘后 Layout=0。

### B-first-paint-r2

- 快照：B `f1630e02`；Electron 44.12.2；inner 1280×820；DPR 1；display scaleFactor 1。
- 状态序列：none@388.5ms  → loading@559.8ms 302×40×978×61 → ready-empty@613.8ms 302×40×978×95。
- trace：6 次 Layout / 9 次 Paint；窗口 ready-to-show 795.8ms，可见 show 811.8ms。
- 绘制区间：loading [559.8, 613.8) 内 paint=0；首次卡片绘制 826.1ms（#document）；首绘后 Layout=0。

### B-first-paint-r3

- 快照：B `f1630e02`；Electron 44.12.2；inner 1280×820；DPR 1；display scaleFactor 1。
- 状态序列：none@399.7ms  → loading@570.4ms 302×40×978×61 → ready-empty@623.1ms 302×40×978×95。
- trace：6 次 Layout / 7 次 Paint；窗口 ready-to-show 811.6ms，可见 show 832.6ms。
- 绘制区间：loading [570.4, 623.1) 内 paint=0；首次卡片绘制 836.9ms（#document）；首绘后 Layout=0。

### B-first-paint-r4

- 快照：B `f1630e02`；Electron 44.12.2；inner 1280×820；DPR 1；display scaleFactor 1。
- 状态序列：none@195.6ms  → loading@371.3ms 302×40×978×61 → ready-empty@445ms 302×40×978×95。
- trace：6 次 Layout / 7 次 Paint；窗口 ready-to-show 484.3ms，可见 show 500.3ms。
- 绘制区间：loading [371.3, 445) 内 paint=0；首次卡片绘制 508.6ms（#document）；首绘后 Layout=0。

### B-first-paint-r5

- 快照：B `f1630e02`；Electron 44.12.2；inner 1280×820；DPR 1；display scaleFactor 1。
- 状态序列：none@228.2ms  → loading@412ms 302×40×978×61 → ready-empty@475.9ms 302×40×978×95。
- trace：6 次 Layout / 7 次 Paint；窗口 ready-to-show 516.9ms，可见 show 537.9ms。
- 绘制区间：loading [412, 475.9) 内 paint=0；首次卡片绘制 542.2ms（#document）；首绘后 Layout=0。

## 未执行项

- 三对 B 原样 vs 候选矩阵、40 MiB 门槛计算、DPI 150%、10 分钟停流、暖重开：按 owner 的停止规则未执行（无首绘中间态 → 无候选可改）。

