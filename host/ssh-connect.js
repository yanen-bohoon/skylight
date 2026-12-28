import { resolveScope } from './project-scope.js';
import { normalizeSshOptions } from './ssh-options.js';
import { resolveSessionOrigin } from './session-origin.js';

/**
 * L3 连接装配：一条「打开 SSH」请求进，一组已解析的连接参数出。
 *
 * 面板 RPC、Agent 工具、串口操作代理都只调这里的 `open()`；profileId、managedKey
 * 首次安装、reinstall、直连这四种请求的判定只在这个文件里出现一次，会话服务只拿
 * 解析结果建会话。
 *
 * 作用域是解析结果的一部分（`scope`）：档案按它查、会话按它登记。两者以前各自
 * 推导——档案按 A 项目查到，会话却按调用方 cwd 再推一次，可能登记进 B 项目。
 */

const BOUNDED_OPTIONS = ['maxLines', 'maxBytes', 'maxRawBytes', 'maxRawChunks'];

/** 装配阶段错误：`code` 是契约的一部分，RPC 与工具按它原样透出。 */
export class SshConnectError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SshConnectError';
    this.code = code;
    this.details = details;
  }
}

function assertService(value, methods, name) {
  if (value === null || typeof value !== 'object') throw new TypeError(`${name} must be an object`);
  for (const method of methods) {
    if (typeof value[method] !== 'function') throw new TypeError(`${name} must provide ${method}()`);
  }
}

