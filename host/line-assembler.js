const DEFAULT_MAX_LINE_CHARS = 64 * 1024;

const utf8Length = (text) => Buffer.byteLength(text, 'utf8');

const EMPTY_UTF8 = Buffer.alloc(0);

function sumRawWeights(weights, start = 0, end = weights.length) {
  let total = 0;
  for (let index = start; index < end; index += 1) total += weights[index] ?? 0;
  return total;
}

// 字符串分块（未经字节解码）按 JS 码元对齐原始权重：合法 UTF-8 编码长度；
// 代理对的两个码元共享 4 字节（放在高代理项上），孤立代理项沿用 3 字节。
function rawWeightsForString(text) {
  const weights = new Array(text.length);
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) {
      weights[index] = 1;
      index += 1;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        weights[index] = 4;
        weights[index + 1] = 0;
        index += 2;
        continue;
      }
    }
    weights[index] = code <= 0x7ff ? 2 : 3;
    index += 1;
  }
  return weights;
}

/**
 * 按 WHATWG UTF-8 解码语义把字节分块变成文本与逐码元原始字节权重。
 * 合法的截断前缀留作 pending；非法字节按实际消费字节数生成 U+FFFD，
 * 确保 rawLength/行偏移不会把替换字符的 3 字节编码长度误当源跨度。
 * 流首部完整 UTF-8 BOM 与 TextDecoder 默认行为一致被剥离，但仍计入已消费源字节。
 */
function decodeUtf8Chunk(input, bomPending) {
  if (input.length === 0) {
    return { text: '', weights: [], pending: EMPTY_UTF8, bomPending, skippedRaw: 0 };
  }
  let index = 0;
  let skippedRaw = 0;
  if (bomPending) {
    const isCompleteBom = input.length >= 3
      && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf;
    const isBomPrefix = input.length < 3 && input[0] === 0xef
      && (input.length < 2 || input[1] === 0xbb);
    if (isCompleteBom) {
      index = 3;
      skippedRaw = 3;
      bomPending = false;
    } else if (isBomPrefix) {
      return { text: '', weights: [], pending: Buffer.from(input), bomPending: true, skippedRaw: 0 };
    } else {
      bomPending = false;
    }
  }
  const parts = [];
  const weights = [];
  const pushUnit = (text, rawLength) => {
    parts.push(text);
    weights.push(rawLength);
    if (text.length === 2) weights.push(0);
  };
  while (index < input.length) {
    const lead = input[index];
    if (lead <= 0x7f) {
      let end = index + 1;
      while (end < input.length && input[end] <= 0x7f) end += 1;
      parts.push(input.toString('latin1', index, end));
      for (let offset = index; offset < end; offset += 1) weights.push(1);
      index = end;
      continue;
    }
    let expected = 0;
    let lower = 0x80;
    let upper = 0xbf;
    if (lead >= 0xc2 && lead <= 0xdf) {
      expected = 2;
    } else if (lead >= 0xe0 && lead <= 0xef) {
      expected = 3;
      if (lead === 0xe0) lower = 0xa0;
      else if (lead === 0xed) upper = 0x9f;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      expected = 4;
      if (lead === 0xf0) lower = 0x90;
      else if (lead === 0xf4) upper = 0x8f;
    } else {
      pushUnit('\uFFFD', 1);
      index += 1;
      continue;
    }
    let end = index + 1;
    let invalid = false;
    let incomplete = false;
    for (let needed = 1; needed < expected; needed += 1) {
      if (end >= input.length) {
        incomplete = true;
        break;
      }
      const byte = input[end];
      const low = needed === 1 ? lower : 0x80;
      const high = needed === 1 ? upper : 0xbf;
      if (byte < low || byte > high) {
        // 已消费的合法前缀（lead + 部分续字节）合成一个替换字符，非法续字节留给下轮重新裁决。
        pushUnit('\uFFFD', end - index);
        index = end;
        invalid = true;
        break;
      }
      end += 1;
    }
    if (incomplete) {
      return {
        text: parts.join(''),
        weights,
        pending: Buffer.from(input.subarray(index)),
        bomPending,
        skippedRaw,
      };
    }
    if (invalid) continue;
    let codePoint;
    if (expected === 2) {
      codePoint = ((lead & 0x1f) << 6) | (input[index + 1] & 0x3f);
    } else if (expected === 3) {
      codePoint = ((lead & 0x0f) << 12)
        | ((input[index + 1] & 0x3f) << 6)
        | (input[index + 2] & 0x3f);
    } else {
      codePoint = ((lead & 0x07) << 18)
        | ((input[index + 1] & 0x3f) << 12)
        | ((input[index + 2] & 0x3f) << 6)
        | (input[index + 3] & 0x3f);
    }
    pushUnit(String.fromCodePoint(codePoint), expected);
    index = end;
  }
  return { text: parts.join(''), weights, pending: EMPTY_UTF8, bomPending, skippedRaw };
}

