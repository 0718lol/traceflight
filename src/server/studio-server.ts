import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { DEFAULT_GUARDRAIL_POLICY } from '../core/circuit-breaker.js';
import { analyzeContextXray } from '../core/context-xray.js';
import { exportTraceToEvalSuite } from '../core/eval-runner.js';
import { exportTraceToMarkdown, exportTraceToRegressionTest } from '../core/exporter.js';
import { parseClaudeCodeHookEvent } from '../core/hooks.js';
import { exportTraceToOtlpJson } from '../core/otel-exporter.js';
import { parseOtlpTracePayload } from '../core/otel-receiver.js';
import {
  executeParallelModelCompare,
  executeStreamingTimeTravelReplay,
  executeTimeTravelReplay,
  type CompareModelsRequest,
} from '../core/replay.js';
import { scanLocalCodingAgentSessions } from '../core/session-importer.js';
import type { TraceProxyServer } from '../proxy/proxy-server.js';
import type { TraceStore } from '../storage/trace-store.js';
import type { GuardrailPolicy, ReplayRequest, Span } from '../types/trace.js';

export interface StudioServerOptions {
  host?: string;
  port?: number;
  proxyPort?: number;
  proxy?: TraceProxyServer;
  uiDir?: string;
}

const DEFAULT_MAX_API_BODY = 2 * 1024 * 1024; // 2 MiB

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function resolveDefaultWebDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../web'), // dist/src/server -> dist/web
    resolve(here, '../../../dist/web'),
    resolve(process.cwd(), 'dist/web'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) {
      return dir;
    }
  }
  return candidates[0]!;
}

function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > DEFAULT_MAX_API_BODY) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolvePromise((text ? JSON.parse(text) : {}) as T);
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

export class StudioServer {
  private readonly store: TraceStore;
  private readonly options: StudioServerOptions;
  private readonly uiDir: string;
  private readonly sseClients = new Set<http.ServerResponse>();
  private fallbackGuardrails: GuardrailPolicy = { ...DEFAULT_GUARDRAIL_POLICY };
  private server?: http.Server;

  constructor(store: TraceStore, options: StudioServerOptions = {}) {
    this.store = store;
    this.options = options;
    this.uiDir = options.uiDir ?? resolveDefaultWebDir();

    this.store.on('span', (span: Span) => {
      this.broadcastEvent('span', { traceId: span.traceId, spanId: span.id });
    });
    this.store.on('clear', () => {
      this.broadcastEvent('clear', {});
    });
  }

