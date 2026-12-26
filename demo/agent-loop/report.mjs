/**
 * 任务日志 HTML 生成器：自包含、无外链、可离线打开。
 *
 * 只做静态渲染：不引外部 CSS/JS/字体，不对接网络。所有输入都来自本次演示进程
 * 记录下来的公开面请求/响应、事件帧与模拟器动作。
 */

const HTML_ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/gu, (char) => HTML_ESCAPE[char]);
}

function json(value) {
  return esc(JSON.stringify(value, null, 2));
}

function timeOf(ms) {
  if (!Number.isFinite(ms)) return '—';
  return `${new Date(ms).toISOString().replace('T', ' ').slice(0, 23)}Z`;
}

function short(value, max = 120) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function badge(text, kind = '') {
  return `<span class="badge ${kind}">${esc(text)}</span>`;
}

function exchangeOutcome(exchange) {
  if (exchange.ok === true) return { text: 'ok', cls: 'ok' };
  if (exchange.expected === true) return { text: `预期失败 · ${exchange.errorCode ?? 'error'}`, cls: 'expected' };
  return { text: `失败 · ${exchange.errorCode ?? exchange.httpStatus ?? 'error'}`, cls: 'bad' };
}

function toolResultSummary(exchange) {
  const payload = exchange.toolPayload;
  if (payload === null || payload === undefined) return short(exchange.response, 180);
  if (exchange.toolName === 'serial_open' && payload.ok === true && payload.session) {
    const session = payload.session;
    return `session ${session.id} · path=${session.path} · stableId=${session.stableId ?? '—'} · state=${session.state}/${session.presence}`;
  }
  if (exchange.toolName === 'serial_read' && payload.ok === true) {
    return `lineCount=${payload.lineCount} · nextCursor=${payload.nextCursor} · totalLines=${payload.totalLines}`;
  }
  if (exchange.toolName === 'serial_wait' && payload.ok === true) {
    return `status=${payload.status} · ${payload.event ? `event=${payload.event.type}@${payload.event.cursor}` : `presence=${payload.presence}`}`;
  }
  if (exchange.toolName === 'serial_raw_read' && payload.ok === true) {
    return `bytes=${payload.byteLength ?? Buffer.byteLength(payload.bytes ?? '', 'base64')} · nextOffset=${payload.nextOffset} · eof=${payload.eof}`;
  }
  if (exchange.toolName === 'serial_status' && payload.ok === true) {
    return `host=${payload.host?.state} · sessions=${payload.sessions?.length ?? 0}`;
  }
  if (exchange.toolName === 'serial_list' && payload.ok === true) {
    return `sessions=${payload.sessions?.length ?? 0}`;
  }
  if (exchange.toolName === 'serial_write' && payload.ok === true) {
    return `bytesWritten=${payload.bytesWritten}`;
  }
  if (exchange.toolName === 'serial_close' && payload.ok === true) {
    return `closed=${payload.closed}`;
  }
  if (exchange.channel === 'rpc' && exchange.response?.ok === true) {
    const value = exchange.response.value ?? {};
    if (exchange.action === 'ports.list') return `ports=${value.ports?.length ?? 0}`;
    if (exchange.action === 'sessions.retry') return `session=${value.session?.id ?? '—'} · path=${value.session?.path ?? '—'}`;
    if (exchange.action === 'logs.read') {
      return `nextOffsetBytes=${value.nextOffsetBytes} · eof=${value.eof} · badLines=${value.badLines}`;
    }
  }
  return short(payload ?? exchange.response, 180);
}

function renderExchange(exchange) {
  const outcome = exchangeOutcome(exchange);
  const details = exchange.toolPayload ?? exchange.response;
  return `
    <article class="exchange" id="${esc(exchange.id)}">
      <div class="exchange-head">
        <code>${esc(exchange.target)}</code>
        <span class="exchange-meta">HTTP ${esc(exchange.httpStatus ?? '—')} · ${esc(exchange.durationMs)}ms · ${badge(outcome.text, outcome.cls)}</span>
      </div>
      <p class="exchange-summary">${esc(toolResultSummary(exchange))}</p>
      <details>
        <summary>请求 / 响应（令牌已脱敏）</summary>
        <div class="two-col">
          <div><h4>请求</h4><pre>${json(exchange.request)}</pre></div>
          <div><h4>响应</h4><pre>${json(details ?? exchange.response)}</pre></div>
        </div>
      </details>
    </article>`;
}

function renderStepExchanges(step, exchangesById) {
  const exchanges = step.exchangeIds.map((id) => exchangesById.get(id)).filter(Boolean);
  if (exchanges.length === 0) return '<p class="muted">本步骤没有公开调用。</p>';
  const direct = exchanges.filter((exchange) => exchange.poll !== true);
  const polls = exchanges.filter((exchange) => exchange.poll === true);
  const renderPoll = (exchange) => `
      <div class="poll-row">
        <code>${esc(exchange.target)}</code> ${badge(exchangeOutcome(exchange).text, exchangeOutcome(exchange).cls)}
        <span>${esc(toolResultSummary(exchange))}</span>
      </div>`;
  return `
    <div class="exchanges">
      ${direct.map(renderExchange).join('')}
      ${polls.length === 0 ? '' : `
        <details class="poll-block">
          <summary>轮询 ${polls.length} 次（等待落盘队列/raw 游标稳定；不读内部计数）</summary>
          ${polls.map(renderPoll).join('')}
        </details>`}
    </div>`;
}

