import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { TOOLS } from '../../../host/mcp-face.js';

// Run in repo root. Only the temporary driver is edited. Product modules are imported as-is.
const dir = mkdtempSync(join(tmpdir(), 'review-A-'));
const driver = join(dir, 'case.mjs');
const source = readFileSync(new URL('check.mjs', import.meta.url), 'utf8')
  .replaceAll('../../../', pathToFileURL(resolve('.')).href + '/');
console.log({ tools: TOOLS.length, bytes: Buffer.byteLength(JSON.stringify(TOOLS)) });
function run(label, phase, script = source, folder = label) {
  writeFileSync(driver, script);
  const r = spawnSync(process.execPath, [driver, phase, join(dir, folder)], { encoding: 'utf8', timeout: 35000 });
  assert.equal(r.status, 0, label + r.stderr + r.stdout);
  console.log(label, r.stdout.trim());
}
try {
  run('seed', 'unknown', source, 'shared');
  for (const code of ['EACCES', 'EIO']) {
    run(code, 'eio', source.replace("code: 'EIO'", 'code: ' + JSON.stringify(code))
      .replace('const reason = deny(await call(open))', "deny(await call({...open, requestId:'first'})); const reason = deny(await call(open))"), 'shared');
  }
  run('retry', 'reordered', source, 'shared');
  const lock = join(dir, 'shared', 'debug-request-ledger.json.lock');
  writeFileSync(lock, 'orphan', {flag:'wx'});
  run('orphan', 'contender', source, 'shared');
  assert.equal(readFileSync(lock, 'utf8'), 'orphan');
  // Each row is an observation. Compare to the strict cleanup/control contract separately.
  for (const [label, extra] of Object.entries({
    exact: '', wildcard: "impact:['all']", mixed: "impact:['capture','control']",
    wrongImpact: "impact:['capture']", twoActions: "actions:['cleanup','resume']",
    wrongDevice: "deviceId:'esp32s3:AA:BB:CC:DD:EE:FF'", ordinary: "actions:['resume']",
    restop: '', revokedClean: '', wrongProject: '', expired: '',
  })) {
    let s = source.replace("impact: ['control'],", "impact: ['control'], " + extra + ',')
      .replace("impact: ['control'], ,", "impact: ['control'],")
      .replace(/      const cleanup = right[^]*?    } else if \(phase === 'disabled'/,
        "      log({warning:result.error.details.warning});\n    } else if (phase === 'disabled'")
      .replace(/    assert.equal\(used.length, Number.*;/, '');
    if (label === 'expired') s = s
      .replace("id: 'clean', actions:", "id: 'clean', expiresAt: Date.now()+1500, actions:")
      .replace("const request = { action: 'capture'", "await new Promise(r=>setTimeout(r,1600)); const request = { action: 'capture'");
    if (label === 'restop') s = s.replace("'hang-read' : 'normal'", "'hang-read' : 'restop-during-read'")
      .replace("read: 'reg pc'", "read: 'reg ps'").replace("names: ['pc']", "names: ['ps']");
    if (label === 'revokedClean') s = s.replace('const boundary = commands.length;',
      "check(await rpc('revoke', ROOT_TOKEN, 'shell', {id:'clean'})); const boundary = commands.length;");
    if (label === 'wrongProject') s = s.replace('params: { projectKey, decision', "params: { projectKey: approval.projectKey, decision")
      .replace("id: 'clean', actions:", "id: 'clean', projectKey:'other', actions:");
    run(label, label === 'restop' ? 'read-clean' : 'halt-clean', s);
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
