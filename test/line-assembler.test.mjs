import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LineAssembler } from '../host/line-assembler.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';

function run(chunks, times) {
  const assembler = new LineAssembler();
  const lines = [];
  chunks.forEach((chunk, index) => {
    lines.push(...assembler.push(chunk, times?.[index] ?? 1000 + index));
  });
  lines.push(...assembler.flush(9000));
  return lines;
}

function coveredByteLength(line) {
  return Number.isInteger(line.byteLength)
    ? line.byteLength
    : Buffer.byteLength(line.text, 'utf8');
}

function summarizeLines(lines) {
  return lines.map((line) => ({
    text: line.text,
    byteOffset: line.byteOffset,
    byteLength: coveredByteLength(line),
  }));
}

function cutPartitions(length) {
  const partitions = [];
  for (let mask = 0; mask < (1 << (length - 1)); mask += 1) {
    const cuts = [];
    let start = 0;
    for (let index = 0; index < length - 1; index += 1) {
      if (mask & (1 << index)) {
        cuts.push(index + 1 - start);
        start = index + 1;
      }
    }
    cuts.push(length - start);
    partitions.push(cuts);
  }
  return partitions;
}

function assembleCuts(bytes, cuts, options = {}) {
  const assembler = new LineAssembler(options);
  const lines = [];
  let offset = 0;
  for (const size of cuts) {
    lines.push(...assembler.pushWithOffsets(bytes.subarray(offset, offset + size), 1));
    offset += size;
  }
  lines.push(...assembler.flushWithOffsets(2));
  return summarizeLines(lines);
}

function assertWholeSplitConsistency(bytes, options, expected) {
  const whole = assembleCuts(bytes, [bytes.length], options);
  if (expected !== undefined) assert.deepEqual(whole, expected);
  for (const cuts of cutPartitions(bytes.length)) {
    assert.deepEqual(
      assembleCuts(bytes, cuts, options),
      whole,
      `whole/split mismatch for cuts=${cuts.join('|')} bytes=${bytes.toString('hex')}`,
    );
  }
  return whole;
}

const CASES = [
  { name: 'CRLF and LF', chunks: ['hello\r\nworld\n'], expected: ['hello', 'world'] },
  { name: 'CRLF split across chunks', chunks: ['line1\r', '\nline2\r\n'], expected: ['line1', 'line2'] },
  { name: 'lone CR split across chunks', chunks: ['line1\r', 'line2\n'], expected: ['line1', 'line2'] },
  { name: 'LF split across chunks', chunks: ['line1\n', 'line2\n'], expected: ['line1', 'line2'] },
  { name: 'mixed CRLF, CR, LF, and final partial line', chunks: ['a\r\nb\rc\nd'], expected: ['a', 'b', 'c', 'd'] },
  { name: 'blank LF-terminated lines', chunks: ['\n\na\n'], expected: ['', '', 'a'] },
  { name: 'blank CRLF-terminated line', chunks: ['\r\n'], expected: [''] },
  { name: 'lone CR line at end of chunk', chunks: ['a\r', 'b'], expected: ['a', 'b'] },
  { name: 'ANSI escapes are preserved', chunks: ['\u001b[31mred\u001b[0m\n'], expected: ['\u001b[31mred\u001b[0m'] },
];

for (const testCase of CASES) {
  test(`LineAssembler: ${testCase.name}`, () => {
    assert.deepEqual(run(testCase.chunks).map((line) => line.text), testCase.expected);
  });
}

test('LineAssembler: split UTF-8 multi-byte characters are decoded correctly', () => {
  const bytes = Buffer.from('你好\n世界', 'utf8');
  const chunks = [
    bytes.subarray(0, 2),
    bytes.subarray(2, 6),
    bytes.subarray(6),
  ];

  assert.deepEqual(run(chunks).map((line) => line.text), ['你好', '世界']);
});

test('LineAssembler: hostTime follows the chunk that completes each line', () => {
  const assembler = new LineAssembler();

  assert.deepEqual(assembler.push('first\nsecond', 111), [
    { text: 'first', hostTime: 111 },
  ]);
  assert.deepEqual(assembler.flush(222), [
    { text: 'second', hostTime: 222 },
  ]);
});

