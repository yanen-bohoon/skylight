import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createFakeProbeTransport, sampleDevice } from './logic-test-helpers.mjs';

const [, , payload, work, mode] = process.argv;
const { protectedProjects, packaged } = await import(new URL('app/shell-install.mjs', payload));
assert.equal(packaged, true);
if (mode === 'reject') {
  await assert.rejects(protectedProjects, /writable/);
} else {
  const { createMainHost } = await import(new URL('app/main.mjs', payload));
  const home = join(work, 'home');
  const devices = ['probe', 'serial', 'power', 'logic'].map((role, i) => ({
    role, online: true, clues: i ? {} : { probeRef: 'winusb:1209:0001:ABC123', profileRef: 'stm32u5a5' },
    evidence: { kind: 'usb-serial', serial: i ? 'UNIT00' + i : 'ABC123',
      identitySource: 'usb-descriptor-serial', vid: '1209', pid: '0001' },
  }));
  const version = 'v0.12.0';
  let reads = 0, opens = 0, interrupted = false;
  const closed = Promise.withResolvers();
  const host = await createMainHost({
    directory: home, home, instance: 'p7-' + process.pid, shellMode: 'auto',
    acquire: async () => ({ ok: true, mode: 'spawn', pid: process.pid, takeover: false }),
    launcherMigration: null, storageMigration: null,
    env: { SKYLIGHT_HOME: home, DSH_REAL_SERIAL_PORT: '__SKYLIGHT_CI_NO_DEVICE__',
      SKYLIGHT_BENCH_LIST: '1', SKYLIGHT_BENCH_RESOLVE: '1', SKYLIGHT_BENCH_BIND: '1',
      SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_OPENOCD_PATH: join(work, 'unused.exe'), SKYLIGHT_LOGIC_MCP: '1' },
    debugServiceOptions: {
      benchReadDeviceDirectory: async () => devices,
      benchIdentifyBackend: { version, zeroSideEffectVerified: true,
        start: () => ({ version, exited: Promise.resolve(true), killTree() {},
          read: () => ++reads === 1 ? '0x10000481' : '0x12345678 0x1 0x9abcdef0' }) },
      logicEnumerateDevices: async () => {
        if (opens) {
          writeFileSync(join(work, 'enumerating'), '');
          interrupted = await Promise.race([closed.promise, delay(5000, false, { ref: false })]);
        }
        return [sampleDevice()];
      },
      logicTransportFactory: async () => {
        opens++;
        const { transport } = createFakeProbeTransport();
        return { ...transport, close() { closed.resolve(true); return transport.close(); } };
      },
    },
  });
  try {
    const launch = await host.shellLaunch;
    assert.equal(launch?.ok, true, JSON.stringify(launch));
    const report = join(work, 'report');
    for (let i = 0; i < 600 && !existsSync(report); i++) await delay(50);
    assert.equal(readFileSync(report, 'utf8'), 'passed');
    const emergencyOnly = mode === 'stop-first';
    assert.equal(reads, emergencyOnly ? 0 : 2);
    assert.equal(opens, emergencyOnly ? 0 : 1);
    assert.equal(interrupted, !emergencyOnly);
    assert.equal(host.services.logic.sessions().length, 0);
    console.log('Protected Host + Rune private pipeline passed', mode);
  } finally { await host.dispose(); }
}
