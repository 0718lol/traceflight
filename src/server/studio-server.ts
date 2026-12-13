import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { analyzeContextXray } from '../core/context-xray.js';
import { exportTraceToEvalSuite } from '../core/eval-runner.js';
import { exportTraceToMarkdown, exportTraceToRegressionTest } from '../core/exporter.js';
import { exportTraceToOtlpJson } from '../core/otel-exporter.js';
import {
  executeParallelModelCompare,
  executeStreamingTimeTravelReplay,
  executeTimeTravelReplay,
  type CompareModelsRequest,
} from '../core/replay.js';
import { buildDemoSpans } from '../demo/seed-traces.js';
import type { TraceStore } from '../storage/trace-store.js';
import type { ReplayRequest, Span } from '../types/trace.js';

export interface StudioServerOptions {
  host?: string;
  port?: number;
  proxyPort?: number;
  uiDir?: string;
}

const DEFAULT_MAX_API_BODY = 2 * 1024 * 1024; // 2 MiB

function resolveDefaultUiDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Works both from dist/src/server and src/server
  const candidates = [
    resolve(here, '../../../ui'),
    resolve(here, '../../ui'),
    resolve(process.cwd(), 'ui'),
  ];
  for (const dir of candidates) {
    try {
      readFileSync(join(dir, 'index.html'), 'utf8');
      return dir;
    } catch {
      // try next candidate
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
  private server?: http.Server;

  constructor(store: TraceStore, options: StudioServerOptions = {}) {
    this.store = store;
    this.options = options;
    this.uiDir = options.uiDir ?? resolveDefaultUiDir();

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

  private applySecurityHeaders(res: http.ServerResponse, cspNonce?: string): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=()');

    const scriptSrc = cspNonce
      ? `script-src 'nonce-${cspNonce}' 'strict-dynamic'`
      : `script-src 'self'`;
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        scriptSrc,
        "style-src 'self'",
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

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    // Fetch Metadata isolation for mutating local API routes
    const secFetchSite = req.headers['sec-fetch-site'];
    if (
      method === 'POST' &&
      typeof secFetchSite === 'string' &&
      !['same-origin', 'none'].includes(secFetchSite)
    ) {
      this.sendJson(res, 403, { error: 'Cross-site POST blocked by Fetch Metadata policy' });
      return;
    }

    // 1. Static Studio UI
    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const nonce = randomBytes(16).toString('base64');
      const html = readFileSync(join(this.uiDir, 'index.html'), 'utf8').replaceAll(
        '{{CSP_NONCE}}',
        nonce,
      );
      this.applySecurityHeaders(res, nonce);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (method === 'GET' && pathname === '/styles.css') {
      const css = readFileSync(join(this.uiDir, 'styles.css'), 'utf8');
      this.applySecurityHeaders(res);
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
      res.end(css);
      return;
    }

    if (method === 'GET' && (pathname === '/app.js' || pathname === '/playground-data.js')) {
      const fileName = pathname === '/app.js' ? 'app.js' : 'playground-data.js';
      const js = readFileSync(join(this.uiDir, fileName), 'utf8');
      this.applySecurityHeaders(res);
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(js);
      return;
    }

    // 2. Live SSE updates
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

    // 3. REST API
    if (method === 'GET' && pathname === '/api/health') {
      this.sendJson(res, 200, {
        status: 'ok',
        proxyPort: this.options.proxyPort ?? 4318,
        ...this.store.size(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/traces') {
      const q = parsedUrl.searchParams.get('q') ?? undefined;
      const limitParam = parsedUrl.searchParams.get('limit');
      const offsetParam = parsedUrl.searchParams.get('offset');
      const page = this.store.listTracesPaginated({
        query: q,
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

    if (method === 'POST' && pathname === '/api/demo/seed') {
      const demoSpans = buildDemoSpans();
      for (const span of demoSpans) {
        this.store.addSpan(span);
      }
      this.sendJson(res, 200, { seeded: demoSpans.length, ...this.store.size() });
      return;
    }

    if (method === 'POST' && pathname === '/api/traces/clear') {
      this.store.clear();
      this.sendJson(res, 200, { cleared: true });
      return;
    }

    this.sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
  }
}
