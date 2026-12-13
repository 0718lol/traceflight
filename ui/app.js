import { createStaticPlaygroundApi } from './playground-data.js';

const state = {
  traces: [],
  selectedTraceId: null,
  traceDetail: null,
  selectedSpanId: null,
  activeTab: 'inspect',
  lastReplayResult: null,
  lastCompareResult: null,
  exportFormat: 'markdown',
  exportContent: '',
  searchQuery: '',
  playgroundApi: null,
};

/** Safe DOM builder — never uses innerHTML on untrusted content */
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') {
      node.className = String(v);
    } else if (k === 'textContent') {
      node.textContent = String(v);
    } else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v === true) {
      node.setAttribute(k, '');
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function fmtUsd(value) {
  return `$${Number(value || 0).toFixed(5)}`;
}

function fmtMs(ms) {
  if (ms === null || ms === undefined) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function fmtSigned(num, suffix = '') {
  const sign = num > 0 ? '+' : '';
  return `${sign}${num}${suffix}`;
}

async function fetchJson(url, options = {}) {
  if (state.playgroundApi) {
    return state.playgroundApi.request(url, options);
  }
  const res = await fetch(url, options);
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error(`Non-JSON response (HTTP ${res.status})`);
  }
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

/* ============================================================================
 * Accessible Tablist (Modern Web Guidance pattern with beforematch sync)
 * ========================================================================== */
const TAB_CONFIG = [
  { key: 'inspect', tabId: 'tab-inspect', panelId: 'panel-inspect' },
  { key: 'replay', tabId: 'tab-replay', panelId: 'panel-replay' },
  { key: 'export', tabId: 'tab-export', panelId: 'panel-export' },
];

function selectTab(key, focusTab = false) {
  state.activeTab = key;
  for (const cfg of TAB_CONFIG) {
    const tab = document.getElementById(cfg.tabId);
    const panel = document.getElementById(cfg.panelId);
    const active = cfg.key === key;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    if (active) {
      panel.removeAttribute('hidden');
      panel.tabIndex = 0;
      if (focusTab) tab.focus();
    } else {
      panel.hidden = 'until-found';
      panel.removeAttribute('tabindex');
    }
  }
  if (key === 'export' && state.selectedTraceId) {
    void loadExport();
  }
}

function initTabs() {
  const tabs = TAB_CONFIG.map((cfg) => document.getElementById(cfg.tabId));
  TAB_CONFIG.forEach((cfg, idx) => {
    const tab = tabs[idx];
    const panel = document.getElementById(cfg.panelId);
    tab.addEventListener('click', () => selectTab(cfg.key, false));
    tab.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        selectTab(TAB_CONFIG[(idx + 1) % TAB_CONFIG.length].key, true);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        selectTab(TAB_CONFIG[(idx - 1 + TAB_CONFIG.length) % TAB_CONFIG.length].key, true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        selectTab(TAB_CONFIG[0].key, true);
      } else if (e.key === 'End') {
        e.preventDefault();
        selectTab(TAB_CONFIG[TAB_CONFIG.length - 1].key, true);
      }
    });
    panel.addEventListener('beforematch', () => selectTab(cfg.key, false));
  });
}

/* ============================================================================
 * Data Loading & Live SSE Sync
 * ========================================================================== */
async function loadHealth() {
  try {
    const h = await fetchJson('/api/health');
    document.getElementById('proxy-url').textContent = `http://127.0.0.1:${h.proxyPort}/v1`;
    return true;
  } catch {
    state.playgroundApi = createStaticPlaygroundApi();
    document.getElementById('proxy-url').textContent = 'Interactive Browser Playground (npx traceflight demo)';
    return false;
  }
}

async function loadTraces() {
  const qs = state.searchQuery ? `?q=${encodeURIComponent(state.searchQuery)}` : '';
  const data = await fetchJson(`/api/traces${qs}`);
  state.traces = data.traces;
  renderTraceList();

  if (!state.selectedTraceId && state.traces.length > 0) {
    await selectTrace(state.traces[0].traceId);
  } else if (
    state.selectedTraceId &&
    state.traces.some((t) => t.traceId === state.selectedTraceId)
  ) {
    await selectTrace(state.selectedTraceId, true);
  } else if (state.traces.length === 0) {
    state.selectedTraceId = null;
    state.traceDetail = null;
    state.selectedSpanId = null;
    renderTimeline();
    renderInspector();
  }
}

