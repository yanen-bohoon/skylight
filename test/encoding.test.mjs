import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, openSync, closeSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CRLF = Buffer.from([0x0d, 0x0a]);

/** 必须读原始字节：用 'utf8' 读会把 BOM 藏成 U+FEFF、把坏字节替换成 U+FFFD，问题就看不见了。 */
function readBytes(relative) {
  return readFileSync(path.join(root, relative));
}

function bomOf(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf8';
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf16le';
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf16be';
  return null;
}

/** 递归列出某目录下全部 .js / .mjs 源文件（相对仓库根，正斜杠）。 */
function sourceFiles(dir, out = []) {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const relative = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(relative, out);
    else if (/\.(?:js|mjs)$/.test(entry.name)) out.push(relative);
  }
  return out;
}

/**
 * 沙箱里子进程接不了管道（spawn EPERM），所以让 git 把 stdout 写进临时文件再读回来。
 * 读的是字节而不是字符串：路径与值里可能有中文。
 *
 * `input` 非空时同样走临时文件（而不是管道）：Windows 的命令行长度上限约 32K，
 * 把全仓 1,800+ 个路径直接放进 argv 会 ENAMETOOLONG（2026-12 第四批收尾实测），
 * 所以批量查询改用 `git check-attr --stdin`，路径从文件描述符喂进去。
 */
function gitStdout(args, input = null) {
  const stamp = `${process.pid}-${Math.random().toString(16).slice(2)}`;
  const out = path.join(os.tmpdir(), `dsh-git-${stamp}.bin`);
  const fd = openSync(out, 'w');
  let inputPath = null;
  let inputFd = 'ignore';
  if (input !== null) {
    inputPath = path.join(os.tmpdir(), `dsh-git-in-${stamp}.bin`);
    writeFileSync(inputPath, input);
    inputFd = openSync(inputPath, 'r');
  }
  const spawned = spawnSync('git', args, { cwd: root, stdio: [inputFd, fd, 'ignore'] });
  closeSync(fd);
  if (inputPath !== null) {
    closeSync(inputFd);
    unlinkSync(inputPath);
  }
  try {
    assert.equal(spawned.error, undefined, `git ${args[0]} 没能启动：${spawned.error?.code ?? ''}`);
    assert.equal(spawned.status, 0, `git ${args[0]} 退出码 ${spawned.status}`);
    return readFileSync(out);
  } finally {
    unlinkSync(out);
  }
}

function trackedFiles() {
  return gitStdout(['ls-files', '-z']).toString('utf8').split('\0').filter(Boolean);
}

/**
 * 判「属性真实生效」只能问 git，不能翻 .gitattributes 文本：删掉一行冗余规则、行为不变却能让文本断言变红，
 * 那种锁是空锁。-z 让路径/属性名/值都以 NUL 分隔，路径里有空格也不用转义。
 */
function effectiveAttributes(patterns, paths) {
  // --stdin 走 fd 而不是 argv：Windows 上全仓路径会超过命令行上限（ENAMETOOLONG）。
  const input = Buffer.from(`${paths.join('\0')}\0`);
  const fields = gitStdout(['check-attr', '-z', '--stdin', ...patterns], input).toString('utf8').split('\0');
  const table = new Map();
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [file, attribute, value] = [fields[i], fields[i + 1], fields[i + 2]];
    if (!table.has(file)) table.set(file, new Map());
    table.get(file).set(attribute, value);
  }
  return table;
}

/**
 * 文本/二进制由用例自己按字节判（前 8000 字节里出现 NUL 就算二进制，与 git 的判定口径一致）。
 * 不能拿 .gitattributes 自己的值来分类：那样「把 png 标成文本」也照样绿，守卫就成了自证循环。
 */
function isBinary(relative) {
  return readBytes(relative).subarray(0, 8000).includes(0);
}

