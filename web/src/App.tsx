import { Activity, BarChart3, Shield } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { GuardrailsView } from './components/GuardrailsView';
import { OverviewView } from './components/OverviewView';
import { TraceWorkspace } from './components/TraceWorkspace';
import type { AnalyticsSummary, GuardrailPolicy, TraceSummary } from './types';

type ViewKey = 'overview' | 'traces' | 'guardrails';

export function App() {
  const initialView = (() => {
    const v = new URLSearchParams(window.location.search).get('view');
    return v === 'traces' || v === 'guardrails' ? v : 'overview';
  })();
  const [view, setView] = useState<ViewKey>(initialView);
  const [live, setLive] = useState(true);
  const [proxyPort, setProxyPort] = useState(4318);
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);
  const [traces, setTraces] = useState<TraceSummary[]>([]);
  const [policy, setPolicy] = useState<GuardrailPolicy>({
    enabled: false,
    maxTraceCostUsd: 1.0,
    maxIdenticalToolLoops: 3,
    blockSecretExfiltration: true,
    enableDevCache: false,
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  const refreshAll = useCallback(async () => {
    try {
      const [h, a, t, g] = await Promise.all([
        api.health(),
        api.analytics(),
        api.traces({ q: searchQuery, status: statusFilter, limit: 100 }),
        api.getGuardrails(),
      ]);
      setProxyPort(h.proxyPort);
      setAnalytics(a.analytics);
      setTraces(t.traces);
      setPolicy(g.policy);
    } catch {
      // keep existing state on transient error
    }
  }, [searchQuery, statusFilter]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Live SSE updates from SQLite WAL & Proxy (skip persistent stream when ?live=0)
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('live') === '0') return;
    const es = new EventSource('/api/events');
    es.addEventListener('connected', () => setLive(true));
    es.addEventListener('span', () => void refreshAll());
    es.addEventListener('clear', () => void refreshAll());
    es.onerror = () => setLive(false);
    return () => es.close();
  }, [refreshAll]);

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-zinc-950 text-zinc-100">
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-zinc-800/90 bg-zinc-950/90 px-4 py-2.5 backdrop-blur">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                live ? 'bg-emerald-400 shadow-[0_0_8px_#4ade80]' : 'bg-rose-500'
              }`}
            />
            <span className="text-sm font-bold tracking-tight text-white">TraceFlight</span>
            <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
              v2.1 · SQLite FTS5
            </span>
          </div>

          <nav className="ml-3 flex items-center gap-1">
            {(
              [
                ['overview', 'Overview', BarChart3],
                ['traces', `Traces (${analytics?.totalTraces ?? 0})`, Activity],
                ['guardrails', 'Circuit Breaker', Shield],
              ] as const
            ).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                onClick={() => setView(key)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                  view === key
                    ? 'bg-zinc-800 text-white'
                    : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            ))}
          </nav>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setView('guardrails')}
            className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition ${
              policy.enabled
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                : 'border-zinc-800 bg-zinc-900 text-zinc-400'
            }`}
          >
            {policy.enabled
              ? `Guardrails ON ($${policy.maxTraceCostUsd} / ${policy.maxIdenticalToolLoops}x)`
              : 'Guardrails OFF'}
          </button>

          <div className="hidden rounded-full border border-zinc-800 bg-zinc-900 px-3 py-0.5 font-mono text-[11px] text-zinc-300 sm:block">
            127.0.0.1:{proxyPort}
          </div>
        </div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {view === 'overview' && (
          <div className="flex-1 overflow-y-auto">
            <OverviewView
              analytics={analytics}
              proxyPort={proxyPort}
              onRefresh={() => void refreshAll()}
              onJumpToTraces={() => setView('traces')}
            />
          </div>
        )}
        {view === 'traces' && (
          <TraceWorkspace
            traces={traces}
            searchQuery={searchQuery}
            statusFilter={statusFilter}
            onSearchChange={setSearchQuery}
            onStatusFilterChange={setStatusFilter}
            onRefresh={() => void refreshAll()}
          />
        )}
        {view === 'guardrails' && (
          <div className="flex-1 overflow-y-auto">
            <GuardrailsView policy={policy} onChange={setPolicy} />
          </div>
        )}
      </main>
    </div>
  );
}