function renderSessionTable(session) {
  if (session === null || session === undefined) return '<p class="muted">无会话投影。</p>';
  const rows = [
    ['sessionId', session.id],
    ['project', session.project],
    ['state / presence', `${session.state} / ${session.presence}`],
    ['openedBy / agent', `${session.openedBy} / ${session.agent ?? '—'}`],
    ['path', session.path ?? '—'],
    ['stableId', session.stableId ?? '—'],
    ['kind / chip', `${session.kind ?? '—'} / ${session.chip ?? '—'}`],
    ['presencePolicy', session.presencePolicy ?? '—'],
    ['lastSeen', session.lastSeen === null || session.lastSeen === undefined ? '—' : timeOf(session.lastSeen)],
    ['offlineSince', session.offlineSince === null || session.offlineSince === undefined ? '—' : timeOf(session.offlineSince)],
    ['reconnectAttempt', session.reconnectAttempt ?? '—'],
  ];
  return `<table class="kv">${rows.map(([key, value]) => `<tr><th>${esc(key)}</th><td>${esc(value)}</td></tr>`).join('')}</table>`;
}

function renderEventLine(event) {
  if (event === null || event === undefined) return '<p class="muted">无 presence 事件。</p>';
  return `
    <div class="event-line">
      ${badge(event.type ?? event.presence ?? 'event', 'ok')}
      <span>cursor=${esc(event.cursor ?? '—')}</span>
      <span>${esc(timeOf(event.hostTime))}</span>
      ${event.state ? `<span>state=${esc(event.state)}</span>` : ''}
      ${event.presence ? `<span>presence=${esc(event.presence)}</span>` : ''}
      ${event.reason ? `<span>reason=${esc(event.reason)}</span>` : ''}
    </div>`;
}

function renderStepData(step) {
  const data = step.data ?? {};
  switch (step.id) {
    case '1':
      return `
        <div class="mini-grid">
          <div><span class="label">Host</span><strong>${esc(data.host?.state ?? '—')}</strong><small>pid ${esc(data.host?.pid ?? '—')} · v${esc(data.host?.version ?? '—')}</small></div>
          <div><span class="label">会话</span><strong>${esc(data.sessionCount ?? 0)}</strong><small>设备未接</small></div>
          <div><span class="label">端口目录</span><strong>${esc(data.ports?.length ?? 0)} 个</strong><small>无探针、无板</small></div>
          <div><span class="label">打开尝试</span><strong>${esc(data.openFailure?.code ?? '—')}</strong><small>${esc(data.openFailure?.message ?? '')}</small></div>
        </div>`;
    case '2':
      return `
        <table class="kv">
          <tr><th>path</th><td>${esc(data.port?.path)}</td></tr>
          <tr><th>stableId</th><td>${esc(data.port?.stableId)}</td></tr>
          <tr><th>kind / chip</th><td>${esc(data.port?.kind)} / ${esc(data.port?.chip)}</td></tr>
          <tr><th>inUse</th><td>${esc(data.port?.inUse)}</td></tr>
        </table>
        <p class="note">${esc(data.note)}</p>`;
    case '3':
      return `${renderSessionTable(data.session)}${renderEventLine(data.presence)}`;
    case '4':
      return `<pre class="log">${esc(data.text)}</pre>`;
    case '5':
      return `
        <div class="mini-grid">
          <div><span class="label">写入</span><strong>${esc(data.write?.bytesWritten)} B</strong><small>“status\\r\\n”</small></div>
          <div><span class="label">TX 事件</span><strong>${esc(data.tx?.event?.kind)}</strong><small>source=${esc(data.tx?.event?.source)} · cursor=${esc(data.tx?.event?.cursor)}</small></div>
          <div><span class="label">响应行数</span><strong>${esc(data.response?.lineCount)}</strong><small>nextCursor=${esc(data.response?.cursor)}</small></div>
        </div>
        <pre class="log">${esc(data.response?.text)}</pre>
        <p class="note">${esc(data.note)}</p>`;
    case '6':
      return `
        <div class="mini-grid">
          <div><span class="label">注入异常</span><strong>${esc(data.anomaly?.lineCount)} 行</strong><small>cursor=${esc(data.anomaly?.cursor)}</small></div>
          <div><span class="label">断连事件</span><strong>offline@${esc(data.offline?.event?.cursor)}</strong><small>${esc(data.offline?.session?.state)} / ${esc(data.offline?.session?.presence)}</small></div>
          <div><span class="label">状态失效</span><strong>${esc(data.errorEvent?.error?.code)}</strong><small>state=${esc(data.errorEvent?.sessionState)} · seq=${esc(data.errorEvent?.seq)}</small></div>
          <div><span class="label">最后观测</span><strong>${esc(data.retained?.totalLines)} 行</strong><small>nextCursor=${esc(data.retained?.nextCursor)}</small></div>
        </div>
        <pre class="log">${esc(data.anomaly?.text)}</pre>
        ${renderEventLine(data.offline?.event)}
        <div class="error-box">absenceTimeoutMs=${esc(1200)} → <code>${esc(data.errorEvent?.error?.code)}</code> · ${esc(data.errorEvent?.error?.message)}</div>
        ${renderSessionTable(data.session)}`;
    case '7':
      return `
        <div class="mini-grid">
          <div><span class="label">失效时行数</span><strong>${esc(data.retainedLines)}</strong><small>断连不丢缓冲</small></div>
          <div><span class="label">重插端口</span><strong>${esc(data.port?.path)}</strong><small>stableId 不变</small></div>
          <div><span class="label">重连后</span><strong>${esc(data.online?.type)}@${esc(data.online?.cursor)}</strong><small>state=${esc(data.online?.state)}</small></div>
          <div><span class="label">启动代次</span><strong>2</strong><small>boot #2 · COM9</small></div>
        </div>
        <pre class="log">${esc(data.boot2?.text)}</pre>
        ${renderSessionTable(data.finalSession)}`;
    case '8':
      return renderEvidenceInline(data.evidence);
    case '9':
      return `
        <div class="verification-box">
          <strong>${esc(data.verdict)}</strong>
          <p>${esc(data.statement)}</p>
          <ul>${(data.reasons ?? []).map((reason) => `<li>${esc(reason)}</li>`).join('')}</ul>
        </div>`;
    default:
      return `<pre>${json(data)}</pre>`;
  }
}

