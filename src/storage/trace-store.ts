import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AnalyticsSummary,
  FtsSearchHit,
  ModelAnalyticsRow,
  ProviderKind,
  Span,
  SpanStatus,
  TraceDetail,
  TraceSummary,
} from '../types/trace.js';
import { detectTraceAnomalies } from '../core/anomaly-detector.js';

export interface TraceStoreEvents {
  span: [span: Span];
  clear: [];
}

export interface ListTracesOptions {
  query?: string;
  provider?: string;
  status?: string;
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
 * Production SQLite (WAL mode) + FTS5 Full-Text Search + SQL Analytics TraceStore.
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) for:
 * - Zero native C++ compilation failures (`node-gyp` free)
 * - ACID durability & native cross-process concurrent reads/writes via WAL mode
 * - Sub-millisecond FTS5 full-text search with highlighted snippets across prompts,
 *   tool arguments, assistant outputs, and errors
 * - Real SQL `GROUP BY` analytics (model spend, cached token savings, TTFT averages)
 */
export class TraceStore extends EventEmitter<TraceStoreEvents> {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;
  private pollTimer?: ReturnType<typeof setInterval>;
  private lastKnownRowid = 0;

  constructor(filePath?: string) {
    super();
    this.dbPath = filePath ?? ':memory:';
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
    this.syncLastRowid();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS spans (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        step_index INTEGER NOT NULL,
        span_kind TEXT NOT NULL DEFAULT 'llm',
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        requested_model TEXT,
        status_code INTEGER NOT NULL,
        status TEXT NOT NULL,
        stream INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        latency_ms INTEGER NOT NULL,
        ttft_ms INTEGER,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        error_message TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_spans_trace_started ON spans(trace_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_spans_started ON spans(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_spans_model ON spans(model);
      CREATE INDEX IF NOT EXISTS idx_spans_status ON spans(status);

      CREATE VIRTUAL TABLE IF NOT EXISTS spans_fts USING fts5(
        span_id UNINDEXED,
        trace_id UNINDEXED,
        model,
        body,
        tool_names,
        tokenize = 'unicode61'
      );

      CREATE TABLE IF NOT EXISTS dev_cache (
        cache_key TEXT PRIMARY KEY,
        status_code INTEGER NOT NULL,
        content_type TEXT NOT NULL,
        body TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  getCachedResponse(
    cacheKey: string,
  ): { statusCode: number; contentType: string; body: string; model: string } | undefined {
    const row = this.db
      .prepare('SELECT status_code, content_type, body, model FROM dev_cache WHERE cache_key = ?')
      .get(cacheKey) as
      | { status_code: number; content_type: string; body: string; model: string }
      | undefined;
    if (!row) return undefined;
    return {
      statusCode: Number(row.status_code),
      contentType: row.content_type,
      body: row.body,
      model: row.model,
    };
  }

  setCachedResponse(
    cacheKey: string,
    entry: { statusCode: number; contentType: string; body: string; model: string },
  ): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO dev_cache (cache_key, status_code, content_type, body, model, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(cacheKey, entry.statusCode, entry.contentType, entry.body, entry.model, Date.now());
  }

  private syncLastRowid(): void {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM spans').get() as
      | { max_seq: number }
      | undefined;
    this.lastKnownRowid = Number(row?.max_seq ?? 0);
  }

  /**
   * Watches for new spans inserted by sibling OS processes (e.g., `traceflight run -- claude`,
   * `traceflight mcp -- <cmd>`, or `traceflight import-sessions`) sharing the same SQLite WAL DB.
   */
  startWatching(pollIntervalMs = 500): void {
    if (this.dbPath === ':memory:' || this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      this.pollExternalInserts();
    }, pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stopWatching(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  close(): void {
    this.stopWatching();
    this.db.close();
  }

  pollExternalInserts(): number {
    const rows = this.db
      .prepare('SELECT seq, payload_json FROM spans WHERE seq > ? ORDER BY seq ASC LIMIT 200')
      .all(this.lastKnownRowid) as Array<{ seq: number; payload_json: string }>;

    let emitted = 0;
    for (const row of rows) {
      this.lastKnownRowid = Number(row.seq);
      try {
        const span = JSON.parse(row.payload_json) as Span;
        this.emit('span', span);
        emitted++;
      } catch {
        // skip corrupted row
      }
    }
    return emitted;
  }

  addSpan(span: Span): Span {
    const insertSpan = this.db.prepare(`
      INSERT OR IGNORE INTO spans (
        id, trace_id, parent_span_id, step_index, span_kind, provider, model, requested_model,
        status_code, status, stream, started_at, ended_at, latency_ms, ttft_ms,
        prompt_tokens, completion_tokens, total_tokens, cached_tokens, cost_usd,
        error_message, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const info = insertSpan.run(
      span.id,
      span.traceId,
      span.parentSpanId ?? null,
      span.stepIndex,
      span.spanKind ?? 'llm',
      span.provider,
      span.model,
      span.requestedModel ?? null,
      span.statusCode,
      span.status,
      span.stream ? 1 : 0,
      span.startedAt,
      span.endedAt,
      span.metrics.latencyMs,
      span.metrics.ttftMs,
      span.metrics.usage.promptTokens,
      span.metrics.usage.completionTokens,
      span.metrics.usage.totalTokens,
      span.metrics.usage.cachedTokens ?? 0,
      span.metrics.costUsd,
      span.errorMessage ?? null,
      JSON.stringify(span),
    );

    if (Number(info.changes) > 0) {
      this.lastKnownRowid = Math.max(this.lastKnownRowid, Number(info.lastInsertRowid ?? 0));
      const ftsBody = [
        ...span.messages.map((m) => m.content),
        span.reasoningText ?? '',
        span.outputText,
        span.errorMessage ?? '',
        ...span.toolCalls.map((tc) => `${tc.name} ${tc.arguments}`),
      ]
        .join('\n')
        .slice(0, 60_000);
      const toolNames = span.toolCalls.map((tc) => tc.name).join(' ');

      this.db
        .prepare('INSERT INTO spans_fts (span_id, trace_id, model, body, tool_names) VALUES (?, ?, ?, ?, ?)')
        .run(span.id, span.traceId, span.model, ftsBody, toolNames);

      this.emit('span', span);
    }

    return span;
  }

  nextStepIndex(traceId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM spans WHERE trace_id = ? AND status != 'replayed'")
      .get(traceId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0) + 1;
  }

  getTraceCostUsd(traceId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM spans WHERE trace_id = ? AND status != 'replayed'")
      .get(traceId) as { total: number } | undefined;
    return Number(row?.total ?? 0);
  }

  getTraceToolCalls(traceId: string): Array<{ name: string; arguments: string }> {
    const rows = this.db
      .prepare("SELECT payload_json FROM spans WHERE trace_id = ? AND status != 'replayed' ORDER BY started_at ASC")
      .all(traceId) as Array<{ payload_json: string }>;
    const calls: Array<{ name: string; arguments: string }> = [];
    for (const r of rows) {
      const span = JSON.parse(r.payload_json) as Span;
      for (const tc of span.toolCalls) {
        calls.push({ name: tc.name, arguments: tc.arguments });
      }
    }
    return calls;
  }

  getSpan(spanId: string): Span | undefined {
    const row = this.db.prepare('SELECT payload_json FROM spans WHERE id = ?').get(spanId) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as Span) : undefined;
  }

  getTrace(traceId: string): TraceDetail | undefined {
    const rows = this.db
      .prepare('SELECT payload_json FROM spans WHERE trace_id = ? ORDER BY started_at ASC, seq ASC')
      .all(traceId) as Array<{ payload_json: string }>;
    if (rows.length === 0) return undefined;
    const spans = rows.map((r) => JSON.parse(r.payload_json) as Span);
    return {
      ...this.buildSummary(traceId, spans),
      spans,
    };
  }

  /**
   * Real SQLite FTS5 full-text search across prompts, outputs, tool calls, and errors.
   */
  searchFts(rawQuery: string, limit = 30): FtsSearchHit[] {
    const sanitized = rawQuery
      .replace(/["'*:()]/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((term) => `"${term}"*`)
      .join(' ');
    if (!sanitized) return [];

    try {
      const rows = this.db
        .prepare(`
          SELECT
            f.span_id,
            f.trace_id,
            s.model,
            s.status,
            s.started_at,
            snippet(spans_fts, 3, '<<', '>>', '...', 18) AS snip
          FROM spans_fts f
          JOIN spans s ON s.id = f.span_id
          WHERE spans_fts MATCH ?
          ORDER BY bm25(spans_fts) ASC
          LIMIT ?
        `)
        .all(sanitized, Math.max(1, Math.min(100, limit))) as Array<{
        span_id: string;
        trace_id: string;
        model: string;
        status: SpanStatus;
        started_at: number;
        snip: string;
      }>;

      return rows.map((r) => ({
        spanId: r.span_id,
        traceId: r.trace_id,
        model: r.model,
        status: r.status,
        startedAt: Number(r.started_at),
        snippet: r.snip,
      }));
    } catch {
      return [];
    }
  }

  listTraces(query?: string): TraceSummary[] {
    return this.listTracesPaginated({ query, limit: 200, offset: 0 }).traces;
  }

  listTracesPaginated(options: ListTracesOptions = {}): PaginatedTracesResult {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    const q = options.query?.trim();

    let matchingTraceIds: Set<string> | null = null;
    if (q) {
      const hits = this.searchFts(q, 200);
      matchingTraceIds = new Set(hits.map((h) => h.traceId));
      // Also allow exact trace_id / model substring match
      const likeRows = this.db
        .prepare('SELECT DISTINCT trace_id FROM spans WHERE trace_id LIKE ? OR model LIKE ? OR provider LIKE ?')
        .all(`%${q}%`, `%${q}%`, `%${q}%`) as Array<{ trace_id: string }>;
      for (const r of likeRows) matchingTraceIds.add(r.trace_id);
    }

    const traceRows = this.db
      .prepare('SELECT trace_id, MAX(started_at) AS latest FROM spans GROUP BY trace_id ORDER BY latest DESC')
      .all() as Array<{ trace_id: string; latest: number }>;

    const summaries: TraceSummary[] = [];
    for (const tr of traceRows) {
      if (matchingTraceIds && !matchingTraceIds.has(tr.trace_id)) continue;
      const detail = this.getTrace(tr.trace_id);
      if (!detail) continue;

      if (options.provider && options.provider !== 'all') {
        if (!detail.providers.includes(options.provider as ProviderKind)) continue;
      }
      if (options.status && options.status !== 'all') {
        if (options.status === 'anomalies' && detail.anomalies.length === 0) continue;
        if (options.status === 'blocked' && !detail.spans.some((s) => s.status === 'blocked')) continue;
        if (options.status === 'error' && detail.errorCount === 0) continue;
      }

      const { spans: _omit, ...summary } = detail;
      summaries.push(summary);
    }

    const total = summaries.length;
    const page = summaries.slice(offset, offset + limit);
    return {
      traces: page,
      total,
      limit,
      offset,
      hasMore: offset + page.length < total,
    };
  }

  /**
   * Native SQLite SQL aggregation analytics across all recorded spans.
   */
  getAnalytics(): AnalyticsSummary {
    const totals = this.db
      .prepare(`
        SELECT
          COUNT(DISTINCT trace_id) AS total_traces,
          COUNT(*) AS total_spans,
          COALESCE(SUM(cost_usd), 0) AS total_cost,
          COALESCE(SUM(total_tokens), 0) AS total_tokens,
          COALESCE(SUM(cached_tokens), 0) AS total_cached,
          SUM(CASE WHEN status = 'error' OR status_code >= 400 AND status != 'blocked' AND status != 'aborted' THEN 1 ELSE 0 END) AS error_count,
          SUM(CASE WHEN status = 'aborted' THEN 1 ELSE 0 END) AS aborted_count,
          SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked_count,
          AVG(ttft_ms) AS avg_ttft,
          COALESCE(AVG(latency_ms), 0) AS avg_latency
        FROM spans
        WHERE status != 'replayed'
      `)
      .get() as Record<string, number | null>;

    const modelRows = this.db
      .prepare(`
        SELECT
          model,
          provider,
          COUNT(*) AS requests,
          COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
          COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
          COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
          COALESCE(SUM(cost_usd), 0) AS total_cost,
          COALESCE(AVG(latency_ms), 0) AS avg_latency,
          AVG(ttft_ms) AS avg_ttft
        FROM spans
        WHERE status != 'replayed'
        GROUP BY model, provider
        ORDER BY total_cost DESC, requests DESC
        LIMIT 20
      `)
      .all() as Array<Record<string, unknown>>;

    const providerRows = this.db
      .prepare(`
        SELECT
          provider,
          COUNT(*) AS requests,
          COALESCE(SUM(cost_usd), 0) AS total_cost,
          COALESCE(SUM(total_tokens), 0) AS total_tokens
        FROM spans
        WHERE status != 'replayed'
        GROUP BY provider
        ORDER BY total_cost DESC, requests DESC
      `)
      .all() as Array<Record<string, unknown>>;

    const byModel: ModelAnalyticsRow[] = modelRows.map((r) => ({
      model: String(r.model),
      provider: String(r.provider) as ProviderKind,
      requests: Number(r.requests ?? 0),
      promptTokens: Number(r.prompt_tokens ?? 0),
      completionTokens: Number(r.completion_tokens ?? 0),
      cachedTokens: Number(r.cached_tokens ?? 0),
      totalCostUsd: Number(Number(r.total_cost ?? 0).toFixed(6)),
      avgLatencyMs: Math.round(Number(r.avg_latency ?? 0)),
      avgTtftMs: r.avg_ttft !== null && r.avg_ttft !== undefined ? Math.round(Number(r.avg_ttft)) : null,
    }));

    return {
      totalTraces: Number(totals?.total_traces ?? 0),
      totalSpans: Number(totals?.total_spans ?? 0),
      totalCostUsd: Number(Number(totals?.total_cost ?? 0).toFixed(6)),
      totalTokens: Number(totals?.total_tokens ?? 0),
      totalCachedTokens: Number(totals?.total_cached ?? 0),
      errorCount: Number(totals?.error_count ?? 0),
      abortedCount: Number(totals?.aborted_count ?? 0),
      blockedCount: Number(totals?.blocked_count ?? 0),
      avgTtftMs: totals?.avg_ttft !== null && totals?.avg_ttft !== undefined ? Math.round(Number(totals.avg_ttft)) : null,
      avgLatencyMs: Math.round(Number(totals?.avg_latency ?? 0)),
      byModel,
      byProvider: providerRows.map((r) => ({
        provider: String(r.provider) as ProviderKind,
        requests: Number(r.requests ?? 0),
        totalCostUsd: Number(Number(r.total_cost ?? 0).toFixed(6)),
        totalTokens: Number(r.total_tokens ?? 0),
      })),
    };
  }

  compact(maxSpans: number): { before: number; after: number } {
    const beforeRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM spans').get() as { cnt: number };
    const before = Number(beforeRow?.cnt ?? 0);
    if (before <= maxSpans) return { before, after: before };

    const deleteCount = before - maxSpans;
    const victimIds = this.db
      .prepare('SELECT id FROM spans ORDER BY started_at ASC, seq ASC LIMIT ?')
      .all(deleteCount) as Array<{ id: string }>;

    this.db.exec('BEGIN');
    try {
      const delSpan = this.db.prepare('DELETE FROM spans WHERE id = ?');
      const delFts = this.db.prepare('DELETE FROM spans_fts WHERE span_id = ?');
      for (const v of victimIds) {
        delSpan.run(v.id);
        delFts.run(v.id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    const afterRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM spans').get() as { cnt: number };
    return { before, after: Number(afterRow?.cnt ?? 0) };
  }

  clear(): void {
    this.db.exec('DELETE FROM spans; DELETE FROM spans_fts;');
    this.lastKnownRowid = 0;
    this.emit('clear');
  }

  size(): { traces: number; spans: number } {
    const row = this.db
      .prepare('SELECT COUNT(DISTINCT trace_id) AS traces, COUNT(*) AS spans FROM spans')
      .get() as { traces: number; spans: number };
    return {
      traces: Number(row?.traces ?? 0),
      spans: Number(row?.spans ?? 0),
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
    const title = firstUserMsg.split('\n')[0]!.slice(0, 80);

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
    const errorCount = source.filter(
      (s) => s.status === 'error' || s.status === 'blocked' || s.statusCode >= 400,
    ).length;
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
