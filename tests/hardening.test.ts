import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { executeTimeTravelReplay } from '../src/core/replay.js';
import { StreamResponseAccumulator } from '../src/core/sse-parser.js';
import { TraceProxyServer } from '../src/proxy/proxy-server.js';
import { TraceStore } from '../src/storage/trace-store.js';
import type { Span } from '../src/types/trace.js';

test('Client mid-stream abort immediately destroys upstream request and records aborted span', async () => {
  let upstreamClosedEarly = false;
  let chunksSentByUpstream = 0;

  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      const timer = setInterval(() => {
        chunksSentByUpstream++;
        res.write(
          `data: {"model":"deepseek-chat","choices":[{"delta":{"content":"chunk_${chunksSentByUpstream} "}}]}\n\n`,
        );
        if (chunksSentByUpstream >= 50) {
          clearInterval(timer);
          res.end();
        }
      }, 15);

      res.on('close', () => {
        clearInterval(timer);
        if (chunksSentByUpstream < 50) {
          upstreamClosedEarly = true;
        }
      });
    });
  });

  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const store = new TraceStore();
  const proxy = new TraceProxyServer(store, {
    host: '127.0.0.1',
    port: 0,
    openaiUpstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const bound = await proxy.start();

  try {
    // Open a raw HTTP client request and destroy it after receiving 2 chunks
    await new Promise<void>((resolve) => {
      const clientReq = http.request(
        {
          hostname: '127.0.0.1',
          port: bound.port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-traceflight-trace-id': 'trace_abort_test',
          },
        },
        (clientRes) => {
          let receivedChunks = 0;
          clientRes.on('data', () => {
            receivedChunks++;
            if (receivedChunks >= 2) {
              clientReq.destroy();
              setTimeout(resolve, 120);
            }
          });
        },
      );
      clientReq.on('error', () => {
        // expected ECONNRESET after intentional destroy
      });
      clientReq.write(
        JSON.stringify({
          model: 'deepseek-chat',
          stream: true,
          messages: [{ role: 'user', content: 'Write a very long essay.' }],
        }),
      );
      clientReq.end();
    });

    assert.equal(upstreamClosedEarly, true, 'Upstream stream must be destroyed early on client abort');
    assert.ok(chunksSentByUpstream < 20, `Expected upstream to stop quickly, sent ${chunksSentByUpstream}`);

    const trace = store.getTrace('trace_abort_test');
    assert.ok(trace);
    assert.equal(trace.spans.length, 1);
    const span = trace.spans[0]!;
    assert.equal(span.status, 'aborted');
    assert.equal(span.statusCode, 499);
    assert.ok(span.outputText.includes('chunk_1'), 'Expected partial output captured prior to abort');
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test('Stream backpressure pauses upstream when downstream consumer is slow without dropping bytes', async () => {
  const CHUNK_COUNT = 80;
  const PAYLOAD_CHUNK = `data: {"model":"gpt-4o","choices":[{"delta":{"content":"${'A'.repeat(16_384)}"}}]}\n\n`;

  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      let i = 0;
      const writeMore = () => {
        while (i < CHUNK_COUNT) {
          i++;
          if (!res.write(PAYLOAD_CHUNK)) {
            res.once('drain', writeMore);
            return;
          }
        }
        res.end('data: [DONE]\n\n');
      };
      writeMore();
    });
  });

  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const store = new TraceStore();
  const proxy = new TraceProxyServer(store, {
    host: '127.0.0.1',
    port: 0,
    openaiUpstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const bound = await proxy.start();

  try {
    let totalReceivedBytes = 0;
    await new Promise<void>((resolve, reject) => {
      const clientReq = http.request(
        {
          hostname: '127.0.0.1',
          port: bound.port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-traceflight-trace-id': 'trace_backpressure_test',
          },
        },
        (clientRes) => {
          clientRes.on('data', (chunk: Buffer) => {
            totalReceivedBytes += chunk.length;
            // Artificially throttle downstream reading to force TCP/HTTP backpressure
            clientRes.pause();
            setTimeout(() => clientRes.resume(), 2);
          });
          clientRes.on('end', () => resolve());
          clientRes.on('error', reject);
        },
      );
      clientReq.on('error', reject);
      clientReq.write(JSON.stringify({ model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'big' }] }));
      clientReq.end();
    });

    const expectedBytes = Buffer.byteLength(PAYLOAD_CHUNK) * CHUNK_COUNT + Buffer.byteLength('data: [DONE]\n\n');
    assert.equal(totalReceivedBytes, expectedBytes, 'Every byte must arrive intact under backpressure');

    const span = store.getTrace('trace_backpressure_test')?.spans[0];
    assert.ok(span);
    assert.equal(span.status, 'ok');
    assert.equal(span.outputText.length, CHUNK_COUNT * 16_384);
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test('SSE accumulator captures DeepSeek reasoning_content, prompt_cache_hit_tokens, Anthropic thinking_delta, and OpenAI Responses API', () => {
  // 1. DeepSeek Reasoner
  const ds = new StreamResponseAccumulator('openai');
  ds.ingestChunk(
    'data: {"model":"deepseek-reasoner","choices":[{"delta":{"reasoning_content":"Step 1: check parity. "}}]}\n\n',
    100,
  );
  ds.ingestChunk(
    'data: {"model":"deepseek-reasoner","choices":[{"delta":{"content":"Answer is 42."}}],"usage":{"prompt_tokens":50,"completion_tokens":20,"total_tokens":70,"prompt_cache_hit_tokens":32}}\n\n',
    160,
  );
  const dsRes = ds.finalize(170);
  assert.equal(dsRes.reasoningText, 'Step 1: check parity. ');
  assert.equal(dsRes.outputText, 'Answer is 42.');
  assert.equal(dsRes.firstTokenAtMs, 100);
  assert.equal(dsRes.usage?.cachedTokens, 32);

  // 2. Anthropic Extended Thinking
  const cl = new StreamResponseAccumulator('anthropic');
  cl.ingestChunk(
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Analyzing lock..."}}\n\n',
    200,
  );
  cl.ingestChunk(
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Fixed."}}\n\n',
    250,
  );
  const clRes = cl.finalize(260);
  assert.equal(clRes.reasoningText, 'Analyzing lock...');
  assert.equal(clRes.outputText, 'Fixed.');

  // 3. OpenAI Responses API
  const resp = new StreamResponseAccumulator('openai');
  resp.ingestChunk('data: {"type":"response.output_text.delta","delta":"Hello "}\n\n', 300);
  resp.ingestChunk('data: {"type":"response.output_text.delta","delta":"Responses!"}\n\n', 320);
  resp.ingestChunk(
    'data: {"type":"response.completed","response":{"model":"gpt-4.1","usage":{"input_tokens":80,"output_tokens":12,"total_tokens":92}}}\n\n',
    350,
  );
  const rRes = resp.finalize(360);
  assert.equal(rRes.model, 'gpt-4.1');
  assert.equal(rRes.outputText, 'Hello Responses!');
  assert.equal(rRes.usage?.totalTokens, 92);
});

