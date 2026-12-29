const DEFAULT_MAX_LINE_CHARS = 64 * 1024;

const utf8Length = (text) => Buffer.byteLength(text, 'utf8');

const EMPTY_UTF8 = Buffer.alloc(0);

// 只保留 TextDecoder 流式解码真正还在内部暂存的合法 UTF-8 前缀字节（最多 3 字节）。
// 非法续字节/非法首字节会被解码器立刻输出替换字符，不算挂起字节。
function pendingUtf8Suffix(previousPending, chunk) {
  const chunkTail = chunk.length > 4 ? chunk.subarray(chunk.length - 4) : chunk;
  const combined = previousPending.length === 0
    ? chunkTail
    : Buffer.concat([previousPending, chunkTail]);
  const window = combined.length > 4 ? combined.subarray(combined.length - 4) : combined;
  let lastStart = -1;
  for (let index = window.length - 1; index >= 0; index -= 1) {
    if ((window[index] & 0xc0) !== 0x80) {
      lastStart = index;
      break;
    }
  }
  if (lastStart === -1) return EMPTY_UTF8;
  const lead = window[lastStart];
  let expected;
  if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
  else return EMPTY_UTF8;
  const available = window.length - lastStart;
  if (available >= 2) {
    const second = window[lastStart + 1];
    if (lead === 0xe0 && second < 0xa0) return EMPTY_UTF8;
    if (lead === 0xed && second > 0x9f) return EMPTY_UTF8;
    if (lead === 0xf0 && second < 0x90) return EMPTY_UTF8;
    if (lead === 0xf4 && second > 0x8f) return EMPTY_UTF8;
  }
  if (available >= expected) return EMPTY_UTF8;
  return Buffer.from(window.subarray(lastStart));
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
  #decoder = new TextDecoder('utf-8');
  #buffer = '';
  #bufferStartByte = 0; // #buffer[0] 在原始 RX 字节流中的精确字节偏移
  #scanIndex = 0;
  #pendingUtf8 = EMPTY_UTF8; // 上一块尾部未解码完成的合法 UTF-8 前缀字节（TextDecoder 内部暂存）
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
    // 解码器里尚未拼完的 UTF-8 字节在 decode() 时会变成 U+FFFD；偏移推进必须按这些
    // 字节在原始 RX 流中的真实数量，而不是 U+FFFD 的 UTF-8 编码长度（3 字节）。
    const pendingUtf8Bytes = this.#pendingUtf8.length;
    const tail = this.#decoder.decode();
    this.#pendingUtf8 = EMPTY_UTF8;
    const lines = [];
    const pendingCrOverwrite = this.#pendingCrOverwrite;
    const skipLeadingLf = this.#skipLeadingLf;
    this.#pendingCrOverwrite = false;
    this.#skipLeadingLf = false;
    if (pendingCrOverwrite) {
      this.#emitPendingBuffer(lines, hostTime);
      this.#scanIndex = 0;
      return lines;
    }
    let remaining = tail;
    if (skipLeadingLf) {
      if (remaining.startsWith('\n')) remaining = remaining.slice(1);
      // 上一块以裸 CR 结束时旧行已经交付；缓冲里若还有半行也必须在本块数据之前隔离落行。
      this.#emitPendingBuffer(lines, hostTime);
    }
    if (remaining.length > 0) {
      this.#drainText(lines, remaining, hostTime);
    }
    // 未解码完的 UTF-8 尾字节经 decode() 变成替换字符后，留在 #buffer 的半行也必须
    // 独立成行并清空状态；否则它会和挂起/复位后的新数据粘成一行。
    const tailRawAdjustment = pendingUtf8Bytes > 0 ? pendingUtf8Bytes - utf8Length(remaining) : 0;
    this.#emitPendingBuffer(lines, hostTime, tailRawAdjustment);
    this.#scanIndex = 0;
    return lines;
  }

  #emitPendingBuffer(lines, hostTime, rawAdjustment = 0) {
    if (this.#buffer.length === 0) return;
    const text = this.#buffer;
    const startByte = this.#bufferStartByte;
    const rawLength = Math.max(0, utf8Length(text) + rawAdjustment);
    this.#buffer = '';
    this.#bufferStartByte += rawLength;
    this.#appendSegments(lines, text, startByte, hostTime, rawLength);
  }

  #run(chunk, hostTime) {
    let decoded = '';
    let bytes = null;
    if (typeof chunk === 'string') {
      decoded = chunk;
    } else if (chunk !== undefined && chunk !== null) {
      bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      decoded = this.#decoder.decode(bytes, { stream: true });
    }

    if (bytes !== null) {
      this.#pendingUtf8 = pendingUtf8Suffix(this.#pendingUtf8, bytes);
    } else {
      this.#pendingUtf8 = EMPTY_UTF8;
    }

    if (decoded.length === 0) return [];

    const lines = [];
    if (this.#pendingCrOverwrite) {
      this.#pendingCrOverwrite = false;
      // 上一块保留了 '#buffer'（不含末尾 CR，#bufferStartByte + utf8Length(#buffer) 即 CR 字节偏移）；
      // 若本块以 LF 开头则 CRLF 成行（余下从 CR+2 字节起），否则覆盖重来（从 CR+1 字节起）。
      const afterCrByte = this.#bufferStartByte + utf8Length(this.#buffer) + 1;
      if (decoded.startsWith('\n')) {
        if (this.#buffer.length > 0) this.#appendSegments(lines, this.#buffer, this.#bufferStartByte, hostTime);
        const rest = decoded.slice(1);
        this.#buffer = '';
        this.#bufferStartByte = afterCrByte + 1;
        this.#scanIndex = 0;
        if (rest.length > 0) this.#drainText(lines, rest, hostTime);
        return lines;
      }
      // 裸 CR 覆盖：丢弃旧 #buffer，本块首字符从 afterCrByte 起。
      this.#buffer = '';
      this.#bufferStartByte = afterCrByte;
      this.#drainText(lines, decoded, hostTime);
      return lines;
    }
    if (this.#skipLeadingLf) {
      this.#skipLeadingLf = false;
      if (decoded.startsWith('\n')) {
        const rest = decoded.slice(1);
        // #bufferStartByte 已越过 '\r' 指向 '\n'，故 '\n' 之后首个字节在 bufferStartByte + 1。
        this.#buffer = '';
        this.#bufferStartByte += 1;
        this.#scanIndex = 0;
        if (rest.length > 0) this.#drainText(lines, rest, hostTime);
        return lines;
      }
    }
    this.#drainText(lines, decoded, hostTime);
    return lines;
  }

  #drainText(lines, incoming, hostTime) {
    this.#buffer += incoming;
    const text = this.#buffer;
    let start = 0;
    let startByte = this.#bufferStartByte;
    let index = this.#scanIndex;

    while (index < text.length) {
      const char = text[index];
      if (char === '\n') {
        this.#appendSegments(lines, text.slice(start, index), startByte, hostTime);
        startByte += utf8Length(text.slice(start, index + 1));
        index += 1;
        start = index;
        continue;
      }
      if (char === '\r') {
        if (this.#crMode === 'overwrite') {
          if (index + 1 >= text.length) {
            this.#buffer = text.slice(start, index);
            this.#bufferStartByte = startByte;
            this.#scanIndex = this.#buffer.length;
            this.#pendingCrOverwrite = true;
            return lines;
          }
          if (text[index + 1] === '\n') {
            this.#appendSegments(lines, text.slice(start, index), startByte, hostTime);
            startByte += utf8Length(text.slice(start, index + 2));
            index += 2;
          } else {
            startByte += utf8Length(text.slice(start, index + 1));
            index += 1;
          }
          start = index;
          continue;
        }
        this.#appendSegments(lines, text.slice(start, index), startByte, hostTime);
        if (index + 1 >= text.length) {
          this.#skipLeadingLf = true;
          startByte += utf8Length(text.slice(start, index + 1));
          index += 1;
          start = index;
          break;
        }
        const step = text[index + 1] === '\n' ? 2 : 1;
        startByte += utf8Length(text.slice(start, index + step));
        index += step;
        start = index;
        continue;
      }
      index += 1;
    }

    this.#buffer = text.slice(start);
    this.#bufferStartByte = startByte;
    this.#scanIndex = this.#buffer.length;

    while (this.#buffer.length > this.#maxLineChars) {
      const piece = this.#buffer.slice(0, this.#maxLineChars);
      lines.push({ text: piece, hostTime, byteOffset: this.#bufferStartByte, truncated: true });
      this.#bufferStartByte += utf8Length(piece);
      this.#buffer = this.#buffer.slice(this.#maxLineChars);
      this.#scanIndex = 0;
    }
  }

  #appendSegments(lines, text, startByte, hostTime, rawLength = null) {
    const encodedLength = utf8Length(text);
    const actualLength = Number.isInteger(rawLength) && rawLength >= 0 ? rawLength : encodedLength;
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
      const piece = text.slice(offset, offset + this.#maxLineChars);
      const isLast = offset + piece.length >= text.length;
      const pieceEncoded = utf8Length(piece);
      const pieceActual = isLast ? Math.max(0, actualLength - (currentByte - startByte)) : pieceEncoded;
      lines.push({
        text: piece,
        hostTime,
        byteOffset: currentByte,
        ...(pieceActual !== pieceEncoded ? { byteLength: pieceActual } : {}),
        truncated: true,
      });
      currentByte += pieceActual;
      offset += this.#maxLineChars;
    }
  }
}

function stripByteOffset({ text, hostTime, truncated }) {
  return { text, hostTime, ...(truncated === true ? { truncated: true } : {}) };
}
