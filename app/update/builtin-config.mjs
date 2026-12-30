import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CHANNEL, UpdateError, resolveChannel } from './contract.mjs';

/**
 * 内置更新配置（只读）：
 *
 * - 生产公钥与 HTTPS feed 目前为空占位，真实值不得写入仓库或产物默认值；
 * - 打包时可通过 `SKYLIGHT_BUILD_UPDATE_FEED_URL` /
 *   `SKYLIGHT_BUILD_UPDATE_PUBLIC_KEY`（或环境变量 `SKYLIGHT_UPDATE_BUILTIN_CONFIG`
 *   指向的构建/测试 JSON）只读注入到随包 `app/update/builtin-config.json`；
 * - 运行期优先级：`SKYLIGHT_UPDATE_*` 环境变量 > 运行配置 JSON > 内置构建配置 > 空占位；
 * - 任何非法结构、重复键或非字符串值都 fail-closed，不静默回退到空值。
 */

export const PRODUCTION_UPDATE_FEED_URL = '';
export const PRODUCTION_UPDATE_PUBLIC_KEY = '';
export const PRODUCTION_UPDATE_CONFIG = Object.freeze({
  feedUrl: PRODUCTION_UPDATE_FEED_URL,
  publicKey: PRODUCTION_UPDATE_PUBLIC_KEY,
});
export const BUILTIN_UPDATE_CONFIG_ENV = 'SKYLIGHT_UPDATE_BUILTIN_CONFIG';
export const BUILTIN_UPDATE_CONFIG_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'builtin-config.json',
);

function configError(message, details = null) {
  return new UpdateError('invalid-update-config', message, details);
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
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw configError(`${label}不支持的 schemaVersion：${raw.schemaVersion}`);
  }
  if (raw.testMode !== undefined) {
    throw configError(`${label}不得开启 testMode（仅运行环境允许显式测试模式）`);
  }
  const feedUrl = normalizeField(raw.feedUrl, 'feedUrl', label);
  const publicKey = normalizeField(raw.publicKey, 'publicKey', label);
  let channel = DEFAULT_CHANNEL;
  if (raw.channel !== undefined && raw.channel !== null) {
    if (typeof raw.channel !== 'string') throw configError(`${label}字段 channel 必须是字符串`);
    channel = resolveChannel(raw.channel);
  }
  return Object.freeze({ feedUrl, publicKey, channel });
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
 * 注入优先级：显式 `injected` 对象 > `path`/`SKYLIGHT_UPDATE_BUILTIN_CONFIG`
 * 指向的 JSON > 随包 `app/update/builtin-config.json` > 空占位。
 * 环境变量只用于定位构建/测试用的内置配置文件，不直接承载生产密钥。
 */
export function loadBuiltinUpdateConfig({
  env = process.env,
  path: configPath = null,
  injected = null,
} = {}) {
  if (injected !== null && injected !== undefined) {
    return normalizeBuiltinUpdateConfig(injected, { label: '注入的内置更新配置' });
  }
  const envPath = env && typeof env[BUILTIN_UPDATE_CONFIG_ENV] === 'string'
    ? env[BUILTIN_UPDATE_CONFIG_ENV].trim()
    : '';
  const explicitPath = typeof configPath === 'string' && configPath.trim() !== ''
    ? configPath.trim()
    : null;
  const source = explicitPath ?? (envPath !== '' ? envPath : BUILTIN_UPDATE_CONFIG_PATH);
  if (!existsSync(source)) {
    return normalizeBuiltinUpdateConfig(PRODUCTION_UPDATE_CONFIG, { label: '生产内置更新配置' });
  }
  return readBuiltinFile(source, '内置更新配置');
}
