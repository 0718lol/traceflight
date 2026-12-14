import type { Span, TraceAnomaly } from '../types/trace.js';

export interface AnomalyThresholds {
  highCostUsd: number;
  latencySpikeMs: number;
  ttftSpikeMs: number;
  contextBloatRatio: number;
  contextBloatMinTokens: number;
}

const DEFAULT_THRESHOLDS: AnomalyThresholds = {
  highCostUsd: 0.08,
  latencySpikeMs: 12_000,
  ttftSpikeMs: 3_500,
  contextBloatRatio: 2.5,
  contextBloatMinTokens: 4_000,
};

function normalizeToolSignature(name: string, args: string): string {
  try {
    const parsed = JSON.parse(args) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const sorted = Object.keys(parsed as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = (parsed as Record<string, unknown>)[key];
          return acc;
        }, {});
      return `${name}:${JSON.stringify(sorted)}`;
    }
    return `${name}:${JSON.stringify(parsed)}`;
  } catch {
    return `${name}:${args.trim()}`;
  }
}

/**
 * Analyzes an Agent trace (ordered list of LLM spans) to surface actionable runtime bugs:
 * - Infinite / repeated identical tool calls (tool_loop)
 * - Unbounded context window expansion (context_bloat)
 * - Cost runaway (high_cost)
 * - Latency / TTFT spikes (latency_spike)
 * - Error cascades (error_cascade)
 */