function renderStep(step, exchangesById) {
  const statusBadge = step.status === 'succeeded' ? badge('已演', 'ok') : badge('失败', 'bad');
  return `
    <li class="step ${step.status === 'succeeded' ? 'step-ok' : 'step-bad'}" id="step-${esc(step.id)}">
      <div class="step-head">
        <span class="step-num">${esc(step.id)}</span>
        <h3>${esc(step.title)}</h3>
        ${statusBadge}
        <span class="step-time">${esc(timeOf(step.startedAt))} · ${esc(step.endedAt - step.startedAt)}ms</span>
      </div>
      <p class="step-summary">${esc(step.summary)}</p>
      <div class="step-body">${renderStepData(step)}</div>
      <details class="step-exchanges">
        <summary>公开调用与返回（${step.exchangeIds.length} 次）</summary>
        ${renderStepExchanges(step, exchangesById)}
      </details>
    </li>`;
}

function renderEvidenceInline(evidence) {
  if (evidence === null || evidence === undefined) return '<p class="muted">无证据引用。</p>';
  return `
    <table class="evidence-table">
      <thead><tr><th>引用</th><th>游标</th><th>摘要</th></tr></thead>
      <tbody>
        <tr><td>日志行游标<br><small>serial_read</small></td><td>0 → ${esc(evidence.line.nextCursor)}</td><td>totalLines=${esc(evidence.line.totalLines)} · 本页 ${esc(evidence.line.lineCount)} 行</td></tr>
        <tr><td>日志字节偏移<br><small>logs.read</small></td><td>0 → ${esc(evidence.logBytes.nextOffsetBytes)} B</td><td>eof=${esc(evidence.logBytes.eof)} · badLines=${esc(evidence.logBytes.badLines)} · sha256 ${esc(evidence.logBytes.sha256.slice(0, 16))}…</td></tr>
        <tr><td>raw 字节偏移<br><small>serial_raw_read</small></td><td>0 → ${esc(evidence.rawBytes.nextOffset)} B</td><td>sha256 ${esc(evidence.rawBytes.sha256.slice(0, 16))}… · lost=${esc(evidence.rawBytes.lostBytes)} B</td></tr>
      </tbody>
    </table>`;
}

