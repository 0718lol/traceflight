import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import { URL } from 'node:url';
import {
  detectProvider,
  ensureUsage,
  parseProviderRequest,
  parseProviderResponse,
} from '../core/adapters.js';
import {
  buildMcpSpan,
  isJsonRpcRequest,
  parseMcpRequest,
  parseMcpResponse,
} from '../core/mcp-parser.js';
import { calculateCostUsd } from '../core/pricing.js';
import { redactHeaders } from '../core/redactor.js';
import { StreamResponseAccumulator } from '../core/sse-parser.js';
import type { TraceStore } from '../storage/trace-store.js';
import type { CanonicalMessage, ProviderKind, Span } from '../types/trace.js';

export interface ProxyServerOptions {
  host?: string;
  port?: number;
  openaiUpstream?: string;
  anthropicUpstream?: string;
  geminiUpstream?: string;
  mcpUpstream?: string;
  maxBodyBytes?: number;
}

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap

function deriveAutoTraceId(provider: ProviderKind, messages: CanonicalMessage[]): string {
  const firstSys = messages.find((m) => m.role === 'system')?.content.slice(0, 160) ?? '';
  const firstUser = messages.find((m) => m.role === 'user')?.content.slice(0, 240) ?? '';
  if (!firstSys && !firstUser) {
    return `trace_${randomUUID().slice(0, 10)}`;
  }
  const digest = createHash('sha256')
    .update(`${provider}::${firstSys}::${firstUser}`)
    .digest('hex')
    .slice(0, 12);
  return `trace_${digest}`;
}

function resolveUpstream(
  reqUrl: string,
  headers: http.IncomingHttpHeaders,
  options: ProxyServerOptions,
): { provider: ProviderKind; targetUrl: URL } {
  const parsedIncoming = new URL(reqUrl, 'http://127.0.0.1');
  const pathname = parsedIncoming.pathname;

  const flatHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === 'string') flatHeaders[k.toLowerCase()] = v;
    else if (Array.isArray(v)) flatHeaders[k.toLowerCase()] = v.join(', ');
  }

  const provider = detectProvider(pathname, flatHeaders);

  const openaiBase = (
    options.openaiUpstream ??
    process.env.OPENAI_BASE_URL ??
    'https://api.openai.com'
  ).replace(/\/$/, '');
  const anthropicBase = (
    options.anthropicUpstream ??
    process.env.ANTHROPIC_BASE_URL ??
    'https://api.anthropic.com'
  ).replace(/\/$/, '');
  const geminiBase = (
    options.geminiUpstream ??
    process.env.GEMINI_BASE_URL ??
    'https://generativelanguage.googleapis.com'
  ).replace(/\/$/, '');
  const mcpBase = (
    options.mcpUpstream ??
    process.env.MCP_UPSTREAM_URL ??
    'http://127.0.0.1:3000'
  ).replace(/\/$/, '');

  let base = openaiBase;
  let forwardPath = pathname;
  let resolvedProvider: ProviderKind = provider;

  if (pathname === '/mcp' || pathname.startsWith('/mcp/')) {
    resolvedProvider = 'mcp';
    base = mcpBase;
    forwardPath = pathname === '/mcp' ? '/mcp' : pathname.slice('/mcp'.length) || '/';
  } else if (pathname.startsWith('/anthropic/')) {
    base = anthropicBase;
    forwardPath = pathname.slice('/anthropic'.length);
  } else if (provider === 'anthropic') {
    base = anthropicBase;
  } else if (pathname.startsWith('/gemini/')) {
    base = geminiBase;
    forwardPath = pathname.slice('/gemini'.length);
  } else if (provider === 'gemini') {
    base = geminiBase;
  } else if (pathname.startsWith('/openai/')) {
    base = openaiBase;
    forwardPath = pathname.slice('/openai'.length);
  }

  const targetUrl = new URL(`${forwardPath}${parsedIncoming.search}`, `${base}/`);
  return { provider: resolvedProvider, targetUrl };
}

