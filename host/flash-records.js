/**
 * 第二阶段：持久烧录记录（FlashRecord）存储。
 *
 * 与 `host-audit.js` 的分工：审计（host-audit.json）只记“谁在何时对哪个会话做了
 * 烧录动作”；这里记完整的固件指纹与四轴结果，供 `serial_flash` 的 `history` 动作
 * 与第三阶段跨周期报告读取。环形有界（默认 500 条），沿用 `JsonFileDocumentStore`
 * 的原子写与 0600 权限模式，Host 重启后仍可读；同一固件 SHA 多次烧录保留多条。
 *
 * 记录只收白名单字段，任何宿主路径都不进持久化与 MCP 载荷。
 */

export const FLASH_RECORDS_FILENAME = 'flash-records.json';
export const FLASH_RECORD_RING_SIZE = 500;

function emptyDocument() {
  return { version: 1, records: [] };
}

function assertDocumentShape(document) {
  if (document === null || typeof document !== 'object'
    || document.version !== 1 || !Array.isArray(document.records)) {
    return emptyDocument();
  }
  return {
    version: 1,
    records: document.records
      .filter((record) => record !== null && typeof record === 'object')
      .slice(-FLASH_RECORD_RING_SIZE),
  };
}

function normalizeLimit(value) {
  if (!Number.isInteger(value) || value <= 0) return 50;
  return Math.min(value, 200);
}

/**
 * 记录存储。`documentStore` 缺席时退化为有界内存存储（单元测试直接构造
 * `createSerialFlashTool` 时仍可查同进程内历史；生产装配始终注入文件存储）。
 */
export class FlashRecordStore {
  #documents;
  #queue = Promise.resolve();
  #memory = [];

  /**
   * @param {{ documentStore?: { read: () => Promise<object | undefined>, write: (value: object) => Promise<void> } | null,
   *   maxRecords?: number }} [options]
   */
  constructor({ documentStore = null, maxRecords = FLASH_RECORD_RING_SIZE } = {}) {
    this.#documents = documentStore !== null && typeof documentStore === 'object'
      && typeof documentStore.read === 'function' && typeof documentStore.write === 'function'
      ? documentStore
      : null;
    this.maxRecords = Number.isInteger(maxRecords) && maxRecords > 0 ? maxRecords : FLASH_RECORD_RING_SIZE;
  }

  async #load() {
    if (this.#documents === null) {
      return { version: 1, records: this.#memory.slice(-this.maxRecords) };
    }
    let document;
    try {
      document = await this.#documents.read();
    } catch {
      return emptyDocument();
    }
    return document === undefined ? emptyDocument() : assertDocumentShape(document);
  }

  async #save(document) {
    if (this.#documents === null) {
      this.#memory = document.records.slice(-this.maxRecords);
      return;
    }
    await this.#documents.write(document);
  }

  /**
   * 追加一条记录（串行化，环形裁剪）。写盘失败抛错；调用方决定是否吞掉
   * （烧录已经发生，记录失败不能把已执行结果翻成失败）。
   *
   * @param {object} record 已由调用方归一化、不含宿主路径的 FlashRecord
   * @returns {Promise<object>}
   */
  async append(record) {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw new TypeError('FlashRecord must be an object');
    }
    const operation = async () => {
      const document = await this.#load();
      document.records.push({ ...record });
      if (document.records.length > this.maxRecords) {
        document.records.splice(0, document.records.length - this.maxRecords);
      }
      await this.#save(document);
      return { ...record };
    };
    this.#queue = this.#queue.then(operation, operation);
    return this.#queue;
  }

  /** 尽力而为的追加：写盘失败返回 null，不影响已发生的烧录结果。 */
  async appendBestEffort(record) {
    try {
      return await this.append(record);
    } catch {
      return null;
    }
  }

  /**
   * 按项目作用域查询烧录记录（最新在前）。
   *
   * @param {{ projectKey: string, sessionId?: string | null, stableId?: string | null, limit?: number }} query
   * @returns {Promise<{ records: object[], total: number, truncated: boolean }>}
   */
  async list({ projectKey, sessionId = null, stableId = null, limit = 50 } = {}) {
    if (typeof projectKey !== 'string' || projectKey === '') {
      return { records: [], total: 0, truncated: false };
    }
    let document;
    try {
      document = await this.#load();
    } catch {
      document = emptyDocument();
    }
    const sessionFilter = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : null;
    const deviceFilter = typeof stableId === 'string' && stableId.trim() !== '' ? stableId.trim() : null;
    const matched = document.records.filter((record) => {
      const recordProject = record?.deviceKey?.projectKey;
      if (recordProject !== projectKey) return false;
      if (sessionFilter !== null && record.sessionId !== sessionFilter) return false;
      if (deviceFilter !== null && record?.deviceKey?.deviceId !== deviceFilter) return false;
      return true;
    });
    const cap = normalizeLimit(limit);
    const newestFirst = [...matched].reverse();
    return {
      records: newestFirst.slice(0, cap),
      total: matched.length,
      truncated: matched.length > cap,
    };
  }
}

export function createFlashRecordStore(options = {}) {
  return new FlashRecordStore(options);
}
