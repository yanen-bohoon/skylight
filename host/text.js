import { sanitizeTerminalText } from './terminal-text.js';

/**
 * CLI 输出用的两个纯函数（从已删除的 `host/serial-cli-bridge.js` 搬来）。
 *
 * 旧桥整体退役（独立主机的动作面取代了它），但 `stripAnsi` 仍被
 * `scripts/serial-cli.mjs` 用来把 Agent 看到的文本清成纯文本，`execOutputText`
 * 仍被 CLI 的标记区间用例引用。两者都不碰 I/O，留在 host 层当纯文本工具。
 */

/** Strip ANSI escape sequences so CLI output is plain text for Agents. */
export function stripAnsi(text) {
  return typeof text === 'string' ? text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '') : text;
}

/**
 * 从屏幕文本里按一次 exec 的开始/结束标记切出 stdout。
 *
 * 终端只有一屏合并输出（stdout 与 stderr 已分不开），这里只回答「这一段屏幕属于本次命令」：
 *  - 两端标记都在：精确区间，`complete:true`；
 *  - 标记不全（缺 BEGIN 或 END）：不猜，stdout 留空，`complete:false`。
 *
 * 「只有 END」也留空：屏幕上「BEGIN 被长输出滚出屏了」与「BEGIN 从没打印出来」长得一模一样，
 * 后者会把 END 之前的旧提示符/上一条残留当成本次输出。宁可让调用方看到「这次没拿到输出」，
 * 也不交残渣；想拿长输出的尾部，缩小命令分次读即可。
 *
 * @param {{lines?: unknown[]} | null} screen
 * @param {{ begin: string, end: string }} markers
 * @returns {{ text: string, complete: boolean }}
 */
export function execOutputText(screen, markers) {
  const lines = Array.isArray(screen?.lines)
    ? screen.lines.map((line) => sanitizeTerminalText(typeof line === 'string' ? line : String(line ?? '')))
    : [];
  const at = (marker, from = 0) => {
    for (let index = from; index < lines.length; index += 1) {
      if (lines[index].trim() === marker) return index;
    }
    return -1;
  };
  const beginAt = at(markers.begin);
  const endAt = at(markers.end, Math.max(0, beginAt));
  if (beginAt >= 0 && endAt > beginAt) {
    const region = lines.slice(beginAt + 1, endAt);
    // 结束标记带前导换行：输出本来就以换行结尾时，区间末尾会多一个空行。去掉它，
    // 「有没有尾换行」就不再影响交付的文本。
    if (region.length > 0 && region[region.length - 1] === '') region.pop();
    return { text: region.join('\n'), complete: true };
  }
  return { text: '', complete: false };
}
