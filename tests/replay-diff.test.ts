import assert from 'node:assert/strict';
import test from 'node:test';
import { computeLineDiff } from '../src/core/diff.js';
import { exportTraceToMarkdown, exportTraceToRegressionTest } from '../src/core/exporter.js';
import { executeTimeTravelReplay } from '../src/core/replay.js';
import { TraceStore } from '../src/storage/trace-store.js';
import { makeLoopingTraceSpans } from './fixtures.js';

test('computeLineDiff produces exact added/removed/unchanged lines', () => {
  const diff = computeLineDiff('line1\nold\nline3', 'line1\nnew\nline3');
  assert.deepEqual(diff, [
    { type: 'unchanged', text: 'line1' },
    { type: 'removed', text: 'old' },
    { type: 'added', text: 'new' },
    { type: 'unchanged', text: 'line3' },
  ]);
});

test('executeTimeTravelReplay mutates prompt & tool output against upstream HTTP and computes diff', async () => {
  const step4 = makeLoopingTraceSpans()[3]!;
  let sentBody: Record<string, unknown> = {};

  const fakeUpstreamFetch: typeof fetch = async (_url, init) => {
    sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        model: 'gpt-4.1-mini',
        choices: [{ message: { role: 'assistant', content: 'Refund approved for ORD-99412 ($149.00).' } }],
        usage: { prompt_tokens: 450, completion_tokens: 18, total_tokens: 468 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const result = await executeTimeTravelReplay(
    step4,
    {
      sourceSpanId: step4.id,
      model: 'gpt-4.1-mini',
      apiKey: 'sk-test-fake',
      mockToolOutputs: {
        call_3: '{"status":"found","order_id":"ORD-99412","eligible_for_refund":true}',
      },
    },
    { fetchImpl: fakeUpstreamFetch },
  );

  assert.equal(result.replayedSpan.status, 'replayed');
  assert.equal(result.replayedSpan.outputText, 'Refund approved for ORD-99412 ($149.00).');
  assert.equal(result.replayedSpan.toolCalls.length, 0);
  assert.equal(result.diff.toolCallChanges.changed, true);
  assert.ok(result.diff.costUsdDelta < 0);
  assert.ok(JSON.stringify(sentBody).includes('eligible_for_refund'));
});

test('exporters produce redacted Markdown postmortem and runnable regression test', () => {
  const store = new TraceStore();
  for (const s of makeLoopingTraceSpans('trace_export_1')) store.addSpan(s);
  const trace = store.getTrace('trace_export_1')!;
  const md = exportTraceToMarkdown(trace);
  const testCode = exportTraceToRegressionTest(trace);

  assert.ok(md.includes('TraceFlight Incident Report'));
  assert.ok(md.includes('Repeated tool call loop'));
  assert.ok(testCode.includes("import test from 'node:test';"));
  store.close();
});
