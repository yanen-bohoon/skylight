import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CHANNEL,
  UpdateError,
  assertFeedUrlAllowed,
  parseTrustedPublicKey,
  resolveChannel,
} from './contract.mjs';

/**
 * 内置更新配置（只读）：
 *
 * - 生产公钥与 HTTPS feed 目前为空占位，真实值不得写入仓库或产物默认值；
 * - 正式发布链禁止构建期注入：随包 `app/update/builtin-config.json` 必须是仓库审阅过的
 *   只读文件（逐字节一致），生产值只能经审阅提交或显式测试注入对象提供；
 * - 内置配置必须显式 `schemaVersion: 1`，非空 feed 必须是带主机、无凭据的 HTTPS URL，
 *   非空公钥必须是合法 Ed25519 公钥；
 * - 运行期边界：内置配置一旦非空即锁定为信任根，运行配置/环境变量只在占位为空时
 *   作为开发/演练回退；任何非法结构、重复键或非字符串值都 fail-closed。
 * - 生产启用路径（默认 `production` 模式）下随包内置配置缺失或损坏一律 fail-closed，
 *   不得回退为空占位；仅显式 `development` / `rehearsal` 模式允许缺失时回退空占位，
 *   且损坏文件在任意模式下都拒绝；
 * - 仅 `ENOENT` 视为缺失；`EACCES` / `ENOTDIR` / 断链符号链接等其余路径错误在任意模式
 *   下都 fail-closed（不跟随 `existsSync` 把不可访问路径误判为缺失）。
 */

export const PRODUCTION_UPDATE_FEED_URL = '';
export const PRODUCTION_UPDATE_PUBLIC_KEY = '';
export const PRODUCTION_UPDATE_CONFIG = Object.freeze({
  schemaVersion: 1,
  feedUrl: PRODUCTION_UPDATE_FEED_URL,
  publicKey: PRODUCTION_UPDATE_PUBLIC_KEY,
});
export const BUILTIN_UPDATE_CONFIG_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'builtin-config.json',
);
export const UPDATE_CONFIG_MODES = Object.freeze(['production', 'development', 'rehearsal']);
export const DEFAULT_UPDATE_CONFIG_MODE = 'production';

function configError(message, details = null) {
  return new UpdateError('invalid-update-config', message, details);
}

/** 仅接受显式且精确的模式；缺省视为生产模式（fail-closed 拒绝缺失配置）。 */
export function resolveUpdateConfigMode(mode) {
  if (mode === undefined || mode === null) return DEFAULT_UPDATE_CONFIG_MODE;
  if (typeof mode === 'string' && UPDATE_CONFIG_MODES.includes(mode)) return mode;
  throw configError(`不支持的内置更新配置模式：${String(mode)}（仅允许 production/development/rehearsal）`);
}

/** 空占位判定：要求已经过 normalize 的配置对象，feed 与公钥均必须为空。 */
export function isEmptyBuiltinUpdateConfig(config) {
  return config !== null && typeof config === 'object' && !Array.isArray(config)
    && config.feedUrl === '' && config.publicKey === '';
}

/**
 * 严格 JSON 解析：拒绝任意层级对象中的重复键（避免后写覆盖/绕过校验），
 * 其余语法与 `JSON.parse` 保持一致。
 */
export function parseStrictJson(text, { label = '更新配置' } = {}) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  let index = 0;

  const fail = (message) => {
    throw configError(`${label}解析失败：${message}`);
  };
  const skipWhitespace = () => {
    while (index < source.length && (source[index] === ' ' || source[index] === '\t'
      || source[index] === '\n' || source[index] === '\r')) {
      index += 1;
    }
  };
  const parseString = () => {
    if (source[index] !== '"') fail('期望字符串');
    const start = index;
    index += 1;
    while (index < source.length) {
      const char = source[index];
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === '"') {
        index += 1;
        try {
          return JSON.parse(source.slice(start, index));
        } catch (error) {
          fail(`字符串非法（${error.message}）`);
        }
      }
      if (char.charCodeAt(0) < 0x20) fail('字符串含未转义控制字符');
      index += 1;
    }
    fail('字符串未闭合');
  };
  const parseValue = () => {
    skipWhitespace();
    if (index >= source.length) fail('缺少值');
    const char = source[index];
    if (char === '{') return parseObject();
    if (char === '[') return parseArray();
    if (char === '"') return parseString();
    if (source.startsWith('true', index)) { index += 4; return true; }
    if (source.startsWith('false', index)) { index += 5; return false; }
    if (source.startsWith('null', index)) { index += 4; return null; }
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(index));
    if (match === null) fail(`非法值起始字符 ${JSON.stringify(char)}`);
    index += match[0].length;
    return Number(match[0]);
  };
  const parseObject = () => {
    index += 1;
    const result = {};
    const keys = new Set();
    skipWhitespace();
    if (source[index] === '}') {
      index += 1;
      return result;
    }
    for (;;) {
      skipWhitespace();
      if (source[index] !== '"') fail('期望对象键');
      const key = parseString();
      if (keys.has(key)) fail(`存在重复键：${key}`);
      keys.add(key);
      skipWhitespace();
      if (source[index] !== ':') fail('对象键后缺少冒号');
      index += 1;
      const value = parseValue();
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      skipWhitespace();
      if (source[index] === ',') {
        index += 1;
        continue;
      }
      if (source[index] === '}') {
        index += 1;
        return result;
      }
      fail('对象缺少逗号或右括号');
    }
  };
  const parseArray = () => {
    index += 1;
    const result = [];
    skipWhitespace();
    if (source[index] === ']') {
      index += 1;
      return result;
    }
    for (;;) {
      result.push(parseValue());
      skipWhitespace();
      if (source[index] === ',') {
        index += 1;
        continue;
      }
      if (source[index] === ']') {
        index += 1;
        return result;
      }
      fail('数组缺少逗号或右括号');
    }
  };

  const value = parseValue();
  skipWhitespace();
  if (index !== source.length) fail('JSON 末尾存在多余内容');
  return value;
}