async function selectTrace(traceId, keepSelectedSpan = false) {
  state.selectedTraceId = traceId;
  const data = await fetchJson(`/api/traces/${encodeURIComponent(traceId)}`);
  state.traceDetail = data.trace;

  if (
    !keepSelectedSpan ||
    !state.traceDetail.spans.some((s) => s.id === state.selectedSpanId)
  ) {
    // Auto-select the first anomalous span if present, else last span
    const firstAnomalySpanId = state.traceDetail.anomalies[0]?.spanIds[0];
    state.selectedSpanId =
      firstAnomalySpanId ||
      state.traceDetail.spans[state.traceDetail.spans.length - 1]?.id ||
      null;
    state.lastReplayResult = null;
  }

  renderTraceList();
  renderTimeline();
  renderInspector();
  if (state.activeTab === 'export') {
    void loadExport();
  }
}

async function loadExport() {
  if (!state.selectedTraceId) return;
  const data = await fetchJson(
    `/api/traces/${encodeURIComponent(state.selectedTraceId)}/export?format=${state.exportFormat}`,
  );
  state.exportContent = data.content;
  renderExportPanel();
}

function connectEvents() {
  const dot = document.getElementById('live-dot');
  const es = new EventSource('/api/events');
  es.addEventListener('connected', () => dot.classList.remove('offline'));
  es.addEventListener('span', () => void loadTraces());
  es.addEventListener('clear', () => void loadTraces());
  es.onerror = () => dot.classList.add('offline');
}

/* ============================================================================
 * Rendering: Left Sidebar (Traces)
 * ========================================================================== */
function renderTraceList() {
  const container = document.getElementById('trace-list');
  document.getElementById('trace-count').textContent = String(state.traces.length);
  clearNode(container);

  if (state.traces.length === 0) {
    container.appendChild(
      el('div', { className: 'empty-state' }, [
        el('p', { textContent: 'No traces captured yet.' }),
        el('p', {
          textContent: 'Click "Load Demo Traces" or point OPENAI_BASE_URL at the proxy.',
        }),
      ]),
    );
    return;
  }

  for (const t of state.traces) {
    const badges = t.anomalies.map((a) =>
      el('span', {
        className: `badge ${a.severity === 'critical' ? 'badge-critical' : 'badge-warning'}`,
        textContent: a.kind.replace('_', ' '),
      }),
    );
    if (badges.length === 0) {
      badges.push(el('span', { className: 'badge badge-ok', textContent: 'healthy' }));
    }

    const card = el(
      'button',
      {
        type: 'button',
        role: 'listitem',
        className: `trace-card ${t.traceId === state.selectedTraceId ? 'selected' : ''}`,
        onClick: () => void selectTrace(t.traceId),
      },
      [
        el('div', { className: 'trace-card-title', textContent: t.title }),
        el('div', { className: 'badge-row' }, badges),
        el('div', { className: 'trace-card-meta mono' }, [
          el('span', { textContent: `${t.spanCount} steps` }),
          el('span', { textContent: `${t.totalTokens.toLocaleString()} tok` }),
          el('span', { textContent: fmtUsd(t.totalCostUsd) }),
        ]),
      ],
    );
    container.appendChild(card);
  }
}

/* ============================================================================
 * Rendering: Center Pane (Waterfall Timeline + Anomalies)
 * ========================================================================== */