test('LineAssembler: flush isolates an incomplete UTF-8 tail and clears pending state', () => {
  const assembler = new LineAssembler();
  const bytes = Buffer.from('你', 'utf8');
  assert.deepEqual(assembler.push(bytes.subarray(0, 2), 10), []);
  const flushed = assembler.flush(20);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].hostTime, 20);
  assert.equal(assembler.pendingChars, 0, 'flush 后不得残留半行');
  assert.deepEqual(assembler.push('next\n', 30), [{ text: 'next', hostTime: 30 }]);
});

test('LineAssembler: flush emits a pending partial line as its own line without gluing', () => {
  const assembler = new LineAssembler();
  assert.deepEqual(assembler.push('old half', 10), []);
  assert.deepEqual(assembler.flush(20), [{ text: 'old half', hostTime: 20 }]);
  assert.deepEqual(assembler.push('new line\n', 30), [{ text: 'new line', hostTime: 30 }]);
});

test('LineAssembler: flush advances raw offsets by consumed bytes for incomplete UTF-8', () => {
  const bytes = Buffer.from('你', 'utf8');
  for (const n of [0, 1, 2, 3]) {
    const assembler = new LineAssembler();
    const prefix = Buffer.concat([Buffer.from('old'), bytes.subarray(0, n)]);
    assembler.pushWithOffsets(prefix, 10);
    const flushed = assembler.flushWithOffsets(20);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].byteOffset, 0);
    if (n === 1 || n === 2) {
      assert.equal(flushed[0].text, 'old\uFFFD');
      assert.equal(flushed[0].byteLength, prefix.length, '替换字符行的真实字节跨度按已消费 RX 字节计');
    }
    const next = assembler.pushWithOffsets('new\n', 30);
    assert.equal(next[0].byteOffset, prefix.length, `n=${n} 后续行偏移必须等于真实原始字节数`);
    assert.equal(next[0].text, 'new');
  }
});

test('LineAssembler: a UTF-8 character completed across three chunks does not skew later offsets', () => {
  const assembler = new LineAssembler();
  const bytes = Buffer.from('你', 'utf8');
  assembler.pushWithOffsets(bytes.subarray(0, 1), 10);
  assembler.pushWithOffsets(bytes.subarray(1, 2), 11);
  assembler.pushWithOffsets(bytes.subarray(2), 12);
  const line = assembler.pushWithOffsets('q\n', 13);
  assert.equal(line.length, 1);
  assert.equal(line[0].text, '你q');
  assert.equal(line[0].byteOffset, 0);
  const flushed = assembler.flushWithOffsets(20);
  assert.deepEqual(flushed, []);
  const next = assembler.pushWithOffsets('tail\n', 30);
  assert.equal(next[0].byteOffset, 5, '你(3)+q(1)+换行(1) 之后的真实字节偏移');
});

