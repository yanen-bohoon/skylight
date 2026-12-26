import { randomBytes } from 'node:crypto';
import { resolveProjectKey } from './project-scope.js';
import { SshStorageError } from './ssh-storage.js';
import { SshBootstrapService } from './ssh-bootstrap-service.js';

/**
 * Profile-level SSH lifecycle service: profiles, managed keys, host-key changes
 * and the audit log.
 *
 * It no longer opens sessions. Turning one request into one terminal — profile,
 * first install, reinstall or direct — lives in `host/ssh-connect.js`, which
 * alone talks to the session service. That seam is why this module no longer
 * holds a session service: nothing here can route back into an open.
 *
 * Nothing returned by this module contains a private key, password, or
 * encrypted key blob.
 */

const AUDIT_VERSION = 1;
const MAX_AUDIT_EVENTS = 500;

/** Error with a stable SSH profile-service error code. */
export class SshProfileServiceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SshProfileServiceError';
    this.code = code;
    this.details = details;
  }
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return String(error);
}

function invalid(message, details = {}) {
  return new SshProfileServiceError('ssh/profile-invalid', message, details);
}

function assertService(value, methods, name) {
  if (value === null || typeof value !== 'object') throw new TypeError(`${name} must be an object`);
  for (const method of methods) {
    if (typeof value[method] !== 'function') throw new TypeError(`${name} must provide ${method}()`);
  }
}

const AUDIT_FIELDS = new Set([
  'projectKey',
  'profileId',
  'host',
  'port',
  'keyId',
  'keyFingerprint',
  'previousKeyId',
  'result',
  'code',
  'reason',
  'sessionId',
  'cleanup',
]);

function sanitizeAuditEvent(input, now) {
  const event = {
    id: `ssh-audit-${randomBytes(6).toString('hex')}`,
    at: Number.isFinite(input?.at) ? input.at : now,
    type: typeof input?.type === 'string' ? input.type : 'ssh/unknown',
  };
  for (const [name, value] of Object.entries(input ?? {})) {
    if (name === 'at' || name === 'type' || name === 'id') continue;
    if (!AUDIT_FIELDS.has(name)) continue;
    if (value === undefined || value === null) continue;
    if (name === 'cleanup') {
      if (typeof value === 'object' && !Array.isArray(value)) {
        event.cleanup = {
          ...(typeof value.local === 'string' ? { local: value.local } : {}),
          ...(typeof value.remote === 'string' ? { remote: value.remote } : {}),
        };
      }
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      event[name] = value;
    }
  }
  return event;
}

/**
 * Append-only project-scoped SSH audit log. Records contain metadata only: no
 * password, private key, encrypted key blob, or shell output.
 */
export class SshAuditLog {
  #documents;
  #now;
  #maxEvents;

  constructor({ documentStore, now = Date.now, maxEvents = MAX_AUDIT_EVENTS } = {}) {
    if (documentStore === null || typeof documentStore !== 'object'
      || typeof documentStore.read !== 'function' || typeof documentStore.write !== 'function') {
      throw new TypeError('SshAuditLog requires a documentStore with read() and write()');
    }
    this.#documents = documentStore;
    if (typeof now !== 'function') throw new TypeError('SshAuditLog now must be a function');
    this.#now = now;
    this.#maxEvents = Number.isInteger(maxEvents) && maxEvents > 0 ? maxEvents : MAX_AUDIT_EVENTS;
  }