function renderTimeline() {
  const titleEl = document.getElementById('trace-title');
  const idEl = document.getElementById('trace-id-badge');
  const kpiEl = document.getElementById('kpi-strip');
  const anomalyEl = document.getElementById('anomaly-banner');
  const listEl = document.getElementById('waterfall-list');

  clearNode(kpiEl);
  clearNode(anomalyEl);
  clearNode(listEl);

  const trace = state.traceDetail;
  if (!trace) {
    titleEl.textContent = 'Select a trace';
    idEl.textContent = '';
    anomalyEl.hidden = true;
    listEl.appendChild(
      el('div', { className: 'empty-state', textContent: 'Select a trace on the left to inspect its steps.' }),
    );
    return;
  }

  titleEl.textContent = trace.title;
  idEl.textContent = trace.traceId;

  const kpis = [
    ['Total Cost', fmtUsd(trace.totalCostUsd)],
    ['Total Tokens', trace.totalTokens.toLocaleString()],
    ['Total Latency', fmtMs(trace.totalLatencyMs)],
    ['Anomalies', String(trace.anomalies.length)],
  ];
  for (const [label, value] of kpis) {
    kpiEl.appendChild(
      el('div', { className: 'kpi-box' }, [
        el('div', { className: 'kpi-label', textContent: label }),
        el('div', { className: 'kpi-value mono', textContent: value }),
      ]),
    );
  }

  if (trace.anomalies.length > 0) {
    anomalyEl.hidden = false;
    for (const a of trace.anomalies) {
      anomalyEl.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: `anomaly-item ${a.severity}`,
            onClick: () => {
              if (a.spanIds[0]) {
                state.selectedSpanId = a.spanIds[0];
                state.lastReplayResult = null;
                renderTimeline();
                renderInspector();
              }
            },
          },
          [
            el('div', {
              className: 'anomaly-title',
              textContent: `${a.severity === 'critical' ? '[CRITICAL]' : '[WARNING]'} ${a.title}`,
            }),
            el('div', { className: 'anomaly-detail', textContent: a.detail }),
          ],
        ),
      );
    }
  } else {
    anomalyEl.hidden = true;
  }

  const maxLatency = Math.max(...trace.spans.map((s) => s.metrics.latencyMs), 1);

  for (const span of trace.spans) {
    const ttftPct =
      span.metrics.ttftMs !== null
        ? Math.min(95, (span.metrics.ttftMs / maxLatency) * 100)
        : 0;
    const totalPct = Math.max(4, (span.metrics.latencyMs / maxLatency) * 100);
    const genLeftPct = ttftPct;
    const genWidthPct = Math.max(2, totalPct - ttftPct);

    const statusBadgeClass =
      span.status === 'error'
        ? 'badge-critical'
        : span.status === 'aborted'
          ? 'badge-warning'
          : span.status === 'replayed'
            ? 'badge-replay'
            : 'badge-ok';

    const toolSummary =
      span.toolCalls.length > 0
        ? `Tools: ${span.toolCalls.map((tc) => tc.name).join(', ')}`
        : span.errorMessage
          ? `Error: ${span.errorMessage}`
          : span.outputText.slice(0, 72) || '(empty response)';

    const ttftBar = el('div', { className: 'span-bar-ttft' });
    ttftBar.style.left = '0%';
    ttftBar.style.width = `${ttftPct}%`;

    const genBar = el('div', {
      className: `span-bar-gen ${span.status === 'error' ? 'error' : span.status === 'replayed' ? 'replayed' : ''}`,
    });
    genBar.style.left = `${genLeftPct}%`;
    genBar.style.width = `${genWidthPct}%`;

    const row = el(
      'button',
      {
        type: 'button',
        className: `span-row ${span.id === state.selectedSpanId ? 'selected' : ''}`,
        onClick: () => {
          state.selectedSpanId = span.id;
          state.lastReplayResult = null;
          renderTimeline();
          renderInspector();
        },
      },
      [
        el('div', { className: 'span-row-head' }, [
          el('div', { className: 'span-row-left' }, [
            el('strong', {
              textContent:
                span.status === 'replayed'
                  ? `Step ${span.stepIndex} (Replay)`
                  : span.spanKind === 'mcp_tool'
                    ? `Step ${span.stepIndex} (MCP)`
                    : `Step ${span.stepIndex}`,
            }),
            span.mcpMeta
              ? el('span', {
                  className: 'badge badge-replay mono',
                  textContent: `MCP:${span.mcpMeta.transport}`,
                })
              : null,
            el('span', { className: 'badge badge-muted mono', textContent: span.model }),
            el('span', { className: `badge ${statusBadgeClass}`, textContent: span.status }),
          ]),
          el('span', {
            className: 'mono muted',
            textContent: `${fmtMs(span.metrics.latencyMs)} · ${span.metrics.usage.totalTokens.toLocaleString()} tok · ${fmtUsd(span.metrics.costUsd)}`,
          }),
        ]),
        el('div', { className: 'muted', textContent: toolSummary }),
        el('div', { className: 'span-bar-track', title: `TTFT: ${fmtMs(span.metrics.ttftMs)} | Total: ${fmtMs(span.metrics.latencyMs)}` }, [
          ttftPct > 0 ? ttftBar : null,
          genBar,
        ]),
      ],
    );
    listEl.appendChild(row);
  }
}

