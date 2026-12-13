import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { TraceProxyServer } from '../src/proxy/proxy-server.js';
import { StudioServer } from '../src/server/studio-server.js';
import { TraceStore } from '../src/storage/trace-store.js';

function startMockUpstreamSseServer(): Promise<{ server: http.Server; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });

        const chunks = [
          'data: {"id":"cmpl_e2e","model":"gpt-4o-mini","choices":[{"delta":{"role":"assistant","content":"Hello "}}]}\n\n',
          'data: {"id":"cmpl_e2e","model":"gpt-4o-mini","choices":[{"delta":{"content":"from TraceFlight!"}}]}\n\n',
          'data: {"id":"cmpl_e2e","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":18,"total_tokens":138}}\n\n',
          'data: [DONE]\n\n',
        ];

        let i = 0;
        const timer = setInterval(() => {
          if (i < chunks.length) {
            res.write(chunks[i++]!);
          } else {
            clearInterval(timer);
            res.end();
          }
        }, 15);
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

test('E2E: Streaming SSE proxy forwards chunks live, captures TTFT/usage, and serves Studio API with security headers', async () => {
  const upstream = await startMockUpstreamSseServer();
  const store = new TraceStore();
  const proxy = new TraceProxyServer(store, {
    host: '127.0.0.1',
    port: 0,
    openaiUpstream: upstream.url,
  });
  const boundProxy = await proxy.start();

  const studio = new StudioServer(store, {
    host: '127.0.0.1',
    port: 0,
    proxyPort: boundProxy.port,
  });
  const boundStudio = await studio.start();

  try {
    // 1. Send a streaming OpenAI request through the TraceFlight proxy
    const proxyRes = await fetch(`http://127.0.0.1:${boundProxy.port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-proj-testsecret1234567890',
        'x-traceflight-trace-id': 'trace_e2e_stream',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        stream: true,
        messages: [
          { role: 'system', content: 'Be concise.' },
          { role: 'user', content: 'Say hello.' },
        ],
      }),
    });

    assert.equal(proxyRes.status, 200);
    assert.equal(proxyRes.headers.get('x-traceflight-trace-id'), 'trace_e2e_stream');
    const streamBody = await proxyRes.text();
    assert.ok(streamBody.includes('from TraceFlight!'));
    assert.ok(streamBody.includes('[DONE]'));

    // 2. Verify Studio API returns the captured span with redacted auth header & exact metrics
    const traceRes = await fetch(
      `http://127.0.0.1:${boundStudio.port}/api/traces/trace_e2e_stream`,
    );
    assert.equal(traceRes.status, 200);
    assert.equal(traceRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(traceRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(traceRes.headers.get('content-security-policy')?.includes("object-src 'none'"));

    const { trace } = (await traceRes.json()) as {
      trace: {
        traceId: string;
        spans: Array<{
          id: string;
          outputText: string;
          requestHeaders: Record<string, string>;
          metrics: { ttftMs: number | null; usage: { totalTokens: number } };
        }>;
      };
    };

    assert.equal(trace.traceId, 'trace_e2e_stream');
    assert.equal(trace.spans.length, 1);
    const span = trace.spans[0]!;
    assert.equal(span.outputText, 'Hello from TraceFlight!');
    assert.equal(span.metrics.usage.totalTokens, 138);
    assert.ok(span.metrics.ttftMs !== null && span.metrics.ttftMs > 0);
    assert.equal(span.requestHeaders['authorization'], '[REDACTED_HEADER]');

    // 3. Verify Studio Time-Travel Replay API works on captured span
    const replayRes = await fetch(`http://127.0.0.1:${boundStudio.port}/api/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourceSpanId: span.id,
        mode: 'mock',
        model: 'gemini-2.5-flash',
      }),
    });
    assert.equal(replayRes.status, 200);
    const { result } = (await replayRes.json()) as {
      result: { replayedSpan: { status: string; model: string } };
    };
    assert.equal(result.replayedSpan.status, 'replayed');
    assert.equal(result.replayedSpan.model, 'gemini-2.5-flash');

    // 4. Verify Studio HTML injects a cryptographic CSP nonce
    const htmlRes = await fetch(`http://127.0.0.1:${boundStudio.port}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get('content-security-policy') ?? '';
    const html = await htmlRes.text();
    assert.ok(csp.includes("'nonce-"), 'Expected per-request CSP nonce');
    assert.ok(!html.includes('{{CSP_NONCE}}'), 'Expected nonce placeholder to be replaced');
  } finally {
    await proxy.stop();
    await studio.stop();
    await new Promise<void>((r) => upstream.server.close(() => r()));
  }
});
