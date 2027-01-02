// Explicit offline Windows acceptance. Run with a local Rune checkout, cargo
// cache and a disposable copy of the runtime layout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

assert.equal(process.platform, 'win32');
const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'rune-accept-')));
const pkg = work;
try {
  const app = 'deliverables/rune-prototype/app';
  const messages = execFileSync('cargo', [
    'rustc', '--bin', 'rune-skylight-prototype', '--locked', '--offline', '--message-format=json',
    '--', '--cfg', 'test',
  ], { cwd: app, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const binary = messages.trim().split(/\r?\n/).map(line => JSON.parse(line))
    .find(msg => msg.target?.name === 'rune-skylight-prototype' && msg.executable);
  assert.ok(binary, 'Cargo must produce the Rune test binary');
  const payload = join(pkg, 'payload');
  mkdirSync(payload);
  const node = join(payload, 'runtime/node.exe');
  cpSync(process.execPath, node);
  cpSync(binary.executable, join(payload, '明窗.exe'));
  for (const dir of ['app', 'host', 'mcp', 'package.json']) cpSync(dir, join(payload, dir), { recursive: true });
  const packages = JSON.parse(readFileSync('package-lock.json')).packages;
  for (const [path, dep] of Object.entries(packages)) {
    if (!path.startsWith('node_modules/') || dep.dev || dep.optional && !existsSync(path) || dep.os && !dep.os.includes('win32')
        || dep.cpu && !dep.cpu.includes('x64')) continue;
    cpSync(path, join(payload, path), { recursive: true });
  }
  const run = mode => execFileSync(node, ['test/product-shell-host.mjs', pathToFileURL(payload + '/').href, work, mode],
    { stdio: 'inherit', timeout: 180000 });
  run('exercise');
  rmSync(join(work, 'report'));
  writeFileSync(join(work, 'stop-first'), '');
  run('stop-first');
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 10 });
}
