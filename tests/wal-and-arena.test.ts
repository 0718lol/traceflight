import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  executeParallelModelCompare,
  executeStreamingTimeTravelReplay,
} from '../src/core/replay.js';
import { TraceStore } from '../src/storage/trace-store.js';
import { makeLoopingTraceSpans, makeTestSpan } from './fixtures.js';

test('Cross-process SQLite WAL polling ingests spans written by sibling process in real time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'traceflight-sqlite-wal-'));
  const dbPath = join(dir, 'traceflight.db');
  const readerStore = new TraceStore(dbPath);
  const externalWriterStore = new TraceStore(dbPath);

  try {
    readerStore.startWatching(40);
    const seenIds: string[] = [];
    readerStore.on('span', (span) => seenIds.push(span.id));

    const spans = makeLoopingTraceSpans('trace_cross_proc');
    externalWriterStore.addSpan(spans[0]!);
    externalWriterStore.addSpan(spans[1]!);

    await new Promise((r) => setTimeout(r, 140));

    assert.ok(seenIds.includes(spans[0]!.id));
    assert.ok(seenIds.includes(spans[1]!.id));
    assert.equal(readerStore.size().spans, 2);
  } finally {
    readerStore.close();
    externalWriterStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite transactional compaction retains exact newest N spans across reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'traceflight-sqlite-compact-'));
  const dbPath = join(dir, 'traceflight.db');

  try {
    const store = new TraceStore(dbPath);
    for (let i = 1; i <= 8; i++) {
      store.addSpan(makeTestSpan({ id: `s_${i}`, traceId: `t_${i}`, startedAt: 1000 + i * 100 }));
    }
    const stats = store.compact(3);
    assert.equal(stats.before, 8);
    assert.equal(stats.after, 3);
    store.close();

    const reloaded = new TraceStore(dbPath);
    assert.equal(reloaded.size().spans, 3);
    assert.ok(reloaded.getSpan('s_8'));
    assert.equal(reloaded.getSpan('s_1'), undefined);
    reloaded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Streaming SSE Time-Travel Replay emits incremental reasoning & text deltas non-destructively', async () => {
  const sourceSpan = makeLoopingTraceSpans()[3]!;
  const sseChunks = [
    'data: {"model":"deepseek-reasoner","choices":[{"delta":{"reasoning_content":"Check policy. "}}]}\n\n',
    'data: {"model":"deepseek-reasoner","choices":[{"delta":{"content":"Approved "}}]}\n',
    '\ndata: {"model":"deepseek-reasoner","choices":[{"delta":{"content":"refund."}}],"usage":{"prompt_tokens":100,"completion_tokens":12,"total_tokens":112}}\n\n',
    'data: [DONE]\n\n',
  ];

  const fakeStreamFetch: typeof fetch = async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const c of sseChunks) controller.enqueue(encoder.encode(c));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    });
  };

  const reasoningDeltas: string[] = [];
  const textDeltas: string[] = [];

  const result = await executeStreamingTimeTravelReplay(
    sourceSpan,
    { sourceSpanId: sourceSpan.id, model: 'deepseek-reasoner', apiKey: 'sk-fake' },
    {
      onReasoning: (d) => reasoningDeltas.push(d),
      onText: (d) => textDeltas.push(d),
    },
    { fetchImpl: fakeStreamFetch },
  );

  assert.equal(reasoningDeltas.join(''), 'Check policy. ');
  assert.equal(textDeltas.join(''), 'Approved refund.');
  assert.equal(result.replayedSpan.stream, true);
  assert.ok(result.replayedSpan.metrics.ttftMs !== null);
});

test('Parallel Multi-Model A/B Arena ranks fastest & cheapest models via injected upstream fetch', async () => {
  const source = makeTestSpan({ id: 'span_cmp_src' });
  const fakeFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
    const model = body.model ?? 'gpt-4o';
    return new Response(
      JSON.stringify({
        model,
        choices: [{ message: { role: 'assistant', content: `Reply from ${model}` } }],
        usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const cmp = await executeParallelModelCompare(
    source,
    { sourceSpanId: source.id, apiKey: 'sk-fake', models: ['gpt-4o', 'gemini-2.5-flash'] },
    { fetchImpl: fakeFetch },
  );

  assert.equal(cmp.entries.length, 2);
  assert.ok(cmp.entries.every((e) => e.ok));
  assert.equal(cmp.cheapestModel, 'gemini-2.5-flash');
});
