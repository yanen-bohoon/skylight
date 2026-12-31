#!/usr/bin/env node
/**
 * 自动更新 CLI 入口（由 Rune 客户端在空闲检查/应用时调用，也可隔离演练）。
 *
 * 用法：
 *   node app/update/runner.mjs --mode check --install-dir <安装目录> [--channel stable|nightly]
 *   node app/update/runner.mjs --mode apply --install-dir <安装目录> --idle [--channel ...]
 *
 * 内置更新配置默认按 production 模式读取（缺失/损坏 fail-closed）；仅显式
 * `--config-mode development|rehearsal` 允许缺失时回退空占位。
 *
 * 输出单行 JSON 结果；`ok:true` 表示流程按策略完成（含 unavailable/up-to-date/deferred），
 * 验签/校验拒绝或安装失败返回 `ok:false` 并以非零码退出（失败关闭，不执行/已恢复当前版本）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { UpdateError, resolveChannel } from './contract.mjs';
import { applyStagedUpdate, checkForUpdate, loadUpdateConfig } from './engine.mjs';

export function parseRunnerArgs(argv) {
  const options = { mode: null, installDir: null, channel: null, configPath: null, configMode: null, idle: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--mode') {
      options.mode = argv[++index] ?? null;
    } else if (arg === '--install-dir') {
      options.installDir = argv[++index] ?? null;
    } else if (arg === '--channel') {
      options.channel = argv[++index] ?? null;
    } else if (arg === '--config') {
      options.configPath = argv[++index] ?? null;
    } else if (arg === '--config-mode') {
      options.configMode = argv[++index] ?? null;
    } else if (arg === '--idle') {
      options.idle = true;
    } else if (arg === '--help' || arg === '-h') {
      options.mode = 'help';
    } else {
      throw new UpdateError('invalid-argument', `未知参数：${arg}`, { arg });
    }
  }
  return options;
}

function unavailable(reason, detail = null) {
  const result = { ok: true, status: 'unavailable', reason, executed: false };
  if (detail !== null) result.detail = detail;
  return result;
}

export async function runRunner(argv, { env = process.env, platform = process.platform } = {}) {
  let options;
  try {
    options = parseRunnerArgs(argv);
  } catch (error) {
    return { result: { ok: false, status: 'rejected', reason: error?.code ?? 'invalid-argument', executed: false }, exitCode: 1 };
  }
  if (options.mode === 'help') {
    return { result: unavailable('help', 'usage: --mode check|apply --install-dir <path> [--channel stable|nightly] [--config-mode production|development|rehearsal] [--idle]'), exitCode: 0 };
  }
  if (options.mode !== 'check' && options.mode !== 'apply') {
    return { result: { ok: false, status: 'rejected', reason: 'invalid-mode', executed: false }, exitCode: 1 };
  }
  if (typeof options.installDir !== 'string' || options.installDir.trim() === '') {
    return { result: unavailable('install-dir-missing'), exitCode: 0 };
  }
  const installDir = path.resolve(options.installDir);
  let config;
  try {
    config = loadUpdateConfig({ env, platform, configPath: options.configPath, mode: options.configMode ?? undefined });
  } catch (error) {
    if (error instanceof UpdateError) return { result: unavailable(error.code, error.message), exitCode: 0 };
    return { result: unavailable('invalid-update-config', error?.message ?? String(error)), exitCode: 0 };
  }
  if (typeof options.channel === 'string' && options.channel.trim() !== '') {
    try {
      config = { ...config, channel: resolveChannel(options.channel) };
    } catch (error) {
      return { result: unavailable(error?.code ?? 'channel-invalid', error?.message ?? String(error)), exitCode: 0 };
    }
  }
  try {
    const result = options.mode === 'check'
      ? await checkForUpdate({ config, installDir })
      : await applyStagedUpdate({ config, installDir, idle: options.idle, platform });
    return { result, exitCode: result.ok === true ? 0 : 1 };
  } catch (error) {
    return {
      result: {
        ok: false,
        status: 'rejected',
        reason: error?.code ?? 'runner-failed',
        detail: error?.message ?? String(error),
        executed: false,
      },
      exitCode: 1,
    };
  }
}

async function main() {
  const { result, exitCode } = await runRunner(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = exitCode;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