  async #load() {
    let document;
    try {
      document = await this.#documents.read();
    } catch (error) {
      if (error instanceof SshStorageError) {
        throw new SshProfileServiceError('ssh/audit-unavailable', 'SSH audit storage is unavailable');
      }
      throw error;
    }
    if (document === undefined) return { version: AUDIT_VERSION, events: [] };
    if (document === null || typeof document !== 'object' || Array.isArray(document)
      || document.version !== AUDIT_VERSION || !Array.isArray(document.events)) {
      throw new SshProfileServiceError('ssh/audit-corrupt', 'SSH audit storage is corrupt');
    }
    return { version: AUDIT_VERSION, events: document.events.slice(-this.#maxEvents) };
  }

  /**
   * @param {object} input
   * @returns {Promise<object>} persisted event
   */
  async record(input) {
    const document = await this.#load();
    const event = sanitizeAuditEvent({ ...input, at: this.#now() }, this.#now());
    document.events.push(event);
    if (document.events.length > this.#maxEvents) {
      document.events.splice(0, document.events.length - this.#maxEvents);
    }
    try {
      await this.#documents.write(document);
    } catch (error) {
      throw new SshProfileServiceError('ssh/audit-unavailable', 'SSH audit storage is unavailable');
    }
    return { ...event };
  }

  /**
   * @param {{ projectKey?: string, profileId?: string, limit?: number }} [filter]
   * @returns {Promise<object[]>}
   */
  async list({ projectKey, profileId, limit = 100 } = {}) {
    if (!Number.isInteger(limit) || limit < 1) throw invalid('audit limit must be a positive integer');
    const document = await this.#load();
    let events = document.events;
    if (typeof projectKey === 'string') events = events.filter((event) => event.projectKey === projectKey);
    if (typeof profileId === 'string') events = events.filter((event) => event.profileId === profileId);
    return events.slice(-limit).reverse().map((event) => ({ ...event }));
  }
}

function normalizeProjectKey(value, fallback) {
  try {
    return resolveProjectKey(value, fallback);
  } catch (error) {
    throw invalid(error.message);
  }
}

function normalizeProfileId(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalid('profileId must be a non-empty string');
  }
  return value.trim();
}

/**
 * Project-scoped profile facade used by RPC and the AI tool.
 */
export class SshProfileService {
  #profileStore;
  #keyStore;
  #hostKeyVerifier;
  #bootstrap;
  #audit;
  #now;
  #defaultProjectKey;

  /**
   * @param {{
   *   profileStore: object,
   *   keyStore: object,
   *   hostKeyVerifier: object,
   *   bootstrapService?: object,
   *   commandRunner?: object | null,
   *   audit?: object | null,
   *   projectKey?: string | null,
   *   now?: () => number,
   * }} options
   */
  constructor({
    profileStore,
    keyStore,
    hostKeyVerifier,
    bootstrapService = null,
    commandRunner = null,
    audit = null,
    projectKey = null,
    now = Date.now,
  } = {}) {
    assertService(profileStore, ['list', 'get', 'create', 'update', 'delete', 'touchConnected'], 'SshProfileService profileStore');
    assertService(keyStore, ['getPublicKey', 'withPrivateKey', 'delete', 'markUsed', 'retire'], 'SshProfileService keyStore');
    assertService(hostKeyVerifier, ['verify', 'listChanges'], 'SshProfileService hostKeyVerifier');
    if (bootstrapService !== null) {
      assertService(bootstrapService, ['bootstrap', 'repair', 'rotate'], 'SshProfileService bootstrapService');
    } else {
      assertService(commandRunner, ['run'], 'SshProfileService commandRunner');
      bootstrapService = new SshBootstrapService({
        keyStore,
        profileStore,
        hostKeyVerifier,
        commandRunner,
        audit,
        now,
      });
    }
    if (typeof now !== 'function') throw new TypeError('SshProfileService now must be a function');
    this.#profileStore = profileStore;
    this.#keyStore = keyStore;
    this.#hostKeyVerifier = hostKeyVerifier;
    this.#bootstrap = bootstrapService;
    this.#audit = audit;
    this.#now = now;
    // D9：构造期默认项目键只能是显式真实项目键；null 表示每次调用都必须显式给真实项目键，
    // uncategorized 不再被静默当作默认桶。
    this.#defaultProjectKey = typeof projectKey === 'string' && projectKey.trim() !== ''
      ? resolveProjectKey(projectKey.trim())
      : null;
  }

  get defaultProjectKey() {
    return this.#defaultProjectKey;
  }

  #record(type, fields = {}) {
    if (this.#audit === null) return;
    try {
      const result = this.#audit.record({ type, at: this.#now(), ...fields });
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        result.catch(() => {
          // Audit failures must not change a committed profile operation.
        });
      }
    } catch {
      // Audit failure must not turn a committed profile operation into an error.
    }
  }

  #scope(projectKey) {
    if (typeof projectKey === 'string' && projectKey.trim() !== '') {
      return normalizeProjectKey(projectKey);
    }
    if (this.#defaultProjectKey !== null) {
      return normalizeProjectKey(this.#defaultProjectKey);
    }
    return normalizeProjectKey(undefined);
  }

  async #profileKey(profile) {
    if (profile.authMode !== 'managed' || typeof profile.keyId !== 'string') return null;
    try {
      return await this.#keyStore.getPublicKey(profile.keyId);
    } catch (error) {
      if (error?.code === 'ssh/key-not-found') return null;
      throw error;
    }
  }

  async #publicProfile(profile) {
    const key = await this.#profileKey(profile);
    let keyStatus;
    if (profile.authMode === 'external') keyStatus = 'external';
    else if (profile.keyState === 'key-missing') keyStatus = 'needs-reauthorization';
    else if (key !== null && key.state === 'active') keyStatus = 'managed';
    else keyStatus = 'needs-reauthorization';
    return {
      ...profile,
      keyState: keyStatus === 'needs-reauthorization' && profile.authMode === 'managed'
        ? 'key-missing'
        : profile.keyState,
      keyStatus,
      keyFingerprint: key?.fingerprint ?? null,
      keyAlgorithm: key?.algorithm ?? null,
    };
  }