/* ============================================================================
 * Rendering: Right Pane (Inspect / Time-Travel Replay / Export)
 * ========================================================================== */
function getSelectedSpan() {
  if (!state.traceDetail || !state.selectedSpanId) return null;
  return state.traceDetail.spans.find((s) => s.id === state.selectedSpanId) || null;
}

function renderInspector() {
  renderInspectTab();
  renderReplayTab();
  renderExportPanel();
}

function renderInspectTab() {
  const root = document.getElementById('inspect-content');
  clearNode(root);
  const span = getSelectedSpan();
  if (!span) {
    root.appendChild(el('div', { className: 'empty-state', textContent: 'Select a step to inspect.' }));
    return;
  }

  // Metrics summary
  root.appendChild(
    el('div', { className: 'card' }, [
      el('h3', { className: 'card-title', textContent: 'Step Telemetry' }),
      el('div', { className: 'delta-strip mono' }, [
        el('span', { className: 'badge badge-muted', textContent: `Provider: ${span.provider}` }),
        el('span', { className: 'badge badge-muted', textContent: `HTTP ${span.statusCode}` }),
        el('span', { className: 'badge badge-muted', textContent: `TTFT: ${fmtMs(span.metrics.ttftMs)}` }),
        el('span', {
          className: 'badge badge-muted',
          textContent: `Prompt: ${span.metrics.usage.promptTokens.toLocaleString()}`,
        }),
        el('span', {
          className: 'badge badge-muted',
          textContent: `Out: ${span.metrics.usage.completionTokens.toLocaleString()}`,
        }),
        el('span', { className: 'badge badge-muted', textContent: `Cost: ${fmtUsd(span.metrics.costUsd)}` }),
      ]),
    ]),
  );

  if (span.replayMeta) {
    root.appendChild(
      el('div', { className: 'card' }, [
        el('h3', { className: 'card-title', textContent: 'Time-Travel Provenance' }),
        el('div', {
          textContent: `Replayed from ${span.replayMeta.sourceSpanId} (${span.replayMeta.mode}) — Mutations: ${span.replayMeta.mutations.join('; ')}`,
        }),
      ]),
    );
  }

  // Output & Tool Calls
  const outputCardChildren = [el('h3', { className: 'card-title', textContent: 'Assistant Output & Tool Calls' })];
  if (span.errorMessage) {
    outputCardChildren.push(
      el('div', { className: 'badge badge-critical', textContent: span.errorMessage }),
    );
  }
  if (span.reasoningText) {
    outputCardChildren.push(
      el('details', { className: 'msg-block' }, [
        el('summary', { className: 'msg-role system', textContent: 'Reasoning / Thinking Trace' }),
        el('pre', { className: 'pre-box', textContent: span.reasoningText }),
      ]),
    );
  }
  if (span.outputText) {
    outputCardChildren.push(el('pre', { className: 'pre-box', textContent: span.outputText }));
  }
  for (const tc of span.toolCalls) {
    outputCardChildren.push(
      el('div', { className: 'msg-block' }, [
        el('div', { className: 'msg-role tool', textContent: `TOOL CALL: ${tc.name} (${tc.id})` }),
        el('pre', { className: 'pre-box', textContent: tc.arguments }),
      ]),
    );
  }
  root.appendChild(el('div', { className: 'card' }, outputCardChildren));

  // Context X-Ray: Prompt Token Breakdown & Top Offender
  const xrayCard = el('div', { className: 'card' }, [
    el('h3', { className: 'card-title', textContent: 'Context X-Ray (Prompt Token Attribution)' }),
    el('div', { className: 'muted', textContent: 'Analyzing prompt token distribution...' }),
  ]);
  root.appendChild(xrayCard);
  void (async () => {
    try {
      const { xray } = await fetchJson(`/api/spans/${encodeURIComponent(span.id)}/xray`);
      if (getSelectedSpan()?.id !== span.id) return;
      clearNode(xrayCard);
      const barSegs = ['system', 'user', 'assistant', 'tool']
        .filter((r) => xray.byRole[r]?.percent > 0)
        .map((r) => {
          const seg = el('div', {
            className: `xray-seg ${r}`,
            title: `${r}: ${xray.byRole[r].tokens.toLocaleString()} tok (${xray.byRole[r].percent}%)`,
          });
          seg.style.width = `${xray.byRole[r].percent}%`;
          return seg;
        });

      const legendItems = ['system', 'user', 'assistant', 'tool']
        .filter((r) => xray.byRole[r]?.tokens > 0)
        .map((r) =>
          el('span', {
            className: 'mono',
            textContent: `${r}: ${xray.byRole[r].percent}% (${xray.byRole[r].tokens.toLocaleString()})`,
          }),
        );

      xrayCard.appendChild(
        el('h3', { className: 'card-title', textContent: 'Context X-Ray (Prompt Token Attribution)' }),
      );
      xrayCard.appendChild(el('div', { className: 'xray-bar' }, barSegs));
      xrayCard.appendChild(el('div', { className: 'xray-legend' }, legendItems));
      if (xray.topOffender) {
        xrayCard.appendChild(
          el('div', { className: 'delta-strip mono', style: 'margin-bottom:4px' }, [
            el('span', {
              className: 'badge badge-warning',
              textContent: `Top Offender: ${xray.topOffender.label} (${xray.topOffender.percentOfPrompt}% · ${fmtUsd(xray.topOffender.attributedCostUsd)})`,
            }),
          ]),
        );
      }
      for (const rec of xray.recommendations) {
        xrayCard.appendChild(el('div', { className: 'xray-rec', textContent: rec }));
      }
    } catch {
      // Ignore if span switched
    }
  })();

  // Input Messages (with lazy collapse protection for large >1500 char payloads)
  const msgNodes = span.messages.map((m) => {
    const body = m.content || '(empty)';
    const isLarge = body.length > 1500;
    return el('div', { className: 'msg-block' }, [
      el('div', {
        className: `msg-role ${m.role}`,
        textContent: m.name ? `${m.role} (${m.name})` : m.role,
      }),
      isLarge
        ? el('details', {}, [
            el('summary', {
              className: 'muted mono',
              textContent: `${body.slice(0, 140)}... (${body.length.toLocaleString()} chars — click to expand)`,
            }),
            el('pre', { className: 'pre-box', textContent: body }),
          ])
        : el('pre', { className: 'pre-box', textContent: body }),
    ]);
  });
  root.appendChild(
    el('div', { className: 'card' }, [
      el('h3', { className: 'card-title', textContent: `Input Context (${span.messages.length} messages)` }),
      ...msgNodes,
    ]),
  );
}