test('LineAssembler: leading BOM is stripped per stream and mid-stream U+FEFF is preserved', () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const rawLength = (line) => (Number.isInteger(line.byteLength)
    ? line.byteLength
    : Buffer.byteLength(line.text, 'utf8'));

  // 初始 BOM 与 flush 流边界后的新首部 BOM 都剥离，源偏移仍计入已消费的 BOM 字节。
  const direct = new LineAssembler();
  const initial = direct.pushWithOffsets(Buffer.concat([bom, Buffer.from('INIT\n')]), 10);
  assert.deepEqual(initial.map((line) => line.text), ['INIT']);
  assert.equal(initial[0].byteOffset, 3);
  assert.equal(rawLength(initial[0]), 4);
  assert.deepEqual(direct.flushWithOffsets(20), []);
  const afterFlush = direct.pushWithOffsets(Buffer.concat([bom, Buffer.from('APP\n')]), 30);
  assert.deepEqual(afterFlush.map((line) => line.text), ['APP']);
  assert.equal(afterFlush[0].byteOffset, 11);
  assert.equal(rawLength(afterFlush[0]), 3, '剥离后行跨度只剩 APP，不再覆盖 BOM 三字节');

  // 初始与流分界后的 BOM 拆分到多个 chunk 时同样剥离。
  const split = new LineAssembler();
  assert.deepEqual(split.pushWithOffsets(bom.subarray(0, 1), 1), []);
  const splitInitial = split.pushWithOffsets(Buffer.concat([bom.subarray(1), Buffer.from('X\n')]), 2);
  assert.deepEqual(splitInitial.map((line) => line.text), ['X']);
  assert.equal(splitInitial[0].byteOffset, 3);
  split.flushWithOffsets(3);
  assert.deepEqual(split.pushWithOffsets(bom.subarray(0, 2), 4), []);
  const splitAfter = split.pushWithOffsets(Buffer.concat([bom.subarray(2), Buffer.from('Y\n')]), 5);
  assert.deepEqual(splitAfter.map((line) => line.text), ['Y']);
  assert.equal(splitAfter[0].byteOffset, 8);
  assert.equal(rawLength(splitAfter[0]), 1);

  // 流中段字面 U+FEFF（含剥离首个 BOM 后再次出现的字面 U+FEFF）不得误剥离。
  const midStream = new LineAssembler();
  const mid = midStream.pushWithOffsets(Buffer.concat([Buffer.from('A'), bom, Buffer.from('B\n')]), 10);
  assert.deepEqual(mid.map((line) => line.text), ['A\uFEFFB']);
  assert.equal(mid[0].byteOffset, 0);
  assert.equal(rawLength(mid[0]), 5);

  const leadingThenLiteral = new LineAssembler();
  const leading = leadingThenLiteral.pushWithOffsets(
    Buffer.concat([bom, Buffer.from('A'), bom, Buffer.from('B\n')]),
    10,
  );
  assert.deepEqual(leading.map((line) => line.text), ['A\uFEFFB']);
  assert.equal(leading[0].byteOffset, 3);
  assert.equal(rawLength(leading[0]), 5);

  leadingThenLiteral.flushWithOffsets(20);
  const nextStream = leadingThenLiteral.pushWithOffsets(
    Buffer.concat([bom, Buffer.from('C'), bom, Buffer.from('D\n')]),
    30,
  );
  assert.deepEqual(nextStream.map((line) => line.text), ['C\uFEFFD']);
  assert.equal(nextStream[0].byteOffset, 12);
  assert.equal(rawLength(nextStream[0]), 5);
});

test('LineAssembler: invalid UTF-8 replacement preserves raw offsets and evidence spans', () => {
  const bytes = Buffer.from([0x61, 0xff, 0x62, 0x0a, 0x63, 0x0a]);
  const assembler = new LineAssembler();
  const lines = assembler.pushWithOffsets(bytes, 10);
  assert.deepEqual(lines.map((line) => line.text), ['a\uFFFDb', 'c']);
  assert.equal(lines[0].byteOffset, 0);
  assert.equal(lines[0].byteLength, 3, '替换字符所在行跨度必须是已消费的真实源字节 61ff62');
  assert.equal(lines[1].byteOffset, 4, '下一行从真实换行后的第 4 字节开始');
  assert.equal(Object.hasOwn(lines[1], 'byteLength'), false);
  assert.deepEqual(assembler.flushWithOffsets(20), []);
});