function renderEvidenceSection(run) {
  const evidence = run.evidence;
  if (evidence === null || evidence === undefined) return '<p class="muted">无证据引用。</p>';
  return `
    <div class="evidence-grid">
      <article class="card">
        <h3>日志行游标</h3>
        <p class="big">${esc(evidence.line.nextCursor)}</p>
        <p>0 → ${esc(evidence.line.nextCursor)} · totalLines=${esc(evidence.line.totalLines)} · 来源 <code>${esc(evidence.line.source)}</code></p>
      </article>
      <article class="card">
        <h3>日志字节偏移</h3>
        <p class="big">${esc(evidence.logBytes.nextOffsetBytes)} B</p>
        <p>eof=${esc(evidence.logBytes.eof)} · badLines=${esc(evidence.logBytes.badLines)} · ${esc(evidence.logBytes.lineCount)} 行</p>
        <p class="mono">sha256 ${esc(evidence.logBytes.sha256)}</p>
      </article>
      <article class="card">
        <h3>原始字节偏移</h3>
        <p class="big">${esc(evidence.rawBytes.nextOffset)} B</p>
        <p>fileRef <code>${esc(evidence.rawBytes.fileRef)}</code> · ${esc(evidence.rawBytes.pageCount)} 页 · lost=${esc(evidence.rawBytes.lostBytes)} B</p>
        <p class="mono">sha256 ${esc(evidence.rawBytes.sha256)}</p>
      </article>
    </div>
    <h3>presence 游标</h3>
    <table class="table">
      <thead><tr><th>cursor</th><th>type</th><th>state</th><th>presence</th><th>hostTime</th><th>reason</th></tr></thead>
      <tbody>
        ${evidence.presence.map((event) => `<tr>
          <td>${esc(event.cursor)}</td><td>${esc(event.type)}</td><td>${esc(event.state)}</td>
          <td>${esc(event.presence)}</td><td>${esc(timeOf(event.hostTime))}</td><td>${esc(event.reason ?? '—')}</td>
        </tr>`).join('')}
      </tbody>
    </table>
    <details><summary>证据引用 JSON（不含宿主路径）</summary><pre>${json(evidence)}</pre></details>`;
}

function renderFiveStates(run) {
  const rows = run.fiveStates.map((entry) => `
    <tr class="${entry.observed ? 'state-observed' : 'state-missing'}">
      <td><strong>${esc(entry.state)}</strong></td>
      <td>${entry.observed ? badge('已观测', 'ok') : badge('未覆盖', 'muted')}</td>
      <td>${esc(entry.evidence?.description ?? '—')}</td>
      <td>${entry.evidence?.frameSeq === null || entry.evidence?.frameSeq === undefined
        ? esc(entry.evidence?.source ?? '—')
        : `seq ${esc(entry.evidence.frameSeq)}`}</td>
    </tr>`).join('');
  const classes = run.deviceClasses.map((entry) => `
    <tr>
      <td><strong>${esc(entry.label)}</strong><br><small>${esc(entry.key)}</small></td>
      <td>${badge(entry.coverage, entry.coverage.startsWith('已演') ? 'ok' : entry.coverage.startsWith('模拟') ? 'expected' : 'muted')}</td>
      <td>${esc(entry.evidence)}</td>
    </tr>`).join('');
  return `
    <h3>会话公开五态（Host 状态机）</h3>
    <table class="table">
      <thead><tr><th>状态</th><th>观测</th><th>证据</th><th>事件</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="note">五态来自 <code>/events</code> 的真实事件与公开动作返回；<code>error</code> 是 absenceTimeout 后的 <code>device/timeout</code>，<code>closing/closed</code> 是证据导出后的收尾。</p>
    <h3>单板五类状态（批次 1 验收项）</h3>
    <table class="table">
      <thead><tr><th>类别</th><th>本次覆盖</th><th>证据 / 边界</th></tr></thead>
      <tbody>${classes}</tbody>
    </table>
    <p class="note">Host 批次 1A 的 <code>devices.*</code> / <code>runs.*</code> 是内部动作，公开 MCP/动作面不可达；本演示不伪称设备模型投影，只把会话投影的 stableId/path/kind 与端口目录（ports.list）的 chip 作为端点识别线索。</p>`;
}

function renderWatermarks(run) {
  const w = run.watermarks;
  return `
    <table class="table">
      <thead><tr><th>水位</th><th>公开面可得性</th><th>本次读数</th><th>说明</th></tr></thead>
      <tbody>
        <tr><td>accepted</td><td>${badge('不可得', 'muted')}</td><td>—</td><td>${esc(w.accepted.reason)}</td></tr>
        <tr><td>persisted</td><td>${badge('可得（等价证据）', 'ok')}</td><td>日志 ${esc(w.persisted.logNextOffsetBytes)} B · raw ${esc(w.persisted.rawPersistedBytes)} B</td><td>${esc(w.persisted.note)}</td></tr>
        <tr><td>durable</td><td>${badge('不可得', 'muted')}</td><td>—</td><td>${esc(w.durable.reason)}</td></tr>
      </tbody>
    </table>
    <div class="mini-grid">
      <div><span class="label">raw streamBytes</span><strong>${esc(w.raw.streamBytes)}</strong></div>
      <div><span class="label">raw persistedBytes</span><strong>${esc(w.raw.persistedBytes)}</strong></div>
      <div><span class="label">raw lostBytes / lostChunks</span><strong>${esc(w.raw.lostBytes)} / ${esc(w.raw.lostChunks)}</strong></div>
      <div><span class="label">raw gaps</span><strong>${esc(w.raw.gaps.length)}</strong></div>
    </div>
    <p class="note">${esc(w.note)}</p>`;
}