test('Multimodal base64 image is forwarded untouched upstream but SHA-256 truncated in local storage', async () => {
  const fakeImageB64 = 'A'.repeat(4000);
  const dataUri = `data:image/png;base64,${fakeImageB64}`;
  let upstreamSawFullImage = false;

  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      upstreamSawFullImage = body.includes(fakeImageB64);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'gpt-4o',
          choices: [{ message: { role: 'assistant', content: 'I see a screenshot.' } }],
          usage: { prompt_tokens: 500, completion_tokens: 6, total_tokens: 506 },
        }),
      );
    });
  });

  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const store = new TraceStore();
  const proxy = new TraceProxyServer(store, {
    host: '127.0.0.1',
    port: 0,
    openaiUpstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const bound = await proxy.start();

  try {
    const res = await fetch(`http://127.0.0.1:${bound.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-traceflight-trace-id': 'trace_multimodal' },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this screenshot' },
              { type: 'image_url', image_url: { url: dataUri } },
            ],
          },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(upstreamSawFullImage, true, 'Upstream must receive full unmodified base64 image');

    const span = store.getTrace('trace_multimodal')?.spans[0]!;
    const serialized = JSON.stringify(span);
    assert.ok(!serialized.includes(fakeImageB64), 'Raw base64 blob must NOT bloat local WAL storage');
    assert.ok(serialized.includes('[TRUNCATED_BINARY mime=image/png'), 'Expected deterministic SHA-256 truncation marker');
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test('Live Time-Travel Replay preserves original tools and tool_choice schemas', async () => {
  let capturedBody: Record<string, unknown> = {};
  const fakeFetch: typeof fetch = async (_input, init) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        model: 'deepseek-chat',
        choices: [{ message: { role: 'assistant', content: 'Tool schema preserved!' } }],
        usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const sourceSpan: Span = {
    id: 'span_src',
    traceId: 'trace_tools',
    stepIndex: 1,
    provider: 'openai',
    model: 'deepseek-flash',
    requestedModel: 'deepseek-chat',
    endpoint: '/deepseek/v1/chat/completions',
    method: 'POST',
    statusCode: 200,
    status: 'ok',
    stream: false,
    startedAt: 1000,
    endedAt: 1200,
    messages: [{ role: 'user', content: 'Check weather in Tokyo' }],
    outputText: '',
    toolCalls: [],
    metrics: {
      latencyMs: 200,
      ttftMs: null,
      tokensPerSec: null,
      costUsd: 0.0001,
      usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
    },
    requestHeaders: {},
    rawRequest: {
      model: 'deepseek-chat',
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
      tool_choice: 'auto',
    },
    rawResponse: {},
  };

  const result = await executeTimeTravelReplay(
    sourceSpan,
    { sourceSpanId: 'span_src', mode: 'live', apiKey: 'sk-test-fake' },
    { fetchImpl: fakeFetch },
  );

  assert.equal(result.replayedSpan.outputText, 'Tool schema preserved!');
  assert.equal(capturedBody.model, 'deepseek-chat', 'Live replay must use requestedModel, not internal response alias');
  assert.ok(Array.isArray(capturedBody.tools), 'Expected tools schema preserved in live replay');
  assert.equal(capturedBody.tool_choice, 'auto');
});
