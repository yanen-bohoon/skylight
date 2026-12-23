$ErrorActionPreference = 'Continue'
$root = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist'
Set-Location $root

$mutations = @(
  @{ id = 'M1';  what = '落盘依赖订阅者'; file = 'host/serial-session.js';
     from = '    this.#persistLines(lines);'; toc = '    if (this.#listeners.size > 0) this.#persistLines(lines);' },
  @{ id = 'M2';  what = '去掉写队列高水位回压'; file = 'host/log-archive.js';
     from = '    if (!this.#backpressured && this.#queuedBytes >= PERSIST_QUEUE_HIGH_WATERMARK_BYTES) {'; toc = '    if (false) {' },
  @{ id = 'M3';  what = '去掉打开时的半行修复'; file = 'host/log-archive.js';
     from = '    await handle.truncate(complete);'; toc = '    void complete;' },
  @{ id = 'M4';  what = '关闭时不等队列写完（只去掉 close 里那句）'; file = 'host/log-archive.js';
     from = "    const drained = await this.#waitForDrain(this.#drainTimeoutMs);`r`n    if (!drained) {`r`n      this.#drainTimedOut = true;"; toc = "    const drained = true;`r`n    if (!drained) {`r`n      this.#drainTimedOut = true;" },
  @{ id = 'M5';  what = '关闭时不 fsync'; file = 'host/log-archive.js';
     from = "    this.#stopLeaseTimer();`r`n    await this.#syncNow();"; toc = '    this.#stopLeaseTimer();' },
  @{ id = 'M6';  what = '写失败不上报（writer 单路径）'; file = 'host/log-archive.js';
     from = '      this.#onFailure?.(failure);'; toc = '      void failure;' },
  @{ id = 'M7';  what = '去掉活动会话保护'; file = 'host/log-archive.js';
     from = '        if (active.has(base) || await this.#hasLiveLease(target, now)) {'; toc = '        if (false) {' },
  @{ id = 'M8';  what = '去掉 days<=0「不按天删」'; file = 'host/log-archive.js';
     from = '    const closedCutoffMs = days > 0 ? days * DAY_MS : Number.POSITIVE_INFINITY;'; toc = '    const closedCutoffMs = days * DAY_MS;' },
  @{ id = 'M9';  what = '去掉 dryRun 只报不删'; file = 'host/log-archive.js';
     from = '        if (dryRun) {'; toc = '        if (false) {' },
  @{ id = 'M10'; what = '去掉真实路径/链接防护'; file = 'host/log-archive.js';
     from = '        if (!await this.#isVerifiedChild(realProjectDir, target, name)) {'; toc = '        if (false) {' },
  @{ id = 'M11'; what = '去掉 offset 越界校验'; file = 'host/log-archive.js';
     from = '    if (offsetBytes > source.end) {'; toc = '    if (false) {' },
  @{ id = 'M12'; what = 'prune 不按调用方项目'; file = 'host/log-archive.js';
     from = "    if (days <= 0 && maxBytes === 0) return summary;`r`n`r`n    const projectDir = this.projectDirectory(projectKey);"; toc = "    if (days <= 0 && maxBytes === 0) return summary;`r`n`r`n    const projectDir = this.#directory;" },
  @{ id = 'M13'; what = '关闭会话时不收尾写入器'; file = 'host/serial-service.js';
     from = '    await this.#closeLogPersister(sessionId);'; toc = '    void sessionId;' },
  @{ id = 'M14'; what = 'x 不带换行（改冻结格式）'; file = 'host/log-archive.js';
     from = '  return { t: at, s: recordKindOf(line), x: `${text}\n` };'; toc = '  return { t: at, s: recordKindOf(line), x: text };' },
  @{ id = 'M15'; what = '两条失败上报路径都去掉'; file = 'host/log-archive.js';
     from = '      this.#onFailure?.(failure);'; toc = '      void failure;';
     file2 = 'host/serial-session.js'; from2 = '    if (rejected <= 0) return;'; toc2 = '    if (rejected >= 0) return;' },
  @{ id = 'N1';  what = '~n 先过整名白名单（阻断1 原形）'; file = 'host/log-archive.js';
     from = '  const match = SESSION_DIRECTORY.exec(name);'; toc = "  if (!isSafeLogSegment(name)) return null;`r`n  const match = SESSION_DIRECTORY.exec(name);" },
  @{ id = 'N2';  what = '去掉写者租约活动判定'; file = 'host/log-archive.js';
     from = '    return now - heartbeat <= LEASE_STALE_MS;'; toc = "    void heartbeat;`r`n    return false;" },
  @{ id = 'N3';  what = '目标消失不检查（继续 accepted）'; file = 'host/log-archive.js';
     from = '    if (this.#queue.length === 0 && !this.#draining && !this.#targetExistsSync()) {'; toc = '    if (false) {' },
  @{ id = 'N4';  what = '去掉崩溃会话陈旧规则'; file = 'host/log-archive.js';
     from = '    const staleCutoffMs = days > 0 ? Math.max(days * DAY_MS, DAY_MS) : Number.POSITIVE_INFINITY;'; toc = '    const staleCutoffMs = Number.POSITIVE_INFINITY;' },
  @{ id = 'N5';  what = '去掉容量淘汰'; file = 'host/log-archive.js';
     from = '    if (maxBytes > 0 && summary.projectBytes > maxBytes) {'; toc = '    if (false) {' },
  @{ id = 'N6';  what = '去掉收尾压缩'; file = 'host/log-archive.js';
     from = '    if (this.#compressOnClose) {'; toc = '    if (false) {' },
  @{ id = 'N7';  what = 'durable 计数不更新'; file = 'host/log-archive.js';
     from = '      this.#linesDurable = snapshot;'; toc = '      void snapshot;' },
  @{ id = 'N8';  what = '默认 fsync 间隔改 0'; file = 'host/log-archive.js';
     from = 'export const DEFAULT_FSYNC_INTERVAL_MS = 1000;'; toc = 'export const DEFAULT_FSYNC_INTERVAL_MS = 0;' },
  @{ id = 'N9';  what = '默认 fsync 间隔改 1e9'; file = 'host/log-archive.js';
     from = 'export const DEFAULT_FSYNC_INTERVAL_MS = 1000;'; toc = 'export const DEFAULT_FSYNC_INTERVAL_MS = 1000000000;' },
  @{ id = 'N10'; what = '先 open 再挂落盘（P1-2）'; file = 'host/serial-service.js';
     from = "      const writer = await this.#attachLogPersister(sessionId, session, {`r`n        path: sessionOptions.path,`r`n        baudRate,`r`n      });`r`n      await session.open();"; toc = "      await session.open();`r`n      const writer = await this.#attachLogPersister(sessionId, session, {`r`n        path: sessionOptions.path,`r`n        baudRate,`r`n      });" },
  @{ id = 'N11'; what = 'dispose 不停定时清理'; file = 'host/log-archive.js';
     from = "    this.stopPruneTimer();`r`n    for (const writer of this.#writers.values()) writer.dispose();"; toc = '    for (const writer of this.#writers.values()) writer.dispose();' },
  @{ id = 'N12'; what = 'read 返回最早那一次（P1-3）'; file = 'host/log-archive.js';
     from = "      .sort((left, right) => (sessionDirectoryIndex(right) ?? 0) - (sessionDirectoryIndex(left) ?? 0));"; toc = "      .sort((left, right) => (sessionDirectoryIndex(left) ?? 0) - (sessionDirectoryIndex(right) ?? 0));" },
  @{ id = 'N13'; what = 'P1-5：去掉写队列硬上限'; file = 'host/log-archive.js';
     from = '    if (this.#queuedBytes + bytes > MAX_PERSIST_QUEUE_BYTES) {'; toc = '    if (false) {' },
  @{ id = 'N14'; what = 'P1-5：排空超时不报失败'; file = 'host/log-archive.js';
     from = "    if (!drained) {`r`n      // `pendingLines` 是"; toc = "    if (false) {`r`n      // `pendingLines` 是" },
  @{ id = 'N15'; what = 'P1-6：logs 端点信任 payload 的 projectKey'; file = 'host/rpc.js';
     from = "        const scope = strictLogScope();`r`n        if (scope.error) return scope.error;`r`n        const validation = validateLogsPrunePayload(payload);"; toc = "        const scope = { projectKey: resolveProjectKey(payload?.projectKey) };`r`n        const validation = validateLogsPrunePayload(payload);" },
  @{ id = 'N16'; what = 'P1-7：坏行不跳过不计数'; file = 'host/log-archive.js';
     from = '    const filtered = filterNdjsonLines(pageBytes);'; toc = '    const filtered = { bytes: pageBytes, badLines: 0 };' },
  @{ id = 'N17'; what = '默认容量上限回 0（owner 决定没落地）'; file = 'host/log-archive.js';
     from = 'export const DEFAULT_MAX_PROJECT_BYTES = 2 * 1024 * 1024 * 1024;'; toc = 'export const DEFAULT_MAX_PROJECT_BYTES = 0;' },
  @{ id = 'N18'; what = 'P1-7：页尾不对齐换行'; file = 'host/log-archive.js';
     from = '      pageEnd = offsetBytes + newline + 1;'; toc = '      pageEnd = offsetBytes + windowLength;' },
  @{ id = 'N19'; what = 'P2-1：会话侧把首批被拒再算一次'; file = 'host/serial-session.js';
     from = '    if (reported) return;'; toc = '    void reported;' },
  @{ id = 'N20'; what = 'P2-2：超时 details 报队列长度（0）而不是 pendingLines'; file = 'host/log-archive.js';
     from = '        { drainTimeoutMs: this.#drainTimeoutMs, pendingLines, linesLost },'; toc = '        { drainTimeoutMs: this.#drainTimeoutMs, queuedLines: this.#queue.length, linesLost },' },
  @{ id = 'N21'; what = 'P2-3：小页放大到 64 KiB（lastIndexOf）'; file = 'host/log-archive.js';
     from = '        const index = more.indexOf(0x0a);'; toc = '        const index = more.lastIndexOf(0x0a);' }
)