function renderTimeline(run) {
  const exchangesById = new Map(run.exchanges.map((exchange) => [exchange.id, exchange]));
  const rows = [];
  for (const exchange of run.exchanges) {
    const outcome = exchangeOutcome(exchange);
    rows.push({
      at: exchange.at,
      source: exchange.channel === 'mcp' ? 'Agent · MCP' : exchange.channel === 'rpc' ? 'Agent · /rpc' : 'HTTP',
      what: exchange.target,
      detail: toolResultSummary(exchange),
      cls: outcome.cls,
    });
  }
  for (const frame of run.events) {
    const data = frame.data ?? {};
    const id = data.session?.id ?? data.id ?? '';
    if (!String(frame.type).startsWith('session.') && frame.type !== 'host.state') continue;
    let detail = '';
    if (frame.type === 'session.error') detail = `${data.error?.code ?? ''} · ${data.error?.message ?? ''}`;
    else if (frame.type === 'sessions.reset') detail = `sessions=${data.sessions?.length ?? 0}`;
    else if (frame.type === 'host.state') detail = `host=${data.host?.state ?? ''}`;
    else detail = `${data.session?.state ?? data.state ?? ''} / ${data.session?.presence ?? data.presence ?? ''} ${id ? `· ${id}` : ''}`;
    rows.push({
      at: frame.at,
      source: 'Host · /events',
      what: frame.type,
      detail,
      cls: 'event',
    });
  }
  for (const action of run.rig.actions) {
    rows.push({
      at: action.at,
      source: '模拟器',
      what: action.action,
      detail: short(action.reason ?? action.text ?? action.path ?? '', 120),
      cls: 'rig',
    });
  }
  rows.sort((left, right) => left.at - right.at);
  return `
    <table class="timeline">
      <thead><tr><th>时间（UTC）</th><th>来源</th><th>动作 / 事件</th><th>结果 / 证据</th></tr></thead>
      <tbody>
        ${rows.map((row) => `<tr class="row-${esc(row.cls)}">
          <td class="mono">${esc(timeOf(row.at))}</td>
          <td>${esc(row.source)}</td>
          <td><code>${esc(row.what)}</code></td>
          <td>${esc(row.detail)}</td>
        </tr>`).join('')}
      </tbody>
    </table>
    <p class="note">共 ${exchangesById.size} 次公开调用、${run.events.length} 帧事件、${run.rig.actions.length} 条模拟器动作。时间来自同一台演示机；Host/模拟器/客户端时钟未跨机校准。</p>`;
}

function renderPublicFace(run) {
  const setup = run.setup;
  const surface = run.publicSurface;
  const failures = surface.failures.length === 0 ? '<li>无失败调用</li>' : surface.failures.map((failure) => `
    <li><code>${esc(failure.target)}</code> · ${esc(failure.code ?? '—')} ${failure.expected ? badge('预期', 'expected') : badge('非预期', 'bad')}</li>`).join('');
  return `
    <div class="mini-grid">
      <div><span class="label">/mcp</span><strong>${esc(surface.byChannel.mcp ?? 0)}</strong><small>JSON-RPC 调用</small></div>
      <div><span class="label">/rpc</span><strong>${esc(surface.byChannel.rpc ?? 0)}</strong><small>公开动作面</small></div>
      <div><span class="label">/events</span><strong>${esc(surface.eventFrames)}</strong><small>WS 帧</small></div>
      <div><span class="label">失败</span><strong>${esc(surface.failures.length)}</strong><small>其中预期 ${esc(surface.failures.filter((failure) => failure.expected).length)}</small></div>
    </div>
    <h3>初始化（MCP）</h3>
    <table class="kv">
      <tr><th>serverInfo</th><td>${esc(setup.serverInfo?.name)} ${esc(setup.serverInfo?.version)}</td></tr>
      <tr><th>protocolVersion</th><td>${esc(setup.protocolVersion)}</td></tr>
      <tr><th>tools</th><td>${esc(setup.tools.length)} 个：${setup.tools.map((tool) => `<code>${esc(tool)}</code>`).join(' ')}</td></tr>
      <tr><th>instructions</th><td>${esc(setup.instructionsLength)} 字符</td></tr>
    </table>
    <h3>失败的公开调用</h3>
    <ul>${failures}</ul>
    <p class="note">所有 Agent 动作只经 HTTP <code>/mcp</code> 与 <code>/rpc</code>（<code>client.kind:'mcp'</code>、项目级 token、匹配的 <code>projectKey</code>）；没有 <code>createActionDispatcher()</code> / <code>dispatchInternal()</code> 调用，<code>devices.*</code>/<code>runs.*</code> 未使用。令牌在产物中一律记为 <code>&lt;redacted&gt;</code>。</p>`;
}

