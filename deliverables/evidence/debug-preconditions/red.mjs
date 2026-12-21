// Isolated negative controls. Load one in-memory regression in each child.
import { registerHooks } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const mutations = {
  eio: ['if (ledgerLoadError || (ledgerFile', 'if ((ledgerFile'],
  race: ['if (!deferLedger) acquireLedger();', 'ownsLedger = true; loadRequestLedger();'],
  'halt-none': ['if (!valid(grant,', 'if (false && !valid(grant,'],
  wideAll: ["|| (grant.actions.includes('cleanup') && !isCleanupGrant(grant))", '|| false', 'debug-approvals.js'],
  persistedAll: ["return isPlainObject(grant)\n    && Array.isArray(grant.actions) && grant.actions.length === 1 && grant.actions[0] === 'cleanup'\n    && Array.isArray(grant.impact) && grant.impact.length === 1 && grant.impact[0] === 'control';",
    'return true;', 'debug-grants.js'],
  oldMain: ["return read().filter(grant => !grant.actions.includes('cleanup') || isCleanupGrant(grant));",
    'return read();', 'debug-approvals.js'],
};
if (process.env.A_NEGATIVE) {
  registerHooks({ load(url, context, next) {
    const result = next(url, context);
    const [from, to, file = 'debug-tool-service.js'] = mutations[process.env.A_NEGATIVE];
    if (!url.endsWith('/host/' + file)) return result;
    assert.ok(String(result.source).includes(from));
    let source = String(result.source).replace(from, to);
    if (process.env.A_NEGATIVE === 'race') source = source.replace('unlinkSync(lockFile);', '');
    return { ...result, source };
  } });
} else {
  for (const phase of Object.keys(mutations)) {
    const home = mkdtempSync(join(tmpdir(), 'negative-A-'));
    const check = fileURLToPath(new URL('check.mjs', import.meta.url));
    const run = (name, mutate) => spawnSync(process.execPath,
      [...(mutate ? ['--import', import.meta.url] : []), check, name, home],
      { encoding: 'utf8', timeout: 35000, env: { ...process.env, A_NEGATIVE: mutate ? name : '' } });
    try {
      if (phase === 'eio') {
        const seed = run('unknown', false);
        assert.equal(seed.status, 0, seed.stderr);
      }
      const result = run(phase, true);
      console.log(phase, result.status, result.stdout.trim(), result.stderr.split('AssertionError')[1]?.slice(0, 150));
      assert.equal(result.status, 1);
      assert.match(result.stderr, /AssertionError/);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
}
