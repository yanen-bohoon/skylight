// 解析 node --test（spec reporter）全量日志：总数、逐名失败与跳过项、失败原因。
// 用法：node parse-full-test.mjs <log1> [log2]
import { readFileSync } from 'node:fs';

function parse(file) {
  const lines = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
  const summary = {};
  const failed = [];
  const skipped = [];
  const failedNames = new Set();
  const skippedNames = new Set();
  let inFailingDetails = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^✖ failing tests:\s*$/.test(line)) { inFailingDetails = true; continue; }
    const sm = line.match(/^ℹ (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) ([\d.]+)/);
    if (sm) { summary[sm[1]] = Number(sm[2]); continue; }
    if (inFailingDetails) continue;
    if (line.startsWith('✖ ')) {
      const m = line.match(/^✖ (.*?)(?: \([\d.]+m?s\))?$/);
      const name = m ? m[1] : line.slice(2);
      if (!failedNames.has(name)) { failedNames.add(name); failed.push(name); }
    } else if (line.startsWith('﹣ ')) {
      const m = line.match(/^﹣ (.*?)(?: \([\d.]+m?s\))?(?: # (.*))?$/);
      const name = m ? m[1] : line.slice(2);
      const reason = m && m[2] ? m[2] : '';
      if (!skippedNames.has(name)) { skippedNames.add(name); skipped.push({ name, reason }); }
    }
  }
  // 从底部 failing tests 详情中提取每个失败用例的首条错误摘要。
  const reasons = new Map();
  const tailStart = lines.findIndex(line => /^✖ failing tests:\s*$/.test(line));
  if (tailStart >= 0) {
    const tail = lines.slice(tailStart + 1);
    for (let i = 0; i < tail.length; i += 1) {
      const loc = tail[i].match(/^test at (.+)$/);
      if (!loc) continue;
      const header = tail[i + 1] || '';
      const hm = header.match(/^✖ (.*?)(?: \([\d.]+m?s\))?$/);
      if (!hm) continue;
      const name = hm[1];
      const body = [];
      for (let j = i + 2; j < tail.length; j += 1) {
        if (/^test at /.test(tail[j])) break;
        body.push(tail[j]);
      }
      const firstError = body.find(l => /^\s{2}\S/.test(l) && !/^\s+at /.test(l));
      let reason = firstError ? firstError.trim() : '';
      const msgLines = [];
      for (const l of body) {
        if (/^\s+at /.test(l)) break;
        if (l.trim() === '') continue;
        msgLines.push(l.trim());
        if (msgLines.length >= 3) break;
      }
      if (msgLines.length) reason = msgLines.join(' | ');
      reasons.set(name, reason);
    }
  }
  return { file, summary, failed, failedWithReasons: failed.map(name => ({ name, reason: reasons.get(name) ?? '' })), skipped };
}

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('usage: node parse-full-test.mjs <log> [log2]');
  process.exit(2);
}
const parsed = files.map(parse);
if (parsed.length === 1) {
  console.log(JSON.stringify(parsed[0], null, 2));
} else {
  const [a, b] = parsed;
  const aFail = new Set(a.failed);
  const bFail = new Set(b.failed);
  const aSkip = new Set(a.skipped.map(x => x.name));
  const bSkip = new Set(b.skipped.map(x => x.name));
  const cmp = {
    main: { file: a.file, summary: a.summary, failed: a.failedWithReasons, skipped: a.skipped },
    branch: { file: b.file, summary: b.summary, failed: b.failedWithReasons, skipped: b.skipped },
    redOnlyMain: a.failed.filter(n => !bFail.has(n)),
    redOnlyBranch: b.failed.filter(n => !aFail.has(n)),
    redCommon: a.failed.filter(n => bFail.has(n)),
    skipOnlyMain: a.skipped.filter(x => !bSkip.has(x.name)),
    skipOnlyBranch: b.skipped.filter(x => !aSkip.has(x.name)),
    skipCommon: a.skipped.filter(x => bSkip.has(x.name)),
  };
  console.log(JSON.stringify(cmp, null, 2));
}