function normalizeField(raw, field, label) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw configError(`${label}字段 ${field} 必须是字符串`);
  }
  return raw.trim();
}

/** 校验并拷贝配置对象；返回冻结结果，调用方修改入参不会影响内置配置。 */
export function normalizeBuiltinUpdateConfig(raw, { label = '内置更新配置' } = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw configError(`${label}必须是 JSON 对象`);
  }
  if (raw.schemaVersion !== 1) {
    throw configError(`${label}必须显式 schemaVersion: 1`);
  }
  if (raw.testMode !== undefined) {
    throw configError(`${label}不得开启 testMode（仅运行环境允许显式测试模式）`);
  }
  const allowedKeys = new Set(['schemaVersion', 'feedUrl', 'publicKey', 'channel']);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) throw configError(`${label}包含不支持的字段：${key}`);
  }
  const feedUrl = normalizeField(raw.feedUrl, 'feedUrl', label);
  const publicKey = normalizeField(raw.publicKey, 'publicKey', label);
  if (feedUrl !== '') {
    if (!/^https:\/\/[^/?#\s]/i.test(feedUrl)) {
      throw configError(`${label}字段 feedUrl 必须是带主机的 HTTPS URL`);
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(feedUrl);
    } catch (error) {
      throw configError(`${label}字段 feedUrl 非法：${error.message}`);
    }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname === ''
      || parsedUrl.username !== '' || parsedUrl.password !== '') {
      throw configError(`${label}字段 feedUrl 必须是带主机且不含凭据的 HTTPS URL`);
    }
    try {
      assertFeedUrlAllowed(parsedUrl, { testMode: false });
    } catch (error) {
      throw configError(`${label}字段 feedUrl 非法：${error.message}`);
    }
  }
  if (publicKey !== '') {
    try {
      parseTrustedPublicKey(publicKey);
    } catch (error) {
      throw configError(`${label}字段 publicKey 非法：${error.message}`);
    }
  }
  let channel = DEFAULT_CHANNEL;
  if (raw.channel !== undefined && raw.channel !== null) {
    if (typeof raw.channel !== 'string') throw configError(`${label}字段 channel 必须是字符串`);
    channel = resolveChannel(raw.channel);
  }
  return Object.freeze({ feedUrl, publicKey, channel });
}

function builtinPathState(filePath) {
  try {
    lstatSync(filePath);
    return 'present';
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing';
    throw configError(`内置更新配置路径不可访问：${error.message}`);
  }
}

function readBuiltinFile(filePath, label) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw configError(`${label}读取失败：${error.message}`);
  }
  const parsed = parseStrictJson(text, { label });
  return normalizeBuiltinUpdateConfig(parsed, { label });
}

/**
 * 读取内置更新配置（只读）。
 *
 * 显式 `injected` 对象（构建/测试注入）> `path` 指定的 JSON > 随包
 * `app/update/builtin-config.json`。不读取环境变量路径，避免本地环境变量替换未来
 * 生产信任根。
 *
 * 默认 `production` 模式：随包内置配置缺失或损坏都 fail-closed，不得回退为空占位。
 * 仅显式 `mode: 'development' | 'rehearsal'` 时，路径确实缺失（`lstat` 报 `ENOENT`）
 * 才允许回退到空占位；`EACCES` / `ENOTDIR` / 断链符号链接（`lstat` 成功但读取报
 * `ENOENT`）以及其他路径/读取错误在任何模式下都拒绝。
 */
export function loadBuiltinUpdateConfig({
  path: configPath = null,
  injected = null,
  mode = DEFAULT_UPDATE_CONFIG_MODE,
} = {}) {
  const resolvedMode = resolveUpdateConfigMode(mode);
  if (injected !== null && injected !== undefined) {
    return normalizeBuiltinUpdateConfig(injected, { label: '注入的内置更新配置' });
  }
  const source = typeof configPath === 'string' && configPath.trim() !== ''
    ? configPath.trim()
    : BUILTIN_UPDATE_CONFIG_PATH;
  if (builtinPathState(source) === 'missing') {
    if (resolvedMode === 'production') {
      throw configError(
        `内置更新配置缺失：${source}（生产模式 fail-closed；仅显式 development/rehearsal 模式允许空占位回退）`,
      );
    }
    return normalizeBuiltinUpdateConfig(PRODUCTION_UPDATE_CONFIG, { label: '内置更新配置空占位' });
  }
  return readBuiltinFile(source, '内置更新配置');
}