function renderBoardCard(run) {
  const session = run.evidence?.session ?? {};
  const step4 = run.steps.find((step) => step.id === '4')?.data;
  const step6 = run.steps.find((step) => step.id === '6')?.data;
  const step7 = run.steps.find((step) => step.id === '7')?.data;
  const lastFeedback = (step7?.boot2?.text ?? step4?.text ?? '').trim().split(/\r?\n/u).filter(Boolean).at(-1) ?? '—';
  const anomaly = step6?.anomaly?.text?.trim().split(/\r?\n/u).filter(Boolean).at(-1) ?? '—';
  return `
    <article class="card board-card">
      <h3>设备 / 绑定</h3>
      <p class="big">${esc(run.project.alias)}</p>
      <p>stableId <code>${esc(run.project.stableId)}</code> · <code>${esc(session.path ?? '—')}</code></p>
      <p class="muted">kind=${esc(session.kind ?? '—')} · chip=${esc(run.evidence?.port?.chip ?? '—')}（端口目录线索）· 探针：无（probe=none）</p>
      <p class="footnote">绑定线索：stableId（PnP/序列号）+ 端口目录 + 会话投影；COM 号不是板卡身份。</p>
    </article>
    <article class="card">
      <h3>在线证据</h3>
      <p class="big">${esc(session.state ?? '—')} / ${esc(session.presence ?? '—')}</p>
      <p>presence online@${esc(run.evidence?.presence?.at(-1)?.cursor ?? '—')} · boot generation 2 · 最后观测 ${esc(run.evidence?.line?.totalLines ?? '—')} 行</p>
      <p class="muted">证据导出时会话为 open/online；之后按收尾流程 closed。ports.list 的 inUse 是公开面观察到的边界，未用作在线证据（见“未验证 / 边界”）。</p>
    </article>
    <article class="card">
      <h3>操作者</h3>
      <p class="big">Agent</p>
      <p><code>${esc(run.project.agent)}</code> · openedBy=${esc(session.openedBy ?? '—')}</p>
      <p class="muted">MCP 项目令牌（kind=mcp）；串口 TX 行按既有实现记 source=human（见步骤⑤）。</p>
    </article>
    <article class="card">
      <h3>当前动作 / 阶段</h3>
      <p class="big">⑨ 演示结束</p>
      <p>验证未执行；会话 ${esc(run.cleanup?.closed === true ? '已关闭' : '仍打开')}。</p>
      <p class="muted">没有动作级进度字段（公开面未提供），不伪造百分比。</p>
    </article>
    <article class="card">
      <h3>进度 / 等待原因</h3>
      <p class="big">最近等待：设备离线</p>
      <p>presence offline → absenceTimeoutMs=1200 → <code>device/timeout</code></p>
      <p class="muted">serial_wait 给出等待事件与耗时；无长任务进度百分比。</p>
    </article>
    <article class="card">
      <h3>最近设备反馈</h3>
      <p class="mono small">${esc(lastFeedback)}</p>
      <p class="muted">来自虚拟串口 RX；非实机。</p>
    </article>
    <article class="card danger-card">
      <h3>最近验证</h3>
      <p class="big">未验证</p>
      <p>未烧录、未运行真实固件/采集验证。</p>
      <p class="muted">不得把“模拟未验证”显示为成功。</p>
    </article>
    <article class="card danger-card">
      <h3>最近异常</h3>
      <p class="mono small">${esc(anomaly)}</p>
      <p class="muted">随后注入断连：device/offline → device/timeout；日志与最后观测保留。</p>
    </article>`;
}

function renderRepro(run) {
  return `
    <pre class="shell"># 在仓库根目录
npm run demo:agent-loop

# 指定产物与 JSON 摘要（自测用）
npm run demo:agent-loop -- --out /tmp/agent-loop.html --json /tmp/agent-loop.json

# 本次运行（示例）
# sandbox: 临时目录（运行后清理；HTML 不记录宿主绝对路径）
# isolated env: SKYLIGHT_HOME / HOME / USERPROFILE / LOCALAPPDATA = 临时沙箱</pre>
    <p class="note">演示只使用临时目录；不读取真实 <code>~/.dsh</code> / <code>%LOCALAPPDATA%\\skylight</code>，不打开真实串口，不安装/启动 Skylight，不连真实设备。</p>`;
}

/**
 * @param {object} run
 * @returns {string} 自包含 HTML
 */
