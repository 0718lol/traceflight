import { createHash } from 'node:crypto';
import type { Span, TraceDetail } from '../types/trace.js';
import { redactText } from './redactor.js';

interface OtlpKeyValue {
  key: string;
  value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean };
}

function toHexId(seed: string, byteLength: 8 | 16): string {
  return createHash('sha256')
    .update(seed)
    .digest('hex')
    .slice(0, byteLength * 2);
}

function msToUnixNano(ms: number): string {
  return (BigInt(Math.max(0, Math.trunc(ms))) * 1_000_000n).toString();
}

function strAttr(key: string, value: string): OtlpKeyValue {
  return { key, value: { stringValue: value } };
}

function intAttr(key: string, value: number): OtlpKeyValue {
  return { key, value: { intValue: String(Math.trunc(value)) } };
}

function doubleAttr(key: string, value: number): OtlpKeyValue {
  return { key, value: { doubleValue: value } };
}

function boolAttr(key: string, value: boolean): OtlpKeyValue {
  return { key, value: { boolValue: value } };
}

function mapSpanToOtlp(span: Span, otelTraceId: string): Record<string, unknown> {
  const isMcp = span.spanKind === 'mcp_tool' || span.provider === 'mcp';
  const otelSpanId = toHexId(`${span.traceId}:${span.id}`, 8);
  const parentSpanId = span.parentSpanId
    ? toHexId(`${span.traceId}:${span.parentSpanId}`, 8)
    : undefined;

  const attributes: OtlpKeyValue[] = [
    strAttr('gen_ai.system', span.provider),
    strAttr('gen_ai.operation.name', isMcp ? 'execute_tool' : 'chat'),
    strAttr('gen_ai.request.model', span.requestedModel ?? span.model),
    strAttr('gen_ai.response.model', span.model),
    intAttr('gen_ai.usage.input_tokens', span.metrics.usage.promptTokens),
    intAttr('gen_ai.usage.output_tokens', span.metrics.usage.completionTokens),
    doubleAttr('traceflight.cost.usd', span.metrics.costUsd),
    intAttr('traceflight.step_index', span.stepIndex),
    intAttr('http.response.status_code', span.statusCode),
    boolAttr('traceflight.stream', span.stream),
  ];

  if (span.metrics.ttftMs !== null) {
    attributes.push(intAttr('traceflight.ttft_ms', span.metrics.ttftMs));
  }
  if (span.metrics.usage.cachedTokens !== undefined) {
    attributes.push(intAttr('gen_ai.usage.cached_input_tokens', span.metrics.usage.cachedTokens));
  }
  if (span.temperature !== undefined) {
    attributes.push(doubleAttr('gen_ai.request.temperature', span.temperature));
  }
  if (span.mcpMeta) {
    attributes.push(strAttr('mcp.method', span.mcpMeta.rpcMethod));
    attributes.push(strAttr('mcp.transport', span.mcpMeta.transport));
    if (span.mcpMeta.toolName) {
      attributes.push(strAttr('gen_ai.tool.name', span.mcpMeta.toolName));
    }
  }
  if (span.toolCalls.length > 0) {
    attributes.push(
      strAttr('traceflight.tool_calls', span.toolCalls.map((t) => t.name).join(',')),
    );
  }

  const events: Array<Record<string, unknown>> = [];
  if (span.outputText) {
    events.push({
      timeUnixNano: msToUnixNano(span.endedAt),
      name: 'gen_ai.content.completion',
      attributes: [strAttr('gen_ai.completion', redactText(span.outputText).slice(0, 2000))],
    });
  }
  if (span.errorMessage) {
    events.push({
      timeUnixNano: msToUnixNano(span.endedAt),
      name: 'exception',
      attributes: [strAttr('exception.message', redactText(span.errorMessage))],
    });
  }

  const statusCode =
    span.status === 'error' || span.status === 'aborted'
      ? 2 // STATUS_CODE_ERROR
      : 1; // STATUS_CODE_OK

  return {
    traceId: otelTraceId,
    spanId: otelSpanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    name: isMcp ? `execute_tool ${span.mcpMeta?.toolName ?? span.model}` : `chat ${span.model}`,
    kind: 3, // SPAN_KIND_CLIENT
    startTimeUnixNano: msToUnixNano(span.startedAt),
    endTimeUnixNano: msToUnixNano(span.endedAt),
    attributes,
    events,
    status: {
      code: statusCode,
      ...(span.errorMessage ? { message: redactText(span.errorMessage) } : {}),
    },
  };
}

/**
 * Exports a TraceFlight trace into standard OpenTelemetry OTLP/JSON (`ExportTraceServiceRequest`)
 * compliant with OTel GenAI Semantic Conventions (`gen_ai.*`), ready to ingest into
 * Jaeger, Grafana Tempo, Langfuse, Arize Phoenix, or Datadog.
 */
export function exportTraceToOtlpJson(trace: TraceDetail): Record<string, unknown> {
  const otelTraceId = toHexId(trace.traceId, 16);
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            strAttr('service.name', 'traceflight'),
            strAttr('service.version', '1.0.0'),
            strAttr('traceflight.trace_id', trace.traceId),
            intAttr('traceflight.anomaly_count', trace.anomalies.length),
            doubleAttr('traceflight.trace_cost_usd', trace.totalCostUsd),
          ],
        },
        scopeSpans: [
          {
            scope: {
              name: 'traceflight.flight-recorder',
              version: '1.0.0',
            },
            spans: trace.spans.map((span) => mapSpanToOtlp(span, otelTraceId)),
          },
        ],
      },
    ],
  };
}
