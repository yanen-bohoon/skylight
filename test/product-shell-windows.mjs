// Explicit offline Windows acceptance. Run with a local Rune checkout, cargo
// cache and administrative rights to create a disposable, protected payload.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

assert.equal(process.platform, 'win32');
const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'rune-accept-')));
const pkg = mkdtempSync('C:\\Rune-accept-');
try {
  const app = 'deliverables/rune-prototype/app';
  const build = join(work, app);
  cpSync(app, build, { recursive: true });
  cpSync('build/icon.ico', join(work, 'build/icon.ico'));
  const manifest = join(build, 'Cargo.toml');
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('../.rune/crates/rune',
    resolve(app, '../.rune/crates/rune').replaceAll('\\', '/')));
  writeFileSync(manifest, '\n[[bin]]\nname = "rune-shell-acceptance"\npath = "src/main.rs"\n', { flag: 'a' });
  const main = join(build, 'src/main.rs');
  const source = readFileSync(main, 'utf8');
  const marker = 'let _ = rune::set_app_icon';
  assert.ok(source.includes(marker));
  writeFileSync(main, source.replace(marker, String.raw`
    std::panic::set_hook(Box::new(|info| {
        let _ = std::fs::write("REPORT", info.to_string());
    }));
    crate::bench::exercise();
    std::fs::write("REPORT", "passed").unwrap();
    return;
    `.replaceAll('"REPORT"', JSON.stringify(join(work, 'report'))) + marker));
  writeFileSync(join(build, 'src/bench.rs'), '\n' + readFileSync('test/product-shell-client.rs'), { flag: 'a' });
  execFileSync('cargo', ['rustc', '--locked', '--offline', '--bin', 'rune-shell-acceptance', '--', '-C', 'link-arg=/DEBUG:NONE'], { cwd: build, stdio: 'inherit' });
  const target = resolve(process.env.CARGO_TARGET_DIR ?? join(build, 'target'));
  execFileSync('icacls', [pkg, '/inheritance:r', '/grant:r',
    '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX']);
  const payload = join(pkg, 'payload');
  mkdirSync(payload);
  const node = join(payload, 'runtime/node.exe');
  cpSync(process.execPath, node);
  cpSync(join(target, 'debug/rune-shell-acceptance.exe'), join(payload, '明窗.exe'));
  for (const dir of ['app', 'host', 'mcp', 'package.json']) cpSync(dir, join(payload, dir), { recursive: true });
  const packages = JSON.parse(readFileSync('package-lock.json')).packages;
  for (const [path, dep] of Object.entries(packages)) {
    if (!path.startsWith('node_modules/') || dep.dev || dep.optional && !existsSync(path) || dep.os && !dep.os.includes('win32')
        || dep.cpu && !dep.cpu.includes('x64')) continue;
    cpSync(path, join(payload, path), { recursive: true });
  }
  writeFileSync(join(payload, 'projects.json'), JSON.stringify({ version: 1,
    projects: { lab: { key: 'lab', name: 'Lab', folders: [work] } } }));
  const run = mode => execFileSync(node, ['test/product-shell-host.mjs', pathToFileURL(payload + '/').href, work, mode],
    { stdio: 'inherit', timeout: 180000 });
  const registry = join(payload, 'projects.json');
  execFileSync('icacls', [registry, '/grant', '*S-1-5-32-545:M']);
  run('reject');
  execFileSync('icacls', [registry, '/reset']);
  run('exercise');
  rmSync(join(work, 'report'));
  writeFileSync(join(work, 'stop-first'), '');
  run('stop-first');
} finally {
  for (const dir of [work, pkg]) rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
}
