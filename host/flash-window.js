/**
 * 烧录独占窗口（RFC §3.1 D2：从 SerialLogService 按职责拆出）。
 *
 * 目标会话由调用方显式锁定 id 与代次：挂起前绑定唯一可信身份、路径与代次；窗口结束后
 * 重新核对注册表仍是同一会话、同一路径、同一稳定身份与代次；期间被关闭、替换或身份
 * 不明的会话一律不 resume、不重连、不发迟到事件。
 *
 * 依赖全部由 SerialLogService 注入（findSession / registry / catalogAvailable /
 * inspectCatalogTarget / appendWorkflow / isClosing / identityOf），本模块不持有第二份
 * 会话状态或注册表，也不另建目录扫描。
 *
 * L2：只 import L0–L2（serial-session / session-state / device-wait / project-scope）。
 */

import { SerialSessionError } from './serial-session.js';
import { requireScope } from './project-scope.js';
import { DEVICE_WAIT_CODES } from './device-wait.js';
import { boundCredentialVerdict, recheckOperationAtLock } from './session-state.js';

/** 暂时性目录枚举失败：与真实身份歧义（device/ambiguous）分开，不自动接管也不误判为多设备。 */
const CATALOG_UNVERIFIED_CODE = 'device/unverified';

export async function withFlashSuspended(deps, label, work, {
    scope,
    sessionId,
    identity: expectedIdentity,
    resumeTimeoutMs,
    planned = null,
    currentPlanDigest = undefined,
  } = {}) {
    const action = typeof label === 'string' && label.trim() !== '' ? label.trim() : 'flash';
    if (typeof work !== 'function') throw new TypeError('withFlashSuspended needs a function to run');

    const resolvedScope = requireScope(scope);
    // 只允许显式 sessionId 锁定窗口；不带 id 的"最新会话"会在等待/换设备期间漂移，
    // 造成探测后擦错另一台设备（P0-2）。
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new SerialSessionError('session/not-found', '请先在 Serial Log 面板连接设备');
    }
    const session = deps.findSession(sessionId, resolvedScope);
    if (session === null) {
      throw new SerialSessionError('session/not-found', '请先在 Serial Log 面板连接设备');
    }

    // 挂起前代次用于外部动作核对：以注册表/Channel 权威代次为准（没有时退回会话
    // 观测值），避免拿会话 live generation 自比；同身份重连也会推进代次。
    const bound = deps.identityOf(session);
    const preSuspendEntry = deps.registry.get(sessionId, { scope: resolvedScope });
    const boundGeneration = Number.isInteger(preSuspendEntry?.generation)
      ? preSuspendEntry.generation
      : (Number.isInteger(bound.generation) ? bound.generation : null);
    if (bound.stableId === null || deps.catalogAvailable() !== true) {
      throw new SerialSessionError(
        DEVICE_WAIT_CODES.ambiguous,
        '设备身份不确定或目录不可用，禁止烧录/擦除',
        { sessionId: bound.id, path: bound.path, stableId: bound.stableId },
      );
    }
    if (expectedIdentity !== null && typeof expectedIdentity === 'object') {
      const expectedGeneration = expectedIdentity.generation;
      if (expectedIdentity.id !== bound.id
        || (expectedIdentity.path !== null && expectedIdentity.path !== undefined
          && expectedIdentity.path.toUpperCase() !== bound.path)
        || (expectedIdentity.stableId !== null && expectedIdentity.stableId !== undefined
          && expectedIdentity.stableId !== bound.stableId)) {
        throw new SerialSessionError(DEVICE_WAIT_CODES.ambiguous, '烧录窗口目标身份或连接代次已变化，已中止');
      }
      if (typeof expectedGeneration === 'number') {
        const credential = boundCredentialVerdict({
          boundGeneration: expectedGeneration,
          currentGeneration: bound.generation,
          kind: 'flash-window',
        });
        if (!credential.valid) {
          throw new SerialSessionError('stale_session', '烧录窗口目标连接代次已变化，已中止', {
            reason: credential.reason,
            expectedGeneration,
            currentGeneration: bound.generation,
            retryable: false,
            autoRetry: false,
          });
        }
      }
    }
    const resolveCurrentDigest = async () => {
      if (typeof currentPlanDigest === 'function') return await currentPlanDigest();
      if (typeof currentPlanDigest === 'string' && currentPlanDigest !== '') return currentPlanDigest;
      return planned?.planDigest;
    };
    const lockVerdict = async (phase, { currentGeneration, label: lockLabel }) => {
      const entry = deps.registry.get(sessionId, { scope: resolvedScope });
      if (entry === null) {
        return {
          ok: false,
          code: 'stale_session',
          reason: `${lockLabel}-missing-binding`,
          retryable: false,
          autoRetry: false,
          next: 're-plan with the current targetDeviceId, channelId and generation',
        };
      }
      const digest = await resolveCurrentDigest();
      return recheckOperationAtLock({
        planned,
        current: {
          targetDeviceId: entry.targetDeviceId,
          channelId: entry.channelId,
          generation: currentGeneration,
          planDigest: digest,
        },
        phase,
      });
    };
    const preLock = await lockVerdict('preflight', { currentGeneration: boundGeneration, label: 'pre-suspend' });
    if (!preLock.ok) {
      throw new SerialSessionError(preLock.code, '烧录窗口锁内重验失败，已中止且不自动重试', {
        reason: preLock.reason,
        retryable: false,
        autoRetry: false,
        next: preLock.next,
      });
    }
    const suspended = await session.suspendForFlash();
    const afterSuspend = deps.identityOf(suspended);
    if (afterSuspend.id !== bound.id || afterSuspend.path !== bound.path || afterSuspend.stableId !== bound.stableId) {
      if (typeof suspended.abortFlashSuspension === 'function') {
        try { await suspended.abortFlashSuspension({ ambiguous: true, message: '烧录窗口内设备身份或端口发生变化，已中止' }); } catch { /* best effort */ }
      }
      throw new SerialSessionError(DEVICE_WAIT_CODES.ambiguous, '烧录窗口内设备身份或端口发生变化，已中止');
    }
    // 挂起使会话自身 generation +1 只用于取消在飞恢复任务；窗口操作仍绑定挂起前锁定的
    // 代次。这里在真正取得窗口后再次按 targetDeviceId/channelId/generation/计划摘要重验，
    // 防止挂起 await 期间目标、通道、代次或计划被替换：只豁免本次 suspend 自己带来的
    // “挂起前代次 + 1”，注册表若被推进到别的代次一律按失配拒绝。
    const postEntry = deps.registry.get(sessionId, { scope: resolvedScope });
    const ownSuspendGeneration = Number.isInteger(afterSuspend.generation)
      && Number.isInteger(boundGeneration) && afterSuspend.generation === boundGeneration + 1
      ? afterSuspend.generation
      : null;
    const postCurrentGeneration = postEntry !== null && Number.isInteger(postEntry.generation)
      ? (ownSuspendGeneration !== null && postEntry.generation === ownSuspendGeneration
        ? boundGeneration
        : postEntry.generation)
      : boundGeneration;
    const postLock = await lockVerdict('preflight', {
      currentGeneration: postCurrentGeneration,
      label: 'post-suspend',
    });
    if (!postLock.ok) {
      if (typeof suspended.abortFlashSuspension === 'function') {
        try {
          await suspended.abortFlashSuspension({ ambiguous: postLock.code === 'device/stale', message: '烧录窗口锁内重验失败，已中止' });
        } catch { /* best effort */ }
      }
      throw new SerialSessionError(postLock.code, '烧录窗口锁内重验失败，已中止且不自动重试', {
        reason: postLock.reason,
        retryable: false,
        autoRetry: false,
        next: postLock.next,
      });
    }
    const window = { ...bound, generation: null, suspendedGeneration: afterSuspend.generation };
    deps.appendWorkflow(suspended, `${action} started; serial session suspended for esptool.`, 'start');

    const isIntact = () => {
      const entry = deps.registry.get(window.id, { scope: resolvedScope });
      if (entry === null || entry.session !== suspended) return false;
      const now = deps.identityOf(suspended);
      return now.path === window.path && now.stableId === window.stableId
        && now.generation === window.suspendedGeneration
        && deps.isClosing(window.id) === false;
    };
    // 执行前检查只接受「本次检查点之后启动且成功」的扫描；目录错误、服务销毁、
    // 过旧结果一律按不通过处理。身份与路径必须双向唯一：绑定路径上恰好一台设备、
    // 该强身份也只出现在这一个路径上，且不能降级成弱身份。
    const inspectCatalog = async () => {
      const checked = await deps.inspectCatalogTarget({ path: window.path, stableId: window.stableId, strict: true });
      return { ok: checked.ok, reason: checked.reason };
    };

    let deviceLostReason = null;
    let resumeError = null;
    let result;
    let workError = null;
    try {
      result = await work({
        output: (text) => {
          if (isIntact()) suspended.appendFlashOutput(text);
        },
        event: (text, kind = 'event') => {
          if (isIntact()) deps.appendWorkflow(suspended, text, kind);
        },
        markDeviceLost: (reason) => {
          deviceLostReason = typeof reason === 'string' && reason !== '' ? reason : '烧录期间设备离线';
        },
        identity: async () => {
          if (!isIntact()) return null;
          const catalogCheck = await inspectCatalog();
          return catalogCheck.ok ? { ...window, generation: window.suspendedGeneration } : null;
        },
        generation: window.suspendedGeneration,
      });
    } catch (error) {
      workError = error;
    }
    const stateOk = isIntact();
    const catalogCheck = stateOk ? await inspectCatalog() : { ok: false, reason: 'session-changed' };
    const intact = stateOk && catalogCheck.ok;
    // 命令已经执行（esptool 已启动过）与执行前拒绝必须分开：执行后的目录变化 /
    // 设备复位重枚举只能影响「会话恢复情况」，绝不能改写「是否执行 / 退出码 /
    // 输出」或把已执行说成未执行、未执行说成已执行。
    const executed = result !== null && typeof result === 'object' && result.executed === true;
    const recoveryOf = (reason) => {
      const info = typeof suspended.getInfo === 'function' ? suspended.getInfo() : {};
      const state = typeof suspended.getState === 'function' ? suspended.getState() : (info?.state ?? null);
      const path = typeof info?.path === 'string' && info.path !== '' ? info.path : null;
      const pending = state === 'waiting-device';
      return {
        state,
        path,
        recovered: state === 'connected',
        pending,
        autoRecover: pending,
        reason,
      };
    };
    const annotateRecovery = (recovery) => {
      if (!executed) return result;
      if (!recovery.recovered && recovery.state !== 'disconnected' && recovery.state !== 'closed') {
        try {
          deps.appendWorkflow(
            suspended,
            `烧录命令已执行（退出码 ${String(result.exitCode ?? '未知')}），会话恢复状态：${recovery.state ?? 'unknown'}`,
            'event',
          );
        } catch {
          // 工作流提示失败不影响已产生的结果。
        }
      }
      return { ...result, sessionRecovery: recovery };
    };
    const recoveryReasonOf = (reason) => {
      switch (reason) {
        case 'offline': return 'device-offline';
        case 'scan-failed': return 'catalog-scan-failed';
        case 'ambiguous': return 'identity-ambiguous';
        case 'identity-changed': return 'identity-changed';
        case 'weak': return 'identity-weak';
        case 'session-changed': return 'session-changed';
        default: return reason ?? 'recovery-unverified';
      }
    };
    if (!intact) {
      // 目标已变化/关闭：绝不 resume 到不确定的设备，但也必须退出挂起状态并给出
      // 自动恢复路径（目录为空 → waiting-device；身份冲突/不确定 → ambiguous）。
      const entry = deps.registry.get(window.id, { scope: resolvedScope });
      if (entry !== null && entry.session === suspended && deps.isClosing(window.id) === false
        && typeof suspended.abortFlashSuspension === 'function') {
        // 暂时枚举失败/离线不是身份歧义：退出到 waiting-device，由目录恢复后的
        // 唯一性解析自动重连；真实歧义/身份变化/弱身份才进入 ambiguous 等人工处理。
        const transient = catalogCheck.reason === 'offline'
          || catalogCheck.reason === 'scan-failed'
          || catalogCheck.reason === 'session-changed';
        const ambiguous = !transient;
        const message = catalogCheck.reason === 'offline'
          ? '设备离线，等待重新出现'
          : catalogCheck.reason === 'scan-failed'
            ? '端口枚举暂时失败，已中止烧录，等待目录恢复后重连'
            : '烧录期间会话目标已变更或身份不确定，已中止恢复';
        try {
          await suspended.abortFlashSuspension({ ambiguous, message });
        } catch {
          // 退出挂起的收尾失败不覆盖原始结果；会话随后仍由 close/retry 处理。
        }
      }
      if (workError !== null) throw workError;
      if (executed) {
        return annotateRecovery(recoveryOf(recoveryReasonOf(catalogCheck.reason)));
      }
      if (catalogCheck.reason === 'scan-failed'
        && (result === null || typeof result !== 'object' || result.ok === true
          || result.error?.code === DEVICE_WAIT_CODES.ambiguous)) {
        return {
          ok: false,
          error: {
            code: CATALOG_UNVERIFIED_CODE,
            message: '端口枚举暂时失败，设备身份暂不可验证，已中止烧录；目录恢复后会话将自动重连',
            details: { reason: 'catalog-scan-failed' },
          },
        };
      }
      if (result !== null && typeof result === 'object' && result.ok === true) {
        return { ok: false, error: { code: 'device/ambiguous', message: '烧录期间会话目标已变更或已关闭，已中止恢复' } };
      }
      return result;
    }
    if (deviceLostReason !== null) {
      try {
        await suspended.noteDeviceLost(deviceLostReason);
        deps.appendWorkflow(suspended, deviceLostReason, 'offline');
      } catch (error) {
        deps.appendWorkflow(
          suspended,
          `Serial session device-loss handling failed: ${error instanceof Error ? error.message : String(error)}`,
          'failure',
        );
      }
      if (executed) return annotateRecovery(recoveryOf('device-lost'));
    } else {
      try {
        const resumed = suspended.resumeAfterFlash();
        if (Number.isInteger(resumeTimeoutMs) && resumeTimeoutMs > 0) {
          let timer = null;
          const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve({ timedOut: true }), resumeTimeoutMs);
            timer.unref?.();
          });
          const observed = resumed.then(() => ({ resumed: true }), (error) => ({ error }));
          const outcome = await Promise.race([observed, timeout]);
          if (timer !== null) clearTimeout(timer);
          if (outcome.timedOut === true) {
            throw new SerialSessionError('flash/resume-failed', `serial session resume timed out after ${resumeTimeoutMs}ms`);
          }
          if (outcome.error !== undefined) throw outcome.error;
        } else {
          await resumed;
        }
        deps.appendWorkflow(suspended, `Serial session resumed after ${action}.`, 'resume');
      } catch (error) {
        resumeError = error instanceof Error ? error.message : String(error);
        deps.appendWorkflow(suspended, `Serial session resume failed: ${resumeError}`, 'failure');
      }
      if (executed) {
        return annotateRecovery(recoveryOf(resumeError === null ? 'resumed' : 'resume-failed'));
      }
    }
    if (workError !== null) throw workError;
    if (resumeError !== null && result !== null && typeof result === 'object' && result.ok === true) {
      return { ok: false, error: { code: 'flash/resume-failed', message: resumeError } };
    }
    return result;
  }

