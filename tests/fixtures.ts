import { calculateCostUsd } from '../src/core/pricing.js';
import type { Span } from '../src/types/trace.js';

/** Test-only Span factory (never bundled in production src/). */
export function makeTestSpan(overrides: Partial<Span> = {}): Span {
  const model = overrides.model ?? 'gpt-4o';
  const promptTokens = overrides.metrics?.usage.promptTokens ?? 1200;
  const completionTokens = overrides.metrics?.usage.completionTokens ?? 60;
  const usage = overrides.metrics?.usage ?? {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
  const startedAt = overrides.startedAt ?? Date.now();
  const latencyMs = overrides.metrics?.latencyMs ?? 1200;

  return {
    id: overrides.id ?? `span_${Math.random().toString(36).slice(2, 10)}`,
    traceId: overrides.traceId ?? 'trace_test_1',
    stepIndex: overrides.stepIndex ?? 1,
    provider: overrides.provider ?? 'openai',
    model,
    requestedModel: overrides.requestedModel ?? model,
    endpoint: overrides.endpoint ?? '/v1/chat/completions',
    method: overrides.method ?? 'POST',
    statusCode: overrides.statusCode ?? 200,
    status: overrides.status ?? 'ok',
    stream: overrides.stream ?? true,
    startedAt,
    endedAt: overrides.endedAt ?? startedAt + latencyMs,
    messages: overrides.messages ?? [
      { role: 'system', content: 'You are a helpful refund agent.' },
      { role: 'user', content: 'Refund order #ORD-99412' },
    ],
    reasoningText: overrides.reasoningText,
    outputText: overrides.outputText ?? 'Checking order #ORD-99412.',
    toolCalls: overrides.toolCalls ?? [],
    errorMessage: overrides.errorMessage,
    metrics: overrides.metrics ?? {
      latencyMs,
      ttftMs: 280,
      tokensPerSec: 50,
      costUsd: calculateCostUsd(model, usage),
      usage,
    },
    requestHeaders: overrides.requestHeaders ?? { 'content-type': 'application/json' },
    rawRequest: overrides.rawRequest ?? { model },
    rawResponse: overrides.rawResponse ?? { ok: true },
    mcpMeta: overrides.mcpMeta,
    replayMeta: overrides.replayMeta,
  };
}

export function makeLoopingTraceSpans(traceId = 'trace_loop_fixture'): Span[] {
  const base = Date.now() - 30_000;
  return [1, 2, 3, 4].map((step) => {
    const promptTokens = step === 1 ? 1180 : step === 2 ? 2640 : step === 3 ? 5120 : 13480;
    const latencyMs = step === 4 ? 13150 : step * 1100;
    const ttftMs = step === 4 ? 3780 : 300;
    const usage = { promptTokens, completionTokens: 55, totalTokens: promptTokens + 55 };
    return makeTestSpan({
      id: `span_loop_${step}`,
      traceId,
      stepIndex: step,
      startedAt: base + step * 2000,
      endedAt: base + step * 2000 + latencyMs,
      messages: [
        { role: 'system', content: 'You are a customer refund agent.' },
        { role: 'user', content: 'Refund #ORD-99412' },
        ...(step > 1
          ? [
              {
                role: 'tool' as const,
                name: 'search_orders',
                toolCallId: `call_${step - 1}`,
                content: '{"status":"empty","error":"UPSTREAM_SHARD_DEGRADED"}',
              },
            ]
          : []),
      ],
      outputText: `Retrying search_orders attempt ${step}`,
      toolCalls: [{ id: `call_${step}`, name: 'search_orders', arguments: '{"order_id":"ORD-99412"}' }],
      metrics: {
        latencyMs,
        ttftMs,
        tokensPerSec: 20,
        costUsd: calculateCostUsd('gpt-4o', usage),
        usage,
      },
    });
  });
}