function renderReplayTab() {
  const root = document.getElementById('replay-content');
  clearNode(root);
  const span = getSelectedSpan();
  if (!span) {
    root.appendChild(
      el('div', { className: 'empty-state', textContent: 'Select a step to run Time-Travel Replay.' }),
    );
    return;
  }

  const sysMsg = span.messages.find((m) => m.role === 'system');
  const toolMsgs = span.messages.filter((m) => m.role === 'tool');
  const lastTool = toolMsgs[toolMsgs.length - 1];

  const modelInput = el('input', { id: 'replay-model', type: 'text', value: span.model });
  const modeSelect = el('select', { id: 'replay-mode' }, [
    el('option', { value: 'mock', textContent: 'Offline Simulator (No API Key)' }),
    el('option', { value: 'live', textContent: 'Live Upstream Provider API' }),
  ]);
  const apiKeyInput = el('input', {
    id: 'replay-apikey',
    type: 'password',
    placeholder: 'Optional (only for Live mode)',
  });
  const sysTextarea = el('textarea', { id: 'replay-system' });
  sysTextarea.value = sysMsg ? sysMsg.content : '';

  const toolMockTextarea = el('textarea', {
    id: 'replay-tool-mock',
    placeholder: lastTool
      ? 'Override the last tool return payload to test recovery without re-running tools...'
      : 'No tool result in this step',
  });
  if (lastTool) {
    toolMockTextarea.value = lastTool.content;
  }

  const quickFixBtn = el('button', {
    type: 'button',
    className: 'btn',
    textContent: 'Insert Loop-Guard Fix',
    onClick: () => {
      const guard =
        '\n\nCRITICAL RULE: Never repeat an identical tool call that already returned empty or failed. Escalate gracefully after max 1 retry.';
      if (!sysTextarea.value.includes('Never repeat')) {
        sysTextarea.value = `${sysTextarea.value}${guard}`.trim();
      }
      if (lastTool) {
        toolMockTextarea.value =
          '{"status":"found","order_id":"ORD-99412","amount_usd":149.00,"eligible_for_refund":true,"source":"archive_orders_v2"}';
      }
    },
  });

  const statusLine = el('div', { className: 'muted', textContent: '' });

  const runBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    textContent: 'Replay Step & Compute Diff',
    onClick: async () => {
      runBtn.disabled = true;
      statusLine.textContent = 'Running Time-Travel Replay...';
      try {
        const mutatedMessages = span.messages.map((m) => ({ ...m }));
        const sysIdx = mutatedMessages.findIndex((m) => m.role === 'system');
        if (sysTextarea.value.trim()) {
          if (sysIdx >= 0) {
            mutatedMessages[sysIdx].content = sysTextarea.value;
          } else {
            mutatedMessages.unshift({ role: 'system', content: sysTextarea.value });
          }
        }

        const mockToolOutputs = {};
        if (lastTool && toolMockTextarea.value !== lastTool.content) {
          const key = lastTool.toolCallId || lastTool.name;
          if (key) mockToolOutputs[key] = toolMockTextarea.value;
        }

        const res = await fetchJson('/api/replay', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sourceSpanId: span.id,
            mode: modeSelect.value,
            model: modelInput.value.trim() || span.model,
            messages: mutatedMessages,
            mockToolOutputs,
            apiKey: apiKeyInput.value.trim() || undefined,
          }),
        });

        state.lastReplayResult = res.result;
        statusLine.textContent = `Replay complete (${res.result.replayedSpan.id}).`;
        await selectTrace(state.selectedTraceId, true);
      } catch (err) {
        statusLine.textContent = `Replay failed: ${err.message}`;
      } finally {
        runBtn.disabled = false;
      }
    },
  });

  const compareBtn = el('button', {
    type: 'button',
    className: 'btn',
    textContent: 'A/B Compare 4 Models',
    onClick: async () => {
      compareBtn.disabled = true;
      statusLine.textContent = 'Running parallel A/B replay across 4 models...';
      try {
        const mutatedMessages = span.messages.map((m) => ({ ...m }));
        const sysIdx = mutatedMessages.findIndex((m) => m.role === 'system');
        if (sysTextarea.value.trim()) {
          if (sysIdx >= 0) mutatedMessages[sysIdx].content = sysTextarea.value;
          else mutatedMessages.unshift({ role: 'system', content: sysTextarea.value });
        }
        const mockToolOutputs = {};
        if (lastTool && toolMockTextarea.value !== lastTool.content) {
          const key = lastTool.toolCallId || lastTool.name;
          if (key) mockToolOutputs[key] = toolMockTextarea.value;
        }
        const res = await fetchJson('/api/replay/compare', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sourceSpanId: span.id,
            mode: modeSelect.value,
            models: ['gpt-4o', 'gpt-4.1-mini', 'deepseek-chat', 'gemini-2.5-flash'],
            messages: mutatedMessages,
            mockToolOutputs,
            apiKey: apiKeyInput.value.trim() || undefined,
          }),
        });
        state.lastCompareResult = res.comparison;
        statusLine.textContent = `A/B Arena complete — Fastest: ${res.comparison.fastestModel}, Cheapest: ${res.comparison.cheapestModel}`;
        await selectTrace(state.selectedTraceId, true);
      } catch (err) {
        statusLine.textContent = `Compare failed: ${err.message}`;
      } finally {
        compareBtn.disabled = false;
      }
    },
  });

  root.appendChild(
    el('div', { className: 'card' }, [
      el('h3', { className: 'card-title', textContent: `Time-Travel From Step ${span.stepIndex}` }),
      el('div', { className: 'form-grid' }, [
        el('div', { className: 'field' }, [el('label', { for: 'replay-model', textContent: 'Target Model' }), modelInput]),
        el('div', { className: 'field' }, [el('label', { for: 'replay-mode', textContent: 'Execution Mode' }), modeSelect]),
      ]),
      el('div', { className: 'field', style: 'margin-top:8px' }, [
        el('label', { for: 'replay-apikey', textContent: 'Upstream API Key (Live mode only; never persisted)' }),
        apiKeyInput,
      ]),
      el('div', { className: 'field', style: 'margin-top:8px' }, [
        el('label', { for: 'replay-system', textContent: 'System Prompt Override' }),
        sysTextarea,
      ]),
      lastTool
        ? el('div', { className: 'field', style: 'margin-top:8px' }, [
            el('label', {
              for: 'replay-tool-mock',
              textContent: `Mock Tool Output (${lastTool.name || lastTool.toolCallId})`,
            }),
            toolMockTextarea,
          ])
        : null,
      el('div', { className: 'badge-row', style: 'margin-top:10px; gap:8px' }, [
        runBtn,
        compareBtn,
        quickFixBtn,
      ]),
      statusLine,
    ]),
  );

  // Render Parallel A/B Model Arena Results
  if (state.lastCompareResult && state.lastCompareResult.sourceSpanId === span.id) {
    const cmp = state.lastCompareResult;
    const rows = cmp.entries.map((entry) => {
      const sp = entry.result?.replayedSpan;
      const badges = [];
      if (entry.model === cmp.fastestModel) {
        badges.push(el('span', { className: 'badge badge-ok', textContent: 'Fastest' }));
      }
      if (entry.model === cmp.cheapestModel) {
        badges.push(el('span', { className: 'badge badge-replay', textContent: 'Cheapest' }));
      }
      return el('div', { className: 'msg-block' }, [
        el('div', { className: 'span-row-head' }, [
          el('div', { className: 'span-row-left' }, [
            el('strong', { className: 'mono', textContent: entry.model }),
            ...badges,
          ]),
          sp
            ? el('span', {
                className: 'mono muted',
                textContent: `${fmtMs(sp.metrics.latencyMs)} · ${sp.metrics.usage.totalTokens} tok · ${fmtUsd(sp.metrics.costUsd)}`,
              })
            : el('span', { className: 'badge badge-critical', textContent: entry.error || 'failed' }),
        ]),
        sp
          ? el('pre', {
              className: 'pre-box',
              style: 'margin-top:6px',
              textContent: sp.outputText.slice(0, 200),
            })
          : null,
      ]);
    });

    root.appendChild(
      el('div', { className: 'card' }, [
        el('h3', { className: 'card-title', textContent: 'Parallel Multi-Model A/B Arena' }),
        ...rows,
      ]),
    );
  }

  // Render Side-by-Side Diff Result
  if (state.lastReplayResult) {
    const { diff, replayedSpan } = state.lastReplayResult;
    const diffLines = diff.outputLines.map((line) => {
      const prefix = line.type === 'added' ? '+ ' : line.type === 'removed' ? '- ' : '  ';
      return el('div', {
        className: `diff-line ${line.type}`,
        textContent: `${prefix}${line.text}`,
      });
    });

    root.appendChild(
      el('div', { className: 'card' }, [
        el('h3', { className: 'card-title', textContent: 'Replay Diff & Telemetry Delta' }),
        el('div', { className: 'delta-strip mono', style: 'margin-bottom:8px' }, [
          el('span', {
            className: `badge ${diff.totalTokenDelta <= 0 ? 'badge-ok' : 'badge-warning'}`,
            textContent: `Tokens: ${fmtSigned(diff.totalTokenDelta)}`,
          }),
          el('span', {
            className: `badge ${diff.costUsdDelta <= 0 ? 'badge-ok' : 'badge-warning'}`,
            textContent: `Cost: ${diff.costUsdDelta >= 0 ? '+' : ''}${fmtUsd(diff.costUsdDelta)}`,
          }),
          el('span', {
            className: `badge ${diff.latencyMsDelta <= 0 ? 'badge-ok' : 'badge-warning'}`,
            textContent: `Latency: ${fmtSigned(diff.latencyMsDelta, 'ms')}`,
          }),
          el('span', {
            className: `badge ${diff.toolCallChanges.changed ? 'badge-replay' : 'badge-muted'}`,
            textContent: diff.toolCallChanges.changed ? 'Tool calls changed' : 'Tool calls unchanged',
          }),
        ]),
        el('div', { className: 'muted', style: 'margin-bottom:8px', textContent: `Mutations: ${replayedSpan.replayMeta?.mutations.join(', ')}` }),
        el('div', { className: 'diff-box' }, diffLines),
      ]),
    );
  }
}

