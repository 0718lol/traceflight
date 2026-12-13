import {
  Activity,
  Check,
  Copy,
  Cpu,
  DollarSign,
  FolderDown,
  Gauge,
  ShieldAlert,
  Terminal,
} from 'lucide-react';
import { useState } from 'react';
import { api, fmtMs, fmtUsd } from '../api';
import type { AnalyticsSummary } from '../types';

interface Props {
  analytics: AnalyticsSummary | null;
  proxyPort: number;
  onRefresh: () => void;
  onJumpToTraces: () => void;
}

const LAUNCH_COMMANDS = [
  {
    label: 'Wrap Claude Code with $0.50 Budget Cap & 3x Loop Kill Switch',
    cmd: 'traceflight run --max-cost 0.50 --max-loops 3 -- claude',
  },
  {
    label: 'Wrap OpenAI Codex / Any Python Agent (Zero Code Changes)',
    cmd: 'traceflight run -- python my_agent.py',
  },
  {
    label: 'Wrap Local MCP Stdio Server into Shared SQLite WAL',
    cmd: 'traceflight mcp -- npx -y @modelcontextprotocol/server-postgres "$DATABASE_URL"',
  },
];

export function OverviewView({ analytics, proxyPort, onRefresh, onJumpToTraces }: Props) {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [importMsg, setImportMsg] = useState<string>('');
  const [importing, setImporting] = useState(false);

  const handleCopy = async (text: string, idx: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx(null), 1500);
    } catch {
      // ignore
    }
  };

  const handleImport = async () => {
    setImporting(true);
    setImportMsg('');
    try {
      const res = await api.importSessions();
      setImportMsg(
        `Scanned ${res.scannedFiles} local JSONL session file(s) — imported ${res.importedSpans} real span(s) into SQLite.`,
      );
      onRefresh();
    } catch (err) {
      setImportMsg(`Import failed: ${(err as Error).message}`);
    } finally {
      setImporting(false);
    }
  };

  const maxModelCost = Math.max(...(analytics?.byModel.map((m) => m.totalCostUsd) ?? [0.0001]), 0.0001);

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-zinc-100">
            SQLite Telemetry Overview
          </h1>
          <p className="mt-0.5 text-xs text-zinc-400">
            Real-time cost attribution, TTFT performance, and runaway protection across local Agent &amp; MCP traffic.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleImport}
            disabled={importing}
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-indigo-500/60 hover:text-white disabled:opacity-50"
          >
            <FolderDown className="h-3.5 w-3.5 text-indigo-400" />
            {importing ? 'Scanning ~/.claude ...' : 'Import Local Claude Code Sessions'}
          </button>
          <button
            type="button"
            onClick={onJumpToTraces}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-indigo-500"
          >
            <Activity className="h-3.5 w-3.5" />
            Open Trace Explorer
          </button>
        </div>
      </div>

      {importMsg && (
        <div className="rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-3.5 py-2 text-xs text-indigo-200">
          {importMsg}
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Total Spend</span>
            <DollarSign className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-zinc-100">
            {fmtUsd(analytics?.totalCostUsd ?? 0)}
          </div>
          <div className="mt-1 text-[11px] text-zinc-500">
            {analytics?.totalTraces ?? 0} traces · {analytics?.totalSpans ?? 0} spans
          </div>
        </div>

        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Total Tokens</span>
            <Cpu className="h-4 w-4 text-indigo-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-zinc-100">
            {(analytics?.totalTokens ?? 0).toLocaleString()}
          </div>
          <div className="mt-1 text-[11px] text-emerald-400/90">
            {(analytics?.totalCachedTokens ?? 0).toLocaleString()} cached prompt tokens
          </div>
        </div>

        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Avg TTFT / Latency</span>
            <Gauge className="h-4 w-4 text-amber-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-zinc-100">
            {fmtMs(analytics?.avgTtftMs)}
          </div>
          <div className="mt-1 text-[11px] text-zinc-500">
            Avg total latency: {fmtMs(analytics?.avgLatencyMs)}
          </div>
        </div>

        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span>Killed / Errors / Aborted</span>
            <ShieldAlert className="h-4 w-4 text-rose-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-zinc-100">
            {analytics?.blockedCount ?? 0}{' '}
            <span className="text-sm font-normal text-zinc-500">blocked</span>
          </div>
          <div className="mt-1 text-[11px] text-zinc-500">
            {analytics?.errorCount ?? 0} errors · {analytics?.abortedCount ?? 0} aborted
          </div>
        </div>
      </div>

      {/* Model Breakdown + Quick Launch */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-4 lg:col-span-7">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Spend &amp; Latency by Model (SQLite GROUP BY)
          </h2>

          {!analytics || analytics.byModel.length === 0 ? (
            <div className="py-10 text-center text-xs text-zinc-500">
              No live requests recorded yet. Run <code className="text-zinc-300">traceflight run -- claude</code> or
              click &ldquo;Import Local Claude Code Sessions&rdquo; above.
            </div>
          ) : (
            <div className="mt-4 space-y-3">
              {analytics.byModel.map((m) => {
                const pct = Math.max(3, (m.totalCostUsd / maxModelCost) * 100);
                return (
                  <div key={`${m.provider}-${m.model}`} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-medium text-zinc-100">{m.model}</span>
                        <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase text-zinc-400">
                          {m.provider}
                        </span>
                      </div>
                      <div className="font-mono text-zinc-400">
                        {m.requests} req · avg {fmtMs(m.avgLatencyMs)} ·{' '}
                        <span className="text-zinc-100">{fmtUsd(m.totalCostUsd)}</span>
                      </div>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800/80">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-violet-500"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-4 lg:col-span-5">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
            <Terminal className="h-3.5 w-3.5 text-indigo-400" />
            <span>Drop-In Interception (Zero SDK Changes)</span>
          </div>

          <div className="mt-3 space-y-2.5">
            {LAUNCH_COMMANDS.map((item, idx) => (
              <div
                key={item.cmd}
                className="rounded-lg border border-zinc-800 bg-zinc-950/80 p-2.5"
              >
                <div className="text-[11px] text-zinc-400">{item.label}</div>
                <div className="mt-1.5 flex items-center justify-between gap-2">
                  <code className="truncate text-[11.5px] text-indigo-300">{item.cmd}</code>
                  <button
                    type="button"
                    onClick={() => void handleCopy(item.cmd, idx)}
                    className="shrink-0 rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                    title="Copy command"
                  >
                    {copiedIdx === idx ? (
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="mt-3 rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-2.5 text-[11px] text-zinc-400">
            <div>Direct Proxy Endpoints:</div>
            <div className="mt-1 space-y-0.5 font-mono text-[10.5px] text-zinc-300">
              <div>OPENAI_BASE_URL=http://127.0.0.1:{proxyPort}/v1</div>
              <div>ANTHROPIC_BASE_URL=http://127.0.0.1:{proxyPort}/anthropic</div>
              <div>DEEPSEEK_BASE_URL=http://127.0.0.1:{proxyPort}/deepseek/v1</div>
              <div>MCP_HTTP_URL=http://127.0.0.1:{proxyPort}/mcp</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
