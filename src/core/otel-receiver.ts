import { randomUUID } from 'node:crypto';
import type { ProviderKind, Span } from '../types/trace.js';
import { calculateCostUsd } from './pricing.js';
import { sanitizeForStorage } from './redactor.js';

interface OtlpAttr {
  key: string;
  value?: {
    stringValue?: string;
    intValue?: string | number;
    doubleValue?: number;
    boolValue?: boolean;
  };
}

interface OtlpSpan {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: OtlpAttr[];
  events?: Array<{ name?: string; attributes?: OtlpAttr[] }>;
  status?: { code?: number; message?: string };
}

function getAttr(attrs: OtlpAttr[] | undefined, key: string): string | number | boolean | undefined {
  const hit = attrs?.find((a) => a.key === key)?.value;
  if (!hit) return undefined;
  if (hit.stringValue !== undefined) return hit.stringValue;
  if (hit.intValue !== undefined) return Number(hit.intValue);
  if (hit.doubleValue !== undefined) return hit.doubleValue;
  if (hit.boolValue !== undefined) return hit.boolValue;
  return undefined;
}

function nanoToMs(nano: string | number | undefined): number {
  if (nano === undefined) return Date.now();
  try {
    return Number(BigInt(String(nano)) / 1_000_000n);
  } catch {
    return Date.now();
  }
}

function mapProvider(raw: unknown): ProviderKind {
  const s = String(raw ?? '').toLowerCase();
  if (s.includes('openai') || s.includes('deepseek')) return 'openai';
  if (s.includes('anthropic') || s.includes('claude')) return 'anthropic';
  if (s.includes('gemini') || s.includes('google') || s.includes('vertex')) return 'gemini';
  if (s.includes('mcp')) return 'mcp';
  return 'otel';
}

/**
 * Parses an incoming OpenTelemetry OTLP/JSON `ExportTraceServiceRequest` (`POST /v1/traces`)
 * into canonical TraceFlight Spans supporting OTel GenAI Semantic Conventions (`gen_ai.*`).
 */
export function parseOtlpTracePayload(body: unknown): Span[] {
  if (!body || typeof body !== 'object') return [];
  const root = body as {
    resourceSpans?: Array<{
      resource?: { attributes?: OtlpAttr[] };
      scopeSpans?: Array<{ spans?: OtlpSpan[] }>;
    }>;
  };

  const spans: Span[] = [];
  let seq = 0;

  for (const rs of root.resourceSpans ?? []) {
    const serviceName = String(getAttr(rs.resource?.attributes, 'service.name') ?? 'otel-client');
    for (const ss of rs.scopeSpans ?? []) {
      for (const s of ss.spans ?? []) {
        seq++;
        const attrs = s.attributes;
        const traceId = s.traceId ? `otel_${s.traceId.slice(0, 16)}` : `otel_${randomUUID().slice(0, 10)}`;
        const spanId = s.spanId ? `otels_${s.spanId}` : `otels_${randomUUID().slice(0, 10)}`;
        const provider = mapProvider(getAttr(attrs, 'gen_ai.system'));
        const reqModel = String(
          getAttr(attrs, 'gen_ai.request.model') ??
            getAttr(attrs, 'gen_ai.response.model') ??
            s.name ??
            'otel-span',
        );
        const respModel = String(getAttr(attrs, 'gen_ai.response.model') ?? reqModel);
        const promptTokens = Number(getAttr(attrs, 'gen_ai.usage.input_tokens') ?? 0);
        const completionTokens = Number(getAttr(attrs, 'gen_ai.usage.output_tokens') ?? 0);
        const cachedTokensRaw = getAttr(attrs, 'gen_ai.usage.cached_input_tokens');
        const cachedTokens = cachedTokensRaw !== undefined ? Number(cachedTokensRaw) : undefined;
        const startedAt = nanoToMs(s.startTimeUnixNano);
        const endedAt = Math.max(startedAt + 1, nanoToMs(s.endTimeUnixNano));
        const latencyMs = Math.max(1, endedAt - startedAt);
        const statusCode = Number(getAttr(attrs, 'http.response.status_code') ?? (s.status?.code === 2 ? 500 : 200));
        const isError = s.status?.code === 2 || statusCode >= 400;

        let outputText = '';
        let promptText = '';
        for (const ev of s.events ?? []) {
          const comp = getAttr(ev.attributes, 'gen_ai.completion');
          const prompt = getAttr(ev.attributes, 'gen_ai.prompt');
          if (typeof comp === 'string') outputText += `${outputText ? '\n' : ''}${comp}`;
          if (typeof prompt === 'string') promptText += `${promptText ? '\n' : ''}${prompt}`;
        }

        const toolName = getAttr(attrs, 'gen_ai.tool.name');
        const usage = {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          cachedTokens,
        };
        const explicitCost = getAttr(attrs, 'traceflight.cost.usd');
        const costUsd =
          typeof explicitCost === 'number' ? explicitCost : calculateCostUsd(respModel, usage);

        spans.push({
          id: spanId,
          traceId,
          parentSpanId: s.parentSpanId ? `otels_${s.parentSpanId}` : undefined,
          stepIndex: Number(getAttr(attrs, 'traceflight.step_index') ?? seq),
          spanKind: toolName ? 'mcp_tool' : 'llm',
          provider,
          model: respModel,
          requestedModel: reqModel,
          endpoint: `/v1/traces (${serviceName})`,
          method: 'OTLP',
          statusCode,
          status: isError ? 'error' : 'ok',
          stream: Boolean(getAttr(attrs, 'traceflight.stream')),
          startedAt,
          endedAt,
          messages: [
            {
              role: 'user',
              content: sanitizeForStorage(promptText || `${s.name ?? 'otel.span'} (${serviceName})`),
            },
          ],
          outputText: sanitizeForStorage(outputText),
          toolCalls:
            typeof toolName === 'string'
              ? [{ id: `${spanId}_tool`, name: toolName, arguments: '{}' }]
              : [],
          errorMessage: isError ? sanitizeForStorage(s.status?.message ?? `OTLP error (${statusCode})`) : undefined,
          metrics: {
            latencyMs,
            ttftMs:
              getAttr(attrs, 'traceflight.ttft_ms') !== undefined
                ? Number(getAttr(attrs, 'traceflight.ttft_ms'))
                : null,
            tokensPerSec:
              completionTokens > 0 ? Number((completionTokens / (latencyMs / 1000)).toFixed(1)) : null,
            costUsd,
            usage,
          },
          requestHeaders: { 'x-traceflight-source': 'otlp-json', 'x-otel-service': serviceName },
          rawRequest: sanitizeForStorage(s),
          rawResponse: { ingestedVia: 'otlp' },
        });
      }
    }
  }

  return spans;
}
