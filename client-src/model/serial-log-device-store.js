// Persistent device list, separate from session history.
//
// A device is something you connect to (a COM port identity or an SSH
// endpoint). A history record is one session's log. They used to share a single
// store — 设备管理 was derived from history — so deleting a history row also
// forgot the device. They are different lifetimes: forgetting a past session
// must not make the device disappear from 设备管理.
import { DEFAULT_BAUD_RATE, DEVICE_STORAGE_KEY, DEVICE_STORE_LIMIT } from '../lib/settings-constants.js';
import { defaultSettingsStorage } from '../lib/settings-helpers.js';
import { textValue } from '../lib/values.js';

/**
 * A device record: the fields needed to show the row and reconnect to it.
 *
 * Deliberately no `lines`, `archivedAt` or `lastSessionId` — those belong to a
 * session, not to the device.
 */
export function normalizeDeviceEntry(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const key = textValue(value.key);
  if (key === '') return null;
  const transport = value.transport === 'ssh' ? value.transport : 'serial';
  const entry = {
    key,
    transport,
    label: textValue(value.label),
    name: textValue(value.name),
    deviceLabel: textValue(value.deviceLabel),
    projectKey: textValue(value.projectKey),
    dshSessionId: textValue(value.dshSessionId),
    createdAt: Number.isFinite(value.createdAt) ? value.createdAt : null,
    lastUsedAt: Number.isFinite(value.lastUsedAt) ? value.lastUsedAt : null,
  };
  if (transport === 'ssh') {
    entry.host = textValue(value.host);
    entry.user = textValue(value.user);
    entry.port = Number.isInteger(value.port) ? value.port : 22;
    entry.identityFile = textValue(value.identityFile);
    entry.profileId = textValue(value.profileId);
    entry.authMode = value.authMode === 'external'
      ? 'external'
      : (value.authMode === 'managed' || entry.profileId !== '' ? 'managed' : 'legacy');
    entry.terminal = value.terminal === true;
  } else {
    entry.path = textValue(value.path);
    entry.stableId = textValue(value.stableId);
    entry.baudRate = Number.isInteger(value.baudRate) && value.baudRate > 0 ? value.baudRate : DEFAULT_BAUD_RATE;
    entry.kind = value.kind === 'native' || value.kind === 'bridge' ? value.kind : 'unknown';
    entry.presencePolicy = value.presencePolicy === 'intermittent' ? 'intermittent' : 'strict';
    entry.dataBits = [5, 6, 7, 8].includes(value.dataBits) ? value.dataBits : 8;
    entry.parity = value.parity === 'even' || value.parity === 'odd' ? value.parity : 'none';
    entry.stopBits = value.stopBits === 2 ? 2 : 1;
    entry.flow = value.flow === 'rtscts' ? 'rtscts' : 'none';
    entry.rts = value.rts === true;
    entry.dtr = value.dtr === true;
    entry.autoReconnect = value.autoReconnect === true;
  }
  return Object.freeze(entry);
}

/**
 * 同一台串口设备的两种旧身份合成一条。
 *
 * 老记录只记得端口，key 是 `serial:COM20`；Host 报来稳定 ID 后，同一个端口变成
 * `serial:USB\VID_…`，于是设备管理里出现两条一模一样的行。合并规则必须窄，
 * 猜错比不并更糟：
 *
 * - 只并 `transport === 'serial'`、`path` 非空且相同的记录；
 * - 一条有稳定 ID、另一条没有，才算同一次「身份升级」；
 * - 两条都有稳定 ID 且不同 → 不并：可能换了芯片，那是另一台设备；
 * - 项目（或会话）归属不同且都非空 → 不并：并了会让另一个项目的设备列表凭空少一条。
 *
 * 合并后保留带稳定 ID 的那条：`key` 和稳定 ID 是能重新连上的身份；`lastUsedAt`
 * 取较新、`createdAt` 取最早，显示字段优先取最近一次连接看到的值（缺失再回落到
 * 另一条）。
 */
export function mergeDeviceEntries(entries) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter(entry => entry !== null && typeof entry === 'object');
  // 按端口分组：端口是两条记录之间唯一可核对的事实，稳定 ID 本身正是要合并掉的差异。
  const groups = new Map();
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
    if (entry.transport !== 'serial') continue;
    const path = textValue(entry.path);
    if (path === '') continue;
    const group = groups.get(path);
    if (group === undefined) groups.set(path, [index]);
    else group.push(index);
  }
  const replaced = new Map();
  const absorbed = new Set();
  for (const indices of groups.values()) {
    const stableIds = new Set(indices.map(index => textValue(list[index].stableId)).filter(id => id !== ''));
    if (stableIds.size !== 1) continue;
    const stableIndex = indices.find(index => textValue(list[index].stableId) !== '');
    const stable = list[stableIndex];
    const partners = indices.filter((index) => {
      const item = list[index];
      return textValue(item.stableId) === ''
        && sameScopeValue(item.projectKey, stable.projectKey)
        && sameScopeValue(item.dshSessionId, stable.dshSessionId);
    });
    if (partners.length === 0) continue;
    replaced.set(stableIndex, mergeSerialIdentity(stable, partners.map(index => list[index])));
    for (const index of partners) absorbed.add(index);
  }
  if (absorbed.size === 0) return list;
  const merged = [];
  for (let index = 0; index < list.length; index += 1) {
    if (absorbed.has(index)) continue;
    merged.push(replaced.get(index) ?? list[index]);
  }
  return merged;
}

