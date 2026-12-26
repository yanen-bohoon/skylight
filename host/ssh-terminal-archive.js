/**
 * SSH 终端归档视图（只读）。
 *
 * G3 起归档的唯一写入源是 `ChannelArchiveWriter`（`lines.ndjson(.gz)` + `raw.bin`
 * + 索引/meta）；本模块不持久化任何第二份归档，也不保存整屏 ANSI 快照或宿主
 * 绝对路径。它只从归档读取转录行、raw 计数/缺口与统一 `log`/`raw`
 * evidenceRef，供 `ssh.archive.get` / `ssh.archive.now` 回放。
 */

import { createHash } from 'node:crypto';
import {
  EMPTY_SHA256,
  createChannelEvidenceRef,
} from './devsession-contract.js';
import { EMPTY_RAW_SHA256 } from './raw-log.js';

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** 与旧视图兼容的展示上限（只影响返回的展示数组，不改变归档本身的有界上限）。 */
export const SSH_ARCHIVE_MAX_LINES = 4000;
export const SSH_ARCHIVE_MAX_LINE_CHARS = 4000;
export const SSH_ARCHIVE_MAX_INPUT_EVENTS = 2000;
export const SSH_ARCHIVE_DEFAULT_PORT = 22;

function textValue(value, max = 4096) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function integerValue(value, fallback = 0) {
  return Number.isInteger(value) ? value : fallback;
}

function normalizeLines(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((line) => typeof line === 'string')
    .slice(-SSH_ARCHIVE_MAX_LINES)
    .map((line) => line.slice(0, SSH_ARCHIVE_MAX_LINE_CHARS));
}

function normalizeInputEvents(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((event) => event !== null && typeof event === 'object')
    .slice(-SSH_ARCHIVE_MAX_INPUT_EVENTS)
    .map((event) => ({
      actor: event.actor === 'agent' ? 'agent' : 'human',
      text: textValue(event.text, 4000),
      at: integerValue(event.at, 0),
    }))
    .filter((event) => event.text !== '');
}

/** 展示/回放用的 SSH 归档视图（无 ANSI、无 identityFile、无宿主路径）。 */
export function buildSshArchiveView({
  meta = {},
  lines = [],
  inputEvents = [],
  evidenceRefs = [],
  rawStatus = null,
} = {}) {
  const sessionId = textValue(meta.sessionId, 200);
  if (sessionId === '') return null;
  const createdAt = Number.isFinite(meta.createdAt) ? Math.trunc(meta.createdAt) : null;
  const closedAt = Number.isFinite(meta.closedAt) ? Math.trunc(meta.closedAt) : Date.now();
  const rawLostBytes = Number.isSafeInteger(rawStatus?.lostBytes) ? rawStatus.lostBytes : 0;
  const rawGaps = Array.isArray(rawStatus?.gaps)
    ? rawStatus.gaps.map((gap) => ({ streamOffset: gap.streamOffset, bytes: gap.bytes }))
    : [];
  const view = {
    sessionId,
    transport: 'ssh',
    source: 'ssh',
    host: textValue(meta.host, 512),
    user: textValue(meta.user, 256),
    port: Number.isInteger(meta.port)
      ? meta.port
      : (typeof meta.port === 'string' && Number.isInteger(Number(meta.port)) && Number(meta.port) > 0
        ? Number(meta.port)
        : SSH_ARCHIVE_DEFAULT_PORT),
    name: textValue(meta.name, 512),
    label: textValue(meta.label, 1024),
    origin: meta.origin === 'ai' ? 'ai' : 'human',
    projectKey: textValue(meta.projectKey, 200),
    createdAt,
    closedAt,
    cols: Number.isInteger(meta.cols) && meta.cols > 0 ? meta.cols : 80,
    rows: Number.isInteger(meta.rows) && meta.rows > 0 ? meta.rows : 24,
    lines: normalizeLines(lines),
    inputEvents: normalizeInputEvents(inputEvents),
    // 统一 evidenceRef 只存索引（archiveId/channelId/offset/length/digest/at），不存内容。
    evidenceRefs: Array.isArray(evidenceRefs) ? evidenceRefs.map((ref) => ({ ...ref })) : [],
    lostBytes: rawLostBytes,
    gaps: rawGaps,
  };
  if (typeof meta.archiveId === 'string' && meta.archiveId !== '') view.archiveId = meta.archiveId;
  if (typeof meta.channelId === 'string' && meta.channelId !== '') view.channelId = meta.channelId;
  if (Number.isInteger(meta.generation)) view.generation = meta.generation;
  if (meta.lostLines !== undefined && Number.isInteger(meta.lostLines)) view.lostLines = meta.lostLines;
  return Object.freeze(view);
}

/** 解析归档 ndjson 页：只保留 x 文本（去掉结尾换行），返回 { lines, badLines }。 */
function parseTranscriptPage(pageBytes) {
  const text = pageBytes.toString('utf8');
  const lines = [];
  let badLines = 0;
  for (const raw of text.split('\n')) {
    const rawLine = raw.replace(/\r$/, '');
    if (rawLine.trim() === '') continue;
    try {
      const value = JSON.parse(rawLine);
      if (value === null || typeof value !== 'object' || Array.isArray(value) || typeof value.x !== 'string') {
        badLines += 1;
        continue;
      }
      lines.push(value.x.replace(/[\r\n]+$/, ''));
    } catch {
      badLines += 1;
    }
  }
  return { lines, badLines };
}

/**
 * 从唯一归档源读取 SSH 归档视图（只读：不写索引、不写时间线、不修复文件）。
 * 返回 null 表示该会话没有归档。
 */
