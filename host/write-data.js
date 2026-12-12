/**
 * 「调用方给的 data → 字节」的唯一解码器。
 *
 * 四个写入入口（`session/write`、`ssh/terminal/input`、`serial_session write`、
 * 串口 CLI 的 write / ssh-write）都只过这里：同一句 data 在哪被接受、在哪被拒、
 * 解出什么字节，只有一个答案。入口自己只负责把 code 包进它的响应形状。
 *
 * L0：零 import，不碰 fs/net。上限是这次调用的硬边界，默认取 MAX_WRITE_BYTES。
 */

/** 一次写入的字节上限。按解码后的字节数算，不按输入字符数——hex 是两倍、base64 是 4/3 倍。 */
export const MAX_WRITE_BYTES = 1024 * 1024;

/**
 * 编码的规范名与别名。`text` 是工具侧一直在用的旧名，与 `utf8` 是同一种编码：
 * 留两个入口名但只留一份规则，否则「工具认为是 text、RPC 认为是 utf8」迟早分叉。
 */
const CANONICAL_ENCODING = Object.freeze({
  utf8: 'utf8',
  text: 'utf8',
  hex: 'hex',
  base64: 'base64',
});

/** 调用方可以写在 payload 里的编码名（含别名），一份定义，各处引用。 */
export const WRITE_ENCODINGS = Object.freeze(Object.keys(CANONICAL_ENCODING));

const HEX_ONLY = /^[0-9a-fA-F]+$/;
const BASE64_ONLY = /^[A-Za-z0-9+/]+={0,2}$/;

function reject(code, message) {
  return { ok: false, code, message };
}

/**
 * @param {{ data?: unknown, encoding?: string, maxBytes?: number }} input
 * @returns {{ ok: true, bytes: Buffer } | { ok: false, code: string, message: string }}
 */
export function decodeWriteData({ data, encoding = null, maxBytes = MAX_WRITE_BYTES } = {}) {
  // `null` 与 `undefined` 同义：调用方「没给 encoding」，按默认 utf8 走。
  // 这句话只在这里说一次——入口里各写一遍 `?? 'utf8'` 正是同一份 data 在不同入口
  // 结论不一的老病（`{ data, encoding: null }` 曾在一半入口被拒、另一半被接受）。
  const canonical = CANONICAL_ENCODING[encoding ?? 'utf8'];
  if (canonical === undefined) {
    return reject('write/invalid-encoding', `encoding must be one of ${WRITE_ENCODINGS.join(', ')}`);
  }

  let bytes;
  if (Array.isArray(data)) {
    // 字节数组本身就是答案：encoding 对它没有意义，只校验每个元素是不是一个字节。
    for (const byte of data) {
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
        return reject('write/invalid-data', 'byte values must be integers from 0 to 255');
      }
    }
    bytes = Buffer.from(data);
  } else if (typeof data === 'string') {
    if (data.length === 0) return reject('write/invalid-data', 'data must not be empty');
    if (canonical === 'hex') {
      // 空白容忍：工具侧一直允许 `01 0A ff`，这里是比对 RPC 更宽的那一份被留下的原因。
      const digits = data.replace(/\s+/g, '');
      if (digits.length === 0 || digits.length % 2 !== 0 || !HEX_ONLY.test(digits)) {
        return reject('write/invalid-data', 'hex data must be an even number of hexadecimal digits');
      }
      bytes = Buffer.from(digits, 'hex');
    } else if (canonical === 'base64') {
      if (data.length % 4 !== 0 || !BASE64_ONLY.test(data)) {
        return reject('write/invalid-data', 'base64 data is invalid');
      }
      bytes = Buffer.from(data, 'base64');
    } else {
      bytes = Buffer.from(data, 'utf8');
    }
  } else {
    return reject('write/invalid-data', 'data must be a string or an array of byte values');
  }

  // hex 全是空白、base64 只解出空串都会走到这里：空写入在任何入口都不是有意义的操作。
  if (bytes.length === 0) return reject('write/invalid-data', 'data must not be empty');
  if (bytes.length > maxBytes) return reject('write/too-large', `data exceeds ${maxBytes} bytes`);
  return { ok: true, bytes };
}