$results = @()
foreach ($m in $mutations) {
  $path = Join-Path $root $m.file
  $text = [IO.File]::ReadAllText($path)
  $from = $m.from
  if ($text.IndexOf($from) -lt 0) { $from = $from.Replace("`r`n", "`n") }
  if ($text.IndexOf($from) -lt 0) {
    $results += [pscustomobject]@{ id = $m.id; what = $m.what; applied = 'NOT-FOUND'; exit = ''; failed = '' }
    continue
  }
  [IO.File]::WriteAllText($path, $text.Replace($from, $m.toc))
  $second = $null
  if ($m.file2) {
    $secondPath = Join-Path $root $m.file2
    $secondText = [IO.File]::ReadAllText($secondPath)
    $from2 = $m.from2
    if ($secondText.IndexOf($from2) -lt 0) { $from2 = $from2.Replace("`r`n", "`n") }
    $second = @{ path = $secondPath; text = $secondText }
    [IO.File]::WriteAllText($secondPath, $secondText.Replace($from2, $m.toc2))
  }
  try {
    $out = (& node --test --test-isolation=none 'test/log-persist.test.mjs' 2>&1 | Out-String)
    $code = $LASTEXITCODE
    $outLines = $out -split "`r?`n"
    $failedNames = @($outLines | Where-Object { $_ -match '^✖ ' } | ForEach-Object { $_.Trim() } | Select-Object -Unique)
    $results += [pscustomobject]@{
      id = $m.id
      what = $m.what
      applied = 'yes'
      exit = $code
      failed = ($failedNames -join ' | ')
    }
  } finally {
    [IO.File]::WriteAllText($path, $text)
    if ($second -ne $null) { [IO.File]::WriteAllText($second.path, $second.text) }
  }
}

$results | Format-List | Out-String -Width 400 | Set-Content -Encoding utf8 _mutation_results.txt
$results | ForEach-Object { "$($_.id) [$($_.applied)] exit=$($_.exit) :: $($_.what)" }