test('LineAssembler: abnormal UTF-8 categories keep exact raw spans across chunk splits', () => {
  const cases = [
    { name: 'invalid lead 0x80', bytes: [0x61, 0x80, 0x0a], text: 'a\uFFFD', raw: 2, next: 3 },
    { name: 'invalid continuation E0 80', bytes: [0xe0, 0x80, 0x0a], text: '\uFFFD\uFFFD', raw: 2, next: 3 },
    { name: 'overlong C0 AF', bytes: [0xc0, 0xaf, 0x0a], text: '\uFFFD\uFFFD', raw: 2, next: 3 },
    { name: 'surrogate ED A0 80', bytes: [0xed, 0xa0, 0x80, 0x0a], text: '\uFFFD\uFFFD\uFFFD', raw: 3, next: 4 },
    { name: 'above max F4 90 80 80', bytes: [0xf4, 0x90, 0x80, 0x80, 0x0a], text: '\uFFFD\uFFFD\uFFFD\uFFFD', raw: 4, next: 5 },
    { name: 'invalid byte after partial valid sequence', bytes: [0xf0, 0x90, 0x41, 0x0a], text: '\uFFFDA', raw: 3, next: 4 },
    { name: 'valid multibyte around invalid byte', bytes: [0xe4, 0xbd, 0xa0, 0xff, 0xe5, 0xa5, 0xbd, 0x0a], text: '你\uFFFD好', raw: 7, next: 8 },
  ];
  for (const testCase of cases) {
    const bytes = Buffer.from(testCase.bytes);
    const outputs = [];
    for (const cut of [bytes.length, 1]) {
      const assembler = new LineAssembler();
      const lines = [];
      for (let index = 0; index < bytes.length; index += cut) {
        lines.push(...assembler.pushWithOffsets(bytes.subarray(index, index + cut), index));
      }
      lines.push(...assembler.flushWithOffsets(100));
      const next = assembler.pushWithOffsets(Buffer.from('NEXT\n'), 101);
      assert.equal(lines.map((line) => line.text).join(''), testCase.text, `${testCase.name} text`);
      const rawLength = lines.reduce(
        (sum, line) => sum + (Number.isInteger(line.byteLength) ? line.byteLength : Buffer.byteLength(line.text, 'utf8')),
        0,
      );
      assert.equal(rawLength, testCase.raw, `${testCase.name} raw span`);
      assert.equal(next[0].byteOffset, testCase.next, `${testCase.name} next line offset`);
      outputs.push({ rawLength, next: next[0].byteOffset });
    }
    assert.deepEqual(outputs[0], outputs[1], `${testCase.name} chunk split must not change raw spans`);
  }
});

test('LineAssembler: truncated trailing UTF-8 prefix keeps its consumed raw bytes', () => {
  for (const partial of [[0xe4], [0xe4, 0xbd], [0xf0, 0x9f, 0x98]]) {
    const assembler = new LineAssembler();
    assembler.pushWithOffsets(Buffer.from([0x61, ...partial]), 10);
    const flushed = assembler.flushWithOffsets(20);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].text, 'a\uFFFD');
    assert.equal(flushed[0].byteOffset, 0);
    const rawLength = Number.isInteger(flushed[0].byteLength)
      ? flushed[0].byteLength
      : Buffer.byteLength(flushed[0].text, 'utf8');
    assert.equal(rawLength, 1 + partial.length);
    assert.equal(assembler.pushWithOffsets('next\n', 30)[0].byteOffset, 1 + partial.length);
  }
});

test('LineAssembler: abnormal UTF-8 differential keeps raw spans and TextDecoder text exact', () => {
  const alphabet = [0x20, 0x61, 0x80, 0xbf, 0xc0, 0xc2, 0xdf, 0xe0, 0xe4, 0xed, 0xef, 0xf0, 0xf4, 0xf5, 0xff];
  let seed = 87127;
  const nextRandom = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
  const effectiveLength = (line) => (Number.isInteger(line.byteLength)
    ? line.byteLength
    : Buffer.byteLength(line.text, 'utf8'));
  for (let round = 0; round < 10000; round += 1) {
    const length = 1 + nextRandom() % 8;
    const bytes = Uint8Array.from({ length }, () => alphabet[nextRandom() % alphabet.length]);
    const cuts = [];
    let total = 0;
    while (total < length) {
      const size = 1 + nextRandom() % (length - total);
      cuts.push(size);
      total += size;
    }
    const assembler = new LineAssembler({ maxLineChars: 100 });
    let offset = 0;
    const lines = [];
    for (const size of cuts) {
      lines.push(...assembler.pushWithOffsets(bytes.subarray(offset, offset + size), offset));
      offset += size;
    }
    lines.push(...assembler.flushWithOffsets(10));
    const next = assembler.pushWithOffsets(Buffer.from('ZZ\n'), 11);
    const rawLength = lines.reduce((sum, line) => sum + effectiveLength(line), 0);
    assert.equal(rawLength, bytes.length, `round ${round} raw span ${Buffer.from(bytes).toString('hex')}`);
    assert.equal(next[0].byteOffset, bytes.length, `round ${round} next offset`);
    assert.equal(lines.map((line) => line.text).join(''), new TextDecoder('utf-8').decode(bytes));
    assert.equal(
      lines.every((line, index) => index === 0
        || line.byteOffset === lines[index - 1].byteOffset + effectiveLength(lines[index - 1])),
      true,
      `round ${round} adjacent raw offsets`,
    );
  }
});