  async start(): Promise<{ host: string; port: number }> {
    const host = this.options.host ?? '127.0.0.1';
    const port = this.options.port ?? 4319;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolvePromise, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, host, () => resolvePromise());
    });

    const address = this.server.address();
    const boundPort = typeof address === 'object' && address ? address.port : port;
    return { host, port: boundPort };
  }

  async stop(): Promise<void> {
    for (const client of this.sseClients) {
      client.end();
    }
    this.sseClients.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    srv.closeAllConnections?.();
    await new Promise<void>((resolvePromise, reject) => {
      srv.close((err) => (err ? reject(err) : resolvePromise()));
    });
  }

  private applySecurityHeaders(res: http.ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=()');
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
    );
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    this.applySecurityHeaders(res);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  }

  private broadcastEvent(event: string, data: unknown): void {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private serveStaticFile(res: http.ServerResponse, relPath: string): boolean {
    const safeRel = relPath.replace(/^\/+/, '');
    const fullPath = resolve(this.uiDir, safeRel);
    // Strict path traversal guard
    if (!fullPath.startsWith(resolve(this.uiDir))) {
      return false;
    }
    if (!existsSync(fullPath)) return false;
    const ext = extname(fullPath).toLowerCase();
    const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
    const content = readFileSync(fullPath);
    this.applySecurityHeaders(res);
    res.writeHead(200, { 'content-type': mime });
    res.end(content);
    return true;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    // Fetch Metadata CSRF isolation on mutating local API calls
    const secFetchSite = req.headers['sec-fetch-site'];
    if (
      method === 'POST' &&
      typeof secFetchSite === 'string' &&
      !['same-origin', 'none'].includes(secFetchSite)
    ) {
      this.sendJson(res, 403, { error: 'Cross-site POST blocked by Fetch Metadata policy' });
      return;
    }

    // 1. Live SSE push
    if (method === 'GET' && pathname === '/api/events') {
      this.applySecurityHeaders(res);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      this.sseClients.add(res);
      req.on('close', () => {
        this.sseClients.delete(res);
      });
      return;
    }

    // 2. REST API
    if (method === 'GET' && pathname === '/api/health') {
      this.sendJson(res, 200, {
        status: 'ok',
        version: '2.0.0',
        engine: 'sqlite-wal-fts5',
        proxyPort: this.options.proxyPort ?? 4318,
        ...this.store.size(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/analytics') {
      this.sendJson(res, 200, { analytics: this.store.getAnalytics() });
      return;
    }

    if (method === 'GET' && pathname === '/api/search') {
      const q = parsedUrl.searchParams.get('q') ?? '';
      const limit = Number(parsedUrl.searchParams.get('limit') ?? 30);
      this.sendJson(res, 200, { hits: this.store.searchFts(q, limit) });
      return;
    }

    if (method === 'GET' && pathname === '/api/guardrails') {
      const policy = this.options.proxy
        ? this.options.proxy.getGuardrails()
        : this.fallbackGuardrails;
      this.sendJson(res, 200, { policy });
      return;
    }

    if (method === 'POST' && pathname === '/api/guardrails') {
      try {
        const patch = await readJsonBody<Partial<GuardrailPolicy>>(req);
        const policy = this.options.proxy
          ? this.options.proxy.setGuardrails(patch)
          : (this.fallbackGuardrails = { ...this.fallbackGuardrails, ...patch });
        this.sendJson(res, 200, { policy });
      } catch (err) {
        this.sendJson(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/hooks/claude-code') {
      try {
        const hookJson = await readJsonBody<Record<string, unknown>>(req);
        const sid =
          typeof hookJson.session_id === 'string' ? hookJson.session_id.slice(0, 20) : 'default';
        const stepIdx = this.store.nextStepIndex(`hook_${sid}`);
        const span = parseClaudeCodeHookEvent(hookJson, stepIdx);
        this.store.addSpan(span);
        this.sendJson(res, 200, { recorded: true, spanId: span.id, traceId: span.traceId });
      } catch (err) {
        this.sendJson(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/v1/traces') {
      try {
        const otlpJson = await readJsonBody<unknown>(req);
        const ingested = parseOtlpTracePayload(otlpJson);
        for (const span of ingested) {
          this.store.addSpan(span);
        }
        this.sendJson(res, 200, { partialSuccess: {}, ingestedSpans: ingested.length });
      } catch (err) {
        this.sendJson(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/import-sessions') {
      const scan = scanLocalCodingAgentSessions();
      let imported = 0;
      for (const span of scan.spans) {
        if (!this.store.getSpan(span.id)) {
          this.store.addSpan(span);
          imported++;
        }
      }
      this.sendJson(res, 200, {
        scannedFiles: scan.scannedFiles,
        importedSpans: imported,
        sources: scan.sources,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/traces') {
      const q = parsedUrl.searchParams.get('q') ?? undefined;
      const provider = parsedUrl.searchParams.get('provider') ?? undefined;
      const status = parsedUrl.searchParams.get('status') ?? undefined;
      const limitParam = parsedUrl.searchParams.get('limit');
      const offsetParam = parsedUrl.searchParams.get('offset');
      const page = this.store.listTracesPaginated({
        query: q,
        provider,
        status,
        limit: limitParam ? Number(limitParam) : 50,
        offset: offsetParam ? Number(offsetParam) : 0,
      });
      this.sendJson(res, 200, page);
      return;
    }

    const xrayMatch = pathname.match(/^\/api\/spans\/([^/]+)\/xray$/);
    if (method === 'GET' && xrayMatch) {
      const spanId = decodeURIComponent(xrayMatch[1]!);
      const span = this.store.getSpan(spanId);
      if (!span) {
        this.sendJson(res, 404, { error: `Span not found: ${spanId}` });
        return;
      }
      this.sendJson(res, 200, { xray: analyzeContextXray(span) });
      return;
    }

    const exportMatch = pathname.match(/^\/api\/traces\/([^/]+)\/export$/);
    if (method === 'GET' && exportMatch) {
      const traceId = decodeURIComponent(exportMatch[1]!);
      const trace = this.store.getTrace(traceId);
      if (!trace) {
        this.sendJson(res, 404, { error: `Trace not found: ${traceId}` });
        return;
      }
      const format = parsedUrl.searchParams.get('format') ?? 'markdown';
      let content: string;
      if (format === 'test') {
        content = exportTraceToRegressionTest(trace);
      } else if (format === 'otlp') {
        content = JSON.stringify(exportTraceToOtlpJson(trace), null, 2);
      } else if (format === 'eval') {
        content = JSON.stringify(exportTraceToEvalSuite(trace), null, 2);
      } else {
        content = exportTraceToMarkdown(trace);
      }
      this.sendJson(res, 200, { format, traceId, content });
      return;
    }

    const traceMatch = pathname.match(/^\/api\/traces\/([^/]+)$/);
    if (method === 'GET' && traceMatch) {
      const traceId = decodeURIComponent(traceMatch[1]!);
      const trace = this.store.getTrace(traceId);
      if (!trace) {
        this.sendJson(res, 404, { error: `Trace not found: ${traceId}` });
        return;
      }
      this.sendJson(res, 200, { trace });
      return;
    }

    if (method === 'POST' && pathname === '/api/replay') {
      try {
        const body = await readJsonBody<ReplayRequest>(req);
        if (!body.sourceSpanId) {
          this.sendJson(res, 400, { error: 'sourceSpanId is required' });
          return;
        }
        const source = this.store.getSpan(body.sourceSpanId);
        if (!source) {
          this.sendJson(res, 404, { error: `Span not found: ${body.sourceSpanId}` });
          return;
        }
        const result = await executeTimeTravelReplay(source, body);
        this.store.addSpan(result.replayedSpan);
        this.sendJson(res, 200, { result });
      } catch (err) {
        this.sendJson(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/replay/stream') {
      try {
        const body = await readJsonBody<ReplayRequest>(req);
        if (!body.sourceSpanId) {
          this.sendJson(res, 400, { error: 'sourceSpanId is required' });
          return;
        }
        const source = this.store.getSpan(body.sourceSpanId);
        if (!source) {
          this.sendJson(res, 404, { error: `Span not found: ${body.sourceSpanId}` });
          return;
        }
        this.applySecurityHeaders(res);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const result = await executeStreamingTimeTravelReplay(source, body, {
          onReasoning: (delta) => {
            res.write(`event: reasoning\ndata: ${JSON.stringify({ delta })}\n\n`);
          },
          onText: (delta) => {
            res.write(`event: delta\ndata: ${JSON.stringify({ delta })}\n\n`);
          },
        });
        this.store.addSpan(result.replayedSpan);
        res.write(`event: complete\ndata: ${JSON.stringify({ result })}\n\n`);
        res.end();
      } catch (err) {
        if (!res.headersSent) {
          this.sendJson(res, 400, { error: (err as Error).message });
        } else {
          res.write(`event: error\ndata: ${JSON.stringify({ error: (err as Error).message })}\n\n`);
          res.end();
        }
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/replay/compare') {
      try {
        const body = await readJsonBody<CompareModelsRequest>(req);
        if (!body.sourceSpanId || !Array.isArray(body.models)) {
          this.sendJson(res, 400, { error: 'sourceSpanId and models[] are required' });
          return;
        }
        const source = this.store.getSpan(body.sourceSpanId);
        if (!source) {
          this.sendJson(res, 404, { error: `Span not found: ${body.sourceSpanId}` });
          return;
        }
        const comparison = await executeParallelModelCompare(source, body);
        for (const entry of comparison.entries) {
          if (entry.ok && entry.result) {
            this.store.addSpan(entry.result.replayedSpan);
          }
        }
        this.sendJson(res, 200, { comparison });
      } catch (err) {
        this.sendJson(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/traces/compact') {
      try {
        const body = await readJsonBody<{ maxSpans?: number }>(req);
        const keep = Math.max(10, Math.min(100_000, Number(body.maxSpans ?? 1000)));
        const stats = this.store.compact(keep);
        this.sendJson(res, 200, stats);
      } catch (err) {
        this.sendJson(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/traces/clear') {
      this.store.clear();
      this.sendJson(res, 200, { cleared: true });
      return;
    }

    // 3. Static React + Tailwind Studio UI bundle (`dist/web`)
    if (method === 'GET' && !pathname.startsWith('/api/')) {
      if (pathname !== '/' && this.serveStaticFile(res, pathname)) {
        return;
      }
      if (this.serveStaticFile(res, 'index.html')) {
        return;
      }
    }

    this.sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
  }
}
