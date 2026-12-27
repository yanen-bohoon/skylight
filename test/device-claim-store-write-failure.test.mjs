/**
 * DeviceClaimStore 写失败回归：真实 JsonFileDocumentStore + 临时目录离线验证。
 *
 * 写盘失败时，同实例读回、原始存储与冷启动必须一致：未落盘认领不能留在内存缓存里，
 * 既有认领也不能被未落盘更新/观察污染；部分写导致的损坏必须 fail-closed。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  chmod as realChmod,
  mkdir as realMkdir,
  mkdtemp,
  readFile as realReadFile,
  rename as realRename,
  rm as realRm,
  writeFile as realWriteFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSshStorage } from '../host/ssh-storage.js';
import { createDeviceClaimStore } from '../host/device-claim-store.js';

const T0 = 1_760_000_000_000;
const PROJECT = 'write-failure-project';
const MAC_A = 'CC:68:C7:8D:B4:0C';
const MAC_B = 'AA:BB:CC:DD:EE:0B';
const DEVICE_A = `esp32s3:${MAC_A}`;
const DEVICE_B = `esp32s3:${MAC_B}`;
const PROBE_A = `usb-jtag:${MAC_A}`;
const PROBE_B = `usb-jtag:${MAC_B}`;

const probe = (mac, probeRef, locator = `usb-jtag://303A:1001/${mac}`) => ({
  probeRef,
  kind: 'usb-jtag',
  locator,
  serialNumber: mac,
  mac,
});

const writeFailure = (error) => error?.code === 'host/internal'
  && error?.message === '设备认领写入失败'
  && error?.details?.reason === 'device-claim-write-failed';

const readFailure = (error) => error?.code === 'host/internal'
  && error?.message === '设备认领存储不可用'
  && error?.details?.reason === 'device-claim-read-failed';

/** 真实文件系统外包一层可控故障：writeFile 失败或 rename 阶段部分写入后失败。 */
function createFaultingFileSystem() {
  const state = { mode: 'none', pending: 0 };
  return {
    fs: {
      readFile: (...args) => realReadFile(...args),
      writeFile: (...args) => {
        if (state.pending > 0 && state.mode === 'write-file') {
          state.pending -= 1;
          const error = new Error('injected write failure');
          error.code = 'EACCES';
          return Promise.reject(error);
        }
        return realWriteFile(...args);
      },
      rename: async (from, to) => {
        if (state.pending > 0 && state.mode === 'partial-rename') {
          state.pending -= 1;
          const text = await realReadFile(from, 'utf8');
          await realWriteFile(to, text.slice(0, Math.max(1, Math.floor(text.length / 2))), 'utf8');
          await realRm(from, { force: true });
          const error = new Error('injected partial write failure');
          error.code = 'EIO';
          throw error;
        }
        return realRename(from, to);
      },
      mkdir: (...args) => realMkdir(...args),
      chmod: (...args) => realChmod(...args),
    },
    arm(mode) {
      state.mode = mode;
      state.pending = 1;
    },
    disarm() {
      state.mode = 'none';
      state.pending = 0;
    },
    failuresLeft() {
      return state.pending;
    },
  };
}

async function createSandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'claim-write-failure-'));
  const fileSystem = createFaultingFileSystem();
  const clock = { value: T0 };
  t.after(async () => {
    await realRm(dir, { recursive: true, force: true }).catch(() => {});
    await realChmod(dir, 0o755).catch(() => {});
  });
  const storage = () => createSshStorage({ dataDir: dir, fileSystem: fileSystem.fs });
  const makeStore = () => createDeviceClaimStore({
    documentStore: storage().deviceClaims,
    now: () => clock.value,
  });
  return { dir, fileSystem, clock, storage, makeStore };
}

async function readClaimsFile(dir) {
  return JSON.parse(await realReadFile(join(dir, 'device-claims.json'), 'utf8'));
}