test('LineAssembler: valid Unicode chunking differential keeps legacy raw spans', () => {
  const values = [0x61, 0x7a, 0xe9, 0x4f60, 0x5b57, 0x1f600, 0x1f680, 0x10000];
  let seed = 28471;
  const nextRandom = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
  const effectiveLength = (line) => (Number.isInteger(line.byteLength)
    ? line.byteLength
    : Buffer.byteLength(line.text, 'utf8'));
  for (let round = 0; round < 2000; round += 1) {
    let text = '';
    for (let index = 0; index < 1 + nextRandom() % 9; index += 1) {
      text += String.fromCodePoint(values[nextRandom() % values.length]);
    }
    const raw = Buffer.from(text, 'utf8');
    const assembler = new LineAssembler({ maxLineChars: 64 });
    let offset = 0;
    const lines = [];
    while (offset < raw.length) {
      const size = 1 + nextRandom() % Math.min(9, raw.length - offset);
      lines.push(...assembler.pushWithOffsets(raw.subarray(offset, offset + size), offset));
      offset += size;
    }
    lines.push(...assembler.flushWithOffsets(99));
    const next = assembler.pushWithOffsets(Buffer.from('NEXT\n'), 100);
    assert.equal(lines.map((line) => line.text).join(''), new TextDecoder('utf-8').decode(raw));
    assert.equal(lines.reduce((sum, line) => sum + effectiveLength(line), 0), raw.length);
    assert.equal(next[0].byteOffset, raw.length);
    assert.equal(
      lines.every((line, index) => index === 0
        || line.byteOffset === lines[index - 1].byteOffset + effectiveLength(lines[index - 1])),
      true,
    );
  }
});

test('LineAssembler: flush without a partial line returns an empty list', () => {
  const assembler = new LineAssembler();
  assert.deepEqual(assembler.push('complete\n', 1), [{ text: 'complete', hostTime: 1 }]);
  assert.deepEqual(assembler.flush(2), []);
});

test('LineAssembler: CR at a chunk boundary does not create a phantom line before the next LF', () => {
  const assembler = new LineAssembler();
  assert.deepEqual(assembler.push('abc\r', 10), [{ text: 'abc', hostTime: 10 }]);
  assert.deepEqual(assembler.push('\ndef\n', 20), [{ text: 'def', hostTime: 20 }]);
  assert.deepEqual(assembler.flush(30), []);
});

test('LineAssembler: overwrite mode treats a bare CR as a line redraw', () => {
  const assembler = new LineAssembler({ crMode: 'overwrite' });
  assert.deepEqual(assembler.push('old prompt\rupdated\n', 10), [{ text: 'updated', hostTime: 10 }]);

  assert.deepEqual(assembler.push('line1\r', 20), []);
  assert.deepEqual(assembler.push('\nline2', 30), [{ text: 'line1', hostTime: 30 }]);
  assert.deepEqual(assembler.flush(40), [{ text: 'line2', hostTime: 40 }]);

  assert.deepEqual(assembler.push('discard\rkept', 50), []);
  assert.deepEqual(assembler.flush(60), [{ text: 'kept', hostTime: 60 }]);
});

test('LineAssembler: overwrite mode keeps CRLF and LF line endings', () => {
  const assembler = new LineAssembler({ crMode: 'overwrite' });
  assert.deepEqual(assembler.push('a\r\nb\n', 10).map((line) => line.text), ['a', 'b']);
});

test('LineAssembler: overwrite mode flush counts a trailing bare CR before the next line', () => {
  const assembler = new LineAssembler({ crMode: 'overwrite' });
  assert.deepEqual(assembler.pushWithOffsets('old\r', 10), []);
  assert.deepEqual(assembler.flushWithOffsets(20), [
    { text: 'old', hostTime: 20, byteOffset: 0 },
  ]);
  assert.equal(assembler.pendingChars, 0);
  assert.deepEqual(assembler.pushWithOffsets('new\n', 30), [
    { text: 'new', hostTime: 30, byteOffset: 4 },
  ]);
});

