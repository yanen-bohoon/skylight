import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { listPorts } from './port-catalog.js';
import { parseUsbInstanceId, queryWindowsPnp, resolveWindowsProbePlan } from './debug-probe-pnp.js';
import { cmsisDapV2ProbeRefOf } from './probe-registry.js';
import { SKYLIGHT_DEVICE } from './logic-contract.js';
import { normalizeSerialNumber } from './logic-sky-adapter.js';
import { EMK850_PROFILE, descriptorMatchesProfile, normalizePowerDevice } from './power-emk850-adapter.js';

// Both transport enumerators open handles to read descriptors. Ask Windows only
// for present interfaces, then verify their parent through the existing PnP reader.
async function listSkyInterfaces(signal) {
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $ids = @(Get-PnpDevice -PresentOnly | Where-Object {
      $_.InstanceId -match '^USB\\VID_1209&PID_0001&MI_(00|05)\\' -and $_.Status -eq 'OK'
    } | ForEach-Object { $_.InstanceId })
    ConvertTo-Json -InputObject $ids -Compress`;
  const { stdout } = await promisify(execFile)(
    join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { signal, windowsHide: true, timeout: 4000, maxBuffer: 65536 },
  );
  return JSON.parse(stdout);
}

function requireObservation(valid) {
  if (!valid) throw new Error('Incomplete bench device enumeration');
}

function pnpEvidence(serial, { vendorId, productId }, identitySource = 'pnp-serial-verified') {
  return { kind: 'pnp-serial', identitySource, serial, vendorId, productId };
}

function skyObservation(id, row) {
  const child = parseUsbInstanceId(id);
  const parent = parseUsbInstanceId(row?.parent);
  const info = row?.parentInfo;
  const key = id.toUpperCase();
  requireObservation(child && ['00', '05'].includes(child.mi)
    && child.vendorId === SKYLIGHT_DEVICE.vendorId && child.productId === SKYLIGHT_DEVICE.productId
    && row?.exists === true && row.instanceId.toUpperCase() === key && row.reportedInstanceId.toUpperCase() === key
    && parent && !parent.isInterface && parent.vendorId === child.vendorId && parent.productId === child.productId
    && info?.instanceId.toUpperCase() === row.parent.toUpperCase()
    && info.busRelations.filter(value => value.toUpperCase() === key).length === 1
    && row.containerId && row.containerId.toUpperCase() === info.containerId.toUpperCase());
  const serial = normalizeSerialNumber(parent.suffix);
  const debug = child.mi === '00';
  const clues = { pnpId: id, containerId: row.containerId };
  if (debug && serial) clues.probeRef = cmsisDapV2ProbeRefOf({ vid: child.vendorId, pid: child.productId, serial });
  return { channel: debug ? 'debug' : 'logic', online: true, clues,
    evidence: serial ? pnpEvidence(serial, child) : null };
}

export function createBenchDeviceDirectory({
  listSerial, platform = process.platform, listSky = listSkyInterfaces,
  queryPnp = queryWindowsPnp, powerProfile = EMK850_PROFILE,
}) {
  return async ({ signal } = {}) => {
    signal?.throwIfAborted();
    // The Host port catalog accepts Windows COM paths only.
    if (platform !== 'win32') return { interfaces: [] };
    const [raw, ids] = await Promise.all([listSerial(), listSky(signal)]);
    signal?.throwIfAborted();
    requireObservation(Array.isArray(raw) && Array.isArray(ids));
    requireObservation(new Set(ids.map(id => id.toUpperCase())).size === ids.length);
    const ports = await listPorts({ list: () => raw, signal });
    const devices = raw.map(normalizePowerDevice);
    requireObservation(devices.every(Boolean));
    const byPath = new Map(devices.map(device => [device.canonicalPath, device]));
    requireObservation(byPath.size === raw.length);
    const power = devices.filter(device => device.vendorId === powerProfile.deviceMatch.vendorId
      && device.productId === powerProfile.deviceMatch.productId && device.pnpId);
    const requests = [...ids, ...power.map(device => device.pnpId)];
    const [rows, esp] = await Promise.all([
      requests.length ? queryPnp(requests, { timeoutMs: 4000 }) : [],
      resolveWindowsProbePlan({
        ports, queryTimeoutMs: 4000,
        async queryPnp(requested, options) {
          // The debug planner can return partial results. Directory snapshots
          // require one present interface per request, regardless of row order.
          const pending = new Set(requested.map(id => id.toUpperCase()));
          requireObservation(pending.size === requested.length);
          const reply = await queryPnp(requested, options);
          const rows = Array.isArray(reply) ? reply : reply?.interfaces;
          requireObservation(Array.isArray(rows));
          for (const row of rows) {
            const key = row?.instanceId?.toUpperCase();
            requireObservation(row?.exists === true && pending.delete(key)
              && row.reportedInstanceId?.toUpperCase() === key);
          }
          requireObservation(pending.size === 0);
          return rows;
        },
      }),
    ]);
    signal?.throwIfAborted();
    requireObservation(Array.isArray(rows) && rows.length === requests.length && !esp?.failed);
    const interfaces = ids.map((id, index) => skyObservation(id, rows[index]));
    for (const { path, mac, composite } of esp?.resolved ?? []) {
      interfaces.push({ channel: 'debug', online: true,
        clues: { comPort: path, pnpId: composite.jtagInterfaceId, probeRef: 'usb-serial:' + path },
        evidence: { kind: 'usb-mac', identitySource: 'usb-mac', mac } });
    }
    for (const port of ports) {
      const device = byPath.get(port.path.toUpperCase());
      const parsed = parseUsbInstanceId(port.pnpId);
      const clues = { comPort: port.path, pnpId: port.pnpId };
      const match = esp?.resolved.find(entry => entry.path === port.path);
      let evidence = null;
      if (match) {
        evidence = { kind: 'usb-mac', identitySource: 'usb-mac', mac: match.mac };
      } else if (parsed && !parsed.isInterface && parsed.vendorId === port.vendorId
        && parsed.productId === port.productId && !parsed.suffix.includes('&')
        && (!port.serialNumber || port.serialNumber.toUpperCase() === parsed.suffix.toUpperCase())) {
        evidence = pnpEvidence(parsed.suffix, parsed);
      }
      const index = power.indexOf(device);
      if (index >= 0) {
        const row = rows[ids.length + index];
        requireObservation(row?.exists && row.reportedInstanceId.toUpperCase() === port.pnpId.toUpperCase()
          && row.instanceId.toUpperCase() === port.pnpId.toUpperCase());
        device.descriptions.push(row.busReportedDeviceDesc);
      }
      if (descriptorMatchesProfile(device, powerProfile)) {
        interfaces.push({ channel: 'power', online: true, clues,
          evidence: evidence?.kind === 'pnp-serial' ? pnpEvidence(evidence.serial, parsed, 'emk-pnp-serial') : null });
      } else {
        interfaces.push({ channel: 'serial', online: true, clues, evidence });
      }
    }
    return { interfaces };
  };
}
