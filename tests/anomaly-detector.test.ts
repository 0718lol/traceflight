import assert from 'node:assert/strict';
import test from 'node:test';
import { detectTraceAnomalies } from '../src/core/anomaly-detector.js';
import { buildDemoSpans } from '../src/demo/seed-traces.js';

test('detectTraceAnomalies flags tool_loop, context_bloat, latency_spike on refund demo trace', () => {
  const demoSpans = buildDemoSpans();
  const refundSpans = demoSpans.filter((s) => s.traceId === 'trace_refund_loop_01');
  const anomalies = detectTraceAnomalies(refundSpans);

  const kinds = new Set(anomalies.map((a) => a.kind));
  assert.ok(kinds.has('tool_loop'), 'Expected tool_loop anomaly');
  assert.ok(kinds.has('context_bloat'), 'Expected context_bloat anomaly');
  assert.ok(kinds.has('latency_spike'), 'Expected latency_spike anomaly');

  const loop = anomalies.find((a) => a.kind === 'tool_loop');
  assert.equal(loop?.severity, 'critical');
  assert.equal(loop?.spanIds.length, 4);
});

test('detectTraceAnomalies normalizes JSON argument key order when detecting tool loops', () => {
  const base = buildDemoSpans().find((s) => s.id === 'span_refund_1')!;
  const s1 = {
    ...base,
    id: 's1',
    toolCalls: [{ id: 'c1', name: 'query_db', arguments: '{"b":2,"a":1}' }],
  };
  const s2 = {
    ...base,
    id: 's2',
    startedAt: base.startedAt + 1000,
    toolCalls: [{ id: 'c2', name: 'query_db', arguments: '{"a":1,"b":2}' }],
  };

  const anomalies = detectTraceAnomalies([s1, s2]);
  assert.ok(anomalies.some((a) => a.kind === 'tool_loop'));
});

test('detectTraceAnomalies reports zero anomalies on healthy Gemini baseline trace', () => {
  const geminiSpans = buildDemoSpans().filter((s) => s.traceId === 'trace_rag_extract_03');
  const anomalies = detectTraceAnomalies(geminiSpans);
  assert.equal(anomalies.length, 0);
});
