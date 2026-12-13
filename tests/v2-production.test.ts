import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executeTimeTravelReplay } from '../src/core/replay.js';
import { scanLocalCodingAgentSessions } from '../src/core/session-importer.js';
import { TraceProxyServer } from '../src/proxy/proxy-server.js';
import { TraceStore } from '../src/storage/trace-store.js';
import { makeTestSpan } from './fixtures.js';

test('SQLite FTS5 full-text search finds prompt/tool/error keywords with highlighted snippets & SQL analytics', () => {
  const store = new TraceStore();
  store.addSpan(
    makeTestSpan({
      id: 'fts_1',
      traceId: 'trace_fts_1',
      model: 'gpt-4o',
      outputText: 'Database connection reset by PostgreSQL shard_9 timeout',
      metrics: {
        latencyMs: 900,
        ttftMs: 210,
        tokensPerSec: 40,
        costUsd: 0.012,
        usage: { promptTokens: 800, completionTokens: 100, totalTokens: 900, cachedTokens: 300 },
      },
    }),
  );
  store.addSpan(
    makeTestSpan({
      id: 'fts_2',
      traceId: 'trace_fts_2',
      model: 'deepseek-chat',
      outputText: 'Rendered React Tailwind dashboard cleanly',
      metrics: {
        latencyMs: 420,
        ttftMs: 110,
        tokensPerSec: 80,
        costUsd: 0.0005,
        usage: { promptTokens: 400, completionTokens: 80, totalTokens: 480, cachedTokens: 120 },
      },
    }),
  );

  const hits = store.searchFts('PostgreSQL timeout');
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.spanId, 'fts_1');
  assert.ok(hits[0]!.snippet.includes('<<PostgreSQL>>') || hits[0]!.snippet.includes('<<timeout>>'));

  const analytics = store.getAnalytics();
  assert.equal(analytics.totalTraces, 2);
  assert.equal(analytics.totalSpans, 2);
  assert.equal(analytics.totalCachedTokens, 420);
  assert.equal(analytics.byModel.length, 2);
  assert.equal(analytics.byModel[0]!.model, 'gpt-4o'); // sorted by highest spend
  store.close();
});

test('Active Circuit Breaker short-circuits over-budget and looping Agent requests with HTTP 429 BEFORE upstream', async () => {
  let upstreamHits = 0;
  const upstream = http.createServer((req, res) => {
    upstreamHits++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'gpt-4o',
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Calling tool',
                tool_calls: [
                  {
                    id: `call_${upstreamHits}`,
                    type: 'function',
                    function: { name: 'search_orders', arguments: '{"order_id":"ORD-1"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 },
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
    guardrails: {
      enabled: true,
      maxTraceCostUsd: 5.0,
      maxIdenticalToolLoops: 2,
    },
  });
  const bound = await proxy.start();

  try {
    const send = (traceId: string) =>
      fetch(`http://127.0.0.1:${bound.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-traceflight-trace-id': traceId },
        body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'Loop test' }] }),
      });

    // Calls 1 & 2 succeed (agent repeats identical search_orders twice)
    assert.equal((await send('trace_cb_loop')).status, 200);
    assert.equal((await send('trace_cb_loop')).status, 200);
    assert.equal(upstreamHits, 2);

    // Call 3 is KILLED by Circuit Breaker BEFORE hitting upstream!
    const blockedRes = await send('trace_cb_loop');
    assert.equal(blockedRes.status, 429);
    assert.equal(blockedRes.headers.get('x-traceflight-blocked'), 'max_tool_loops');
    assert.equal(upstreamHits, 2, 'Blocked request must NEVER reach upstream API');

    const trace = store.getTrace('trace_cb_loop')!;
    assert.equal(trace.spans[2]!.status, 'blocked');

    // Now test budget cap circuit breaker
    proxy.setGuardrails({ maxTraceCostUsd: 0.001, maxIdenticalToolLoops: 10 });
    assert.equal((await send('trace_cb_budget')).status, 200);
    const budgetBlocked = await send('trace_cb_budget');
    assert.equal(budgetBlocked.status, 429);
    assert.equal(budgetBlocked.headers.get('x-traceflight-blocked'), 'max_trace_cost');
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
    store.close();
  }
});

test('Real Local Claude Code JSONL Session Importer parses thinking, tool_use, and cached usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'traceflight-cc-'));
  const projDir = join(dir, 'my-project');
  mkdirSync(projDir, { recursive: true });

  const jsonl = [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-13T10:00:00.000Z',
      message: { role: 'user', content: 'Refactor the SQLite FTS5 query' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'msg-1',
      timestamp: '2026-12-13T10:00:02.000Z',
      message: {
        model: 'claude-sonnet-4-20250514',
        content: [
          { type: 'thinking', thinking: 'Checking FTS5 bm25 ranking...' },
          { type: 'text', text: 'Updating trace-store.ts now.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Edit', input: { file: 'trace-store.ts' } },
        ],
        usage: { input_tokens: 1200, cache_read_input_tokens: 4500, output_tokens: 320 },
      },
    }),
  ].join('\n');

  writeFileSync(join(projDir, 'session-abc123.jsonl'), jsonl, 'utf8');

  try {
    const scan = scanLocalCodingAgentSessions({ claudeDir: dir, codexDir: join(dir, 'none') });
    assert.equal(scan.scannedFiles, 1);
    assert.equal(scan.spans.length, 1);
    const s = scan.spans[0]!;
    assert.equal(s.provider, 'anthropic');
    assert.equal(s.reasoningText, 'Checking FTS5 bm25 ranking...');
    assert.equal(s.toolCalls[0]?.name, 'Edit');
    assert.equal(s.metrics.usage.cachedTokens, 4500);
    assert.ok(s.metrics.costUsd > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Zero fake simulator guarantee: executeTimeTravelReplay refuses to fabricate fake responses when API key is missing', async () => {
  const savedOpenAi = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const span = makeTestSpan({ model: 'gpt-4o' });
    await assert.rejects(
      () => executeTimeTravelReplay(span, { sourceSpanId: span.id }),
      /No API key found/,
    );
  } finally {
    if (savedOpenAi !== undefined) process.env.OPENAI_API_KEY = savedOpenAi;
  }
});