/** 归属相同，或至少一侧没写过归属：只有这种组合并了不会把设备挪出别人的列表。 */
function sameScopeValue(left, right) {
  const first = textValue(left);
  const second = textValue(right);
  return first === second || first === '' || second === '';
}

function mergeSerialIdentity(stable, partners) {
  const sources = [stable, ...partners];
  // 显示字段按「最近用过」排序：合并后的行要像最新那次连接，而不是像最老的那条。
  const byRecency = [...sources].sort((left, right) => (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0));
  const display = (field) => {
    for (const source of byRecency) {
      const value = textValue(source[field]);
      if (value !== '') return value;
    }
    return '';
  };
  let lastUsedAt = null;
  let createdAt = null;
  for (const source of sources) {
    if (Number.isFinite(source.lastUsedAt)) {
      lastUsedAt = lastUsedAt === null ? source.lastUsedAt : Math.max(lastUsedAt, source.lastUsedAt);
    }
    if (Number.isFinite(source.createdAt)) {
      createdAt = createdAt === null ? source.createdAt : Math.min(createdAt, source.createdAt);
    }
  }
  return Object.freeze({
    ...stable,
    label: display('label'),
    name: display('name'),
    deviceLabel: display('deviceLabel'),
    projectKey: display('projectKey'),
    dshSessionId: display('dshSessionId'),
    lastUsedAt,
    createdAt,
  });
}

export class SerialLogDeviceStore {
  #storage;
  #entries = [];
  #initialized = false;

  constructor(storage = defaultSettingsStorage()) {
    this.#storage = storage ?? null;
    this.load();
  }

  load = () => {
    const storage = this.#storage;
    if (storage === null || typeof storage.getItem !== 'function') {
      this.#entries = [];
      this.#initialized = false;
      return this.#entries;
    }
    let raw;
    try {
      raw = storage.getItem(DEVICE_STORAGE_KEY);
    } catch {
      this.#entries = [];
      this.#initialized = false;
      return this.#entries;
    }
    // "Never written" and "written empty" are different: the first is a fresh
    // install that may seed from history, the second is a user who deleted
    // every device and must stay empty.
    this.#initialized = raw !== null && raw !== undefined;
    if (raw === null || raw === undefined || raw === '') {
      this.#entries = [];
      return this.#entries;
    }
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : [];
      const normalized = list.map(normalizeDeviceEntry).filter(Boolean);
      const merged = mergeDeviceEntries(normalized);
      this.#entries = merged.slice(0, DEVICE_STORE_LIMIT);
      // 旧版本把同一台设备按「端口」和「稳定 ID」各存了一条。只在这里迁移一次并写回：
      // 下次加载已无可并的记录（幂等），删除也只需要删掉剩下这一个 key，不会留幽灵。
      if (merged.length !== normalized.length) this.#persist();
    } catch {
      this.#entries = [];
    }
    return this.#entries;
  };

  list = () => this.#entries.slice();

  isInitialized = () => this.#initialized;

  remember = (value) => {
    const entry = normalizeDeviceEntry(value);
    if (entry === null) return null;
    // 运行期也要并：加载迁移只处理已经落盘的数据，之后 Host 仍可能先报「只有端口」
    // 再报稳定 ID，旧 key 会当场长回第二条。先并再截断，避免正好卡在限额边上拆开一对。
    this.#entries = mergeDeviceEntries([
      entry,
      ...this.#entries.filter(item => item.key !== entry.key),
    ]).slice(0, DEVICE_STORE_LIMIT);
    this.#persist();
    return entry;
  };

  remove = (key) => {
    if (typeof key !== 'string' || key === '') return false;
    const next = this.#entries.filter((entry) => entry.key !== key);
    if (next.length === this.#entries.length) return false;
    this.#entries = next;
    this.#persist();
    return true;
  };

  clear = () => {
    this.#entries = [];
    this.#persist();
  };

  #persist() {
    this.#initialized = true;
    const storage = this.#storage;
    if (storage === null || typeof storage.setItem !== 'function') return;
    try {
      storage.setItem(DEVICE_STORAGE_KEY, JSON.stringify(this.#entries));
    } catch {
      // The device list is best-effort; a full localStorage must not break the panel.
    }
  }
}
