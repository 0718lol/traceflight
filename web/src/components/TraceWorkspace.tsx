import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Play,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, fmtMs, fmtUsd } from '../api';
import type {
  ContextXrayReport,
  ReplayResult,
  Span,
  TraceDetail,
  TraceSummary,
} from '../types';

interface Props {
  traces: TraceSummary[];
  searchQuery: string;
  statusFilter: string;
  onSearchChange: (q: string) => void;
  onStatusFilterChange: (s: string) => void;
  onRefresh: () => void;
}

export function TraceWorkspace({
  traces,
  searchQuery,
  statusFilter,
  onSearchChange,
  onStatusFilterChange,
  onRefresh,
}: Props) {
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [traceDetail, setTraceDetail] = useState<TraceDetail | null>(null);
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'inspect' | 'replay' | 'export'>('inspect');
  const [xray, setXray] = useState<ContextXrayReport | null>(null);

  // Live Replay state (100% real upstream execution, zero mock simulator)
  const [replayModel, setReplayModel] = useState('');
  const [replayApiKey, setReplayApiKey] = useState('');
  const [replayUpstream, setReplayUpstream] = useState('');
  const [replaySysPrompt, setReplaySysPrompt] = useState('');
  const [replayToolMock, setReplayToolMock] = useState('');
  const [replaying, setReplaying] = useState(false);
  const [replayError, setReplayError] = useState('');
  const [replayResult, setReplayResult] = useState<ReplayResult | null>(null);
  const [compareModelsInput, setCompareModelsInput] = useState('gpt-4o, gpt-4.1-mini, deepseek-chat');
  const [comparing, setComparing] = useState(false);
  const [compareResult, setCompareResult] = useState<{
    sourceSpanId: string;
    fastestModel?: string;
    cheapestModel?: string;
    entries: Array<{ model: string; ok: boolean; error?: string; result?: ReplayResult }>;
  } | null>(null);
  const [liveStreamText, setLiveStreamText] = useState('');
  const [liveStreamReasoning, setLiveStreamReasoning] = useState('');

  // Export state
  const [exportFormat, setExportFormat] = useState<'markdown' | 'otlp' | 'eval' | 'test'>('markdown');
  const [exportContent, setExportContent] = useState('');
  const [copiedExport, setCopiedExport] = useState(false);

  // Auto-select first trace
  useEffect(() => {
    if (!selectedTraceId && traces.length > 0) {
      setSelectedTraceId(traces[0]!.traceId);
    } else if (selectedTraceId && !traces.some((t) => t.traceId === selectedTraceId)) {
      setSelectedTraceId(traces[0]?.traceId ?? null);
    }
  }, [traces, selectedTraceId]);

  // Load trace detail
  useEffect(() => {
    if (!selectedTraceId) {
      setTraceDetail(null);
      setSelectedSpanId(null);
      return;
    }
    let cancelled = false;
    void api.trace(selectedTraceId).then(({ trace }) => {
      if (cancelled) return;
      setTraceDetail(trace);
      if (!selectedSpanId || !trace.spans.some((s) => s.id === selectedSpanId)) {
        const firstAnomalySpan = trace.anomalies[0]?.spanIds[0];
        setSelectedSpanId(firstAnomalySpan ?? trace.spans[trace.spans.length - 1]?.id ?? null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedTraceId, traces]);

  const selectedSpan: Span | null =
    traceDetail?.spans.find((s) => s.id === selectedSpanId) ?? null;

  // Sync replay form & Context X-Ray when selected span changes
  useEffect(() => {
    if (!selectedSpan) {
      setXray(null);
      return;
    }
    setReplayModel(selectedSpan.requestedModel ?? selectedSpan.model);
    setReplaySysPrompt(selectedSpan.messages.find((m) => m.role === 'system')?.content ?? '');
    const toolMsgs = selectedSpan.messages.filter((m) => m.role === 'tool');
    setReplayToolMock(toolMsgs[toolMsgs.length - 1]?.content ?? '');
    setReplayResult(null);
    setReplayError('');
    setLiveStreamText('');
    setLiveStreamReasoning('');

    let cancelled = false;
    void api.xray(selectedSpan.id).then(({ xray: r }) => {
      if (!cancelled) setXray(r);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedSpan?.id]);

  // Load export on tab switch
  useEffect(() => {
    if (activeTab !== 'export' || !selectedTraceId) return;
    let cancelled = false;
    void api.exportTrace(selectedTraceId, exportFormat).then(({ content }) => {
      if (!cancelled) setExportContent(content);
    });
    return () => {
      cancelled = true;
    };
  }, [activeTab, selectedTraceId, exportFormat]);

  const handleStreamingReplay = async () => {
    if (!selectedSpan) return;
    setReplaying(true);
    setReplayError('');
    setReplayResult(null);
    setLiveStreamText('');
    setLiveStreamReasoning('');

    try {
      const mutatedMessages = selectedSpan.messages.map((m) => ({ ...m }));
      const sysIdx = mutatedMessages.findIndex((m) => m.role === 'system');
      if (replaySysPrompt.trim()) {
        if (sysIdx >= 0) mutatedMessages[sysIdx]!.content = replaySysPrompt;
        else mutatedMessages.unshift({ role: 'system', content: replaySysPrompt });
      }
      const toolMsgs = selectedSpan.messages.filter((m) => m.role === 'tool');
      const lastTool = toolMsgs[toolMsgs.length - 1];
      const mockToolOutputs: Record<string, string> = {};
      if (lastTool && replayToolMock !== lastTool.content) {
        const key = lastTool.toolCallId ?? lastTool.name;
        if (key) mockToolOutputs[key] = replayToolMock;
      }

      const res = await fetch('/api/replay/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sourceSpanId: selectedSpan.id,
          model: replayModel.trim() || undefined,
          messages: mutatedMessages,
          mockToolOutputs,
          apiKey: replayApiKey.trim() || undefined,
          upstreamUrl: replayUpstream.trim() || undefined,
        }),
      });

      if (!res.ok) {
        const errJson = (await res.json()) as { error?: string };
        throw new Error(errJson.error ?? `HTTP ${res.status}`);
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error('Streaming response body unavailable');
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split('\n\n');
        buf = blocks.pop() ?? '';
        for (const block of blocks) {
          let eventName = 'message';
          let dataLine = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            if (line.startsWith('data:')) dataLine += line.slice(5).trim();
          }
          if (!dataLine) continue;
          const parsed = JSON.parse(dataLine) as Record<string, unknown>;
          if (eventName === 'reasoning' && typeof parsed.delta === 'string') {
            setLiveStreamReasoning((prev) => prev + parsed.delta);
          } else if (eventName === 'delta' && typeof parsed.delta === 'string') {
            setLiveStreamText((prev) => prev + parsed.delta);
          } else if (eventName === 'complete' && parsed.result) {
            setReplayResult(parsed.result as ReplayResult);
            onRefresh();
          } else if (eventName === 'error') {
            setReplayError(String(parsed.error ?? 'Replay stream error'));
          }
        }
      }
    } catch (err) {
      setReplayError((err as Error).message);
    } finally {
      setReplaying(false);
    }
  };

  const maxLatency = Math.max(...(traceDetail?.spans.map((s) => s.metrics.latencyMs) ?? [1]), 1);

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[300px_minmax(340px,1fr)_minmax(420px,1.15fr)]">
      {/* Left Rail: SQLite FTS5 Search & Trace List */}
      <aside className="flex min-h-0 flex-col border-r border-zinc-800/80 bg-zinc-950">
        <div className="space-y-2 border-b border-zinc-800/80 p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-zinc-500" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="FTS5 search prompts, tools, errors..."
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 py-1.5 pr-3 pl-8 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div className="flex items-center justify-between gap-1">
            <div className="flex flex-wrap gap-1">
              {[
                ['all', 'All'],
                ['anomalies', 'Anomalies'],
                ['blocked', 'Blocked'],
                ['error', 'Errors'],
              ].map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => onStatusFilterChange(key!)}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                    statusFilter === key
                      ? 'bg-indigo-600 text-white'
                      : 'bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={async () => {
                await api.clearTraces();
                onRefresh();
              }}
              title="Clear SQLite traces"
              className="rounded p-1 text-zinc-500 hover:bg-zinc-900 hover:text-rose-400"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
          {traces.length === 0 ? (
            <div className="px-3 py-12 text-center text-xs text-zinc-500">
              No traces found. Run{' '}
              <code className="text-indigo-300">traceflight run -- claude</code> to capture live traffic.
            </div>
          ) : (
            traces.map((t) => {
              const selected = t.traceId === selectedTraceId;
              return (
                <button
                  key={t.traceId}
                  type="button"
                  onClick={() => setSelectedTraceId(t.traceId)}
                  className={`w-full rounded-lg border p-2.5 text-left transition ${
                    selected
                      ? 'border-indigo-500/70 bg-zinc-900'
                      : 'border-zinc-800/70 bg-zinc-900/30 hover:border-zinc-700'
                  }`}
                >
                  <div className="line-clamp-2 text-xs font-medium text-zinc-100">{t.title}</div>
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {t.anomalies.map((a) => (
                      <span
                        key={a.id}
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                          a.severity === 'critical'
                            ? 'bg-rose-500/15 text-rose-300'
                            : 'bg-amber-500/15 text-amber-300'
                        }`}
                      >
                        {a.kind.replace('_', ' ')}
                      </span>
                    ))}
                    {t.anomalies.length === 0 && (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                        healthy
                      </span>
                    )}
                  </div>
                  <div className="mt-2 flex items-center justify-between font-mono text-[10.5px] text-zinc-500">
                    <span>
                      {t.spanCount} steps · {t.totalTokens.toLocaleString()} tok
                    </span>
                    <span className="text-zinc-300">{fmtUsd(t.totalCostUsd)}</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Center Pane: Execution Waterfall */}
      <section className="flex min-h-0 flex-col border-r border-zinc-800/80 bg-zinc-950/60">
        <div className="flex items-center justify-between border-b border-zinc-800/80 px-4 py-2.5">
          <h2 className="truncate text-xs font-semibold text-zinc-100">
            {traceDetail?.title ?? 'Select a trace'}
          </h2>
          <span className="ml-2 shrink-0 font-mono text-[11px] text-zinc-500">
            {traceDetail?.traceId ?? ''}
          </span>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-3.5">
          {traceDetail && (
            <>
              <div className="grid grid-cols-4 gap-2">
                {[
                  ['Cost', fmtUsd(traceDetail.totalCostUsd)],
                  ['Tokens', traceDetail.totalTokens.toLocaleString()],
                  ['Latency', fmtMs(traceDetail.totalLatencyMs)],
                  ['Anomalies', String(traceDetail.anomalies.length)],
                ].map(([label, val]) => (
                  <div
                    key={label}
                    className="rounded-lg border border-zinc-800/80 bg-zinc-900/60 px-2.5 py-2"
                  >
                    <div className="text-[10px] uppercase tracking-wider text-zinc-500">{label}</div>
                    <div className="mt-0.5 font-mono text-sm font-bold text-zinc-100">{val}</div>
                  </div>
                ))}
              </div>

              {traceDetail.anomalies.length > 0 && (
                <div className="space-y-1.5">
                  {traceDetail.anomalies.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => a.spanIds[0] && setSelectedSpanId(a.spanIds[0])}
                      className={`w-full rounded-lg border px-3 py-2 text-left transition ${
                        a.severity === 'critical'
                          ? 'border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/15'
                          : 'border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/15'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-100">
                        <AlertTriangle className="h-3.5 w-3.5 text-rose-400" />
                        <span>{a.title}</span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-400">{a.detail}</div>
                    </button>
                  ))}
                </div>
              )}

              <div className="space-y-2">
                {traceDetail.spans.map((span) => {
                  const ttftPct =
                    span.metrics.ttftMs !== null
                      ? Math.min(92, (span.metrics.ttftMs / maxLatency) * 100)
                      : 0;
                  const totalPct = Math.max(4, (span.metrics.latencyMs / maxLatency) * 100);
                  const genWidth = Math.max(2, totalPct - ttftPct);
                  const active = span.id === selectedSpanId;

                  const badgeTone =
                    span.status === 'blocked' || span.status === 'error'
                      ? 'bg-rose-500/15 text-rose-300'
                      : span.status === 'aborted'
                        ? 'bg-amber-500/15 text-amber-300'
                        : span.status === 'replayed'
                          ? 'bg-violet-500/15 text-violet-300'
                          : 'bg-emerald-500/15 text-emerald-300';

                  return (
                    <button
                      key={span.id}
                      type="button"
                      onClick={() => setSelectedSpanId(span.id)}
                      className={`w-full rounded-lg border p-3 text-left transition ${
                        active
                          ? 'border-indigo-500 bg-zinc-900'
                          : 'border-zinc-800/80 bg-zinc-900/40 hover:border-zinc-700'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-semibold text-zinc-100">
                            Step {span.stepIndex}
                            {span.status === 'replayed' ? ' (Replay)' : ''}
                          </span>
                          {span.mcpMeta && (
                            <span className="rounded bg-violet-500/20 px-1.5 py-0.5 font-mono text-[10px] text-violet-300">
                              MCP:{span.mcpMeta.transport}
                            </span>
                          )}
                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10.5px] text-zinc-300">
                            {span.model}
                          </span>
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${badgeTone}`}>
                            {span.status}
                          </span>
                        </div>
                        <span className="shrink-0 font-mono text-[11px] text-zinc-400">
                          {fmtMs(span.metrics.latencyMs)} · {span.metrics.usage.totalTokens.toLocaleString()} tok ·{' '}
                          {fmtUsd(span.metrics.costUsd)}
                        </span>
                      </div>

                      <div className="mt-1.5 truncate text-[11.5px] text-zinc-400">
                        {span.errorMessage
                          ? span.errorMessage
                          : span.toolCalls.length > 0
                            ? `Tools: ${span.toolCalls.map((t) => t.name).join(', ')}`
                            : span.outputText.slice(0, 90) || '(empty response)'}
                      </div>

                      <div
                        className="relative mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800"
                        title={`TTFT: ${fmtMs(span.metrics.ttftMs)} | Total: ${fmtMs(span.metrics.latencyMs)}`}
                      >
                        {ttftPct > 0 && (
                          <div
                            className="absolute inset-y-0 left-0 bg-amber-400"
                            style={{ width: `${ttftPct}%` }}
                          />
                        )}
                        <div
                          className={`absolute inset-y-0 ${
                            span.status === 'blocked' || span.status === 'error'
                              ? 'bg-rose-500'
                              : span.status === 'replayed'
                                ? 'bg-violet-400'
                                : 'bg-indigo-500'
                          }`}
                          style={{ left: `${ttftPct}%`, width: `${genWidth}%` }}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </section>

      {/* Right Pane: Inspector / Live Replay / Export */}
      <section className="flex min-h-0 flex-col bg-zinc-950">
        <div className="flex border-b border-zinc-800/80 px-2" role="tablist">
          {(
            [
              ['inspect', 'Inspect & X-Ray'],
              ['replay', 'Live Streaming Replay'],
              ['export', 'Export & OTel'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeTab === key}
              onClick={() => setActiveTab(key)}
              className={`relative px-3.5 py-2.5 text-xs font-semibold transition ${
                activeTab === key ? 'text-indigo-400' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              {label}
              {activeTab === key && (
                <span className="absolute inset-x-0 bottom-0 h-0.5 bg-indigo-500" />
              )}
            </button>
          ))}
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {!selectedSpan ? (
            <div className="py-12 text-center text-xs text-zinc-500">
              Select a step to inspect telemetry, Context X-Ray, or execute Live Replay.
            </div>
          ) : activeTab === 'inspect' ? (
            <>
              {/* Context X-Ray */}
              {xray && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Context X-Ray (Prompt Token Attribution)
                  </div>
                  <div className="mt-2 flex h-2.5 w-full overflow-hidden rounded-full bg-zinc-800">
                    {(['system', 'user', 'assistant', 'tool'] as const).map((role) => {
                      const pct = xray.byRole[role].percent;
                      if (pct <= 0) return null;
                      const bg =
                        role === 'system'
                          ? 'bg-violet-500'
                          : role === 'user'
                            ? 'bg-indigo-500'
                            : role === 'assistant'
                              ? 'bg-emerald-500'
                              : 'bg-amber-400';
                      return (
                        <div
                          key={role}
                          className={bg}
                          style={{ width: `${pct}%` }}
                          title={`${role}: ${pct}% (${xray.byRole[role].tokens} tok)`}
                        />
                      );
                    })}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-3 font-mono text-[10.5px] text-zinc-400">
                    {(['system', 'user', 'assistant', 'tool'] as const).map(
                      (r) =>
                        xray.byRole[r].tokens > 0 && (
                          <span key={r}>
                            {r}: {xray.byRole[r].percent}%
                          </span>
                        ),
                    )}
                  </div>
                  {xray.topOffender && (
                    <div className="mt-2 inline-block rounded bg-amber-500/15 px-2 py-0.5 font-mono text-[10.5px] text-amber-300">
                      Top Offender: {xray.topOffender.label} ({xray.topOffender.percentOfPrompt}% ·{' '}
                      {fmtUsd(xray.topOffender.attributedCostUsd)})
                    </div>
                  )}
                  <div className="mt-2 text-[11.5px] text-zinc-400">{xray.recommendations[0]}</div>
                </div>
              )}

              {/* Assistant Output, Reasoning & Tool Calls */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Assistant Output &amp; Tool Calls
                </div>
                {selectedSpan.errorMessage && (
                  <div className="mt-2 rounded-lg border border-rose-500/40 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                    {selectedSpan.errorMessage}
                  </div>
                )}
                {selectedSpan.reasoningText && (
                  <details className="mt-2 rounded-lg border border-zinc-800 bg-zinc-950 p-2.5">
                    <summary className="cursor-pointer text-xs font-semibold text-violet-300">
                      Reasoning / Thinking Trace ({selectedSpan.reasoningText.length} chars)
                    </summary>
                    <pre className="mt-2 whitespace-pre-wrap break-words text-[11.5px] text-zinc-300">
                      {selectedSpan.reasoningText}
                    </pre>
                  </details>
                )}
                {selectedSpan.outputText && (
                  <pre className="mt-2 whitespace-pre-wrap break-words text-xs text-zinc-200">
                    {selectedSpan.outputText}
                  </pre>
                )}
                {selectedSpan.toolCalls.map((tc) => (
                  <div
                    key={tc.id}
                    className="mt-2 rounded-lg border border-amber-500/30 bg-zinc-950 p-2.5"
                  >
                    <div className="font-mono text-[11px] font-semibold text-amber-300">
                      TOOL CALL: {tc.name} ({tc.id})
                    </div>
                    <pre className="mt-1 whitespace-pre-wrap break-all text-[11px] text-zinc-300">
                      {tc.arguments}
                    </pre>
                  </div>
                ))}
              </div>

              {/* Input Messages with Lazy Collapse */}
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Input Context ({selectedSpan.messages.length} messages)
                </div>
                <div className="mt-2 space-y-2">
                  {selectedSpan.messages.map((m, i) => {
                    const body = m.content || '(empty)';
                    const isLarge = body.length > 1400;
                    const roleColor =
                      m.role === 'system'
                        ? 'text-violet-400'
                        : m.role === 'user'
                          ? 'text-indigo-400'
                          : m.role === 'assistant'
                            ? 'text-emerald-400'
                            : 'text-amber-400';
                    return (
                      <div key={i} className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5">
                        <div className={`text-[10.5px] font-bold uppercase ${roleColor}`}>
                          {m.name ? `${m.role} (${m.name})` : m.role}
                        </div>
                        {isLarge ? (
                          <details className="mt-1">
                            <summary className="cursor-pointer font-mono text-[11px] text-zinc-400">
                              {body.slice(0, 120)}... ({body.length.toLocaleString()} chars — expand)
                            </summary>
                            <pre className="mt-1.5 whitespace-pre-wrap break-words text-[11.5px] text-zinc-300">
                              {body}
                            </pre>
                          </details>
                        ) : (
                          <pre className="mt-1 whitespace-pre-wrap break-words text-[11.5px] text-zinc-300">
                            {body}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          ) : activeTab === 'replay' ? (
            <div className="space-y-3">
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  <Sparkles className="h-3.5 w-3.5 text-indigo-400" />
                  <span>Real Upstream Streaming Replay (Step {selectedSpan.stepIndex})</span>
                </div>
                <p className="mt-1 text-[11px] text-zinc-500">
                  Executes a real streaming request against the provider API using your local env var or the key below (never stored to disk).
                </p>

                <div className="mt-3 grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="text-[11px] text-zinc-400">Target Model</label>
                    <input
                      value={replayModel}
                      onChange={(e) => setReplayModel(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-zinc-400">API Key (or use server env)</label>
                    <input
                      type="password"
                      value={replayApiKey}
                      onChange={(e) => setReplayApiKey(e.target.value)}
                      placeholder="sk-... (optional if set in env)"
                      className="mt-1 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100"
                    />
                  </div>
                </div>

                <div className="mt-2.5">
                  <label className="text-[11px] text-zinc-400">Custom Upstream Base URL (Optional)</label>
                  <input
                    value={replayUpstream}
                    onChange={(e) => setReplayUpstream(e.target.value)}
                    placeholder="Auto-resolved (OpenAI / Anthropic / DeepSeek / Gemini)"
                    className="mt-1 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100"
                  />
                </div>

                <div className="mt-2.5">
                  <label className="text-[11px] text-zinc-400">System Prompt Override</label>
                  <textarea
                    rows={3}
                    value={replaySysPrompt}
                    onChange={(e) => setReplaySysPrompt(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-800 bg-zinc-950 p-2 font-mono text-xs text-zinc-100"
                  />
                </div>

                {selectedSpan.messages.some((m) => m.role === 'tool') && (
                  <div className="mt-2.5">
                    <label className="text-[11px] text-zinc-400">Override Last Tool Output</label>
                    <textarea
                      rows={3}
                      value={replayToolMock}
                      onChange={(e) => setReplayToolMock(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-zinc-800 bg-zinc-950 p-2 font-mono text-xs text-zinc-100"
                    />
                  </div>
                )}

                <div className="mt-2.5">
                  <label className="text-[11px] text-zinc-400">Parallel A/B Compare Models (comma-separated)</label>
                  <input
                    value={compareModelsInput}
                    onChange={(e) => setCompareModelsInput(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100"
                  />
                </div>

                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={replaying || comparing}
                    onClick={() => void handleStreamingReplay()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" />
                    {replaying ? 'Streaming Live Replay...' : 'Run Live Streaming Replay'}
                  </button>

                  <button
                    type="button"
                    disabled={replaying || comparing}
                    onClick={async () => {
                      if (!selectedSpan) return;
                      setComparing(true);
                      setReplayError('');
                      setCompareResult(null);
                      try {
                        const models = compareModelsInput
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean);
                        const mutatedMessages = selectedSpan.messages.map((m) => ({ ...m }));
                        const sysIdx = mutatedMessages.findIndex((m) => m.role === 'system');
                        if (replaySysPrompt.trim()) {
                          if (sysIdx >= 0) mutatedMessages[sysIdx]!.content = replaySysPrompt;
                          else mutatedMessages.unshift({ role: 'system', content: replaySysPrompt });
                        }
                        const { comparison } = await api.compareModels({
                          sourceSpanId: selectedSpan.id,
                          models,
                          messages: mutatedMessages,
                          apiKey: replayApiKey.trim() || undefined,
                          upstreamUrl: replayUpstream.trim() || undefined,
                        });
                        setCompareResult(comparison);
                        onRefresh();
                      } catch (err) {
                        setReplayError((err as Error).message);
                      } finally {
                        setComparing(false);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-semibold text-zinc-200 hover:border-indigo-500 disabled:opacity-50"
                  >
                    {comparing ? 'Comparing...' : 'Parallel A/B Compare'}
                  </button>
                </div>

                {compareResult && compareResult.sourceSpanId === selectedSpan.id && (
                  <div className="mt-3 space-y-2 rounded-lg border border-zinc-800 bg-zinc-950 p-3">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                      Parallel A/B Comparison Results
                    </div>
                    {compareResult.entries.map((entry) => (
                      <div key={entry.model} className="rounded border border-zinc-800 bg-zinc-900/70 p-2">
                        <div className="flex items-center justify-between text-xs">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-semibold text-zinc-100">{entry.model}</span>
                            {entry.model === compareResult.fastestModel && (
                              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                                Fastest
                              </span>
                            )}
                            {entry.model === compareResult.cheapestModel && (
                              <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] text-violet-300">
                                Cheapest
                              </span>
                            )}
                          </div>
                          {entry.ok && entry.result ? (
                            <span className="font-mono text-[11px] text-zinc-400">
                              {fmtMs(entry.result.replayedSpan.metrics.latencyMs)} ·{' '}
                              {fmtUsd(entry.result.replayedSpan.metrics.costUsd)}
                            </span>
                          ) : (
                            <span className="text-[11px] text-rose-400">{entry.error}</span>
                          )}
                        </div>
                        {entry.ok && entry.result && (
                          <pre className="mt-1 whitespace-pre-wrap text-[11px] text-zinc-300">
                            {entry.result.replayedSpan.outputText.slice(0, 220)}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {replayError && (
                  <div className="mt-3 rounded-lg border border-rose-500/40 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                    {replayError}
                  </div>
                )}
              </div>

              {(liveStreamReasoning || liveStreamText) && !replayResult && (
                <div className="rounded-xl border border-indigo-500/30 bg-zinc-900/70 p-3.5">
                  <div className="text-[11px] font-semibold text-indigo-300">Live SSE Stream...</div>
                  {liveStreamReasoning && (
                    <pre className="mt-2 whitespace-pre-wrap text-[11px] text-violet-300">
                      {liveStreamReasoning}
                    </pre>
                  )}
                  <pre className="mt-2 whitespace-pre-wrap text-xs text-zinc-100">
                    {liveStreamText}
                  </pre>
                </div>
              )}

              {replayResult && (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Live Replay Diff &amp; Telemetry Delta
                  </div>
                  <div className="mt-2 flex flex-wrap gap-2 font-mono text-[11px]">
                    <span className="rounded bg-zinc-800 px-2 py-0.5 text-zinc-200">
                      TTFT: {fmtMs(replayResult.replayedSpan.metrics.ttftMs)}
                    </span>
                    <span className="rounded bg-zinc-800 px-2 py-0.5 text-zinc-200">
                      Tokens: {replayResult.diff.totalTokenDelta >= 0 ? '+' : ''}
                      {replayResult.diff.totalTokenDelta}
                    </span>
                    <span className="rounded bg-zinc-800 px-2 py-0.5 text-zinc-200">
                      Cost: {replayResult.diff.costUsdDelta >= 0 ? '+' : ''}
                      {fmtUsd(replayResult.diff.costUsdDelta)}
                    </span>
                  </div>
                  <div className="mt-3 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 font-mono text-[11.5px]">
                    {replayResult.diff.outputLines.map((line, i) => (
                      <div
                        key={i}
                        className={`px-2.5 py-0.5 whitespace-pre-wrap break-words ${
                          line.type === 'removed'
                            ? 'bg-rose-500/15 text-rose-300'
                            : line.type === 'added'
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'text-zinc-400'
                        }`}
                      >
                        {line.type === 'added' ? '+ ' : line.type === 'removed' ? '- ' : '  '}
                        {line.text}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      ['markdown', 'Markdown'],
                      ['otlp', 'OTel OTLP'],
                      ['eval', 'CI Eval Suite'],
                      ['test', 'node:test'],
                    ] as const
                  ).map(([fmt, label]) => (
                    <button
                      key={fmt}
                      type="button"
                      onClick={() => setExportFormat(fmt)}
                      className={`rounded-md px-2.5 py-1 text-xs font-semibold ${
                        exportFormat === fmt
                          ? 'bg-indigo-600 text-white'
                          : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(exportContent);
                    setCopiedExport(true);
                    setTimeout(() => setCopiedExport(false), 1500);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 hover:border-indigo-500"
                >
                  {copiedExport ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedExport ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre className="mt-3 max-h-[65vh] overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-[11.5px] text-zinc-300">
                {exportContent || 'Loading redacted export...'}
              </pre>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