  /**
   * List profiles visible to one project with a computed `keyStatus`:
   * `managed`, `external`, or `needs-reauthorization`.
   *
   * @param {{ projectKey?: string }} [options]
   * @returns {Promise<{profiles: object[], hostKeyChanges: object[], hostKeyPolicy: string}>}
   */
  async list({ projectKey } = {}) {
    const scope = this.#scope(projectKey);
    const profiles = await this.#profileStore.list(scope);
    const annotated = [];
    for (const profile of profiles) annotated.push(await this.#publicProfile(profile));
    return {
      profiles: annotated,
      hostKeyChanges: await this.listHostKeyChanges({ projectKey: scope, limit: 20 }),
      hostKeyPolicy: 'dev-auto',
    };
  }

  /**
   * @param {{ projectKey?: string, profileId: string }} options
   * @returns {Promise<object | null>}
   */
  async getProfile({ projectKey, profileId } = {}) {
    const scope = this.#scope(projectKey);
    const profile = await this.#profileStore.get(scope, normalizeProfileId(profileId));
    return profile === null ? null : this.#publicProfile(profile);
  }

  /**
   * Create a profile from RPC/UI fields. Managed profiles normally come from the
   * first-install path in `host/ssh-connect.js`; direct creation is reserved for
   * imported keys and tests.
   *
   * @param {{ projectKey?: string, profile?: object }} options
   * @returns {Promise<object>} annotated profile
   */
  async create({ projectKey, profile } = {}) {
    const scope = this.#scope(projectKey);
    const fields = profile !== null && typeof profile === 'object' && !Array.isArray(profile) ? profile : {};
    if (fields.authMode === 'managed' && typeof fields.keyId === 'string') {
      try {
        await this.#keyStore.getPublicKey(fields.keyId);
      } catch (error) {
        if (error?.code === 'ssh/key-not-found') {
          throw invalid('managed profile keyId does not exist', { keyId: fields.keyId });
        }
        throw error;
      }
    }
    const created = await this.#profileStore.create(scope, fields);
    this.#record('ssh/profile-created', {
      projectKey: scope,
      profileId: created.id,
      host: created.host,
      port: created.port,
      keyId: created.keyId,
      result: 'succeeded',
    });
    return this.#publicProfile(created);
  }

  /**
   * @param {{ projectKey?: string, profileId: string, patch: object }} options
   * @returns {Promise<object>} annotated profile
   */
  async update({ projectKey, profileId, patch } = {}) {
    const scope = this.#scope(projectKey);
    const id = normalizeProfileId(profileId);
    const fields = patch !== null && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const allowed = new Set(['alias', 'host', 'port', 'user', 'identityFile', 'hostKeyPolicy']);
    for (const key of Object.keys(fields)) {
      if (!allowed.has(key)) {
        throw invalid(`profile field ${key} cannot be edited through this API`, { field: key });
      }
    }
    const updated = await this.#profileStore.update(scope, id, fields);
    this.#record('ssh/profile-updated', {
      projectKey: scope,
      profileId: id,
      host: updated.host,
      port: updated.port,
      result: 'succeeded',
    });
    return this.#publicProfile(updated);
  }

  /**
   * @param {{ projectKey?: string, profileId: string }} options
   * @returns {Promise<object>}
   */
  async delete({ projectKey, profileId } = {}) {
    const scope = this.#scope(projectKey);
    const id = normalizeProfileId(profileId);
    const result = await this.#profileStore.delete(scope, id);
    this.#record('ssh/profile-deleted', {
      projectKey: scope,
      profileId: id,
      keyId: result.keyId,
      result: 'succeeded',
    });
    return result;
  }

  /**
   * @param {{ projectKey?: string, profileId?: string, limit?: number }} [options]
   * @returns {Promise<object[]>}
   */
  async listHostKeyChanges({ projectKey, profileId, limit = 50 } = {}) {
    const scope = this.#scope(projectKey);
    const events = await this.#hostKeyVerifier.listChanges({
      ...(typeof profileId === 'string' && profileId.length > 0 ? { profileId } : {}),
      limit: 200,
    });
    return events.filter((event) => event.projectKey === scope).slice(0, limit);
  }

  /**
   * @param {{ projectKey?: string, profileId?: string, limit?: number }} [options]
   * @returns {Promise<object[]>}
   */
  async listAudit({ projectKey, profileId, limit = 100 } = {}) {
    if (this.#audit === null) return [];
    const scope = this.#scope(projectKey);
    return this.#audit.list({ projectKey: scope, ...(profileId ? { profileId } : {}), limit });
  }

  /**
   * 连接成功后的档案记账：keyState、host key 指纹、最近连接时间、密钥用量，
   * 以及 host key 自动更新的审计事件。全部尽力而为——元数据写失败不能拆掉一条
   * 已经建立的会话。
   *
   * @param {{ projectKey?: string, profileId: string, hostKeyFingerprint?: string | null, hostKeyEvent?: object | null, keyId?: string | null }} options
   */
  async noteConnected({ projectKey, profileId, hostKeyFingerprint = null, hostKeyEvent = null, keyId = null } = {}) {
    const scope = this.#scope(projectKey);
    const id = normalizeProfileId(profileId);
    try {
      await this.#profileStore.update(scope, id, {
        keyState: 'ready',
        ...(typeof hostKeyFingerprint === 'string' && hostKeyFingerprint !== '' ? { hostKeyFingerprint } : {}),
      });
      await this.#profileStore.touchConnected(scope, id, this.#now());
    } catch {
      // A profile metadata update must not tear down an established session.
    }
    if (typeof keyId === 'string' && keyId !== '') {
      try {
        await this.#keyStore.markUsed(keyId, this.#now());
      } catch {
        // Usage metadata is best-effort.
      }
    }
    if (hostKeyEvent !== null && typeof hostKeyEvent === 'object') {
      // HostKeyVerifier already persisted the audit event; nothing secret here.
      this.#record('ssh/host-key-auto-updated', {
        projectKey: scope,
        profileId: id,
        host: hostKeyEvent.host,
        port: hostKeyEvent.port,
        result: 'auto-accepted',
        code: hostKeyEvent.type,
      });
    }
  }

  /**
   * 认证失败后把档案标成 key-missing，并留一条审计。尽力而为——原始连接错误才是
   * 调用方要看的那条。
   *
   * @param {{ projectKey?: string, profileId: string, code?: string, host?: string | null, port?: number | null }} options
   */
  async markKeyMissing({ projectKey, profileId, code = 'ssh/key-missing', host = null, port = null } = {}) {
    const scope = this.#scope(projectKey);
    const id = normalizeProfileId(profileId);
    try {
      await this.#profileStore.update(scope, id, { keyState: 'key-missing' });
    } catch {
      // Keep the original connection error.
    }
    this.#record('ssh/key-not-authorized', {
      projectKey: scope,
      profileId: id,
      host,
      port,
      code,
      result: 'failed',
    });
  }

  /**
   * Reinstall the managed key using one password. The profile is never deleted
   * on failure.
   *
   * @param {object} options
   * @returns {Promise<object>} annotated profile
   */
  async repair(options = {}) {
    const scope = this.#scope(options.projectKey);
    const profile = await this.#bootstrap.repair({ ...options, projectKey: scope });
    return this.#publicProfile(profile);
  }

  /**
   * Rotate the managed key after installing/verifying the replacement.
   *
   * @param {object} options
   * @returns {Promise<object>} annotated profile
   */
  async rotate(options = {}) {
    const scope = this.#scope(options.projectKey);
    const profile = await this.#bootstrap.rotate({ ...options, projectKey: scope });
    return this.#publicProfile(profile);
  }
}
