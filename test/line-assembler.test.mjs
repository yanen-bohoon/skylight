import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LineAssembler } from '../host/line-assembler.js';

function run(chunks, times) {
  const assembler = new LineAssembler();
  const lines = [];
  chunks.forEach((chunk, index) => {
    lines.push(...assembler.push(chunk, times?.[index] ?? 1000 + index));
  });
  lines.push(...assembler.flush(9000));
  return lines;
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
