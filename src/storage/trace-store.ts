import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { dirname } from 'node:path';
import type { ProviderKind, Span, TraceDetail, TraceSummary } from '../types/trace.js';
import { detectTraceAnomalies } from '../core/anomaly-detector.js';

export interface TraceStoreEvents {
  span: [span: Span];
  clear: [];
}

export interface ListTracesOptions {
  query?: string;
  limit?: number;
  offset?: number;
}

export interface PaginatedTracesResult {
  traces: TraceSummary[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

/**
 * Append-only JSONL Write-Ahead Log (WAL) backed in-memory TraceStore.
 *
 * Systems features (v0.4):
 * - Cross-process byte-offset WAL tailing (`startWatching()`): allows external
 *   `traceflight mcp -- <cmd>` processes to append spans that stream live into
 *   an already-running Studio UI without sockets or external brokers.
 * - Crash-safe POSIX atomic compaction (`compact()`): writes retained spans to
 *   a `.tmp` file and atomically replaces the WAL via `renameSync`.
 * - Paginated query interface (`listTracesPaginated`) + O(1) span/trace indexing.
 */
export class TraceStore extends EventEmitter<TraceStoreEvents> {
  private readonly filePath?: string;
  private readonly spansById = new Map<string, Span>();
  private readonly spansByTraceId = new Map<string, Span[]>();
  private fileByteOffset = 0;
  private partialTailLine = '';
  private watcher?: FSWatcher;
  private pollTimer?: ReturnType<typeof setInterval>;

  constructor(filePath?: string) {
    super();
    this.filePath = filePath;
    if (this.filePath) {
      this.tailNewWalBytes(false);
    }
  }

  /**
   * Starts cross-process WAL tailing using fs.watch + low-frequency fallback check
   * (macOS/Linux fs.watch can coalesce rapid writes across processes).
   */
  startWatching(pollIntervalMs = 750): void {
    if (!this.filePath || this.watcher) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    if (!existsSync(this.filePath)) {
      writeFileSync(this.filePath, '', 'utf8');
    }

    try {
      this.watcher = watch(this.filePath, () => {
        this.tailNewWalBytes(true);
      });
      this.watcher.on('error', () => {
        // Ignore transient watch errors during atomic rename/compaction
      });
    } catch {
      // Fallback to timer tailing if fs.watch is unavailable
    }

    this.pollTimer = setInterval(() => {
      this.tailNewWalBytes(true);
    }, pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stopWatching(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  /**
   * Reads only newly appended bytes since `fileByteOffset` (incremental O(delta) IO).
   * Handles file truncation/compaction cleanly by resetting offset to 0 when size shrinks.
   */
  tailNewWalBytes(emitEvents = true): number {
    if (!this.filePath || !existsSync(this.filePath)) return 0;

    let size: number;
    try {
      size = statSync(this.filePath).size;
    } catch {
      return 0;
    }

    if (size < this.fileByteOffset) {
      // File was truncated or atomically compacted by another process
      this.fileByteOffset = 0;
      this.partialTailLine = '';
    }

    const bytesToRead = size - this.fileByteOffset;
    if (bytesToRead <= 0) return 0;

    const fd = openSync(this.filePath, 'r');
    const buf = Buffer.allocUnsafe(bytesToRead);
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, buf, 0, bytesToRead, this.fileByteOffset);
    } finally {
      closeSync(fd);
    }

    if (bytesRead <= 0) return 0;
    this.fileByteOffset += bytesRead;

    const text = this.partialTailLine + buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.split('\n');
    this.partialTailLine = lines.pop() ?? '';

    let ingested = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const span = JSON.parse(trimmed) as Span;
        if (span && typeof span.id === 'string' && typeof span.traceId === 'string') {
          if (this.indexSpan(span)) {
            ingested++;
            if (emitEvents) {
              this.emit('span', span);
            }
          }
        }
      } catch {
        // Ignore malformed/partial WAL line safely
      }
    }

    return ingested;
  }

  /**
   * Atomically compacts the WAL file to retain only the most recent `maxSpans` spans.
   * Uses write-to-temp + POSIX `renameSync` so crashes mid-compaction never corrupt data.
   */
  compact(maxSpans: number): { before: number; after: number } {
    const allSpans = Array.from(this.spansById.values()).sort((a, b) => a.startedAt - b.startedAt);
    const before = allSpans.length;
    if (before <= maxSpans) {
      return { before, after: before };
    }

    const retained = allSpans.slice(before - maxSpans);
    this.spansById.clear();
    this.spansByTraceId.clear();
    for (const span of retained) {
      this.indexSpan(span);
    }

    if (this.filePath) {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      const content = retained.map((s) => JSON.stringify(s)).join('\n') + (retained.length ? '\n' : '');
      writeFileSync(tmpPath, content, 'utf8');
      renameSync(tmpPath, this.filePath);
      this.fileByteOffset = Buffer.byteLength(content, 'utf8');
      this.partialTailLine = '';
    }

    return { before, after: retained.length };
  }

  private indexSpan(span: Span): boolean {
    if (this.spansById.has(span.id)) return false;
    this.spansById.set(span.id, span);
    const list = this.spansByTraceId.get(span.traceId) ?? [];
    list.push(span);
    list.sort((a, b) => a.startedAt - b.startedAt);
    this.spansByTraceId.set(span.traceId, list);
    return true;
  }

  addSpan(span: Span): Span {
    const inserted = this.indexSpan(span);
    if (inserted && this.filePath) {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const serialized = `${JSON.stringify(span)}\n`;
      appendFileSync(this.filePath, serialized, 'utf8');
      this.fileByteOffset += Buffer.byteLength(serialized, 'utf8');
    }
    if (inserted) {
      this.emit('span', span);
    }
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
    return this.listTracesPaginated({ query, limit: 1000, offset: 0 }).traces;
  }

  listTracesPaginated(options: ListTracesOptions = {}): PaginatedTracesResult {
    const summaries: TraceSummary[] = [];
    const q = options.query?.trim().toLowerCase();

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

    summaries.sort((a, b) => b.startedAt - a.startedAt);
    const total = summaries.length;
    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const page = summaries.slice(offset, offset + limit);

    return {
      traces: page,
      total,
      limit,
      offset,
      hasMore: offset + page.length < total,
    };
  }

  clear(): void {
    this.spansById.clear();
    this.spansByTraceId.clear();
    this.fileByteOffset = 0;
    this.partialTailLine = '';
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