/**
 * Assemble a serial byte stream into logical lines.
 *
 * The decoder is streaming so a UTF-8 code point split across serial reads is
 * never corrupted. `\n`, `\r\n`, and a lone `\r` all terminate a line; a CR at
 * the end of one read suppresses a leading LF in the next read. ANSI escape
 * sequences are ordinary text and are preserved verbatim.
 *
 * A serial device may also emit a binary stream that never contains a line
 * terminator. Without a bound such a stream turns `#buffer` into an ever-growing
 * string and every 64-byte read would rescan it from index 0, which is O(n^2)
 * and blocks the whole DSH Host event loop. `maxLineChars` emits the pending
 * bytes as bounded "truncated" line fragments and keeps only the tail, so both
 * CPU and memory stay bounded. The scanner also resumes at the previous scan
 * position instead of rescanning text that has already been checked.
 */
export class LineAssembler {
  #buffer = '';
  #bufferWeights = []; // 与 #buffer 的 UTF-16 码元一一对应的原始 RX 字节权重
  #bufferStartByte = 0; // #buffer[0] 在原始 RX 字节流中的精确字节偏移
  #scanIndex = 0;
  #pendingUtf8 = EMPTY_UTF8; // 尾部尚未凑齐的合法 UTF-8 前缀原始字节
  #bomPending = true; // 流首部尚未裁决是否剥离 UTF-8 BOM
  #skipLeadingLf = false; // newline 模式下一块以单独 '\r' 结束：本块首字符 '\n' 需吞掉
  #pendingCrOverwrite = false; // overwrite 模式下一块以行尾 '\r' 结束：待本块裁决是 CRLF 还是覆盖
  #crMode;
  #maxLineChars;

  /**
   * @param {{ maxLineChars?: number, crMode?: 'newline' | 'overwrite' }} [options]
   */
  constructor({ maxLineChars = DEFAULT_MAX_LINE_CHARS, crMode = 'newline' } = {}) {
    if (!Number.isInteger(maxLineChars) || maxLineChars <= 0) {
      throw new TypeError('LineAssembler maxLineChars must be a positive integer');
    }
    if (crMode !== 'newline' && crMode !== 'overwrite') {
      throw new TypeError("LineAssembler crMode must be 'newline' or 'overwrite'");
    }
    this.#maxLineChars = maxLineChars;
    this.#crMode = crMode;
  }

  get maxLineChars() {
    return this.#maxLineChars;
  }

  /** Number of characters currently held for an incomplete line. */
  get pendingChars() {
    return this.#buffer.length;
  }

  /**
   * Accept one read chunk and return every line completed by it.
   *
   * @param {string | Uint8Array | ArrayBuffer} chunk
   * @param {number} [hostTime]
   * @returns {Array<{text: string, hostTime: number, truncated?: true}>}
   */
  push(chunk, hostTime = Date.now()) {
    return this.#run(chunk, hostTime).map(stripByteOffset);
  }

  /**
   * 与 `push` 行内容完全一致，额外带 `byteOffset`：该行首字符在会话原始 RX
   * 字节流中的起始字节偏移（跨帧断行、CRLF、多字节 UTF-8 均精确到源字节）。
   */
  pushWithOffsets(chunk, hostTime = Date.now()) {
    return this.#run(chunk, hostTime);
  }

  flush(hostTime = Date.now()) {
    return this.flushWithOffsets(hostTime).map(stripByteOffset);
  }

