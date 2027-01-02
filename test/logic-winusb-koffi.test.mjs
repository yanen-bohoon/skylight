import { test } from 'node:test';
import assert from 'node:assert/strict';
import koffi from 'koffi';
import { createWinUsbApi, enumerateLogicDevices } from '../host/logic-winusb-transport.js';
import { createWinUsbIoSession } from '../host/logic-winusb-io.js';
import { IF5_PATH_A } from './logic-test-helpers.mjs';

// Exercise the production declarations through Koffi, replacing all DLLs with
// in-memory callbacks. No native device functions are loaded or called.
function callbackModule(t, callbacks) {
  return {
    ...koffi,
    load: () => ({
      func(convention, name, result, args) {
        const callback = callbacks[name];
        if (!callback) return () => assert.fail('Unexpected call to ' + name);
        const proto = koffi.proto(convention, null, result, args);
        const address = koffi.register(callback, koffi.pointer(proto));
        t.after(() => koffi.unregister(address));
        return (...values) => koffi.call(address, proto, ...values);
      },
    }),
  };
}

test('WinUSB Koffi declarations marshal SetupAPI and interface handles offline', async (t) => {
  const guids = [];
  const enumerated = [];
  const policyHandles = [];
  const createFlags = [];
  const guidHex = (ptr) => Buffer.from(koffi.view(ptr, 16)).toString('hex');
  const path = Buffer.from(IF5_PATH_A + '\0', 'utf16le');
  const detailSize = koffi.sizeof('void*') === 8 ? 8 : 6;
  const reserved = detailSize === 8 ? 0x123456789abcdef0n : 123;
  const api = createWinUsbApi(callbackModule(t, {
    SetupDiGetClassDevsW(guid) {
      guids.push(guidHex(guid));
      return BigInt(guids.length);
    },
    SetupDiEnumDeviceInterfaces(set, device, guid, index, data) {
      enumerated.push([set, device, guidHex(guid), index, koffi.decode(data, 'uint32')]);
      if (set !== 1n || index !== 0) return false;
      koffi.encode(data, api.SP_DEVICE_INTERFACE_DATA, { Flags: 1, Reserved: reserved });
      return true;
    },
    SetupDiGetDeviceInterfaceDetailW(set, data, detail, size, required) {
      const info = koffi.decode(data, api.SP_DEVICE_INTERFACE_DATA);
      if (info.Flags !== 1 || info.Reserved !== reserved || koffi.decode(detail, 'uint32') !== detailSize) return false;
      koffi.encode(required, 'uint32', path.length + 4);
      if (size < path.length + 4) return false;
      path.copy(Buffer.from(koffi.view(detail, size)), 4);
      return true;
    },
    GetLastError: () => 122,
    SetupDiDestroyDeviceInfoList: () => true,
    CreateFileW(path, access, share, security, disposition, flags) {
      createFlags.push(flags);
      return 3n;
    },
    WinUsb_Initialize(handle, out) {
      koffi.encode(out, 'void*', 4n);
      return handle === 3n;
    },
    WinUsb_QueryInterfaceSettings(handle, alt, settings) {
      koffi.encode(settings, api.USB_INTERFACE_DESCRIPTOR, {
        bInterfaceNumber: 5, bInterfaceClass: 255, bNumEndpoints: 2,
      });
      return handle === 4n;
    },
    WinUsb_QueryPipe(handle, alt, index, pipe) {
      koffi.encode(pipe, api.WINUSB_PIPE_INFORMATION, {
        PipeId: [6, 134][index], PipeType: 2, MaximumPacketSize: 512,
      });
      return true;
    },
    WinUsb_GetDescriptor: () => false,
    WinUsb_SetPipePolicy(handle) { policyHandles.push(handle); return true; },
    WinUsb_Free: () => true,
    CloseHandle: () => true,
  }));

  await t.test('direct open receives the WinUsb_Initialize output handle', () => {
    const session = createWinUsbIoSession({ api, path: IF5_PATH_A });
    session.open();
    session.close();
    assert.deepEqual(createFlags.splice(0), [0x40000080]);
    assert.deepEqual(policyHandles, [4n, 4n]);
  });

  await t.test('enumeration passes both complete GUIDs and preserves interface data', async () => {
    const devices = await enumerateLogicDevices({ platform: 'win32', api });
    assert.deepEqual(createFlags, [0x40000080]);
    const if5 = '6af9eb56256d984d9f08b55f47d5ae1c';
    const usb = '10bfdca53065d211901f00c04fb951ed';
    const size = koffi.sizeof(api.SP_DEVICE_INTERFACE_DATA);
    assert.deepEqual(guids, [if5, usb]);
    assert.deepEqual(enumerated, [
      [1n, null, if5, 0, size], [1n, null, if5, 1, size], [2n, null, usb, 0, size],
    ]);
    assert.equal(devices[0].interfacePath, IF5_PATH_A);
    assert.deepEqual(devices[0].endpoints.map(e => e.address), [6, 134]);
  });

  await t.test('invalid device handles are never initialized or closed', async () => {
    for (const handle of [-1n, BigInt.asUintN(koffi.sizeof('void*') * 8, -1n)]) {
      const calls = [];
      const invalid = {
        ...api,
        SetupDiGetClassDevsW: () => 1n,
        CreateFileW: () => handle,
        WinUsb_Initialize: () => calls.push('initialize'),
        CloseHandle: () => calls.push('close'),
      };
      const devices = await enumerateLogicDevices({ platform: 'win32', api: invalid });
      assert.deepEqual(devices, [{ interfacePath: IF5_PATH_A, serialNumber: null }]);
      const session = createWinUsbIoSession({ api: invalid, path: IF5_PATH_A });
      assert.throws(() => session.open(), { code: 'LOGIC_OPEN_FAILED', reason: 'create-file-failed' });
      assert.deepEqual(calls, []);
    }
  });

  await t.test('failed initialization only closes the device handle', () => {
    const calls = [];
    const session = createWinUsbIoSession({
      path: IF5_PATH_A,
      api: {
        ...api,
        WinUsb_Initialize: () => false,
        WinUsb_Free: () => calls.push('free'),
        CloseHandle: handle => { calls.push(handle); return true; },
      },
    });
    assert.throws(() => session.open(), { code: 'LOGIC_WINUSB_INIT_FAILED' });
    assert.deepEqual(calls, [3n]);
  });

  await t.test('undersized detail lengths are rejected without retrying', async () => {
    for (const length of [1, detailSize - 1]) {
      let calls = 0;
      const invalid = {
        ...api,
        SetupDiGetClassDevsW: () => 1n,
        SetupDiGetDeviceInterfaceDetailW(set, data, detail, size, required) {
          calls++;
          required[0] = length;
          return false;
        },
      };
      assert.deepEqual(await enumerateLogicDevices({ platform: 'win32', api: invalid }), []);
      assert.equal(calls, 2); // One attempt per GUID.
    }
  });
});

test('successive enumerations bind Koffi again and skip invalid information sets', async (t) => {
  let lookups = 0;
  const calls = [];
  const koffiModule = callbackModule(t, {
    SetupDiGetClassDevsW: () => { lookups++; return -1n; },
    SetupDiEnumDeviceInterfaces: () => { calls.push('enum'); return false; },
    SetupDiDestroyDeviceInfoList: () => { calls.push('destroy'); return true; },
    GetLastError: () => 259,
  });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await enumerateLogicDevices({ platform: 'win32', koffiModule }), []);
  }
  assert.equal(lookups, 4);
  assert.deepEqual(calls, []);
});
