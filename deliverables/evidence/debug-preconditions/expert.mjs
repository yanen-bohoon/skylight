import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = new URL('../../../', import.meta.url);
const input = new URL('deliverables/design-input/rereview-125/', root);
const dir = mkdtempSync(join(tmpdir(), 'offline-expert-'));
try {
  for (const name of ['review.test.mjs', 'split.test.mjs', 'budget.mjs']) {
    const script = readFileSync(new URL(name, input), 'utf8')
      // A restart releases the exclusive home lock before the next writer opens.
      .replace(' h2=makeHarness(', ' await h1.debugTools.dispose(); h2=makeHarness(')
      .replace(/^import \{ renderDeviceStatusSummary \} from .*;$/m, '')
      .replaceAll('file:///C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/', root.href)
      .replace(/const FIXTURE = '.*split-stop-fixture.mjs';/,
        'const FIXTURE = ' + JSON.stringify(fileURLToPath(new URL('split-stop-fixture.mjs', input))) + ';');
    writeFileSync(join(dir, name), script);
    const result = spawnSync(process.execPath, [join(dir, name)], { encoding: 'utf8' });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    if (result.status !== 0) process.exitCode = 1;
    if (name === 'budget.mjs' && JSON.parse(result.stdout).bytes !== 12286) process.exitCode = 1;
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