  flushWithOffsets(hostTime = Date.now()) {
    const pendingBytes = this.#pendingUtf8;
    this.#pendingUtf8 = EMPTY_UTF8;
    // flush 是流边界：与 TextDecoder 在流结束后重新判定 BOM 一致，新的字节流
    // 首部若是 UTF-8 BOM 仍应剥离；同一流中段的字面 U+FEFF 不受影响。
    this.#bomPending = true;
    const tail = pendingBytes.length > 0 ? '\uFFFD' : '';
    const tailWeights = pendingBytes.length > 0 ? [pendingBytes.length] : [];
    const lines = [];
    const pendingCrOverwrite = this.#pendingCrOverwrite;
    const skipLeadingLf = this.#skipLeadingLf;
    this.#pendingCrOverwrite = false;
    this.#skipLeadingLf = false;
    const emitPendingBuffer = () => {
      if (this.#buffer.length === 0) return;
      const rawLength = sumRawWeights(this.#bufferWeights);
      const text = this.#buffer;
      const startByte = this.#bufferStartByte;
      const weights = this.#bufferWeights;
      this.#buffer = '';
      this.#bufferWeights = [];
      this.#bufferStartByte += rawLength;
      this.#appendSegments(lines, text, startByte, hostTime, weights);
    };
    let remaining = tail;
    let remainingWeights = tailWeights;
    if (pendingCrOverwrite) {
      // 上一块保留了 '#buffer'（不含末尾 CR）；CR 占用 1 个原始字节。
      const afterCrByte = this.#bufferStartByte + sumRawWeights(this.#bufferWeights) + 1;
      if (remaining.length > 0) {
        // CR 之后还有未解码完的 UTF-8 尾字节：按裸 CR 覆盖处理，旧行丢弃，尾字节独立成行。
        this.#buffer = '';
        this.#bufferWeights = [];
        this.#bufferStartByte = afterCrByte;
        this.#drainWeighted(lines, remaining, remainingWeights, hostTime);
        emitPendingBuffer();
      } else {
        emitPendingBuffer();
        this.#bufferStartByte = afterCrByte;
      }
      this.#scanIndex = 0;
      return lines;
    }
    if (skipLeadingLf) {
      if (remaining.startsWith('\n')) {
        remaining = remaining.slice(1);
        remainingWeights = remainingWeights.slice(1);
      }
      // 上一块以裸 CR 结束时旧行已经交付；缓冲里若还有半行也必须在本块数据之前隔离落行。
      emitPendingBuffer();
    }
    if (remaining.length > 0) this.#drainWeighted(lines, remaining, remainingWeights, hostTime);
    // 未解码完的 UTF-8 尾字节经 decoder 冲刷变成替换字符后，留在缓冲的半行也必须
    // 独立成行并清空状态；真实的尾字节跨度已随权重写入行元数据。
    emitPendingBuffer();
    this.#scanIndex = 0;
    return lines;
  }

  #run(chunk, hostTime) {
    const lines = [];
    let incoming = '';
    let incomingWeights = [];
    if (typeof chunk === 'string') {
      this.#pendingUtf8 = EMPTY_UTF8;
      incoming = chunk;
      incomingWeights = rawWeightsForString(chunk);
    } else if (chunk !== undefined && chunk !== null) {
      const source = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      const view = Buffer.isBuffer(source)
        ? source
        : Buffer.from(source.buffer, source.byteOffset, source.byteLength);
      const input = this.#pendingUtf8.length === 0
        ? view
        : Buffer.concat([this.#pendingUtf8, view]);
      const decoded = decodeUtf8Chunk(input, this.#bomPending);
      this.#pendingUtf8 = decoded.pending;
      this.#bomPending = decoded.bomPending;
      if (decoded.skippedRaw > 0) {
        if (this.#buffer.length === 0) this.#bufferStartByte += decoded.skippedRaw;
        else this.#bufferWeights[this.#bufferWeights.length - 1] += decoded.skippedRaw;
      }
      incoming = decoded.text;
      incomingWeights = decoded.weights;
    }

    if (incoming.length === 0) return [];

    if (this.#pendingCrOverwrite) {
      this.#pendingCrOverwrite = false;
      // 上一块保留了 '#buffer'（不含末尾 CR）；CR 占用 1 个原始字节。
      const afterCrByte = this.#bufferStartByte + sumRawWeights(this.#bufferWeights) + 1;
      if (incoming.startsWith('\n')) {
        // CRLF 成行：即使缓冲为空也必须交付空行，保持与整块输入一致。
        this.#appendSegments(lines, this.#buffer, this.#bufferStartByte, hostTime, this.#bufferWeights);
        const rest = incoming.slice(1);
        const restWeights = incomingWeights.slice(1);
        this.#buffer = '';
        this.#bufferWeights = [];
        this.#bufferStartByte = afterCrByte + 1;
        this.#scanIndex = 0;
        if (rest.length > 0) this.#drainWeighted(lines, rest, restWeights, hostTime);
        return lines;
      }
      // 裸 CR 覆盖：丢弃旧 #buffer，本块首字符从 CR 之后开始；旧扫描位置必须复位。
      this.#buffer = '';
      this.#bufferWeights = [];
      this.#bufferStartByte = afterCrByte;
      this.#scanIndex = 0;
      this.#drainWeighted(lines, incoming, incomingWeights, hostTime);
      return lines;
    }
    if (this.#skipLeadingLf) {
      this.#skipLeadingLf = false;
      if (incoming.startsWith('\n')) {
        const rest = incoming.slice(1);
        const restWeights = incomingWeights.slice(1);
        // #bufferStartByte 已越过 '\r' 指向 '\n'，故 '\n' 之后首个字节在 bufferStartByte + 1。
        this.#buffer = '';
        this.#bufferWeights = [];
        this.#bufferStartByte += 1;
        this.#scanIndex = 0;
        if (rest.length > 0) this.#drainWeighted(lines, rest, restWeights, hostTime);
        return lines;
      }
    }
    this.#drainWeighted(lines, incoming, incomingWeights, hostTime);
    return lines;
  }

  #drainWeighted(lines, incoming, incomingWeights, hostTime) {
    this.#buffer += incoming;
    for (let offset = 0; offset < incomingWeights.length; offset += 1) {
      this.#bufferWeights.push(incomingWeights[offset]);
    }
    const text = this.#buffer;
    const weights = this.#bufferWeights;
    let start = 0;
    let startByte = this.#bufferStartByte;
    let index = this.#scanIndex;

    while (index < text.length) {
      const char = text[index];
      if (char === '\n') {
        this.#appendSegments(lines, text.slice(start, index), startByte, hostTime, weights.slice(start, index));
        startByte += sumRawWeights(weights, start, index + 1);
        index += 1;
        start = index;
        continue;
      }
      if (char === '\r') {
        if (this.#crMode === 'overwrite') {
          if (index + 1 >= text.length) {
            this.#buffer = text.slice(start, index);
            this.#bufferWeights = weights.slice(start, index);
            this.#bufferStartByte = startByte;
            this.#scanIndex = this.#buffer.length;
            this.#pendingCrOverwrite = true;
            return lines;
          }
          if (text[index + 1] === '\n') {
            this.#appendSegments(lines, text.slice(start, index), startByte, hostTime, weights.slice(start, index));
            startByte += sumRawWeights(weights, start, index + 2);
            index += 2;
          } else {
            startByte += sumRawWeights(weights, start, index + 1);
            index += 1;
          }
          start = index;
          continue;
        }
        this.#appendSegments(lines, text.slice(start, index), startByte, hostTime, weights.slice(start, index));
        if (index + 1 >= text.length) {
          this.#skipLeadingLf = true;
          startByte += sumRawWeights(weights, start, index + 1);
          index += 1;
          start = index;
          break;
        }
        const step = text[index + 1] === '\n' ? 2 : 1;
        startByte += sumRawWeights(weights, start, index + step);
        index += step;
        start = index;
        continue;
      }
      index += 1;
    }

    if (start > 0) {
      this.#buffer = text.slice(start);
      this.#bufferWeights = weights.slice(start);
    }
    this.#bufferStartByte = startByte;
    this.#scanIndex = this.#buffer.length;

    while (this.#buffer.length > this.#maxLineChars) {
      const piece = this.#buffer.slice(0, this.#maxLineChars);
      const pieceWeights = this.#bufferWeights.slice(0, this.#maxLineChars);
      const pieceEncoded = utf8Length(piece);
      const pieceActual = sumRawWeights(pieceWeights);
      lines.push({
        text: piece,
        hostTime,
        byteOffset: this.#bufferStartByte,
        ...(pieceActual !== pieceEncoded ? { byteLength: pieceActual } : {}),
        truncated: true,
      });
      this.#bufferStartByte += pieceActual;
      this.#buffer = this.#buffer.slice(this.#maxLineChars);
      this.#bufferWeights = this.#bufferWeights.slice(this.#maxLineChars);
      this.#scanIndex = 0;
    }
  }

  #appendSegments(lines, text, startByte, hostTime, weights = null) {
    const encodedLength = utf8Length(text);
    const actualLength = Array.isArray(weights)
      ? sumRawWeights(weights, 0, text.length)
      : encodedLength;
    if (text.length <= this.#maxLineChars) {
      lines.push({
        text,
        hostTime,
        byteOffset: startByte,
        ...(actualLength !== encodedLength ? { byteLength: actualLength } : {}),
      });
      return;
    }
    let offset = 0;
    let currentByte = startByte;
    while (offset < text.length) {
      const end = Math.min(text.length, offset + this.#maxLineChars);
      const piece = text.slice(offset, end);
      const pieceEncoded = utf8Length(piece);
      const pieceActual = Array.isArray(weights)
        ? sumRawWeights(weights, offset, end)
        : pieceEncoded;
      lines.push({
        text: piece,
        hostTime,
        byteOffset: currentByte,
        ...(pieceActual !== pieceEncoded ? { byteLength: pieceActual } : {}),
        truncated: true,
      });
      currentByte += pieceActual;
      offset = end;
    }
  }
}

function stripByteOffset({ text, hostTime, truncated }) {
  return { text, hostTime, ...(truncated === true ? { truncated: true } : {}) };
}
