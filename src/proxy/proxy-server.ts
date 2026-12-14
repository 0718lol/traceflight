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
import { DEFAULT_GUARDRAIL_POLICY, evaluateGuardrails } from '../core/circuit-breaker.js';
import { parseClaudeCodeHookEvent } from '../core/hooks.js';
import { parseOtlpTracePayload } from '../core/otel-receiver.js';
import { calculateCostUsd } from '../core/pricing.js';
import { redactHeaders, sanitizeForStorage } from '../core/redactor.js';
import { StreamResponseAccumulator } from '../core/sse-parser.js';
import type { TraceStore } from '../storage/trace-store.js';
import type { CanonicalMessage, GuardrailPolicy, ProviderKind, Span } from '../types/trace.js';

export interface ProxyServerOptions {
  host?: string;
  port?: number;
  openaiUpstream?: string;
  deepseekUpstream?: string;
  anthropicUpstream?: string;
  geminiUpstream?: string;
  mcpUpstream?: string;
  maxBodyBytes?: number;
  guardrails?: Partial<GuardrailPolicy>;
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
  const deepseekBase = (
    options.deepseekUpstream ??
    process.env.DEEPSEEK_BASE_URL ??
    'https://api.deepseek.com'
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
  } else if (pathname.startsWith('/deepseek/')) {
    resolvedProvider = 'openai';
    base = deepseekBase;
    forwardPath = pathname.slice('/deepseek'.length);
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
  private guardrails: GuardrailPolicy;
  private server?: http.Server;

  constructor(store: TraceStore, options: ProxyServerOptions = {}) {
    this.store = store;
    this.options = options;
    this.guardrails = {
      ...DEFAULT_GUARDRAIL_POLICY,
      ...(options.guardrails ?? {}),
    };
  }

  getGuardrails(): GuardrailPolicy {
    return { ...this.guardrails };
  }

  setGuardrails(patch: Partial<GuardrailPolicy>): GuardrailPolicy {
    this.guardrails = { ...this.guardrails, ...patch };
    return this.getGuardrails();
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
    const srv = this.server;
    this.server = undefined;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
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

    // Native inbound OpenTelemetry OTLP/JSON receiver (`OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`)
    const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'POST' && reqPath === '/v1/traces') {
      try {
        const otlpJson = JSON.parse(rawBodyBuf.toString('utf8')) as unknown;
        const ingested = parseOtlpTracePayload(otlpJson);
        for (const span of ingested) {
          this.store.addSpan(span);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ partialSuccess: {}, ingestedSpans: ingested.length }));
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `Invalid OTLP JSON payload: ${(err as Error).message}` }));
      }
      return;
    }

    // Native Claude Code Hook receiver on proxy port
    if (req.method === 'POST' && reqPath === '/api/hooks/claude-code') {
      try {
        const hookJson = JSON.parse(rawBodyBuf.toString('utf8')) as Record<string, unknown>;
        const sid = typeof hookJson.session_id === 'string' ? hookJson.session_id.slice(0, 20) : 'default';
        const stepIdx = this.store.nextStepIndex(`hook_${sid}`);
        const span = parseClaudeCodeHookEvent(hookJson, stepIdx);
        this.store.addSpan(span);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ recorded: true, spanId: span.id }));
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: (err as Error).message }));
      }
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

    // Active Runaway Circuit Breaker: evaluate BEFORE forwarding LLM request upstream
    if (!isMcp && this.guardrails.enabled) {
      const currentCost = this.store.getTraceCostUsd(traceId);
      const historicalTools = this.store.getTraceToolCalls(traceId);
      const decision = evaluateGuardrails(
        this.guardrails,
        currentCost,
        parsedReq.messages,
        historicalTools,
      );
      if (decision.blocked) {
        const endedAt = Date.now();
        const usage = ensureUsage(undefined, parsedReq.messages, '', []);
        this.store.addSpan({
          id: `span_${randomUUID().slice(0, 10)}`,
          traceId,
          stepIndex: this.store.nextStepIndex(traceId),
          provider: parsedReq.provider,
          model: parsedReq.model,
          requestedModel: parsedReq.model,
          endpoint: req.url ?? '/',
          method: req.method ?? 'POST',
          statusCode: 429,
          status: 'blocked',
          stream: parsedReq.stream,
          startedAt,
          endedAt,
          messages: sanitizeForStorage(parsedReq.messages),
          outputText: '',
          toolCalls: [],
          errorMessage: decision.reason,
          metrics: {
            latencyMs: Math.max(1, endedAt - startedAt),
            ttftMs: null,
            tokensPerSec: null,
            costUsd: 0,
            usage,
          },
          requestHeaders: redactHeaders(req.headers),
          rawRequest: sanitizeForStorage(parsedReqJson),
          rawResponse: { blocked: true, rule: decision.rule, reason: decision.reason },
        });

        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'x-traceflight-trace-id': traceId,
          'x-traceflight-blocked': decision.rule ?? 'guardrail',
        });
        res.end(
          JSON.stringify({
            error: {
              type: 'traceflight_circuit_breaker',
              code: decision.rule ?? 'guardrail_triggered',
              message: decision.reason,
            },
          }),
        );
        return;
      }
    }

    // Optional Deterministic Local Dev Cache (zero-cost instant replay for repeated dev runs)
    const devCacheKey =
      !isMcp &&
      this.guardrails.enableDevCache &&
      !parsedReq.stream &&
      (parsedReq.temperature === undefined || parsedReq.temperature === 0)
        ? createHash('sha256')
            .update(`${parsedReq.provider}:${parsedReq.model}:${rawBodyBuf.toString('utf8')}`)
            .digest('hex')
        : null;

    if (devCacheKey) {
      const cached = this.store.getCachedResponse(devCacheKey);
      if (cached) {
        const endedAt = Date.now();
        let parsedCached: unknown = cached.body;
        try {
          parsedCached = JSON.parse(cached.body);
        } catch {
          // keep text
        }
        const parsedResp = parseProviderResponse(parsedReq.provider, parsedCached, cached.statusCode);
        const usage = ensureUsage(parsedResp.usage, parsedReq.messages, parsedResp.outputText, parsedResp.toolCalls);
        this.store.addSpan({
          id: `span_${randomUUID().slice(0, 10)}`,
          traceId,
          stepIndex: this.store.nextStepIndex(traceId),
          provider: parsedReq.provider,
          model: cached.model,
          requestedModel: parsedReq.model,
          endpoint: `${req.url ?? '/'} [CACHE HIT]`,
          method: req.method ?? 'POST',
          statusCode: cached.statusCode,
          status: 'ok',
          stream: false,
          startedAt,
          endedAt,
          messages: parsedReq.messages,
          reasoningText: parsedResp.reasoningText,
          outputText: parsedResp.outputText,
          toolCalls: parsedResp.toolCalls,
          metrics: {
            latencyMs: Math.max(1, endedAt - startedAt),
            ttftMs: null,
            tokensPerSec: null,
            costUsd: 0,
            usage,
          },
          requestHeaders: { ...redactHeaders(req.headers), 'x-traceflight-cache': 'HIT' },
          rawRequest: sanitizeForStorage(parsedReqJson),
          rawResponse: { cacheHit: true },
        });
        res.writeHead(cached.statusCode, {
          'content-type': cached.contentType,
          'x-traceflight-trace-id': traceId,
          'x-traceflight-cache': 'HIT',
        });
        res.end(cached.body);
        return;
      }
    }

    // Strip RFC 9110/9112 hop-by-hop & internal headers before forwarding upstream
    // (prevents Transfer-Encoding + Content-Length conflicts rejected by strict HTTP parsers)
    const HOP_BY_HOP = new Set([
      'host',
      'connection',
      'keep-alive',
      'proxy-authenticate',
      'proxy-authorization',
      'proxy-connection',
      'te',
      'trailer',
      'transfer-encoding',
      'upgrade',
      'content-length',
      'accept-encoding',
    ]);
    const forwardHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (HOP_BY_HOP.has(lower) || lower.startsWith('x-traceflight-')) {
        continue;
      }
      forwardHeaders[lower] = v;
    }
    forwardHeaders['host'] = targetUrl.host;
    forwardHeaders['accept-encoding'] = 'identity';
    if (rawBodyBuf.length > 0) {
      forwardHeaders['content-length'] = String(rawBodyBuf.length);
    }

    let spanRecorded = false;
    let clientAborted = false;
    let backpressureEvents = 0;
    let onAbortActiveStream: (() => void) | null = null;

    // Single unified client-abort listener covering both pre-header and mid-stream disconnects
    res.on('close', () => {
      if (res.writableEnded || spanRecorded) return;
      clientAborted = true;
      if (onAbortActiveStream) {
        onAbortActiveStream();
        return;
      }
      upstreamReq.destroy();
      spanRecorded = true;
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
        statusCode: 499,
        status: 'aborted',
        stream: parsedReq.stream,
        startedAt,
        endedAt,
        messages: parsedReq.messages,
        outputText: '',
        toolCalls: [],
        errorMessage: 'Client closed connection before upstream headers arrived',
        metrics: {
          latencyMs: Math.max(1, endedAt - startedAt),
          ttftMs: null,
          tokensPerSec: null,
          costUsd: 0,
          usage,
        },
        requestHeaders: redactHeaders(req.headers),
        rawRequest: sanitizeForStorage(parsedReqJson),
        rawResponse: { aborted: true },
      });
    });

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

        const recordLlmOrMcpSpan = (aborted: boolean) => {
          if (spanRecorded) return;
          spanRecorded = true;
          const endedAt = Date.now();

          if (isMcp && parsedMcpReq) {
            const fullText = Buffer.concat(bufferedChunks).toString('utf8');
            const parsedMcpResp = parseMcpResponse(fullText, isEventStream);
            const mcpSpan = buildMcpSpan({
              traceId,
              stepIndex: this.store.nextStepIndex(traceId),
              transport: 'http',
              endpoint: req.url ?? '/mcp',
              statusCode: aborted ? 499 : statusCode,
              startedAt,
              endedAt,
              request: parsedMcpReq,
              response: parsedMcpResp,
              requestHeaders: redactHeaders(req.headers),
              rawRequest: sanitizeForStorage(parsedReqJson),
            });
            if (aborted) {
              mcpSpan.status = 'aborted';
              mcpSpan.errorMessage = 'Client closed connection before MCP response completed';
            }
            this.store.addSpan(mcpSpan);
            return;
          }

          const latencyMs = Math.max(1, endedAt - startedAt);
          let finalModel = parsedReq.model;
          let reasoningText: string | undefined;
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
            reasoningText = streamResult.reasoningText;
            outputText = streamResult.outputText;
            toolCalls = streamResult.toolCalls;
            usageFromProvider = streamResult.usage;
            rawResponse = {
              streamed: true,
              aborted,
              chunkSampleCount: streamResult.rawChunks.length,
            };
            if (streamResult.firstTokenAtMs !== null) {
              ttftMs = Math.max(1, streamResult.firstTokenAtMs - startedAt);
            }
            if (aborted) {
              errorMessage = 'Client aborted stream mid-flight (upstream destroyed)';
            } else if (statusCode >= 400) {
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
            if (devCacheKey && !aborted && statusCode >= 200 && statusCode < 300) {
              this.store.setCachedResponse(devCacheKey, {
                statusCode,
                contentType: contentType || 'application/json',
                body: fullText,
                model: parsedReq.model,
              });
            }
            rawResponse = sanitizeForStorage(parsedRespJson);
            const parsedResp = parseProviderResponse(parsedReq.provider, parsedRespJson, statusCode);
            if (parsedResp.model) finalModel = parsedResp.model;
            reasoningText = parsedResp.reasoningText;
            outputText = parsedResp.outputText;
            toolCalls = parsedResp.toolCalls;
            usageFromProvider = parsedResp.usage;
            errorMessage = aborted
              ? 'Client aborted request mid-flight (upstream destroyed)'
              : parsedResp.errorMessage;
          }

          const usage = ensureUsage(
            usageFromProvider,
            parsedReq.messages,
            `${reasoningText ?? ''}${outputText}`,
            toolCalls,
          );
          const costUsd = calculateCostUsd(finalModel, usage);

          const span: Span = {
            id: `span_${randomUUID().slice(0, 10)}`,
            traceId,
            stepIndex: this.store.nextStepIndex(traceId),
            provider: parsedReq.provider,
            model: finalModel,
            requestedModel: parsedReq.model,
            endpoint: req.url ?? '/',
            method: req.method ?? 'POST',
            statusCode: aborted ? 499 : statusCode,
            status: aborted
              ? 'aborted'
              : statusCode >= 400 || errorMessage
                ? 'error'
                : 'ok',
            stream: isEventStream || parsedReq.stream,
            startedAt,
            endedAt,
            temperature: parsedReq.temperature,
            maxTokens: parsedReq.maxTokens,
            messages: parsedReq.messages,
            reasoningText,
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
              ...(backpressureEvents > 0 ? { backpressureEvents } : {}),
            },
            requestHeaders: redactHeaders(req.headers),
            rawRequest: sanitizeForStorage(parsedReqJson),
            rawResponse,
          };

          this.store.addSpan(span);
        };

        // Wire unified client-disconnect handler to abort this active upstream stream immediately
        onAbortActiveStream = () => {
          upstreamRes.destroy();
          upstreamReq.destroy();
          recordLlmOrMcpSpan(true);
        };

        upstreamRes.on('data', (chunk: Buffer) => {
          if (clientAborted) return;

          // 1. Immediately forward downstream with explicit Node.js stream backpressure control
          const canContinue = res.write(chunk);
          if (!canContinue) {
            backpressureEvents++;
            upstreamRes.pause();
            res.once('drain', () => {
              if (!clientAborted) {
                upstreamRes.resume();
              }
            });
          }

          // 2. Tee chunk into incremental SSE parser or bounded response buffer
          if (accumulator) {
            accumulator.ingestChunk(utf8Decoder.write(chunk), Date.now());
          } else if (capturedBytes < maxBytes) {
            bufferedChunks.push(chunk);
            capturedBytes += chunk.length;
          }
        });

        upstreamRes.on('end', () => {
          if (!clientAborted) {
            res.end();
            recordLlmOrMcpSpan(false);
          }
        });

        upstreamRes.on('error', () => {
          if (clientAborted) {
            recordLlmOrMcpSpan(true);
          }
        });
      },
    );

    upstreamReq.on('error', (err) => {
      if (clientAborted || spanRecorded) return;
      spanRecorded = true;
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
        rawRequest: sanitizeForStorage(parsedReqJson),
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
