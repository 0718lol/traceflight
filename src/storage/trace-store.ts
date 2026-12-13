import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ProviderKind, Span, TraceDetail, TraceSummary } from '../types/trace.js';
import { detectTraceAnomalies } from '../core/anomaly-detector.js';

export interface TraceStoreEvents {
  span: [span: Span];
  clear: [];
}

/**
 * Append-only JSONL Write-Ahead Log (WAL) backed in-memory TraceStore.
 * - Zero external database dependencies or native C++ build failures
 * - Crash-safe incremental appends to `.traceflight/traces.jsonl`
 * - O(1) lookup by spanId and traceId
 * - EventEmitter integration for real-time Studio UI SSE updates
 */
export class TraceStore extends EventEmitter<TraceStoreEvents> {
  private readonly filePath?: string;
  private readonly spansById = new Map<string, Span>();
  private readonly spansByTraceId = new Map<string, Span[]>();

  constructor(filePath?: string) {
    super();
    this.filePath = filePath;
    if (this.filePath) {
      this.loadFromDisk(this.filePath);
    }
  }

  private loadFromDisk(filePath: string): void {
    if (!existsSync(filePath)) return;
    const raw = readFileSync(filePath, 'utf8');
    const lines = raw.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const span = JSON.parse(trimmed) as Span;
        if (span && typeof span.id === 'string' && typeof span.traceId === 'string') {
          this.indexSpan(span);
        }
      } catch {
        // Ignore truncated trailing WAL line after an unclean shutdown
      }
    }
  }

  private indexSpan(span: Span): void {
    if (this.spansById.has(span.id)) return;
    this.spansById.set(span.id, span);
    const list = this.spansByTraceId.get(span.traceId) ?? [];
    list.push(span);
    list.sort((a, b) => a.startedAt - b.startedAt);
    this.spansByTraceId.set(span.traceId, list);
  }

  addSpan(span: Span): Span {
    this.indexSpan(span);
    if (this.filePath) {
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify(span)}\n`, 'utf8');
    }
    this.emit('span', span);
    return span;
  }

  nextStepIndex(traceId: string): number {
    const existing = this.spansByTraceId.get(traceId) ?? [];
    const primarySpans = existing.filter((s) => s.status !== 'replayed');
    return primarySpans.length + 1;
  }

  getSpan(spanId: string): Span | undefined {
    return this.spansById.get(spanId);
  }

  getTrace(traceId: string): TraceDetail | undefined {
    const spans = this.spansByTraceId.get(traceId);
    if (!spans || spans.length === 0) return undefined;
    return {
      ...this.buildSummary(traceId, spans),
      spans: [...spans],
    };
  }

  listTraces(query?: string): TraceSummary[] {
    const summaries: TraceSummary[] = [];
    const q = query?.trim().toLowerCase();

    for (const [traceId, spans] of this.spansByTraceId.entries()) {
      if (spans.length === 0) continue;
      const summary = this.buildSummary(traceId, spans);
      if (q) {
        const haystack = [
          summary.traceId,
          summary.title,
          ...summary.models,
          ...summary.providers,
          ...summary.anomalies.map((a) => `${a.kind} ${a.title}`),
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) continue;
      }
      summaries.push(summary);
    }

    return summaries.sort((a, b) => b.startedAt - a.startedAt);
  }

  clear(): void {
    this.spansById.clear();
    this.spansByTraceId.clear();
    if (this.filePath && existsSync(this.filePath)) {
      writeFileSync(this.filePath, '', 'utf8');
    }
    this.emit('clear');
  }

  size(): { traces: number; spans: number } {
    return {
      traces: this.spansByTraceId.size,
      spans: this.spansById.size,
    };
  }

  private buildSummary(traceId: string, spans: Span[]): TraceSummary {
    const primary = spans.filter((s) => s.status !== 'replayed');
    const source = primary.length > 0 ? primary : spans;
    const first = source[0]!;
    const last = source[source.length - 1]!;

    const firstUserMsg =
      first.messages.find((m) => m.role === 'user')?.content.trim() ||
      first.messages[0]?.content.trim() ||
      `${first.provider} ${first.model}`;
    const title = firstUserMsg.split('\n')[0]!.slice(0, 72);

    const models = [...new Set(source.map((s) => s.model))];
    const providers = [...new Set(source.map((s) => s.provider))] as ProviderKind[];
    const totalPromptTokens = source.reduce((acc, s) => acc + s.metrics.usage.promptTokens, 0);
    const totalCompletionTokens = source.reduce(
      (acc, s) => acc + s.metrics.usage.completionTokens,
      0,
    );
    const totalTokens = source.reduce((acc, s) => acc + s.metrics.usage.totalTokens, 0);
    const totalCostUsd = Number(
      source.reduce((acc, s) => acc + s.metrics.costUsd, 0).toFixed(6),
    );
    const totalLatencyMs = source.reduce((acc, s) => acc + s.metrics.latencyMs, 0);
    const errorCount = source.filter((s) => s.status === 'error' || s.statusCode >= 400).length;
    const anomalies = detectTraceAnomalies(source);

    return {
      traceId,
      title,
      startedAt: first.startedAt,
      endedAt: last.endedAt,
      spanCount: spans.length,
      errorCount,
      models,
      providers,
      totalPromptTokens,
      totalCompletionTokens,
      totalTokens,
      totalCostUsd,
      totalLatencyMs,
      anomalies,
    };
  }
}