function optionalService(value, methods, name) {
  if (value === undefined || value === null) return null;
  assertService(value, methods, name);
  return value;
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function profileNotFound(profileId) {
  return new SshConnectError('ssh/profile-not-found', `SSH profile ${profileId} does not exist`, { profileId });
}

/** 会话尺寸、超时、缓冲上限与名字：请求原样带过来的可选项。 */
function passthrough(request) {
  const options = {};
  if (Number.isInteger(request.cols)) options.cols = request.cols;
  if (Number.isInteger(request.rows)) options.rows = request.rows;
  if (typeof request.term === 'string' && request.term !== '') options.term = request.term;
  if (Number.isInteger(request.connectTimeoutMs)) options.connectTimeoutMs = request.connectTimeoutMs;
  if (typeof request.name === 'string' && request.name.trim() !== '') options.name = request.name.trim();
  for (const name of BOUNDED_OPTIONS) {
    if (request[name] !== undefined) options[name] = request[name];
  }
  for (const name of ['workspaceDevSessionId', 'targetDeviceId', 'topicSessionId']) {
    if (request[name] !== undefined) options[name] = request[name];
  }
  if (typeof request.beforeSubmit === 'function') options.beforeSubmit = request.beforeSubmit;
  return options;
}

export class SshConnectService {
  #profileService;
  #keyStore;
  #hostKeyVerifier;
  #bootstrapService;
  #sessionCreator;
  #openingProfiles = new Set();

  /**
   * @param {{
   *   profileService?: object | null,
   *   keyStore: object,
   *   hostKeyVerifier: object,
   *   bootstrapService?: object | null,
   *   sessionCreator: object,
   * }} options
   */
  constructor({
    profileService = null,
    keyStore,
    hostKeyVerifier,
    bootstrapService = null,
    sessionCreator,
  } = {}) {
    assertService(keyStore, ['withPrivateKey'], 'SshConnectService keyStore');
    assertService(hostKeyVerifier, ['verify'], 'SshConnectService hostKeyVerifier');
    assertService(sessionCreator, ['openSshTerminal'], 'SshConnectService sessionCreator');
    this.#profileService = optionalService(
      profileService,
      ['getProfile', 'repair', 'delete', 'noteConnected', 'markKeyMissing'],
      'SshConnectService profileService',
    );
    this.#bootstrapService = optionalService(
      bootstrapService,
      ['bootstrap', 'cleanupRemoteKey'],
      'SshConnectService bootstrapService',
    );
    this.#keyStore = keyStore;
    this.#hostKeyVerifier = hostKeyVerifier;
    this.#sessionCreator = sessionCreator;
  }

  /**
   * 打开一条 SSH 终端。四种请求走同一条路：profileId、managedKey 首次安装、
   * reinstall（重装后再开）、直连（host + user [+ identityFile]）。
   *
   * @param {object} request 驱动面原样转发的一条请求，`scope` 是调用方作用域描述符。
   * @returns {Promise<object>} SshTerminalSession
   */
  async open(request = {}) {
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      throw new SshConnectError('ssh/validation-failed', 'ssh open request must be an object');
    }
    const scope = this.#scopeOf(request);
    const profileId = trimmed(request.profileId);
    if (profileId !== '') {
      return this.#guarded(profileId, () => this.#openProfileRequest(scope, profileId, request));
    }
    if (request.managedKey === true) return this.#firstConnection(scope, request);
    return this.#openDirect(scope, request);
  }

  /**
   * 调用方给了作用域就用它；只给了 projectKey 就补一个描述符。缺省落默认项目，
   * 绝不从 dshSessionId 再推一次。
   */
  #scopeOf(request) {
    const scope = request.scope;
    if (scope !== null && typeof scope === 'object'
      && typeof scope.level === 'string' && typeof scope.projectKey === 'string') {
      return scope;
    }
    return resolveScope({ projectKey: request.projectKey, dshSessionId: request.dshSessionId });
  }

  #requireProfiles() {
    if (this.#profileService === null || this.#bootstrapService === null) {
      throw new SshConnectError('ssh/profile-service-unavailable', 'SSH profile service is unavailable');
    }
  }

  /**
   * 同一个 profile 的打开请求不许重入：装配链路自己会先装密钥再打开，
   * 一个并发重入会留下两条会话和一份孤儿密钥。
   */
  async #guarded(profileId, run) {
    if (this.#openingProfiles.has(profileId)) {
      throw new SshConnectError('ssh/profile-recursion', `SSH profile ${profileId} open request re-entered itself`, { profileId });
    }
    this.#openingProfiles.add(profileId);
    try {
      return await run();
    } finally {
      this.#openingProfiles.delete(profileId);
    }
  }

  async #openProfileRequest(scope, profileId, request) {
    this.#requireProfiles();
    if (typeof request.password === 'string' && request.password.length > 0 && request.reinstall !== true) {
      // A profile connection never accepts a password unless the caller asked
      // for a key reinstallation.
      throw new SshConnectError('ssh/validation-failed', 'profile connections do not accept a password');
    }
    // 重装链路：先装密钥（失败就不打开），装好再按新密钥打开。
    let repaired = null;
    if (request.reinstall === true) {
      repaired = await this.#profileService.repair({ ...request, projectKey: scope.projectKey, profileId });
    }
    const session = await this.#openByProfileId(scope, profileId, request);
    if (repaired !== null) session.profile = repaired;
    return session;
  }

  async #openByProfileId(scope, profileId, request) {
    const profile = await this.#profileService.getProfile({ projectKey: scope.projectKey, profileId });
    if (profile === null) throw profileNotFound(profileId);
    return this.#openResolvedProfile(scope, profile, request);
  }

  /**
   * 首次安装：用一次性密码装好托管密钥，再按刚建好的档案打开；打开失败时把
   * 刚建的档案、刚装的密钥一起回滚，一次失败的首次连接不留半成品。
   */
  async #firstConnection(scope, request) {
    this.#requireProfiles();
    if (typeof request.password !== 'string' || request.password.length === 0) {
      throw new SshConnectError(
        'ssh/bootstrap-blocked',
        'First-connection key installation requires a one-time password',
        { reason: 'password-required', blocked: true },
      );
    }
    const result = await this.#bootstrapService.bootstrap({ ...request, projectKey: scope.projectKey });
    let session;
    try {
      session = await this.#guarded(result.profile.id, () => this.#openResolvedProfile(scope, result.profile, request));
    } catch (error) {
      await this.#rollbackFirstConnection(scope, result, request.password, error);
      throw error;
    }
    session.profile = await this.#profileService.getProfile({ projectKey: scope.projectKey, profileId: result.profile.id });
    return session;
  }

  async #rollbackFirstConnection(scope, result, password, error) {
    if (typeof result.key?.publicKey === 'string' && result.key.publicKey !== '') {
      try {
        await this.#bootstrapService.cleanupRemoteKey({
          host: result.profile.host,
          user: result.profile.user,
          port: result.profile.port,
          password,
          publicKey: result.key.publicKey,
        });
      } catch {
        // Remote cleanup is best-effort; the local rollback below still runs.
      }
    }
    try {
      await this.#profileService.delete({ projectKey: scope.projectKey, profileId: result.profile.id });
    } catch {
      // The original first-connection failure is the actionable error.
    }
    if (error !== null && typeof error === 'object') {
      error.details = { ...(error.details ?? {}), bootstrapRolledBack: true };
    }
  }

  /** 已解析的 profile → 连接参数 + 校验器 + 密钥材料，交给会话服务建会话。 */
  async #openResolvedProfile(scope, profile, request) {
    if (profile.authMode === 'external'
      && (typeof profile.identityFile !== 'string' || profile.identityFile.length === 0)) {
      throw new SshConnectError('ssh/profile-invalid', 'external-key profile has no identityFile', { profileId: profile.id });
    }
    const verifier = this.#verifierFor(scope, profile, scope.dshSessionId ?? (trimmed(request.dshSessionId) || null));
    const connection = {
      host: profile.host,
      user: profile.user,
      port: profile.port,
      hostVerifier: verifier.verify,
      scope,
      origin: resolveSessionOrigin(request),
      profileId: profile.id,
      ...passthrough(request),
    };

    let session = null;
    try {
      if (profile.authMode === 'managed') {
        if (typeof profile.keyId !== 'string' || profile.keyId.length === 0) {
          throw new SshConnectError('ssh/key-missing', 'Managed key is missing; reinstall it with a one-time password', {
            profileId: profile.id,
          });
        }
        // 私钥只在 withPrivateKey 的回调里出现，且只活到会话接手为止。
        await this.#keyStore.withPrivateKey(profile.keyId, async (privateKeyPem) => {
          session = await this.#sessionCreator.openSshTerminal({
            ...connection,
            privateKey: Buffer.from(privateKeyPem),
          });
        });
      } else {
        session = await this.#sessionCreator.openSshTerminal({
          ...connection,
          identityFile: profile.identityFile,
        });
      }
    } catch (error) {
      if (verifier.error !== null) throw verifier.error;
      if (error?.code === 'ssh/key-not-authorized' || error?.code === 'ssh/key-missing') {
        await this.#profileService.markKeyMissing({
          projectKey: scope.projectKey,
          profileId: profile.id,
          code: error.code,
          host: profile.host,
          port: profile.port,
        });
      }
      throw error;
    }

    await this.#profileService.noteConnected({
      projectKey: scope.projectKey,
      profileId: profile.id,
      hostKeyFingerprint: verifier.fingerprint,
      hostKeyEvent: verifier.event,
      keyId: profile.authMode === 'managed' && typeof profile.keyId === 'string' ? profile.keyId : null,
    });
    return session;
  }

  /** 直连：不查档案，但校验、作用域与登记形状和档案路径完全一致。 */
  async #openDirect(scope, request) {
    const normalized = normalizeSshOptions(request);
    return this.#sessionCreator.openSshTerminal({
      ...normalized,
      ...passthrough(request),
      scope,
      origin: resolveSessionOrigin(request),
    });
  }

  /**
   * host key 校验器：指纹变化按档案的 `dev-auto`/`strict` 策略处理，并把结果
   * 记在闭包里，供打开失败的归因与会话成功后的审计使用。
   */
  #verifierFor(scope, profile, sessionId) {
    let fingerprint = null;
    let event = null;
    let error = null;
    const verify = async (nextFingerprint) => {
      try {
        const outcome = await this.#hostKeyVerifier.verify({
          host: profile.host,
          port: profile.port,
          fingerprint: nextFingerprint,
          policy: profile.hostKeyPolicy === 'strict' ? 'strict' : 'dev-auto',
          profileId: profile.id,
          projectKey: scope.projectKey,
          sessionId,
        });
        fingerprint = nextFingerprint;
        if (outcome.changed === true) event = outcome.event ?? null;
        return true;
      } catch (hostError) {
        error = hostError;
        return false;
      }
    };
    return {
      verify,
      get fingerprint() {
        return fingerprint;
      },
      get event() {
        return event;
      },
      get error() {
        return error;
      },
    };
  }
}
