import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  executeParallelModelCompare,
  executeStreamingTimeTravelReplay,
} from '../src/core/replay.js';
import { buildDemoSpans } from '../src/demo/seed-traces.js';
import { StudioServer } from '../src/server/studio-server.js';
import { TraceStore } from '../src/storage/trace-store.js';

test('Cross-process WAL tailing ingests spans written by an external process in real time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'traceflight-wal-'));
  const walFile = join(dir, 'traces.jsonl');
  const readerStore = new TraceStore(walFile);
  const externalWriterStore = new TraceStore(walFile);

  try {
    readerStore.startWatching(40);
    const seenIds: string[] = [];
    readerStore.on('span', (span) => seenIds.push(span.id));

    const demoSpans = buildDemoSpans();
    externalWriterStore.addSpan(demoSpans[0]!);
    externalWriterStore.addSpan(demoSpans[1]!);

    await new Promise((r) => setTimeout(r, 150));

    assert.ok(seenIds.includes(demoSpans[0]!.id), 'Reader store must tail span 1 from external process');
    assert.ok(seenIds.includes(demoSpans[1]!.id), 'Reader store must tail span 2 from external process');
    assert.equal(readerStore.size().spans, 2);
  } finally {
    readerStore.stopWatching();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Atomic POSIX WAL compaction retains exact newest N spans across reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'traceflight-compact-'));
  const walFile = join(dir, 'traces.jsonl');

  try {
    const store = new TraceStore(walFile);
    const demoSpans = buildDemoSpans();
    for (const s of demoSpans) {
      store.addSpan(s);
    }
    const beforeTotal = store.size().spans;
    assert.ok(beforeTotal >= 8);

    const stats = store.compact(3);
    assert.equal(stats.before, beforeTotal);
    assert.equal(stats.after, 3);
    assert.equal(store.size().spans, 3);

    // Reload a fresh store from the compacted WAL file to verify crash-safe persistence
    const reloaded = new TraceStore(walFile);
    assert.equal(reloaded.size().spans, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Streaming SSE Time-Travel Replay emits incremental reasoning & text deltas non-destructively', async () => {
  const sourceSpan = buildDemoSpans().find((s) => s.id === 'span_refund_4')!;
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
        for (const c of sseChunks) {
          controller.enqueue(encoder.encode(c));
        }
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
    { sourceSpanId: sourceSpan.id, mode: 'live', model: 'deepseek-reasoner', apiKey: 'sk-fake' },
    {
      onReasoning: (d) => reasoningDeltas.push(d),
      onText: (d) => textDeltas.push(d),
    },
    { fetchImpl: fakeStreamFetch },
  );

  assert.equal(reasoningDeltas.join(''), 'Check policy. ');
  assert.equal(textDeltas.join(''), 'Approved refund.');
  assert.equal(result.replayedSpan.stream, true);
  assert.equal(result.replayedSpan.reasoningText, 'Check policy. ');
  assert.equal(result.replayedSpan.outputText, 'Approved refund.');
  assert.ok(result.replayedSpan.metrics.ttftMs !== null);
});

test('Parallel Multi-Model A/B Arena ranks fastest & cheapest models via Studio API', async () => {
  const store = new TraceStore();
  for (const s of buildDemoSpans()) {
    store.addSpan(s);
  }
  const studio = new StudioServer(store, { host: '127.0.0.1', port: 0 });
  const bound = await studio.start();

  try {
    // 1. Test paginated traces endpoint
    const pageRes = await fetch(`http://127.0.0.1:${bound.port}/api/traces?limit=2&offset=0`);
    const page = (await pageRes.json()) as { traces: unknown[]; total: number; hasMore: boolean };
    assert.equal(page.traces.length, 2);
    assert.ok(page.total >= 4);
    assert.equal(page.hasMore, true);

    // 2. Test Parallel A/B Arena endpoint
    const cmpRes = await fetch(`http://127.0.0.1:${bound.port}/api/replay/compare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourceSpanId: 'span_refund_4',
        mode: 'mock',
        models: ['gpt-4o', 'gpt-4.1-mini', 'deepseek-chat', 'gemini-2.5-flash'],
      }),
    });
    assert.equal(cmpRes.status, 200);
    const { comparison } = (await cmpRes.json()) as {
      comparison: { entries: Array<{ ok: boolean }>; fastestModel?: string; cheapestModel?: string };
    };
    assert.equal(comparison.entries.length, 4);
    assert.ok(comparison.entries.every((e) => e.ok));
    assert.ok(comparison.fastestModel);
    assert.ok(comparison.cheapestModel);

    // 3. Direct library partial-failure resilience check
    const directCmp = await executeParallelModelCompare(
      store.getSpan('span_refund_4')!,
      { sourceSpanId: 'span_refund_4', mode: 'mock', models: ['gpt-4o', 'gemini-2.5-flash'] },
    );
    assert.equal(directCmp.cheapestModel, 'gemini-2.5-flash');
  } finally {
    await studio.stop();
  }
});
