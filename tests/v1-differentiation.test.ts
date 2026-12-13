import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { analyzeContextXray } from '../src/core/context-xray.js';
import {
  exportTraceToEvalSuite,
  runEvalSuite,
  type EvalSuite,
} from '../src/core/eval-runner.js';
import { exportTraceToOtlpJson } from '../src/core/otel-exporter.js';
import { buildDemoSpans } from '../src/demo/seed-traces.js';
import { TraceFlightMcpServer } from '../src/mcp-server/traceflight-mcp.js';
import { StudioServer } from '../src/server/studio-server.js';
import { TraceStore } from '../src/storage/trace-store.js';

test('Context X-Ray accurately attributes prompt tokens, cost, and top offender', () => {
  const step4 = buildDemoSpans().find((s) => s.id === 'span_refund_4')!;
  const report = analyzeContextXray(step4);

  assert.equal(report.spanId, 'span_refund_4');
  assert.equal(report.segments.length, step4.messages.length);
  const sumPct = report.segments.reduce((acc, s) => acc + s.percentOfPrompt, 0);
  assert.ok(sumPct >= 99 && sumPct <= 101, `Expected segment percentages to sum ~100%, got ${sumPct}`);
  assert.ok(report.topOffender !== null);
  assert.ok(report.byRole.tool.tokens > 0);
  assert.ok(report.recommendations.length > 0);
});

test('OpenTelemetry OTLP exporter outputs valid gen_ai.* semantic conventions', () => {
  const store = new TraceStore();
  for (const s of buildDemoSpans()) store.addSpan(s);
  const trace = store.getTrace('trace_refund_loop_01')!;

  const otlp = exportTraceToOtlpJson(trace) as {
    resourceSpans: Array<{
      scopeSpans: Array<{
        spans: Array<{
          traceId: string;
          spanId: string;
          startTimeUnixNano: string;
          attributes: Array<{ key: string; value: Record<string, unknown> }>;
        }>;
      }>;
    }>;
  };

  const spans = otlp.resourceSpans[0]!.scopeSpans[0]!.spans;
  assert.equal(spans.length, 4);
  const first = spans[0]!;
  assert.match(first.traceId, /^[0-9a-f]{32}$/, 'Expected valid 16-byte hex OTel traceId');
  assert.match(first.spanId, /^[0-9a-f]{16}$/, 'Expected valid 8-byte hex OTel spanId');
  assert.ok(BigInt(first.startTimeUnixNano) > 0n);

  const attrKeys = new Set(first.attributes.map((a) => a.key));
  assert.ok(attrKeys.has('gen_ai.system'));
  assert.ok(attrKeys.has('gen_ai.operation.name'));
  assert.ok(attrKeys.has('gen_ai.request.model'));
  assert.ok(attrKeys.has('gen_ai.usage.input_tokens'));
  assert.ok(attrKeys.has('gen_ai.usage.output_tokens'));
  assert.ok(attrKeys.has('traceflight.cost.usd'));
});

test('Executable CI Eval Gate passes valid sample suite and fails regressed assertions', async () => {
  const samplePath = resolve(process.cwd(), 'examples/sample-eval-suite.json');
  const suite = JSON.parse(readFileSync(samplePath, 'utf8')) as EvalSuite;

  const passReport = await runEvalSuite(suite, { mode: 'mock' });
  assert.equal(passReport.passed, true);
  assert.equal(passReport.passedCases, 2);
  assert.equal(passReport.failedCases, 0);

  // Now force a failing regression assertion (impossible latency budget + validJsonOutput on prose)
  const failingSuite: EvalSuite = {
    ...suite,
    cases: [
      {
        ...suite.cases[0]!,
        assertions: { maxLatencyMs: 1, validJsonOutput: true },
      },
    ],
  };
  const failReport = await runEvalSuite(failingSuite, { mode: 'mock' });
  assert.equal(failReport.passed, false);
  assert.equal(failReport.failedCases, 1);

  // Verify exporting a trace to EvalSuite JSON works cleanly
  const store = new TraceStore();
  for (const s of buildDemoSpans()) store.addSpan(s);
  const exported = exportTraceToEvalSuite(store.getTrace('trace_refund_loop_01')!);
  assert.ok(exported.cases.length >= 1);
  assert.equal(exported.cases[exported.cases.length - 1]?.assertions.forbidTool, 'search_orders');
});