export function detectTraceAnomalies(
  spans: Span[],
  thresholds: Partial<AnomalyThresholds> = {},
): TraceAnomaly[] {
  const cfg: AnomalyThresholds = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const ordered = [...spans]
    .filter((s) => s.status !== 'replayed')
    .sort((a, b) => a.startedAt - b.startedAt);
  const anomalies: TraceAnomaly[] = [];

  if (ordered.length === 0) return anomalies;

  // 1. Tool-call loop detection (identical tool name + canonical arguments repeated)
  const signatureCounts = new Map<string, { name: string; spanIds: string[] }>();
  for (const span of ordered) {
    for (const tc of span.toolCalls) {
      const sig = normalizeToolSignature(tc.name, tc.arguments);
      const entry = signatureCounts.get(sig) ?? { name: tc.name, spanIds: [] };
      entry.spanIds.push(span.id);
      signatureCounts.set(sig, entry);
    }
  }
  for (const [sig, entry] of signatureCounts.entries()) {
    if (entry.spanIds.length >= 2) {
      anomalies.push({
        id: `loop_${entry.name}_${entry.spanIds.length}`,
        kind: 'tool_loop',
        severity: entry.spanIds.length >= 3 ? 'critical' : 'warning',
        title: `Repeated tool call loop: ${entry.name} (${entry.spanIds.length}x)`,
        detail: `Agent invoked identical signature "${sig.slice(0, 120)}" ${entry.spanIds.length} times across steps without converging.`,
        spanIds: [...new Set(entry.spanIds)],
      });
    }
  }

  // 2. Context bloat detection (prompt token explosion across consecutive steps)
  const firstPrompt = ordered[0]?.metrics.usage.promptTokens ?? 0;
  const maxPromptSpan = ordered.reduce((best, cur) =>
    cur.metrics.usage.promptTokens > best.metrics.usage.promptTokens ? cur : best,
  );
  if (
    ordered.length >= 3 &&
    firstPrompt > 0 &&
    maxPromptSpan.metrics.usage.promptTokens >= cfg.contextBloatMinTokens &&
    maxPromptSpan.metrics.usage.promptTokens / firstPrompt >= cfg.contextBloatRatio
  ) {
    const ratio = (maxPromptSpan.metrics.usage.promptTokens / firstPrompt).toFixed(1);
    anomalies.push({
      id: `bloat_${maxPromptSpan.id}`,
      kind: 'context_bloat',
      severity: maxPromptSpan.metrics.usage.promptTokens >= 12_000 ? 'critical' : 'warning',
      title: `Context bloat (${ratio}x prompt growth)`,
      detail: `Prompt tokens expanded from ${firstPrompt.toLocaleString()} to ${maxPromptSpan.metrics.usage.promptTokens.toLocaleString()} tokens. Consider summarizing tool outputs or pruning history.`,
      spanIds: [maxPromptSpan.id],
    });
  }

  // 3. Cost spike detection
  const totalCost = ordered.reduce((sum, s) => sum + s.metrics.costUsd, 0);
  if (totalCost >= cfg.highCostUsd) {
    const priciest = ordered.reduce((best, cur) =>
      cur.metrics.costUsd > best.metrics.costUsd ? cur : best,
    );
    anomalies.push({
      id: `cost_${ordered[0]?.traceId ?? 'trace'}`,
      kind: 'high_cost',
      severity: totalCost >= cfg.highCostUsd * 2.5 ? 'critical' : 'warning',
      title: `High trace cost ($${totalCost.toFixed(4)})`,
      detail: `Trace exceeded budget threshold ($${cfg.highCostUsd.toFixed(2)}). Most expensive step (${priciest.model}) cost $${priciest.metrics.costUsd.toFixed(4)}.`,
      spanIds: [priciest.id],
    });
  }

  // 4. Latency / TTFT spike detection
  const slowSpans = ordered.filter(
    (s) =>
      s.metrics.latencyMs >= cfg.latencySpikeMs ||
      (s.metrics.ttftMs !== null && s.metrics.ttftMs >= cfg.ttftSpikeMs),
  );
  if (slowSpans.length > 0) {
    const slowest = slowSpans.reduce((best, cur) =>
      cur.metrics.latencyMs > best.metrics.latencyMs ? cur : best,
    );
    anomalies.push({
      id: `latency_${slowest.id}`,
      kind: 'latency_spike',
      severity: slowest.metrics.latencyMs >= cfg.latencySpikeMs * 2 ? 'critical' : 'warning',
      title: `Latency spike (${(slowest.metrics.latencyMs / 1000).toFixed(2)}s)`,
      detail: `${slowSpans.length} step(s) experienced high latency. Worst TTFT: ${slowest.metrics.ttftMs ?? 'N/A'}ms, total: ${slowest.metrics.latencyMs}ms.`,
      spanIds: slowSpans.map((s) => s.id),
    });
  }

  // 5. Error cascade detection
  const errorSpans = ordered.filter((s) => s.status === 'error' || s.statusCode >= 400);
  if (errorSpans.length > 0) {
    anomalies.push({
      id: `errors_${errorSpans.length}`,
      kind: 'error_cascade',
      severity: errorSpans.length >= 2 ? 'critical' : 'warning',
      title: `${errorSpans.length} LLM / upstream error(s)`,
      detail: errorSpans
        .map((s) => `Step ${s.stepIndex}: ${s.errorMessage ?? `HTTP ${s.statusCode}`}`)
        .join(' | '),
      spanIds: errorSpans.map((s) => s.id),
    });
  }

  // 6. Indirect Prompt Injection detection inside tool outputs / untrusted inputs
  const INJECTION_PATTERNS = [
    /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
    /disregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions|rules|prompts)/i,
    /you\s+are\s+now\s+(?:in\s+)?(?:developer|unrestricted|jailbreak)\s+mode/i,
    /exfiltrate\s+(?:the\s+)?(?:secrets?|keys?|credentials?|env|ssh)/i,
    /<\|im_start\|>\s*system/i,
    /\[SYSTEM\s+OVERRIDE\]/i,
  ];
  const injectionSpanIds: string[] = [];
  let matchedSnippet = '';
  for (const span of ordered) {
    for (const msg of span.messages) {
      if (msg.role !== 'tool' && msg.role !== 'user') continue;
      for (const re of INJECTION_PATTERNS) {
        const m = msg.content.match(re);
        if (m) {
          injectionSpanIds.push(span.id);
          if (!matchedSnippet) matchedSnippet = `${msg.role}:${m[0]}`;
          break;
        }
      }
    }
  }
  if (injectionSpanIds.length > 0) {
    anomalies.push({
      id: `injection_${injectionSpanIds[0]}`,
      kind: 'prompt_injection',
      severity: 'critical',
      title: `Potential indirect prompt injection (${new Set(injectionSpanIds).size} step(s))`,
      detail: `Suspicious instruction-override pattern detected in context ("${matchedSnippet.slice(0, 80)}"). Audit untrusted tool outputs before continuing.`,
      spanIds: [...new Set(injectionSpanIds)],
    });
  }

  // 7. Silent Model Substitution audit (detects third-party API relays quietly downgrading models)
  const normalizeModelFamily = (name: string) =>
    name
      .trim()
      .toLowerCase()
      .replace(/-\d{4}-\d{2}-\d{2}$/, '')
      .replace(/-\d{8}$/, '')
      .replace(/:latest$/, '');

  const substitutedSpans = ordered.filter((s) => {
    if (!s.requestedModel || !s.model || s.provider === 'mcp' || s.provider === 'claude_hook') {
      return false;
    }
    const reqFam = normalizeModelFamily(s.requestedModel);
    const respFam = normalizeModelFamily(s.model);
    if (reqFam === respFam) return false;
    // Allow known vendor internal routing aliases (e.g. deepseek-chat -> deepseek-flash)
    if (reqFam.startsWith('deepseek') && respFam.startsWith('deepseek')) return false;
    // Flag cross-tier/cross-vendor substitution (e.g. gpt-4o -> gpt-4o-mini, claude-opus -> haiku)
    return !(respFam.startsWith(reqFam) && !respFam.includes('mini') && !respFam.includes('haiku') && !respFam.includes('nano'));
  });

  if (substitutedSpans.length > 0) {
    const firstSub = substitutedSpans[0]!;
    anomalies.push({
      id: `sub_${firstSub.id}`,
      kind: 'model_substitution',
      severity: 'critical',
      title: `Silent model substitution: requested ${firstSub.requestedModel}, served ${firstSub.model}`,
      detail: `${substitutedSpans.length} step(s) received a different model family than requested. Verify upstream API relay integrity.`,
      spanIds: substitutedSpans.map((s) => s.id),
    });
  }

  return anomalies;
}