test('LineAssembler: overwrite mode flush handles an incomplete UTF-8 tail after a bare CR', () => {
  const bytes = Buffer.from('你', 'utf8');
  for (const n of [1, 2]) {
    const prefix = Buffer.concat([Buffer.from('old\r'), bytes.subarray(0, n)]);

    const overwrite = new LineAssembler({ crMode: 'overwrite' });
    assert.deepEqual(overwrite.pushWithOffsets(prefix, 10), []);
    const flushed = overwrite.flushWithOffsets(20);
    assert.deepEqual(flushed, [
      { text: '\uFFFD', hostTime: 20, byteOffset: 4, byteLength: n },
    ]);
    assert.equal(overwrite.pendingChars, 0);
    assert.deepEqual(overwrite.pushWithOffsets('next\n', 30), [
      { text: 'next', hostTime: 30, byteOffset: 4 + n },
    ]);

    const control = new LineAssembler();
    assert.deepEqual(control.pushWithOffsets(prefix, 10).map((line) => line.text), ['old']);
    assert.deepEqual(control.flushWithOffsets(20), [
      { text: '\uFFFD', hostTime: 20, byteOffset: 4, byteLength: n },
    ]);
    assert.deepEqual(control.pushWithOffsets('next\n', 30), [
      { text: 'next', hostTime: 30, byteOffset: 4 + n },
    ]);
  }
});

test('LineAssembler: overwrite mode after bare CR overwrite matches whole-chunk input', () => {
  assertWholeSplitConsistency(
    Buffer.from('old\rx\n', 'utf8'),
    { crMode: 'overwrite' },
    [{ text: 'x', byteOffset: 4, byteLength: 1 }],
  );
});

test('LineAssembler: overwrite mode keeps offsets across consecutive CR and truncated UTF-8', () => {
  const you = Buffer.from('你', 'utf8');
  const cases = [
    {
      name: 'completed character',
      bytes: Buffer.concat([Buffer.from('old\r\r', 'utf8'), you, Buffer.from('\n')]),
      expected: [{ text: '你', byteOffset: 5, byteLength: 3 }],
    },
    ...([1, 2].map((n) => ({
      name: `truncated tail ${n} byte(s)`,
      bytes: Buffer.concat([Buffer.from('old\r\r', 'utf8'), you.subarray(0, n)]),
      expected: [{ text: '\uFFFD', byteOffset: 5, byteLength: n }],
    }))),
  ];
  for (const testCase of cases) {
    assertWholeSplitConsistency(testCase.bytes, { crMode: 'overwrite' }, testCase.expected);
    const explicitCuts = [4, 1, 1, testCase.bytes.length - 6].filter((size) => size > 0);
    assert.deepEqual(
      assembleCuts(testCase.bytes, explicitCuts, { crMode: 'overwrite' }),
      testCase.expected,
      testCase.name,
    );
  }
});

test('LineAssembler: overwrite mode keeps empty CRLF lines across chunk splits', () => {
  assertWholeSplitConsistency(
    Buffer.from('\r\n', 'utf8'),
    { crMode: 'overwrite' },
    [{ text: '', byteOffset: 0, byteLength: 0 }],
  );
  assertWholeSplitConsistency(
    Buffer.from('a\r\n\r\nb\n', 'utf8'),
    { crMode: 'overwrite' },
    [
      { text: 'a', byteOffset: 0, byteLength: 1 },
      { text: '', byteOffset: 3, byteLength: 0 },
      { text: 'b', byteOffset: 5, byteLength: 1 },
    ],
  );
});

test('LineAssembler: default newline mode matches whole-chunk input across CR, CRLF and split UTF-8', () => {
  const you = Buffer.from('你', 'utf8');
  const cases = [
    {
      name: 'bare CR redraw split before next line',
      bytes: Buffer.from('old\rx\n', 'utf8'),
      expected: [
        { text: 'old', byteOffset: 0, byteLength: 3 },
        { text: 'x', byteOffset: 4, byteLength: 1 },
      ],
    },
    {
      name: 'blank CRLF split across chunks',
      bytes: Buffer.from('\r\n', 'utf8'),
      expected: [{ text: '', byteOffset: 0, byteLength: 0 }],
    },
    {
      name: 'consecutive CR before split UTF-8',
      bytes: Buffer.concat([Buffer.from('old\r\r', 'utf8'), you, Buffer.from('\n')]),
      expected: [
        { text: 'old', byteOffset: 0, byteLength: 3 },
        { text: '', byteOffset: 4, byteLength: 0 },
        { text: '你', byteOffset: 5, byteLength: 3 },
      ],
    },
    {
      name: 'consecutive CR before truncated UTF-8',
      bytes: Buffer.concat([Buffer.from('old\r\r', 'utf8'), you.subarray(0, 2)]),
      expected: [
        { text: 'old', byteOffset: 0, byteLength: 3 },
        { text: '', byteOffset: 4, byteLength: 0 },
        { text: '\uFFFD', byteOffset: 5, byteLength: 2 },
      ],
    },
  ];
  for (const testCase of cases) {
    assertWholeSplitConsistency(testCase.bytes, {}, testCase.expected);
  }
});