test('源码无 BOM（scripts / host）', () => {
  const files = ['scripts', 'host'].flatMap(dir => sourceFiles(dir));
  const offenders = files
    .map(relative => ({ relative, bom: bomOf(readBytes(relative)) }))
    .filter(entry => entry.bom !== null)
    .map(entry => `${entry.relative} (${entry.bom})`);

  assert.deepEqual(offenders, [], `这些源文件带了 BOM：${offenders.join(', ')}`);
});

test('.gitattributes 对产物与源码文本真实生效（text + eol=lf）', () => {
  const samples = [
    'scripts/serial-cli.mjs',
    'host/actions.js',
    'test/encoding.test.mjs',
    'README.md',
    'locale/en.json',
    '.gitattributes',
  ];

  const table = effectiveAttributes(['text', 'eol'], samples);

  for (const file of samples) {
    const attributes = table.get(file);
    assert.ok(attributes !== undefined, `git check-attr 没有返回 ${file} 的属性`);
    assert.equal(attributes.get('text'), 'set', `${file} 的 text 属性没生效（应为 set）`);
    assert.equal(attributes.get('eol'), 'lf', `${file} 的 eol 不是 lf`);
  }
});

// 样本断言只钉了几条规则，新增一种文件类型忘了钉照样绿；这条按「全部被跟踪文件」批量问 git，
// 把「未钉文件的回流」堵住。文本要 text=set + eol=lf，二进制要 text/diff 都是 unset（= binary）。
test('每个被跟踪文本文件都被钉住（text + eol=lf），二进制被标成 binary', () => {
  const files = trackedFiles();
  const table = effectiveAttributes(['text', 'eol', 'diff'], files);

  const text = [];
  const binary = [];
  for (const file of files) (isBinary(file) ? binary : text).push(file);
  assert.ok(text.length > 0 && binary.length > 0, `分类结果不合理：文本 ${text.length} 个、二进制 ${binary.length} 个`);

  const describe = (file, key) => {
    const value = table.get(file)?.get(key);
    return value === undefined ? '缺失' : value;
  };

  const offenders = [];
  for (const file of text) {
    if (describe(file, 'text') !== 'set') {
      offenders.push(`${file}: text=${describe(file, 'text')}（新增文件类型时到 .gitattributes 补一条 text eol=lf）`);
    } else if (describe(file, 'eol') !== 'lf') {
      offenders.push(`${file}: eol=${describe(file, 'eol')}（应为 lf）`);
    }
  }
  for (const file of binary) {
    if (describe(file, 'text') !== 'unset' || describe(file, 'diff') !== 'unset') {
      offenders.push(`${file}: 二进制没标 binary（text=${describe(file, 'text')} diff=${describe(file, 'diff')}）`);
    }
  }

  assert.deepEqual(offenders, [], `这些被跟踪文件的行尾/编码策略没钉住：\n  ${offenders.join('\n  ')}`);
});

// 读的是 ls-files --eol 的 i/ 字段（索引里存的那份），不是工作副本：工作副本是不是 CRLF 只反映这台机器
// 检出时的 core.autocrlf，不代表仓库。这条同时挡住两件事：CRLF 入库（i/crlf）、单 CR 入库
// （git 把带孤立 CR 的文本当二进制原样存，报 i/-text，不再归一化）。
test('被跟踪的文本文件在仓库里存的就是 LF（挡住 CRLF 与单 CR 入库）', () => {
  const rows = gitStdout(['ls-files', '--eol', '-z']).toString('utf8').split('\0').filter(Boolean);
  const offenders = [];

  for (const row of rows) {
    const tab = row.indexOf('\t');
    const indexEol = row.slice(0, tab).trim().split(/\s+/)[0];
    const file = row.slice(tab + 1);
    const head = readBytes(file).subarray(0, 8000);
    if (head.length === 0 || head.includes(0)) continue; // 空文件没有行尾可谈；二进制不要求 LF
    if (indexEol !== 'i/lf') offenders.push(`${file}: 仓库里存的是 ${indexEol}（应为 i/lf）`);
  }

  assert.deepEqual(offenders, [], `这些文本文件入库的行尾不是纯 LF：\n  ${offenders.join('\n  ')}`);
});
