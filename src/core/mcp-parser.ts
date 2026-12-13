import { randomUUID } from 'node:crypto';
import type { CanonicalMessage, CanonicalToolCall, McpSpanMeta, Span } from '../types/trace.js';
import { estimateTokens } from './pricing.js';
import { redactText, redactUnknown } from './redactor.js';
import { IncrementalSseParser } from './sse-parser.js';

export interface ParsedMcpRequest {
  jsonRpcId?: string | number;
  rpcMethod: string;
  toolName?: string;
  argumentsJson: string;
  params: unknown;
}

export interface ParsedMcpResponse {
  outputText: string;
  isError: boolean;
  errorMessage?: string;
  rawJson: unknown;
}

export function isJsonRpcRequest(body: unknown): body is Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  return obj.jsonrpc === '2.0' && typeof obj.method === 'string';
}

export function parseMcpRequest(body: unknown): ParsedMcpRequest {
  const obj = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const rpcMethod = typeof obj.method === 'string' ? obj.method : 'mcp/unknown';
  const rawId = obj.id;
  const jsonRpcId =
    typeof rawId === 'string' || typeof rawId === 'number' ? rawId : undefined;
  const params = obj.params;

  let toolName: string | undefined;
  let argumentsJson = '{}';

  if (params && typeof params === 'object') {
    const p = params as Record<string, unknown>;
    if (rpcMethod === 'tools/call') {
      toolName = typeof p.name === 'string' ? p.name : 'unknown_tool';
      argumentsJson = JSON.stringify(p.arguments ?? {});
    } else if (rpcMethod === 'resources/read') {
      toolName = typeof p.uri === 'string' ? p.uri : 'resource';
      argumentsJson = JSON.stringify({ uri: p.uri });
    } else if (rpcMethod === 'prompts/get') {
      toolName = typeof p.name === 'string' ? p.name : 'prompt';
      argumentsJson = JSON.stringify(p.arguments ?? {});
    } else {
      argumentsJson = JSON.stringify(p);
    }
  }

  return { jsonRpcId, rpcMethod, toolName, argumentsJson, params };
}

function extractMcpTextContent(result: unknown): { text: string; isError: boolean } {
  if (!result || typeof result !== 'object') {
    return { text: typeof result === 'string' ? result : JSON.stringify(result ?? ''), isError: false };
  }
  const obj = result as Record<string, unknown>;
  const isError = Boolean(obj.isError);

  if (Array.isArray(obj.content)) {
    const parts = (obj.content as Array<Record<string, unknown>>).map((item) => {
      if (item && typeof item === 'object') {
        if (typeof item.text === 'string') return item.text;
        return JSON.stringify(item);
      }
      return String(item);
    });
    return { text: parts.join('\n'), isError };
  }

  if (Array.isArray(obj.contents)) {
    const parts = (obj.contents as Array<Record<string, unknown>>).map((item) => {
      if (item && typeof item === 'object' && typeof item.text === 'string') return item.text;
      return JSON.stringify(item);
    });
    return { text: parts.join('\n'), isError };
  }

  if (Array.isArray(obj.tools)) {
    const names = (obj.tools as Array<Record<string, unknown>>)
      .map((t) => (typeof t.name === 'string' ? t.name : 'unnamed'))
      .join(', ');
    return { text: `Listed ${obj.tools.length} MCP tool(s): ${names}`, isError: false };
  }

  return { text: JSON.stringify(obj, null, 2), isError };
}