export async function readSshArchiveView({
  archive,
  projectKey = null,
  sessionId,
  directoryName = null,
  inputEvents = [],
  requireKind = null,
  maxLines = SSH_ARCHIVE_MAX_LINES,
} = {}) {
  if (archive === null || archive === undefined || typeof archive.readSessionMeta !== 'function') return null;
  const located = typeof projectKey === 'string' && projectKey !== ''
    ? await archive.readSessionMeta({ projectKey, sessionId, directoryName })
    : await archive.readSessionMeta({ sessionId, directoryName });
  if (located === null) return null;
  const meta = located.meta ?? {};
  if (typeof requireKind === 'string' && requireKind !== '' && meta.kind !== requireKind) return null;
  const lineCap = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : SSH_ARCHIVE_MAX_LINES;
  const lines = [];
  let offsetBytes = 0;
  let logEnd = 0;
  let hasMore = false;
  let badLines = 0;
  const pageBytesList = [];
  if (typeof archive.read === 'function') {
    for (;;) {
      if (lines.length >= lineCap) {
        hasMore = true;
        break;
      }
      let page;
      try {
        page = await archive.read({
          projectKey: located.projectKey ?? projectKey ?? null,
          sessionId,
          offsetBytes,
          maxBytes: 256 * 1024,
          directoryName: located.directoryName,
        });
      } catch (error) {
        if (error?.code === 'session/log-not-found') break;
        throw error;
      }
      const pageBytes = Buffer.from(page.bytes, 'base64');
      if (pageBytes.length > 0) pageBytesList.push(pageBytes);
      const previousOffset = offsetBytes;
      logEnd = page.nextOffsetBytes;
      const parsed = parseTranscriptPage(pageBytes);
      badLines += parsed.badLines;
      for (const line of parsed.lines) {
        if (lines.length >= lineCap) {
          hasMore = true;
          break;
        }
        lines.push(line);
      }
      offsetBytes = page.nextOffsetBytes;
      if (page.eof || offsetBytes <= previousOffset) break;
    }
  }
  const rawStatus = typeof archive.rawArchiveStatus === 'function'
    ? await archive.rawArchiveStatus({
      projectKey: located.projectKey ?? projectKey ?? null,
      sessionId,
      directoryName: located.directoryName,
    })
    : null;
  const generation = Number.isInteger(meta.generation) && meta.generation >= 0 ? meta.generation : 0;
  const source = 'ssh';
  const archiveId = typeof meta.archiveId === 'string' && meta.archiveId !== '' ? meta.archiveId : null;
  const channelId = typeof meta.channelId === 'string' && meta.channelId !== '' ? meta.channelId : null;
  const at = Number.isFinite(meta.closedAt) ? Math.trunc(meta.closedAt)
    : (Number.isFinite(meta.createdAt) ? Math.trunc(meta.createdAt) : 0);
  const evidenceRefs = [];
  if (archiveId !== null && channelId !== null) {
    // log 引用：从归档重建拿第一行的精确 offset/length/sha256（只读、不写索引）。
    let lineRecord = null;
    let rawRecord = null;
    if (typeof archive.rebuildIndex === 'function') {
      try {
        const index = await archive.rebuildIndex({
          projectKey: located.projectKey ?? projectKey ?? null,
          sessionId,
          directoryName: located.directoryName,
          maxEntries: 1,
        });
        lineRecord = index.lines.entries[0] ?? null;
        rawRecord = index.raw.available === true ? (index.raw.records[0] ?? null) : null;
      } catch {
        lineRecord = null;
        rawRecord = null;
      }
    }
    if (lineRecord === null && logEnd > 0 && pageBytesList.length > 0) {
      const joined = Buffer.concat(pageBytesList);
      lineRecord = {
        lineCursor: 1,
        offsetBytes: 0,
        length: joined.length,
        sha256: sha256Hex(joined),
      };
    }
    if (lineRecord !== null) {
      evidenceRefs.push(createChannelEvidenceRef({
        kind: 'log',
        archiveId,
        channelId,
        sessionId,
        source,
        projectKey: located.projectKey ?? projectKey ?? '',
        generation,
        lineCursor: lineRecord.lineCursor,
        offsetBytes: lineRecord.offsetBytes,
        length: lineRecord.length,
        sha256: lineRecord.sha256 ?? EMPTY_SHA256,
        at,
      }));
    }
    if (rawRecord !== null) {
      const length = Math.min(rawRecord.length, 4096);
      let resolvedSha = null;
      try {
        const resolved = await archive.resolveEvidenceRef({
          projectKey: located.projectKey ?? projectKey ?? null,
          evidenceRef: {
            kind: 'raw',
            archiveId,
            channelId,
            sessionId,
            source,
            byteOffset: rawRecord.streamOffset,
            length,
            sha256: EMPTY_RAW_SHA256,
            at,
          },
        });
        if (typeof resolved.sha256 === 'string' && resolved.sha256 !== '') resolvedSha = resolved.sha256;
      } catch {
        resolvedSha = null;
      }
      // 摘要取不到（例如首条记录正好跨缺口）就不编造 evidenceRef，避免给出不可校验的假引用。
      if (resolvedSha !== null) {
        evidenceRefs.push(createChannelEvidenceRef({
          kind: 'raw',
          archiveId,
          channelId,
          sessionId,
          source,
          projectKey: located.projectKey ?? projectKey ?? '',
          generation,
          byteOffset: rawRecord.streamOffset,
          length,
          sha256: resolvedSha,
          at,
        }));
      }
    }
  }
  const view = buildSshArchiveView({
    meta,
    lines,
    inputEvents,
    evidenceRefs,
    rawStatus,
  });
  if (view === null) return null;
  if (hasMore || badLines > 0 || meta.lostLines !== undefined) {
    return Object.freeze({ ...view, truncatedLines: hasMore, badLines });
  }
  return view;
}
