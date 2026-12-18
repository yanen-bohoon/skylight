// 生成固定 TerminalScreen 录制夹具：直接用产品 Host 的 host/terminal-screen.js（headless xterm 镜像），
// 固定输入字节、固定 cols/rows/scrollback；不连 SSH、不启 Host、不读真实数据。
//
// 用法（仓根）：
//   node deliverables/rune-prototype/scripts/make-terminal-recording.mjs
// 输出：deliverables/rune-prototype/app/fixtures/terminal-screen-recording.json
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TerminalScreen } from '../../../host/terminal-screen.js';

const REPO = new URL('../../..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const OUT = join(REPO, 'deliverables', 'rune-prototype', 'app', 'fixtures', 'terminal-screen-recording.json');
const INPUT = {
  cols: 80,
  rows: 6,
  scrollback: 0,
  // 清屏 + 光标归位 + 两条固定输出；最后一行是用于只读回放的目标行。
  bytes: '\x1b[2J\x1b[H$ echo skylight-terminal-replay\r\nskylight-terminal-replay\r\n',
};

const screen = new TerminalScreen({ cols: INPUT.cols, rows: INPUT.rows, scrollback: INPUT.scrollback });
screen.write(Buffer.from(INPUT.bytes, 'utf8'));
const snapshot = await screen.snapshot();
screen.dispose();

const recording = {
  schema: 'skylight-terminal-screen-recording/1',
  source: {
    module: 'host/terminal-screen.js',
    class: 'TerminalScreen',
    note: '固定输入字节写入 headless xterm 屏幕镜像后取 snapshot()；不连接 SSH/串口/Host。',
    input: {
      cols: INPUT.cols,
      rows: INPUT.rows,
      scrollback: INPUT.scrollback,
      utf8: INPUT.bytes,
      hex: Buffer.from(INPUT.bytes, 'utf8').toString('hex'),
    },
    regeneratedBy: 'node deliverables/rune-prototype/scripts/make-terminal-recording.mjs',
  },
  snapshot,
};
writeFileSync(OUT, `${JSON.stringify(recording, null, 2)}\n`, 'utf8');
console.log(`WROTE ${OUT}`);
console.log(JSON.stringify(snapshot));