export function renderHtml(run) {
  const exchangesById = new Map(run.exchanges.map((exchange) => [exchange.id, exchange]));
  const stepHtml = run.steps.map((step) => renderStep(step, exchangesById)).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>无板 Agent Loop 任务日志 · 明窗演示</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f6f5f1;
  --panel: #fffdf8;
  --ink: #1f2328;
  --muted: #626b76;
  --line: #d9d5ca;
  --ok: #17663a;
  --ok-bg: #e6f2e9;
  --warn: #8a5a00;
  --warn-bg: #fff1d6;
  --bad: #a11d1d;
  --bad-bg: #fde8e6;
  --accent: #1d4f7c;
  --accent-bg: #e7f0f8;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #17191c;
    --panel: #1f2328;
    --ink: #e9e7e1;
    --muted: #a4adb8;
    --line: #3a4048;
    --ok: #7fd39b;
    --ok-bg: #173523;
    --warn: #f0bd63;
    --warn-bg: #3a2b10;
    --bad: #ff9d96;
    --bad-bg: #3d1b1a;
    --accent: #8ec5f0;
    --accent-bg: #152a3a;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.6 system-ui, -apple-system, "Segoe UI", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif; }
code, pre, .mono { font-family: var(--mono); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; }
a { color: var(--accent); }
.hero { padding: 40px clamp(16px, 5vw, 64px) 24px; border-bottom: 1px solid var(--line); background: var(--panel); }
.kicker { letter-spacing: .08em; text-transform: uppercase; font-size: 12px; color: var(--muted); }
h1 { margin: 8px 0 10px; font-size: clamp(30px, 5vw, 48px); line-height: 1.15; }
.lede { max-width: 980px; color: var(--muted); font-size: 18px; }
.badges { display: flex; flex-wrap: wrap; gap: 8px; margin: 18px 0; }
.badge { display: inline-block; border-radius: 999px; padding: 2px 10px; font-size: 12px; font-weight: 600; border: 1px solid var(--line); color: var(--muted); background: transparent; }
.badge.ok { color: var(--ok); background: var(--ok-bg); border-color: transparent; }
.badge.bad { color: var(--bad); background: var(--bad-bg); border-color: transparent; }
.badge.expected { color: var(--warn); background: var(--warn-bg); border-color: transparent; }
.badge.muted { color: var(--muted); }
.meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px 20px; margin: 0; }
.meta div { border-top: 1px solid var(--line); padding-top: 8px; }
.meta dt { font-size: 12px; color: var(--muted); }
.meta dd { margin: 0; font-weight: 600; }
main { padding: 8px clamp(16px, 5vw, 64px) 64px; max-width: 1440px; margin: 0 auto; }
section { margin-top: 40px; }
h2 { font-size: 24px; border-bottom: 1px solid var(--line); padding-bottom: 8px; }
h3 { margin: 18px 0 8px; font-size: 17px; }
h4 { margin: 0 0 6px; font-size: 13px; color: var(--muted); }
.notice { border-left: 4px solid var(--warn); background: var(--warn-bg); padding: 10px 14px; border-radius: 6px; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 14px; }
.summary-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px 18px; }
.card h3 { margin-top: 0; }
.card p { margin: 6px 0; }
.card .big { font-size: 22px; font-weight: 700; line-height: 1.25; }
.board-card { grid-column: span 2; }
@media (max-width: 700px) { .board-card { grid-column: span 1; } }
.danger-card { border-color: color-mix(in srgb, var(--bad) 45%, var(--line)); }
.muted, .footnote, .note { color: var(--muted); font-size: 14px; }
.small { font-size: 13px; }
.label { display: block; font-size: 12px; color: var(--muted); }
.mini-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin: 12px 0; }
.mini-grid > div { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; }
.mini-grid strong { display: block; font-size: 18px; }
.mini-grid small { color: var(--muted); }
.steps { list-style: none; padding: 0; margin: 0; display: grid; gap: 14px; }
.step { background: var(--panel); border: 1px solid var(--line); border-left: 5px solid var(--ok); border-radius: 10px; padding: 16px 18px; }
.step-bad { border-left-color: var(--bad); }
.step-head { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.step-head h3 { margin: 0; font-size: 18px; }
.step-num { display: inline-grid; place-items: center; width: 30px; height: 30px; border-radius: 50%; background: var(--accent-bg); color: var(--accent); font-weight: 700; }
.step-time { margin-left: auto; color: var(--muted); font-size: 12px; }
.step-summary { font-weight: 600; margin: 10px 0; }
.step-body { margin: 10px 0; }
.step-exchanges { margin-top: 10px; }
details summary { cursor: pointer; color: var(--accent); }
details[open] summary { margin-bottom: 8px; }
.exchange { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; margin: 8px 0; background: color-mix(in srgb, var(--panel) 70%, var(--bg)); }
.exchange-head { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; }
.exchange-summary { margin: 6px 0; font-size: 14px; color: var(--muted); }
.exchange-meta { font-size: 12px; color: var(--muted); }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 900px) { .two-col { grid-template-columns: 1fr; } }
.two-col pre { background: var(--bg); padding: 10px; border-radius: 6px; max-height: 360px; overflow: auto; font-size: 12px; }
.poll-block { margin-top: 8px; }
.poll-row { font-size: 12px; padding: 4px 0; border-bottom: 1px dashed var(--line); display: flex; flex-wrap: wrap; gap: 8px; }
pre.log { background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 12px; font-size: 13px; }
.verification-box { border: 1px solid color-mix(in srgb, var(--bad) 45%, var(--line)); background: var(--bad-bg); border-radius: 8px; padding: 12px 14px; }
.verification-box strong { color: var(--bad); font-size: 18px; }
.error-box { border-left: 3px solid var(--bad); padding: 8px 12px; margin: 10px 0; background: var(--bad-bg); border-radius: 4px; }
.event-line { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 8px 0; font-size: 14px; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; vertical-align: top; padding: 7px 9px; border-bottom: 1px solid var(--line); font-size: 14px; }
thead th { color: var(--muted); font-size: 12px; font-weight: 600; }
table.kv th { width: 180px; color: var(--muted); font-weight: 500; }
.evidence-table td:first-child { white-space: nowrap; }
.evidence-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
.state-observed td:nth-child(2) { color: var(--ok); }
.state-missing { opacity: .7; }
.timeline td { font-size: 13px; }
.row-ok td:nth-child(3) code { color: var(--ok); }
.row-expected td:nth-child(3) code, .row-bad td:nth-child(3) code { color: var(--warn); }
.row-event { background: var(--accent-bg); }
.row-rig { background: var(--warn-bg); }
.shell { background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 12px; font-size: 13px; }
footer { border-top: 1px solid var(--line); color: var(--muted); padding: 24px clamp(16px, 5vw, 64px) 48px; font-size: 13px; }
@media (max-width: 640px) { .exchange-head, .step-head { align-items: flex-start; } .step-time { margin-left: 0; width: 100%; } }
</style>
</head>
<body>
<header class="hero">
  <div class="kicker">明窗 Skylight · item 101 · 原型/演示产物</div>
  <h1>无板 Agent Loop 剧场</h1>
  <p class="lede">没有 NUCLEO、没有在线串口、没有安装更新的条件下，用 Host 的真实 HTTP MCP/动作公开面演完“设备未接 → 出现/识别 → 打开会话 → 启动日志 → 写命令 → 注入断连 → 状态失效/重连重识别 → 证据引用 → 明示未验证”的九步故事。</p>
  <div class="badges">
    ${badge('模拟 · 无板 · 无探针', 'expected')}
    ${badge('验证未执行', 'bad')}
    ${badge('公开面：/mcp + /rpc + /events', 'ok')}
    ${badge('自包含 HTML · 可离线打开', 'muted')}
  </div>
  <dl class="meta">
    <div><dt>生成时间</dt><dd>${esc(timeOf(Date.parse(run.generatedAt)))}</dd></div>
    <div><dt>Host</dt><dd>pid ${esc(run.host.pid)} · v${esc(run.host.version)} · protocol ${esc(run.host.protocol)}</dd></div>
    <div><dt>项目 / Agent</dt><dd>${esc(run.project.key)} · ${esc(run.project.agent)}</dd></div>
    <div><dt>会话</dt><dd>${esc(run.project.sessionId ?? run.cleanup?.sessionId ?? '—')} · ${esc(run.cleanup?.closed === true ? '已关闭' : '打开')}</dd></div>
  </dl>
