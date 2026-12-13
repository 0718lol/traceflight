import type {
  AnalyticsSummary,
  ContextXrayReport,
  GuardrailPolicy,
  ReplayResult,
  TraceDetail,
  TraceSummary,
} from './types';

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error ?? `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  health: () =>
    apiJson<{ status: string; version: string; engine: string; proxyPort: number; traces: number; spans: number }>(
      '/api/health',
    ),
  analytics: () => apiJson<{ analytics: AnalyticsSummary }>('/api/analytics'),
  traces: (params: { q?: string; provider?: string; status?: string; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.provider && params.provider !== 'all') qs.set('provider', params.provider);
    if (params.status && params.status !== 'all') qs.set('status', params.status);
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiJson<{ traces: TraceSummary[]; total: number; hasMore: boolean }>(`/api/traces${suffix}`);
  },
  trace: (traceId: string) =>
    apiJson<{ trace: TraceDetail }>(`/api/traces/${encodeURIComponent(traceId)}`),
  xray: (spanId: string) =>
    apiJson<{ xray: ContextXrayReport }>(`/api/spans/${encodeURIComponent(spanId)}/xray`),
  exportTrace: (traceId: string, format: 'markdown' | 'test' | 'eval' | 'otlp') =>
    apiJson<{ content: string }>(
      `/api/traces/${encodeURIComponent(traceId)}/export?format=${format}`,
    ),
  getGuardrails: () => apiJson<{ policy: GuardrailPolicy }>('/api/guardrails'),
  setGuardrails: (patch: Partial<GuardrailPolicy>) =>
    apiJson<{ policy: GuardrailPolicy }>('/api/guardrails', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  importSessions: () =>
    apiJson<{ scannedFiles: number; importedSpans: number; sources: { claudeCode: number; codex: number } }>(
      '/api/import-sessions',
      { method: 'POST' },
    ),
  clearTraces: () => apiJson<{ cleared: boolean }>('/api/traces/clear', { method: 'POST' }),
  replay: (payload: Record<string, unknown>) =>
    apiJson<{ result: ReplayResult }>('/api/replay', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  compareModels: (payload: Record<string, unknown>) =>
    apiJson<{
      comparison: {
        sourceSpanId: string;
        fastestModel?: string;
        cheapestModel?: string;
        entries: Array<{ model: string; ok: boolean; error?: string; result?: ReplayResult }>;
      };
    }>('/api/replay/compare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
};

export function fmtUsd(v: number): string {
  if (v === 0) return '$0.0000';
  if (v < 0.001) return `$${v.toFixed(6)}`;
  return `$${v.toFixed(4)}`;
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}
