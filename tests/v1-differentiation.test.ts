import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { analyzeContextXray } from '../src/core/context-xray.js';
import { exportTraceToEvalSuite, runEvalSuite, type EvalSuite } from '../src/core/eval-runner.js';
import { exportTraceToOtlpJson } from '../src/core/otel-exporter.js';
import { TraceFlightMcpServer } from '../src/mcp-server/traceflight-mcp.js';
import { StudioServer } from '../src/server/studio-server.js';
import { TraceStore } from '../src/storage/trace-store.js';
import { makeLoopingTraceSpans } from './fixtures.js';

test('Context X-Ray accurately attributes prompt tokens, cost, and top offender', () => {
  const step4 = makeLoopingTraceSpans()[3]!;
  const report = analyzeContextXray(step4);

  assert.equal(report.spanId, step4.id);
  assert.equal(report.segments.length, step4.messages.length);
  const sumPct = report.segments.reduce((acc, s) => acc + s.percentOfPrompt, 0);
  assert.ok(sumPct >= 99 && sumPct <= 101);
  assert.ok(report.topOffender !== null);
  assert.ok(report.byRole.tool.tokens > 0);
});

test('OpenTelemetry OTLP exporter outputs valid gen_ai.* semantic conventions', () => {
  const store = new TraceStore();
  for (const s of makeLoopingTraceSpans('trace_otlp_1')) store.addSpan(s);
  const trace = store.getTrace('trace_otlp_1')!;

  const otlp = exportTraceToOtlpJson(trace) as {
    resourceSpans: Array<{
      scopeSpans: Array<{
        spans: Array<{
          traceId: string;
          spanId: string;
          startTimeUnixNano: string;
          attributes: Array<{ key: string }>;
        }>;
      }>;
    }>;
  };

  const spans = otlp.resourceSpans[0]!.scopeSpans[0]!.spans;
  assert.equal(spans.length, 4);
  assert.match(spans[0]!.traceId, /^[0-9a-f]{32}$/);
  assert.match(spans[0]!.spanId, /^[0-9a-f]{16}$/);
  const keys = new Set(spans[0]!.attributes.map((a) => a.key));
  assert.ok(keys.has('gen_ai.system'));
  assert.ok(keys.has('gen_ai.usage.input_tokens'));
  store.close();
});

test('Executable CI Eval Gate runs against HTTP upstream and flags pass/fail assertions', async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        model: 'gpt-4.1-mini',
        choices: [{ message: { role: 'assistant', content: '{"decision":"escalate","order":"ORD-99412"}' } }],
        usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  const suite: EvalSuite = {
    name: 'ci_gate_test',
    version: '1.0',
    cases: [
      {
        id: 'json_and_no_loop',
        description: 'Must output valid JSON without looping search_orders',
        model: 'gpt-4.1-mini',
        messages: [{ role: 'user', content: 'Refund ORD-99412' }],
        assertions: {
          validJsonOutput: true,
          forbidTool: 'search_orders',
          maxCostUsd: 0.01,
          outputIncludes: ['ORD-99412'],
        },
      },
    ],
  };

  const passReport = await runEvalSuite(suite, { apiKey: 'sk-fake', fetchImpl: fakeFetch });
  assert.equal(passReport.passed, true);

  const failReport = await runEvalSuite(
    {
      ...suite,
      cases: [{ ...suite.cases[0]!, assertions: { outputIncludes: ['NON_EXISTENT_TOKEN'] } }],
    },
    { apiKey: 'sk-fake', fetchImpl: fakeFetch },
  );
  assert.equal(failReport.passed, false);

  const store = new TraceStore();
  for (const s of makeLoopingTraceSpans('trace_eval_exp')) store.addSpan(s);
  const exported = exportTraceToEvalSuite(store.getTrace('trace_eval_exp')!);
  assert.equal(exported.cases[exported.cases.length - 1]?.assertions.forbidTool, 'search_orders');
  store.close();
});

test('Self-Debugging MCP Server handles initialize, tools/list, get_anomalies & analyze_context_bloat', async () => {
  const store = new TraceStore();
  for (const s of makeLoopingTraceSpans('trace_mcp_srv')) store.addSpan(s);

  const clientIn = new PassThrough();
  const clientOut = new PassThrough();
  const responses: Array<Record<string, unknown>> = [];

  let outBuf = '';
  clientOut.on('data', (chunk: Buffer) => {
    outBuf += chunk.toString('utf8');
    const lines = outBuf.split('\n');
    outBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>);
    }
  });

  const server = new TraceFlightMcpServer(store, clientIn, clientOut);
  const serverDone = server.start();

  const sendRpc = (payload: Record<string, unknown>) => clientIn.write(`${JSON.stringify(payload)}\n`);
  sendRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  sendRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  sendRpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'get_anomalies', arguments: { severity: 'critical' } },
  });
  sendRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'analyze_context_bloat', arguments: { spanId: 'span_loop_4' } },
  });
  clientIn.end();

  await serverDone;
  await new Promise((r) => setTimeout(r, 30));

  const byId = new Map(responses.map((r) => [r.id, r]));
  assert.equal((byId.get(1)?.result as { serverInfo: { version: string } }).serverInfo.version, '2.0.0');
  assert.equal((byId.get(2)?.result as { tools: unknown[] }).tools.length, 5);

  const anomJson = JSON.parse(
    ((byId.get(3)?.result as { content: Array<{ text: string }> }).content[0]!.text),
  ) as { count: number };
  assert.ok(anomJson.count >= 2);

  const xrayJson = JSON.parse(
    ((byId.get(4)?.result as { content: Array<{ text: string }> }).content[0]!.text),
  ) as { spanId: string };
  assert.equal(xrayJson.spanId, 'span_loop_4');
  store.close();
});

test('Studio API exposes Context X-Ray, OTLP/Eval exports, and SQLite analytics', async () => {
  const store = new TraceStore();
  for (const s of makeLoopingTraceSpans('trace_studio_v2')) store.addSpan(s);
  const studio = new StudioServer(store, { host: '127.0.0.1', port: 0 });
  const bound = await studio.start();

  try {
    const xrayRes = await fetch(`http://127.0.0.1:${bound.port}/api/spans/span_loop_4/xray`);
    assert.equal(xrayRes.status, 200);

    const otlpRes = await fetch(
      `http://127.0.0.1:${bound.port}/api/traces/trace_studio_v2/export?format=otlp`,
    );
    assert.equal(otlpRes.status, 200);
    assert.ok((await otlpRes.text()).includes('gen_ai.usage.input_tokens'));

    const analyticsRes = await fetch(`http://127.0.0.1:${bound.port}/api/analytics`);
    assert.equal(analyticsRes.status, 200);
    const { analytics } = (await analyticsRes.json()) as { analytics: { totalSpans: number } };
    assert.equal(analytics.totalSpans, 4);
  } finally {
    await studio.stop();
    store.close();
  }
});