test('Self-Debugging MCP Server (traceflight serve-mcp) handles initialize, tools/list, get_anomalies, analyze_context_bloat & replay_step', async () => {
  const store = new TraceStore();
  for (const s of buildDemoSpans()) store.addSpan(s);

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

  const sendRpc = (payload: Record<string, unknown>) => {
    clientIn.write(`${JSON.stringify(payload)}\n`);
  };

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
    params: { name: 'analyze_context_bloat', arguments: { spanId: 'span_refund_4' } },
  });
  sendRpc({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'replay_step',
      arguments: {
        spanId: 'span_refund_4',
        model: 'gpt-4.1-mini',
        systemPromptOverride: 'Never repeat identical failed tool calls. Escalate gracefully.',
      },
    },
  });
  clientIn.end();

  await serverDone;
  // Wait a microtask tick for async replay tool response to flush
  await new Promise((r) => setTimeout(r, 30));

  const byId = new Map(responses.map((r) => [r.id, r]));
  const initRes = byId.get(1)?.result as { serverInfo: { name: string } };
  assert.equal(initRes.serverInfo.name, 'traceflight');

  const listRes = byId.get(2)?.result as { tools: Array<{ name: string }> };
  assert.equal(listRes.tools.length, 5);

  const anomRes = byId.get(3)?.result as { content: Array<{ text: string }> };
  const anomJson = JSON.parse(anomRes.content[0]!.text) as { count: number };
  assert.ok(anomJson.count >= 2, 'Expected critical anomalies reported via MCP tool');

  const xrayRes = byId.get(4)?.result as { content: Array<{ text: string }> };
  const xrayJson = JSON.parse(xrayRes.content[0]!.text) as { spanId: string; topOffender: unknown };
  assert.equal(xrayJson.spanId, 'span_refund_4');
  assert.ok(xrayJson.topOffender);

  const replayRes = byId.get(5)?.result as { content: Array<{ text: string }> };
  const replayJson = JSON.parse(replayRes.content[0]!.text) as {
    replayedSpanId: string;
    toolCalls: unknown[];
  };
  assert.ok(replayJson.replayedSpanId.startsWith('replay_'));
  assert.equal(replayJson.toolCalls.length, 0, 'Loop guard should break repeated tool call via MCP replay_step');
});

test('Studio API exposes Context X-Ray and OTLP/Eval export formats', async () => {
  const store = new TraceStore();
  for (const s of buildDemoSpans()) store.addSpan(s);
  const studio = new StudioServer(store, { host: '127.0.0.1', port: 0 });
  const bound = await studio.start();

  try {
    const xrayRes = await fetch(`http://127.0.0.1:${bound.port}/api/spans/span_refund_4/xray`);
    assert.equal(xrayRes.status, 200);
    const { xray } = (await xrayRes.json()) as { xray: { spanId: string } };
    assert.equal(xray.spanId, 'span_refund_4');

    const otlpRes = await fetch(
      `http://127.0.0.1:${bound.port}/api/traces/trace_refund_loop_01/export?format=otlp`,
    );
    assert.equal(otlpRes.status, 200);
    const otlpBody = (await otlpRes.json()) as { content: string };
    assert.ok(otlpBody.content.includes('gen_ai.usage.input_tokens'));

    const evalRes = await fetch(
      `http://127.0.0.1:${bound.port}/api/traces/trace_refund_loop_01/export?format=eval`,
    );
    assert.equal(evalRes.status, 200);
    const evalBody = (await evalRes.json()) as { content: string };
    assert.ok(evalBody.content.includes('forbidTool'));
  } finally {
    await studio.stop();
  }
});