test('写失败回归：首次认领写盘失败后同实例、原始存储与冷启动都读不到', async (t) => {
  const sandbox = await createSandbox(t);
  const store = sandbox.makeStore();
  assert.equal(await store.get(PROJECT, DEVICE_A), null, '预热空文档缓存');

  sandbox.fileSystem.arm('write-file');
  await assert.rejects(
    store.claimDevice({ projectKey: PROJECT, deviceId: DEVICE_A, probe: probe(MAC_A, PROBE_A), at: T0 }),
    writeFailure,
    '写失败必须返回设备认领写入失败',
  );
  assert.equal(sandbox.fileSystem.failuresLeft(), 0, '故障注入必须被真实写路径消耗');

  assert.equal(await store.get(PROJECT, DEVICE_A), null, '同实例不得读到未落盘认领');
  assert.deepEqual(await store.list(PROJECT), [], '同实例列表不得包含未落盘认领');
  assert.deepEqual(
    await store.snapshot(),
    { version: 1, nextClaimSeq: 1, projects: {}, pending: [] },
    '同实例快照不得推进 nextClaimSeq 或包含未落盘认领',
  );
  assert.equal(await sandbox.storage().deviceClaims.read(), undefined, '原始存储没有认领文档');
  assert.equal(existsSync(join(sandbox.dir, 'device-claims.json')), false, '磁盘上不得生成认领文件');

  const cold = sandbox.makeStore();
  assert.equal(await cold.get(PROJECT, DEVICE_A), null, '冷启动读不到未落盘认领');
  assert.deepEqual(
    await cold.snapshot(),
    { version: 1, nextClaimSeq: 1, projects: {}, pending: [] },
    '冷启动快照必须与原始存储一致',
  );

  sandbox.fileSystem.disarm();
  sandbox.clock.value = T0 + 1000;
  const retried = await store.claimDevice({
    projectKey: PROJECT,
    deviceId: DEVICE_A,
    probe: probe(MAC_A, PROBE_A),
    at: sandbox.clock.value,
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.created, true, '失败未落盘，恢复后重试必须走首次创建');
  assert.equal(retried.claim.firstClaimedAt, T0 + 1000, '首次认领时间应为重试成功时间');
  const disk = await readClaimsFile(sandbox.dir);
  assert.equal(disk.projects[PROJECT][DEVICE_A].firstClaimedAt, T0 + 1000);
  assert.equal(disk.nextClaimSeq, 2);
});

test('写失败回归：已有认领时新认领写失败不污染同实例缓存，与原始存储/冷启动一致', async (t) => {
  const sandbox = await createSandbox(t);
  const seed = sandbox.makeStore();
  const seeded = await seed.claimDevice({
    projectKey: PROJECT,
    deviceId: DEVICE_A,
    probe: probe(MAC_A, PROBE_A),
    at: T0,
  });
  assert.equal(seeded.created, true);
  const persistedBefore = await readClaimsFile(sandbox.dir);

  const store = sandbox.makeStore();
  const beforeA = await store.get(PROJECT, DEVICE_A);
  assert.ok(beforeA, '冷启动应读到既有认领');
  sandbox.clock.value = T0 + 5000;
  sandbox.fileSystem.arm('write-file');
  await assert.rejects(
    store.claimDevice({ projectKey: PROJECT, deviceId: DEVICE_B, probe: probe(MAC_B, PROBE_B), at: sandbox.clock.value }),
    writeFailure,
  );

  assert.equal(await store.get(PROJECT, DEVICE_B), null, '同实例不得读到未落盘的新认领 B');
  assert.deepEqual(await store.get(PROJECT, DEVICE_A), beforeA, '既有认领 A 不得变化');
  assert.deepEqual(await store.snapshot(), persistedBefore, '同实例快照必须保持已落盘状态与 nextClaimSeq');
  assert.deepEqual(await sandbox.storage().deviceClaims.read(), persistedBefore, '原始存储必须未变化');
  assert.deepEqual(await readClaimsFile(sandbox.dir), persistedBefore, '磁盘文件必须未变化');

  const cold = sandbox.makeStore();
  assert.equal(await cold.get(PROJECT, DEVICE_B), null);
  assert.deepEqual(await cold.snapshot(), persistedBefore, '冷启动必须与原始存储一致');

  sandbox.fileSystem.disarm();
  sandbox.clock.value = T0 + 6000;
  const retried = await store.claimDevice({
    projectKey: PROJECT,
    deviceId: DEVICE_B,
    probe: probe(MAC_B, PROBE_B),
    at: sandbox.clock.value,
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.created, true);
  assert.equal(retried.claim.claimSeq, 2);
  assert.equal(retried.claim.firstClaimedAt, T0 + 6000);
  const disk = await readClaimsFile(sandbox.dir);
  assert.equal(disk.nextClaimSeq, 3);
  assert.equal(disk.projects[PROJECT][DEVICE_A].firstClaimedAt, T0);
  assert.equal(disk.projects[PROJECT][DEVICE_B].firstClaimedAt, T0 + 6000);
});

test('写失败回归：既有认领更新写失败后同实例保留旧端点/时间，重试成功才生效', async (t) => {
  const sandbox = await createSandbox(t);
  const originalLocator = 'usb-jtag://303A:1001/ORIGINAL';
  const updatedLocator = 'usb-jtag://303A:1001/UPDATED';
  const seed = sandbox.makeStore();
  await seed.claimDevice({
    projectKey: PROJECT,
    deviceId: DEVICE_A,
    probe: probe(MAC_A, PROBE_A, originalLocator),
    at: T0,
  });
  const persistedBefore = await readClaimsFile(sandbox.dir);

  const store = sandbox.makeStore();
  const beforeA = await store.get(PROJECT, DEVICE_A);
  assert.equal(beforeA.endpoints[0].locator, originalLocator);
  sandbox.clock.value = T0 + 9000;
  sandbox.fileSystem.arm('write-file');
  await assert.rejects(
    store.claimDevice({
      projectKey: PROJECT,
      deviceId: DEVICE_A,
      probe: probe(MAC_A, PROBE_A, updatedLocator),
      at: sandbox.clock.value,
    }),
    writeFailure,
  );

  const sameA = await store.get(PROJECT, DEVICE_A);
  assert.deepEqual(sameA, beforeA, '同实例读回不得带未落盘的 lastSeenAt/端点更新');
  assert.equal(sameA.lastSeenAt, T0);
  assert.equal(sameA.endpoints[0].locator, originalLocator);
  assert.deepEqual(await store.snapshot(), persistedBefore);
  assert.deepEqual(await readClaimsFile(sandbox.dir), persistedBefore);

  const cold = sandbox.makeStore();
  assert.deepEqual(await cold.get(PROJECT, DEVICE_A), beforeA, '冷启动必须与原始存储一致');

  sandbox.fileSystem.disarm();
  sandbox.clock.value = T0 + 10_000;
  const retried = await store.claimDevice({
    projectKey: PROJECT,
    deviceId: DEVICE_A,
    probe: probe(MAC_A, PROBE_A, updatedLocator),
    at: sandbox.clock.value,
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.created, false);
  assert.equal(retried.claim.firstClaimedAt, T0, '重试不得覆盖首次认领时间');
  assert.equal(retried.claim.lastSeenAt, T0 + 10_000);
  assert.equal(retried.claim.endpoints[0].locator, updatedLocator);
  const disk = await readClaimsFile(sandbox.dir);
  assert.equal(disk.projects[PROJECT][DEVICE_A].firstClaimedAt, T0);
  assert.equal(disk.projects[PROJECT][DEVICE_A].lastSeenAt, T0 + 10_000);
  assert.equal(disk.projects[PROJECT][DEVICE_A].endpoints[0].locator, updatedLocator);
});

test('写失败回归：换板预检 pending 写失败不留在缓存，恢复后重试才落盘', async (t) => {
  const sandbox = await createSandbox(t);
  const seed = sandbox.makeStore();
  await seed.claimDevice({
    projectKey: PROJECT,
    deviceId: DEVICE_A,
    probe: probe(MAC_A, PROBE_A),
    at: T0,
  });
  const persistedBefore = await readClaimsFile(sandbox.dir);

  const store = sandbox.makeStore();
  await store.get(PROJECT, DEVICE_A);
  sandbox.clock.value = T0 + 7000;
  sandbox.fileSystem.arm('write-file');
  await assert.rejects(
    store.checkProbeIdentity({
      projectKey: PROJECT,
      deviceId: DEVICE_B,
      probe: probe(MAC_B, PROBE_A),
      at: sandbox.clock.value,
    }),
    writeFailure,
  );

  assert.deepEqual((await store.snapshot()).pending, [], '同实例不得缓存未落盘 pending 观察');
  assert.deepEqual(await store.snapshot(), persistedBefore);
  assert.deepEqual((await readClaimsFile(sandbox.dir)).pending, [], '磁盘不得有未落盘 pending');
  assert.deepEqual((await sandbox.makeStore().snapshot()).pending, [], '冷启动不得看到未落盘 pending');

  sandbox.fileSystem.disarm();
  sandbox.clock.value = T0 + 8000;
  const retried = await store.checkProbeIdentity({
    projectKey: PROJECT,
    deviceId: DEVICE_B,
    probe: probe(MAC_B, PROBE_A),
    at: sandbox.clock.value,
  });
  assert.equal(retried.ok, false, '未记录的换板预检重试必须重新判定为 identity-changed');
  assert.equal(retried.identityChanged, true);
  assert.equal(retried.reason, 'identity-changed');
  assert.equal(retried.pending, true);
  assert.equal(retried.evidence.observedAt, T0 + 8000);
  const disk = await readClaimsFile(sandbox.dir);
  assert.equal(disk.pending.length, 1);
  assert.equal(disk.pending[0].deviceId, DEVICE_B);
  assert.equal(disk.pending[0].observedAt, T0 + 8000);

  const cold = sandbox.makeStore();
  const repeated = await cold.checkProbeIdentity({
    projectKey: PROJECT,
    deviceId: DEVICE_B,
    probe: probe(MAC_B, PROBE_A),
    at: T0 + 9000,
  });
  assert.equal(repeated.ok, true);
  assert.equal(repeated.pending, true);
  assert.equal(repeated.identityChanged, false);
  assert.equal(repeated.evidence.observedAt, T0 + 8000, '冷启动必须读到已落盘 pending');
});

test('写失败回归：部分写损坏后同实例读回与原始存储/冷启动同样 fail-closed', async (t) => {
  const sandbox = await createSandbox(t);
  const seed = sandbox.makeStore();
  await seed.claimDevice({
    projectKey: PROJECT,
    deviceId: DEVICE_A,
    probe: probe(MAC_A, PROBE_A),
    at: T0,
  });

  const store = sandbox.makeStore();
  assert.ok(await store.get(PROJECT, DEVICE_A), '先加载既有文档');
  sandbox.clock.value = T0 + 11_000;
  sandbox.fileSystem.arm('partial-rename');
  await assert.rejects(
    store.claimDevice({ projectKey: PROJECT, deviceId: DEVICE_B, probe: probe(MAC_B, PROBE_B), at: sandbox.clock.value }),
    writeFailure,
  );

  await assert.rejects(
    sandbox.storage().deviceClaims.read(),
    (error) => error?.code === 'ssh/storage-corrupt',
    '原始存储必须暴露部分写损坏',
  );
  await assert.rejects(store.get(PROJECT, DEVICE_A), readFailure, '同实例不得回退到旧缓存而掩盖损坏');
  await assert.rejects(store.snapshot(), readFailure);
  const cold = sandbox.makeStore();
  await assert.rejects(cold.get(PROJECT, DEVICE_A), readFailure, '冷启动同样 fail-closed');
  await assert.rejects(cold.snapshot(), readFailure);
});
