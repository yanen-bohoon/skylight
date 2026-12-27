/**
 * DOT-007 既有调试测试夹具：给直接构造 `createDebugToolService` 或真实
 * `createHostServices` 的用例预置 Host 受信设备访问表（等价 Host 本地 root+shell
 * 管理面在测试开始前同步设备范围）。生产代码不读取本文件，也不提供默认放行。
 */
import { createDeviceAccessRegistry } from '../host/device-access-registry.js';
import { ROOT_SHELL_IDENTITY } from '../host/client-identity.js';

const upper = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim().toUpperCase() : null);

/** 由枚举探针构造完整受信设备引用（目标 MAC + 探针多字段绑定）。 */
export function accessRefFromProbe(probe, overrides = {}) {
  const targetMac = upper(overrides.mac ?? probe.mac ?? probe.serialNumber ?? probe.serial);
  if (targetMac === null) throw new TypeError('accessRefFromProbe requires a MAC-bearing probe');
  const probeSerial = upper(overrides.serialNumber ?? probe.serialNumber ?? probe.mac ?? probe.serial) ?? targetMac;
  return {
    deviceId: overrides.deviceId ?? `esp32s3:${targetMac}`,
    target: { kind: 'esp32s3', mac: targetMac },
    probe: {
      probeRef: probe.probeRef,
      kind: probe.kind,
      locator: probe.locator ?? probe.path,
      serialNumber: probeSerial,
      ...(typeof probe.vendorId === 'string' && probe.vendorId !== '' ? { vendorId: probe.vendorId } : {}),
      ...(typeof probe.productId === 'string' && probe.productId !== '' ? { productId: probe.productId } : {}),
      ...(typeof probe.pnpId === 'string' && probe.pnpId !== '' ? { pnpId: probe.pnpId } : {}),
      ...(typeof probe.stableId === 'string' && probe.stableId !== '' ? { stableId: probe.stableId } : {}),
    },
  };
}

export function jtagAccessRef(mac) {
  const normalized = upper(mac);
  return accessRefFromProbe({
    probeRef: `usb-jtag:${normalized}`,
    kind: 'usb-jtag',
    locator: `usb-jtag://303A:1001/${normalized}`,
    serialNumber: normalized,
    mac: normalized,
  });
}

/** 供 `createDebugToolService({ deviceAccess })` 直接使用的内存访问表。 */
export function createTestDeviceAccess({ devices, now = Date.now, grants = [] } = {}) {
  const document = { value: { version: 1, projects: {} } };
  const registry = createDeviceAccessRegistry({
    documentStore: {
      async read() { return document.value; },
      async write(next) { document.value = next; },
    },
    devices,
    now,
  });
  for (const grant of grants) {
    const refs = grant.refs ?? (grant.probes ?? []).map((probe) => accessRefFromProbe(probe));
    void registry
      .setProjectDeviceAccess(grant.projectKey, refs, grant.expectedRevision ?? 0, ROOT_SHELL_IDENTITY)
      .catch((error) => { queueMicrotask(() => { throw error; }); });
  }
  return registry;
}

/** 供真实 `createHostServices` 用例预置受信设备范围（等价 root+shell 管理面写入）。 */
export async function seedHostDeviceAccess(root, projectKey, probesOrRefs) {
  if (typeof root?.deviceAccess?.setProjectDeviceAccess !== 'function') {
    throw new TypeError('createHostServices must expose deviceAccess.setProjectDeviceAccess');
  }
  const refs = probesOrRefs.map((item) => (
    item !== null && typeof item === 'object' && item.target !== undefined && item.probe !== undefined
      ? item
      : accessRefFromProbe(item)
  ));
  return root.deviceAccess.setProjectDeviceAccess(projectKey, refs, 0, ROOT_SHELL_IDENTITY);
}