function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Request payload exceeded limit of ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export class TraceProxyServer {
  private readonly store: TraceStore;
  private readonly options: ProxyServerOptions;
  private server?: http.Server;

  constructor(store: TraceStore, options: ProxyServerOptions = {}) {
    this.store = store;
    this.options = options;
  }

  async start(): Promise<{ host: string; port: number }> {
    const host = this.options.host ?? '127.0.0.1';
    const port = this.options.port ?? 4318;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, host, () => resolve());
    });

    const address = this.server.address();
    const boundPort = typeof address === 'object' && address ? address.port : port;
    return { host, port: boundPort };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = undefined;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', component: 'traceflight-proxy' }));
      return;
    }

    const startedAt = Date.now();
    const maxBytes = this.options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

    let rawBodyBuf: Buffer;
    try {
      rawBodyBuf = await readRequestBody(req, maxBytes);
    } catch (err) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: (err as Error).message }));
      return;
    }

    const { provider, targetUrl } = resolveUpstream(req.url ?? '/', req.headers, this.options);

    let parsedReqJson: unknown = undefined;
    if (rawBodyBuf.length > 0) {
      try {
        parsedReqJson = JSON.parse(rawBodyBuf.toString('utf8'));
      } catch {
        parsedReqJson = rawBodyBuf.toString('utf8');
      }
    }

    const isMcp = provider === 'mcp' || isJsonRpcRequest(parsedReqJson);
    const parsedMcpReq = isMcp ? parseMcpRequest(parsedReqJson) : null;
    const parsedReq = parseProviderRequest(provider, req.url ?? '/', parsedReqJson);
    const explicitTraceId = req.headers['x-traceflight-trace-id'];
    const mcpSessionId = req.headers['mcp-session-id'];
    const traceId =
      typeof explicitTraceId === 'string' && explicitTraceId.trim()
        ? explicitTraceId.trim()
        : isMcp && typeof mcpSessionId === 'string' && mcpSessionId.trim()
          ? `trace_mcp_${mcpSessionId.trim().slice(0, 16)}`
          : isMcp
            ? 'trace_mcp_http_default'
            : deriveAutoTraceId(parsedReq.provider, parsedReq.messages);

    // Strip hop-by-hop & internal headers before forwarding upstream
    const forwardHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'connection' ||
        lower === 'content-length' ||
        lower === 'accept-encoding' ||
        lower.startsWith('x-traceflight-')
      ) {
        continue;
      }
      forwardHeaders[lower] = v;
    }
    forwardHeaders['host'] = targetUrl.host;
    forwardHeaders['accept-encoding'] = 'identity';
    if (rawBodyBuf.length > 0) {
      forwardHeaders['content-length'] = String(rawBodyBuf.length);
    }

    const transport = targetUrl.protocol === 'https:' ? https : http;
    const upstreamReq = transport.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: req.method ?? 'POST',
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode ?? 502;
        const contentType = String(upstreamRes.headers['content-type'] ?? '');
        const isEventStream = contentType.toLowerCase().includes('text/event-stream');

        // Pass through upstream response headers immediately (zero buffering!)
        const responseHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
        delete responseHeaders['transfer-encoding'];
        responseHeaders['x-traceflight-trace-id'] = traceId;
        res.writeHead(statusCode, responseHeaders);

        const accumulator =
          !isMcp && isEventStream ? new StreamResponseAccumulator(parsedReq.provider) : null;
        const utf8Decoder = new StringDecoder('utf8');
        const bufferedChunks: Buffer[] = [];
        let capturedBytes = 0;

        upstreamRes.on('data', (chunk: Buffer) => {
          // 1. Immediately forward downstream with zero blocking
          res.write(chunk);

          // 2. Tee chunk into incremental SSE parser or bounded response buffer
          if (accumulator) {
            accumulator.ingestChunk(utf8Decoder.write(chunk), Date.now());
          } else if (capturedBytes < maxBytes) {
            bufferedChunks.push(chunk);
            capturedBytes += chunk.length;
          }
        });

        upstreamRes.on('end', () => {
          res.end();
          const endedAt = Date.now();

          if (isMcp && parsedMcpReq) {
            const fullText = Buffer.concat(bufferedChunks).toString('utf8');
            const parsedMcpResp = parseMcpResponse(fullText, isEventStream);
            const mcpSpan = buildMcpSpan({
              traceId,
              stepIndex: this.store.nextStepIndex(traceId),
              transport: 'http',
              endpoint: req.url ?? '/mcp',
              statusCode,
              startedAt,
              endedAt,
              request: parsedMcpReq,
              response: parsedMcpResp,
              requestHeaders: redactHeaders(req.headers),
              rawRequest: parsedReqJson,
            });
            this.store.addSpan(mcpSpan);
            return;
          }

          const latencyMs = Math.max(1, endedAt - startedAt);

          let finalModel = parsedReq.model;
          let outputText = '';
          let toolCalls: Span['toolCalls'] = [];
          let errorMessage: string | undefined;
          let rawResponse: unknown;
          let ttftMs: number | null = null;
          let usageFromProvider: Span['metrics']['usage'] | undefined;

          if (accumulator) {
            const tail = utf8Decoder.end();
            if (tail) accumulator.ingestChunk(tail, endedAt);
            const streamResult = accumulator.finalize(endedAt);
            if (streamResult.model) finalModel = streamResult.model;
            outputText = streamResult.outputText;
            toolCalls = streamResult.toolCalls;
            usageFromProvider = streamResult.usage;
            rawResponse = { streamed: true, chunkSampleCount: streamResult.rawChunks.length };
            if (streamResult.firstTokenAtMs !== null) {
              ttftMs = Math.max(1, streamResult.firstTokenAtMs - startedAt);
            }
            if (statusCode >= 400) {
              errorMessage = `HTTP ${statusCode} (stream)`;
            }
          } else {
            const fullText = Buffer.concat(bufferedChunks).toString('utf8');
            let parsedRespJson: unknown = fullText;
            try {
              parsedRespJson = JSON.parse(fullText);
            } catch {
              // keep raw text
            }
            rawResponse = parsedRespJson;
            const parsedResp = parseProviderResponse(parsedReq.provider, parsedRespJson, statusCode);
            if (parsedResp.model) finalModel = parsedResp.model;
            outputText = parsedResp.outputText;
            toolCalls = parsedResp.toolCalls;
            usageFromProvider = parsedResp.usage;
            errorMessage = parsedResp.errorMessage;
          }

          const usage = ensureUsage(usageFromProvider, parsedReq.messages, outputText, toolCalls);
          const costUsd = calculateCostUsd(finalModel, usage);

          const span: Span = {
            id: `span_${randomUUID().slice(0, 10)}`,
            traceId,
            stepIndex: this.store.nextStepIndex(traceId),
            provider: parsedReq.provider,
            model: finalModel,
            endpoint: req.url ?? '/',
            method: req.method ?? 'POST',
            statusCode,
            status: statusCode >= 400 || errorMessage ? 'error' : 'ok',
            stream: isEventStream || parsedReq.stream,
            startedAt,
            endedAt,
            temperature: parsedReq.temperature,
            maxTokens: parsedReq.maxTokens,
            messages: parsedReq.messages,
            outputText,
            toolCalls,
            errorMessage,
            metrics: {
              latencyMs,
              ttftMs,
              tokensPerSec:
                usage.completionTokens > 0
                  ? Number((usage.completionTokens / (latencyMs / 1000)).toFixed(1))
                  : null,
              costUsd,
              usage,
            },
            requestHeaders: redactHeaders(req.headers),
            rawRequest: parsedReqJson,
            rawResponse,
          };

          this.store.addSpan(span);
        });
      },
    );

    upstreamReq.on('error', (err) => {
      const endedAt = Date.now();
      const usage = ensureUsage(undefined, parsedReq.messages, '', []);
      this.store.addSpan({
        id: `span_${randomUUID().slice(0, 10)}`,
        traceId,
        stepIndex: this.store.nextStepIndex(traceId),
        provider: parsedReq.provider,
        model: parsedReq.model,
        endpoint: req.url ?? '/',
        method: req.method ?? 'POST',
        statusCode: 502,
        status: 'error',
        stream: parsedReq.stream,
        startedAt,
        endedAt,
        messages: parsedReq.messages,
        outputText: '',
        toolCalls: [],
        errorMessage: `Upstream connection failed: ${err.message}`,
        metrics: {
          latencyMs: Math.max(1, endedAt - startedAt),
          ttftMs: null,
          tokensPerSec: null,
          costUsd: 0,
          usage,
        },
        requestHeaders: redactHeaders(req.headers),
        rawRequest: parsedReqJson,
        rawResponse: { error: err.message },
      });

      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
      }
      res.end(JSON.stringify({ error: `TraceFlight proxy upstream error: ${err.message}` }));
    });

    if (rawBodyBuf.length > 0) {
      upstreamReq.write(rawBodyBuf);
    }
    upstreamReq.end();
  }
}