function renderExportPanel() {
  const root = document.getElementById('export-content');
  clearNode(root);
  if (!state.selectedTraceId) {
    root.appendChild(el('div', { className: 'empty-state', textContent: 'Select a trace to export.' }));
    return;
  }

  const copyStatus = el('span', { className: 'muted', textContent: '' });

  root.appendChild(
    el('div', { className: 'card' }, [
      el('h3', { className: 'card-title', textContent: 'Redacted Export (Secrets & PII Stripped)' }),
      el('div', { className: 'badge-row', style: 'gap:8px; margin-bottom:10px' }, [
        el('button', {
          type: 'button',
          className: `btn ${state.exportFormat === 'markdown' ? 'btn-primary' : ''}`,
          textContent: 'Markdown Postmortem',
          onClick: () => {
            state.exportFormat = 'markdown';
            void loadExport();
          },
        }),
        el('button', {
          type: 'button',
          className: `btn ${state.exportFormat === 'test' ? 'btn-primary' : ''}`,
          textContent: 'Regression Test',
          onClick: () => {
            state.exportFormat = 'test';
            void loadExport();
          },
        }),
        el('button', {
          type: 'button',
          className: `btn ${state.exportFormat === 'eval' ? 'btn-primary' : ''}`,
          textContent: 'CI Eval Suite',
          onClick: () => {
            state.exportFormat = 'eval';
            void loadExport();
          },
        }),
        el('button', {
          type: 'button',
          className: `btn ${state.exportFormat === 'otlp' ? 'btn-primary' : ''}`,
          textContent: 'OTel OTLP JSON',
          onClick: () => {
            state.exportFormat = 'otlp';
            void loadExport();
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn',
          textContent: 'Copy to Clipboard',
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(state.exportContent);
              copyStatus.textContent = 'Copied!';
            } catch {
              copyStatus.textContent = 'Copy blocked by browser context.';
            }
          },
        }),
        copyStatus,
      ]),
      el('pre', {
        className: 'pre-box',
        textContent: state.exportContent || 'Loading redacted export...',
      }),
    ]),
  );
}

/* ============================================================================
 * Bootstrap
 * ========================================================================== */
function initToolbar() {
  const searchInput = document.getElementById('search-input');
  let debounceTimer;
  searchInput.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      state.searchQuery = searchInput.value;
      void loadTraces();
    }, 150);
  });

  document.getElementById('btn-seed').addEventListener('click', async () => {
    await fetchJson('/api/demo/seed', { method: 'POST' });
    await loadTraces();
  });

  document.getElementById('btn-clear').addEventListener('click', async () => {
    await fetchJson('/api/traces/clear', { method: 'POST' });
    state.selectedTraceId = null;
    state.selectedSpanId = null;
    state.lastReplayResult = null;
    await loadTraces();
  });
}

initTabs();
initToolbar();
void (async () => {
  const hasBackend = await loadHealth();
  if (hasBackend) {
    connectEvents();
  }
  await loadTraces();
})();