test('LineAssembler: simulated SSH transcript stays consistent across overwrite and split reads', async () => {
  const fake = createFakeTerminalTransportFactory();
  const session = new SshTerminalSession({
    id: 'ssh-line-assembler-regression',
    host: 'buildbox.example',
    user: 'dev',
    port: 2222,
    cols: 120,
    rows: 30,
    transportFactory: fake.factory,
  });
  await session.open();
  const transport = fake.transports[0];
  const transcriptText = () => session.getSnapshot().lines.map((line) => line.text);

  transport.emitData('old\r');
  transport.emitData('x\n');
  assert.deepEqual(transcriptText(), ['x']);

  transport.emitData('\r');
  assert.deepEqual(transcriptText(), ['x']);
  transport.emitData('\n');
  assert.deepEqual(transcriptText(), ['x', '']);

  const you = Buffer.from('你', 'utf8');
  transport.emitData(Buffer.from('old\r', 'utf8'));
  transport.emitData(Buffer.from('\r', 'utf8'));
  transport.emitData(you.subarray(0, 1));
  transport.emitData(Buffer.concat([you.subarray(1), Buffer.from('\n', 'utf8')]));
  assert.deepEqual(transcriptText(), ['x', '', '你']);

  await session.close();
});

test('LineAssembler: rejects an invalid maxLineChars', () => {
  assert.throws(() => new LineAssembler({ maxLineChars: 0 }), TypeError);
  assert.throws(() => new LineAssembler({ maxLineChars: 1.5 }), TypeError);
});

test('LineAssembler: a binary stream without newlines stays bounded and emits truncated fragments', () => {
  const assembler = new LineAssembler({ maxLineChars: 256 });
  const chunk = Buffer.alloc(64, 0x5a);
  const emitted = [];

  for (let i = 0; i < 4000; i += 1) {
    emitted.push(...assembler.push(chunk, 1000 + i));
    assert.ok(
      assembler.pendingChars <= 256,
      `pendingChars must stay bounded, got ${assembler.pendingChars} after ${i + 1} pushes`,
    );
  }

  assert.ok(emitted.length >= 999);
  assert.ok(emitted.every((line) => line.text.length <= 256));
  assert.ok(emitted.every((line) => line.truncated === true));
  const flushed = assembler.flush(9999);
  assert.ok(flushed.length <= 1);
  assert.equal(assembler.pendingChars, 0);
});

test('LineAssembler: a very long terminated line is split into bounded fragments', () => {
  const assembler = new LineAssembler({ maxLineChars: 100 });
  const lines = assembler.push(`${'x'.repeat(1050)}\n`, 7);

  assert.equal(lines.length, 11);
  assert.ok(lines.every((line) => line.text.length <= 100));
  assert.ok(lines.every((line) => line.truncated === true));
  assert.equal(lines.map((line) => line.text).join(''), 'x'.repeat(1050));
});

test('LineAssembler: incremental scanning does not rescan an already checked prefix', () => {
  const assembler = new LineAssembler({ maxLineChars: 2 * 1024 * 1024 });
  // Fill a 1 MiB pending line in one push, then append many tiny chunks. The
  // old implementation rescanned the full 1 MiB on every push; the incremental
  // scanner should only inspect the newly appended bytes.
  assembler.push('a'.repeat(1024 * 1024), 1);
  const started = process.hrtime.bigint();
  for (let i = 0; i < 500; i += 1) assembler.push('b', 2);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

  assert.ok(elapsedMs < 1500, `incremental pushes took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(assembler.pendingChars, 1024 * 1024 + 500);
});
