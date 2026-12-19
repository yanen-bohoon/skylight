/**
 * v1.3 item 130 变异检查：把「窗口发起调试 / 人工控制 / 历史补读 / 新事件覆盖 / 伪造现场」
 * 分别注入生产代码，确认 `test/v13-readonly-observation.test.mjs` 会变红；每条改完立即还原，
 * 收尾用 SHA-256 证明源码逐字节放回。
 *
 * 用法：node scripts/v1.3-readonly-observation/mutations.mjs
 * 每条用例只跑本单元的定向测试（约 15s/条），不跑全量。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const TEST = 'test/v13-readonly-observation.test.mjs';
const MODEL = 'client-src/model/device-status-model.js';
const UI = 'client-src/ui/device-status.js';

const MUTATIONS = [
  {
    name: 'M1 窗口发起调试：轮询时直接调用 debug.control.capture',
    file: MODEL,
    from: `      this.#startTimer();
      let listed;
      try {
        listed = await this.#rpc(DEVICE_READ_ACTION_NAMES.LIST, {});`,
    to: `      this.#startTimer();
      let listed;
      try {
        await this.#rpc('debug.control', { action: 'capture' });
        listed = await this.#rpc(DEVICE_READ_ACTION_NAMES.LIST, {});`,
    expectTest: 'v1.3 记录模型：重复采样合并',
    expectText: '意外调用 debug.control',
  },
  {
    name: 'M2 人工控制：只读现场里加一个「停止」按钮',
    file: UI,
    from: `    h('pre', {
      key: 'full',
      className: 'dsl-debug-scene-full',
      'data-dsh-debug-scene-full': 'true',
    }, fullText),`,
    to: `    h('pre', {
      key: 'full',
      className: 'dsl-debug-scene-full',
      'data-dsh-debug-scene-full': 'true',
    }, fullText),
    h('button', { key: 'stop', type: 'button', 'data-dsl-action': 'debug-stop' }, '停止'),`,
    expectTest: 'v1.3 只读现场：可用字段如实展示',
    expectText: '只读现场没有停止/继续/读写寄存器/重试等动作按钮',
  },
  {
    name: 'M3 历史补读：展开/收起记录时强制刷新设备投影',
    file: MODEL,
    from: `    this.#reading = next;
    this.#republishViews();`,
    to: `    this.#reading = next;
    void this.refresh({ force: true });
    this.#republishViews();`,
    expectTest: 'v1.3 记录模型：阅读键只改本地状态',
    expectText: '展开记录不得触发任何 Host 调用',
  },
  {
    name: 'M4 新事件覆盖：阅读键改成最新一条记录的键',
    file: MODEL,
    from: '          readingKey: this.#reading.get(session.id) ?? null,',
    to: '          readingKey: this.#recordsFor(deviceId).at(-1)?.key ?? null,',
    expectTest: 'v1.3 记录模型：阅读键只改本地状态',
    expectText: '新事件到达不抢占正在阅读的旧记录',
  },
  {
    name: 'M5 伪造现场：寄存器缺口被写成编造的 0x40000000',
    file: UI,
    from: "          : (snapshotKnown ? t('debugGapRegisters') : t('debugGapNoSnapshot'))));",
    to: "          : (snapshotKnown ? `${t('debugGapRegisters')} · 0x40000000` : t('debugGapNoSnapshot'))));",
    expectTest: 'v1.3 只读现场：可用字段如实展示',
    expectText: '不得伪造寄存器/变量十六进制值',
  },
  {
    name: 'M6 停止冒充完成：stopping 的现场状态写成「清理完成」',
    file: UI,
    from: "  if (stop.state === 'stopping') return `${t('debugRecordStopping')}（${t('debugCleanupStopping')}）`;",
    to: "  if (stop.state === 'stopping') return t('debugRecordCleanupComplete');",
    expectTest: 'v1.3 过程记录：点击摘要只走本地回调',
    expectText: '停止中',
  },
];

const hash = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const originals = new Map();
for (const mutation of MUTATIONS) {
  if (!originals.has(mutation.file)) originals.set(mutation.file, readFileSync(mutation.file, 'utf8'));
}
const originalHashes = new Map([...originals].map(([file, text]) => [file, hash(text)]));

function restoreAll() {
  for (const [file, source] of originals) {
    try {
      if (readFileSync(file, 'utf8') !== source) writeFileSync(file, source, 'utf8');
    } catch {
      // 还原失败在下方的哈希核对里报出来。
    }
  }
}

process.on('SIGINT', () => {
  restoreAll();
  process.exit(130);
});

let bad = 0;
for (const mutation of MUTATIONS) {
  const source = originals.get(mutation.file);
  const occurrences = source.split(mutation.from).length - 1;
  console.log(`\n=== ${mutation.name} ===`);
  if (occurrences !== 1) {
    console.log(`  NOT-APPLIED：期望 1 处匹配，实际 ${occurrences} 处`);
    bad += 1;
    continue;
  }
  writeFileSync(mutation.file, source.replace(mutation.from, mutation.to), 'utf8');
  let output = '';
  let exitedClean = false;
  try {
    output = execFileSync(process.execPath, ['--test', '--test-isolation=none', TEST], {
      encoding: 'utf8',
      timeout: 300_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    exitedClean = true;
  } catch (error) {
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  } finally {
    writeFileSync(mutation.file, source, 'utf8');
  }
  const restored = hash(readFileSync(mutation.file, 'utf8')) === originalHashes.get(mutation.file);
  const caught = exitedClean === false
    && output.includes(`✖ ${mutation.expectTest}`)
    && output.includes(mutation.expectText);
  const failureLines = output.split('\n').filter((line) => /✖|not ok|AssertionError|expected|actual/.test(line)).slice(0, 8);
  console.log(`  restore=${restored ? 'byte-identical' : 'MISMATCH'} exit=${exitedClean ? 'pass(0)' : 'fail(1)'}`);
  console.log(`  ${caught ? 'CAUGHT' : 'NOT-CAUGHT'}：期望用例「${mutation.expectTest}」变红`);
  for (const line of failureLines) console.log(`  | ${line.trim()}`);
  if (!restored || !caught) bad += 1;
}

restoreAll();
const allRestored = [...originals].every(([file, text]) => hash(readFileSync(file, 'utf8')) === hash(text));
console.log(`\n${MUTATIONS.length - bad}/${MUTATIONS.length} mutations caught; restore=${allRestored ? 'all byte-identical' : 'FAILED'}`);
if (bad > 0 || !allRestored) process.exitCode = 1;
