import assert from 'node:assert/strict';
import test from 'node:test';
import { computeLineDiff } from '../src/core/diff.js';
import { exportTraceToMarkdown, exportTraceToRegressionTest } from '../src/core/exporter.js';
import { executeTimeTravelReplay } from '../src/core/replay.js';
import { buildDemoSpans } from '../src/demo/seed-traces.js';
import { TraceStore } from '../src/storage/trace-store.js';

test('computeLineDiff produces exact added/removed/unchanged lines', () => {
  const diff = computeLineDiff('line1\nold\nline3', 'line1\nnew\nline3');
  assert.deepEqual(diff, [
    { type: 'unchanged', text: 'line1' },
    { type: 'removed', text: 'old' },
    { type: 'added', text: 'new' },
    { type: 'unchanged', text: 'line3' },
  ]);
});

test('executeTimeTravelReplay breaks tool loop via prompt override & mocked tool output', async () => {
  const step4 = buildDemoSpans().find((s) => s.id === 'span_refund_4')!;
  const mutatedMessages = step4.messages.map((m) =>
    m.role === 'system'
      ? { ...m, content: `${m.content}\nNever repeat an identical failed tool call.` }
      : m,
  );

  const result = await executeTimeTravelReplay(step4, {
    sourceSpanId: step4.id,
    mode: 'mock',
    model: 'gpt-4.1-mini',
    messages: mutatedMessages,
    mockToolOutputs: {
      call_ord_3: '{"status":"found","order_id":"ORD-99412","eligible_for_refund":true}',
    },
  });

  assert.equal(result.replayedSpan.status, 'replayed');
  assert.equal(result.replayedSpan.toolCalls.length, 0);
  assert.equal(result.diff.toolCallChanges.changed, true);
  assert.ok(result.diff.costUsdDelta < 0, 'Expected lower cost on gpt-4.1-mini replay');
  assert.ok(result.diff.outputLines.some((l) => l.type === 'added'));
});

test('exporters produce redacted Markdown postmortem and runnable regression test', () => {
  const store = new TraceStore();
  for (const s of buildDemoSpans()) {
    store.addSpan(s);
  }
  const trace = store.getTrace('trace_refund_loop_01')!;
  const md = exportTraceToMarkdown(trace);
  const testCode = exportTraceToRegressionTest(trace);

  assert.ok(md.includes('TraceFlight Incident Report'));
  assert.ok(md.includes('Repeated tool call loop'));
  assert.ok(testCode.includes("import test from 'node:test';"));
  assert.ok(testCode.includes('regression guard'));
});
