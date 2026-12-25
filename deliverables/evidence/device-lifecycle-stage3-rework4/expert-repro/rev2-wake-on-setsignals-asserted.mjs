// 在专家 rev2-wake-on-setsignals.mjs 输出基础上做断言包装：不改原脚本，只 import 逻辑或解析其 JSON 输出。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const orig = path.join(process.argv[2], 'rev2-wake-on-setsignals.mjs');
const r = spawnSync(process.execPath, [orig, process.argv[3]], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
const arr = JSON.parse(r.stdout.slice(r.stdout.indexOf('['), r.stdout.lastIndexOf(']') + 1));
const ok = arr.length === 2 && arr.every((x) => x.wakeups === 1 && x.complete === 1 && x.events.filter((e) => e.includes('wake-boot')).length === 1 && x.emitted[0].signals.dtr === false && x.emitted[0].signals.rts === false);
console.log(`${ok ? 'PASS' : 'FAIL'} rev2-wake-on-setsignals 断言包装: wakeups=1/complete=1、setSignals(dtr:false,rts:false) 窗口、单条 wake-boot: ${JSON.stringify(arr.map((x) => ({ target: x.target, w: x.wakeups, c: x.complete, wakeBoots: x.events.filter((e) => e.includes('wake-boot')) })))}`);
process.exit(ok ? 0 : 1);