export function parseMcpResponse(body: unknown, isEventStream = false): ParsedMcpResponse {
  let payload: unknown = body;

  if (isEventStream && typeof body === 'string') {
    const parser = new IncrementalSseParser();
    const events = [...parser.push(body), ...parser.flush()];
    const jsonPayloads: unknown[] = [];
    for (const ev of events) {
      const trimmed = ev.data.trim();
      if (!trimmed || trimmed === '[DONE]') continue;
      try {
        jsonPayloads.push(JSON.parse(trimmed));
      } catch {
        // skip non-JSON SSE notifications
      }
    }
    payload =
      jsonPayloads.find(
        (p) =>
          p &&
          typeof p === 'object' &&
          ('result' in (p as Record<string, unknown>) || 'error' in (p as Record<string, unknown>)),
      ) ?? jsonPayloads[jsonPayloads.length - 1] ?? body;
  } else if (typeof body === 'string') {
    try {
      payload = JSON.parse(body);
    } catch {
      return { outputText: body, isError: false, rawJson: body };
    }
  }

  if (!payload || typeof payload !== 'object') {
    return { outputText: String(payload ?? ''), isError: false, rawJson: payload };
  }

  const obj = payload as Record<string, unknown>;
  if (obj.error && typeof obj.error === 'object') {
    const err = obj.error as Record<string, unknown>;
    const code = err.code !== undefined ? `[${String(err.code)}] ` : '';
    const msg = typeof err.message === 'string' ? err.message : JSON.stringify(err);
    return {
      outputText: '',
      isError: true,
      errorMessage: `${code}${msg}`,
      rawJson: payload,
    };
  }

  const extracted = extractMcpTextContent(obj.result);
  return {
    outputText: extracted.text,
    isError: extracted.isError,
    errorMessage: extracted.isError ? extracted.text.slice(0, 240) : undefined,
    rawJson: payload,
  };
}

export interface BuildMcpSpanInput {
  traceId: string;
  stepIndex: number;
  transport: 'http' | 'stdio';
  endpoint: string;
  statusCode: number;
  startedAt: number;
  endedAt: number;
  request: ParsedMcpRequest;
  response: ParsedMcpResponse;
  requestHeaders: Record<string, string>;
  rawRequest: unknown;
}

export function buildMcpSpan(input: BuildMcpSpanInput): Span {
  const latencyMs = Math.max(1, input.endedAt - input.startedAt);
  const label = input.request.toolName
    ? `mcp:${input.request.toolName}`
    : `mcp:${input.request.rpcMethod}`;

  const safeArgs = redactText(input.request.argumentsJson);
  const safeOutput = redactText(input.response.outputText);

  const messages: CanonicalMessage[] = [
    {
      role: 'user',
      name: input.request.rpcMethod,
      content: `${input.request.rpcMethod}${input.request.toolName ? ` -> ${input.request.toolName}` : ''}\n${safeArgs}`,
    },
  ];

  const toolCalls: CanonicalToolCall[] = input.request.toolName
    ? [
        {
          id:
            input.request.jsonRpcId !== undefined
              ? `mcp_${String(input.request.jsonRpcId)}`
              : `mcp_${randomUUID().slice(0, 8)}`,
          name: input.request.toolName,
          arguments: safeArgs,
        },
      ]
    : [];

  const promptTokens = estimateTokens(safeArgs);
  const completionTokens = estimateTokens(safeOutput);
  const mcpMeta: McpSpanMeta = {
    jsonRpcId: input.request.jsonRpcId,
    rpcMethod: input.request.rpcMethod,
    toolName: input.request.toolName,
    transport: input.transport,
    isToolError: input.response.isError,
  };

  return {
    id: `mcp_${randomUUID().slice(0, 10)}`,
    traceId: input.traceId,
    stepIndex: input.stepIndex,
    spanKind: 'mcp_tool',
    provider: 'mcp',
    model: label,
    endpoint: input.endpoint,
    method: input.transport === 'stdio' ? 'STDIO' : 'POST',
    statusCode: input.statusCode,
    status: input.statusCode >= 400 || input.response.isError ? 'error' : 'ok',
    stream: false,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    messages,
    outputText: safeOutput,
    toolCalls,
    errorMessage: input.response.errorMessage ? redactText(input.response.errorMessage) : undefined,
    metrics: {
      latencyMs,
      ttftMs: null,
      tokensPerSec: null,
      costUsd: 0,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        estimated: true,
      },
    },
    requestHeaders: input.requestHeaders,
    rawRequest: redactUnknown(input.rawRequest),
    rawResponse: redactUnknown(input.response.rawJson),
    mcpMeta,
  };
}