</header>
<main>
  <section id="board">
    <h2>一板一页摘要</h2>
    <div class="summary-grid">${renderBoardCard(run)}</div>
    <p class="footnote">一板一页字段按 C13/批次 1 验收项组织：设备/绑定、在线证据、操作者、当前动作/阶段、进度或等待原因、最近设备反馈、最近验证（含未验证）、最近异常。设备模型字段（devices.*）在公开面不可达，本卡只使用会话投影与公开动作返回，避免 UI-only 数据面。</p>
  </section>

  <section id="story">
    <h2>故事九步（全部经真实公开面）</h2>
    <ol class="steps">${stepHtml}</ol>
  </section>

  <section id="timeline">
    <h2>时间线</h2>
    ${renderTimeline(run)}
  </section>

  <section id="evidence">
    <h2>证据引用（log / raw 游标）</h2>
    ${renderEvidenceSection(run)}
  </section>

  <section id="states">
    <h2>五类状态变化</h2>
    ${renderFiveStates(run)}
  </section>

  <section id="watermark">
    <h2>数据水位（accepted / persisted / durable，若可得）</h2>
    ${renderWatermarks(run)}
  </section>

  <section id="verification">
    <h2>未验证 / 边界</h2>
    <div class="verification-box">
      <strong>${esc(run.verification?.verdict ?? '未验证')}</strong>
      <p>${esc(run.verification?.statement ?? '')}</p>
      <ul>${(run.verification?.reasons ?? []).map((reason) => `<li>${esc(reason)}</li>`).join('')}</ul>
      <p class="muted">明确不声明：${(run.verification?.notClaimed ?? []).map((item) => esc(item)).join('、')}。</p>
    </div>
    <h3>公开面观察到的边界（未改生产代码）</h3>
    <table class="table">
      <thead><tr><th>边界</th><th>观察</th><th>本次处置</th></tr></thead>
      <tbody>
        ${(run.boundaries ?? []).map((entry) => `<tr>
          <td><strong>${esc(entry.topic)}</strong></td>
          <td>${esc(entry.detail)}</td>
          <td>${esc(entry.impact)}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </section>

  <section id="public-face">
    <h2>公开面证据</h2>
    ${renderPublicFace(run)}
  </section>

  <section id="repro">
    <h2>如何复跑</h2>
    ${renderRepro(run)}
  </section>
</main>
<footer>
  本文件由 <code>npm run demo:agent-loop</code> 生成；生成器与虚拟板都在 <code>demo/agent-loop/</code>，不进入 <code>test/*.test.mjs</code> 测试 glob。演示没有新增 MCP 工具/动作/错误码，没有修改对外契约，没有连真实设备或真实数据目录。
</footer>
</body>
</html>`;
}
