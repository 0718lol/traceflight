import { randomUUID } from 'node:crypto';
import type {
  CanonicalMessage,
  ReplayRequest,
  ReplayResult,
  Span,
} from '../types/trace.js';
import { ensureUsage, parseProviderResponse } from './adapters.js';
import { buildReplayDiff } from './diff.js';
import { calculateCostUsd } from './pricing.js';
import { StreamResponseAccumulator } from './sse-parser.js';

export interface ReplayOptions {
  defaultOpenAiBaseUrl?: string;
  defaultAnthropicBaseUrl?: string;
  defaultGeminiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface StreamingReplayCallbacks {
  onReasoning?: (delta: string) => void;
  onText?: (delta: string) => void;
}

export interface CompareModelsRequest extends Omit<ReplayRequest, 'model'> {
  models: string[];
}

export interface ModelCompareEntry {
  model: string;
  ok: boolean;
  error?: string;
  result?: ReplayResult;
}

export interface ModelCompareResult {
  sourceSpanId: string;
  entries: ModelCompareEntry[];
  fastestModel?: string;
  cheapestModel?: string;
}

function applyToolOutputMocks(
  messages: CanonicalMessage[],
  mockToolOutputs?: Record<string, string>,
): { messages: CanonicalMessage[]; mutatedTools: string[] } {
  if (!mockToolOutputs || Object.keys(mockToolOutputs).length === 0) {
    return { messages, mutatedTools: [] };
  }
  const mutatedTools: string[] = [];
  const next = messages.map((msg) => {
    if (msg.role !== 'tool') return msg;
    const byId = msg.toolCallId ? mockToolOutputs[msg.toolCallId] : undefined;
    const byName = msg.name ? mockToolOutputs[msg.name] : undefined;
    const replacement = byId ?? byName;
    if (replacement !== undefined && replacement !== msg.content) {
      mutatedTools.push(msg.toolCallId ?? msg.name ?? 'tool');
      return { ...msg, content: replacement };
    }
    return msg;
  });
  return { messages: next, mutatedTools };
}

function buildMutationsList(
  source: Span,
  req: ReplayRequest,
  mutatedTools: string[],
  finalMessages: CanonicalMessage[],
): string[] {
  const mutations: string[] = [];
  const origModel = source.requestedModel ?? source.model;
  if (req.model && req.model !== origModel) {
    mutations.push(`model: ${origModel} -> ${req.model}`);
  }
  if (req.temperature !== undefined && req.temperature !== source.temperature) {
    mutations.push(`temperature: ${source.temperature ?? 'default'} -> ${req.temperature}`);
  }
  if (mutatedTools.length > 0) {
    mutations.push(`mocked tool outputs: ${mutatedTools.join(', ')}`);
  }
  if (req.messages && JSON.stringify(req.messages) !== JSON.stringify(source.messages)) {
    const origSys = source.messages.find((m) => m.role === 'system')?.content ?? '';
    const nextSys = finalMessages.find((m) => m.role === 'system')?.content ?? '';
    mutations.push(origSys !== nextSys ? 'edited system prompt' : 'edited message history');
  }
  if (mutations.length === 0) {
    mutations.push('exact step replay');
  }
  return mutations;
}

function resolveUpstreamEndpoint(
  sourceSpan: Span,
  model: string,
  req: ReplayRequest,
  options: ReplayOptions,
): { baseUrl: string; resolvedApiKey?: string } {
  const lowerModel = model.toLowerCase();
  const isDeepSeek = lowerModel.startsWith('deepseek');
  const isAnthropic = sourceSpan.provider === 'anthropic' || lowerModel.startsWith('claude');
  const isGemini = sourceSpan.provider === 'gemini' || lowerModel.startsWith('gemini');

  const baseUrl = (
    req.upstreamUrl ??
    (isAnthropic
      ? (options.defaultAnthropicBaseUrl ?? process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com')
      : isGemini
        ? (options.defaultGeminiBaseUrl ?? process.env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com')
        : isDeepSeek
          ? (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com')
          : (options.defaultOpenAiBaseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com'))
  ).replace(/\/$/, '');

  const resolvedApiKey =
    req.apiKey?.trim() ||
    (isAnthropic
      ? process.env.ANTHROPIC_API_KEY
      : isGemini
        ? process.env.GEMINI_API_KEY
        : isDeepSeek
          ? process.env.DEEPSEEK_API_KEY
          : process.env.OPENAI_API_KEY);

  return { baseUrl, resolvedApiKey };
}

function buildProviderPayload(
  source: Span,
  model: string,
  temperature: number | undefined,
  messages: CanonicalMessage[],
  stream = false,
): { provider: Span['provider']; url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const lowerModel = model.toLowerCase();
  const effectiveProvider: Span['provider'] = lowerModel.startsWith('claude')
    ? 'anthropic'
    : lowerModel.startsWith('gemini')
      ? 'gemini'
      : source.provider === 'anthropic' || source.provider === 'gemini'
        ? source.provider
        : 'openai';

  if (effectiveProvider === 'anthropic') {
    const sys = messages.find((m) => m.role === 'system')?.content;
    const conv = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content,
      }));
    return {
      provider: 'anthropic',
      url: '/v1/messages',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: {
        model,
        max_tokens: source.maxTokens ?? 1024,
        ...(sys ? { system: sys } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        messages: conv,
        stream,
      },
    };
  }

  if (effectiveProvider === 'gemini') {
    const sys = messages.find((m) => m.role === 'system')?.content;
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    return {
      provider: 'gemini',
      url: `/v1beta/models/${encodeURIComponent(model)}:${action}`,
      headers: { 'content-type': 'application/json' },
      body: {
        ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
        contents,
        ...(temperature !== undefined ? { generationConfig: { temperature } } : {}),
      },
    };
  }

  const rawReqObj =
    source.rawRequest && typeof source.rawRequest === 'object'
      ? (source.rawRequest as Record<string, unknown>)
      : {};
  const passthroughTools = Array.isArray(rawReqObj.tools) ? rawReqObj.tools : undefined;
  const passthroughToolChoice =
    rawReqObj.tool_choice !== undefined ? rawReqObj.tool_choice : undefined;
  const passthroughResponseFormat =
    rawReqObj.response_format !== undefined ? rawReqObj.response_format : undefined;

  return {
    provider: 'openai',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: {
      model,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(source.maxTokens !== undefined ? { max_tokens: source.maxTokens } : {}),
      ...(passthroughTools ? { tools: passthroughTools } : {}),
      ...(passthroughToolChoice !== undefined ? { tool_choice: passthroughToolChoice } : {}),
      ...(passthroughResponseFormat !== undefined
        ? { response_format: passthroughResponseFormat }
        : {}),
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      messages: messages.map((m) => {
        const base: Record<string, unknown> = { role: m.role, content: m.content };
        if (m.name) base.name = m.name;
        if (m.toolCallId) base.tool_call_id = m.toolCallId;
        if (m.toolCalls && m.toolCalls.length > 0) {
          base.tool_calls = m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          }));
        }
        return base;
      }),
    },
  };
}

/**
 * 100% Real Time-Travel Replay against upstream LLM providers (zero fake simulation).
 * Uses either an explicitly supplied API key/upstreamUrl or the user's local provider env var.
 */
export async function executeTimeTravelReplay(
  sourceSpan: Span,
  req: ReplayRequest,
  options: ReplayOptions = {},
): Promise<ReplayResult> {
  const model = req.model?.trim() || sourceSpan.requestedModel || sourceSpan.model;
  const temperature = req.temperature ?? sourceSpan.temperature;
  const baseMessages = req.messages ?? sourceSpan.messages;
  const { messages: finalMessages, mutatedTools } = applyToolOutputMocks(
    baseMessages,
    req.mockToolOutputs,
  );
  const mutations = buildMutationsList(sourceSpan, req, mutatedTools, finalMessages);

  const { baseUrl, resolvedApiKey } = resolveUpstreamEndpoint(sourceSpan, model, req, options);
  if (!resolvedApiKey && !req.upstreamUrl && !options.fetchImpl) {
    throw new Error(
      `No API key found for "${model}". Pass apiKey in the Replay form or set OPENAI_API_KEY / ANTHROPIC_API_KEY / DEEPSEEK_API_KEY / GEMINI_API_KEY in your environment.`,
    );
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const payload = buildProviderPayload(sourceSpan, model, temperature, finalMessages, false);
  const headers: Record<string, string> = { ...payload.headers };
  if (resolvedApiKey) {
    if (payload.provider === 'anthropic') headers['x-api-key'] = resolvedApiKey;
    else if (payload.provider === 'gemini') headers['x-goog-api-key'] = resolvedApiKey;
    else headers['authorization'] = `Bearer ${resolvedApiKey}`;
  }

  const startedAt = Date.now();
  const response = await fetchFn(`${baseUrl}${payload.url}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload.body),
  });
  const endedAt = Date.now();
  const textBody = await response.text();
  let jsonBody: unknown = textBody;
  try {
    jsonBody = JSON.parse(textBody);
  } catch {
    // keep raw text
  }

  const parsed = parseProviderResponse(payload.provider, jsonBody, response.status);
  const usage = ensureUsage(parsed.usage, finalMessages, parsed.outputText, parsed.toolCalls);
  const latencyMs = Math.max(1, endedAt - startedAt);
  const finalModel = parsed.model ?? model;

  const replayedSpan: Span = {
    id: `replay_${randomUUID().slice(0, 10)}`,
    traceId: sourceSpan.traceId,
    parentSpanId: sourceSpan.id,
    stepIndex: sourceSpan.stepIndex,
    provider: payload.provider,
    model: finalModel,
    requestedModel: model,
    endpoint: payload.url,
    method: 'POST',
    statusCode: response.status,
    status: response.status >= 400 ? 'error' : 'replayed',
    stream: false,
    startedAt,
    endedAt,
    temperature,
    maxTokens: sourceSpan.maxTokens,
    messages: finalMessages,
    reasoningText: parsed.reasoningText,
    outputText: parsed.outputText,
    toolCalls: parsed.toolCalls,
    errorMessage: parsed.errorMessage,
    metrics: {
      latencyMs,
      ttftMs: null,
      tokensPerSec:
        usage.completionTokens > 0
          ? Number((usage.completionTokens / (latencyMs / 1000)).toFixed(1))
          : null,
      costUsd: calculateCostUsd(finalModel, usage),
      usage,
    },
    requestHeaders: { 'content-type': 'application/json' },
    rawRequest: payload.body,
    rawResponse: jsonBody,
    replayMeta: {
      sourceSpanId: sourceSpan.id,
      mode: 'live',
      mutations,
    },
  };

  return {
    originalSpan: sourceSpan,
    replayedSpan,
    diff: buildReplayDiff(sourceSpan, replayedSpan),
  };
}

/**
 * 100% Real Streaming SSE Time-Travel Replay: streams reasoning & text tokens
 * token-by-token from upstream while capturing exact TTFT and computing ReplayDiff.
 */
export async function executeStreamingTimeTravelReplay(
  sourceSpan: Span,
  req: ReplayRequest,
  callbacks: StreamingReplayCallbacks = {},
  options: ReplayOptions = {},
): Promise<ReplayResult> {
  const model = req.model?.trim() || sourceSpan.requestedModel || sourceSpan.model;
  const temperature = req.temperature ?? sourceSpan.temperature;
  const baseMessages = req.messages ?? sourceSpan.messages;
  const { messages: finalMessages, mutatedTools } = applyToolOutputMocks(
    baseMessages,
    req.mockToolOutputs,
  );
  const mutations = buildMutationsList(sourceSpan, req, mutatedTools, finalMessages);

  const { baseUrl, resolvedApiKey } = resolveUpstreamEndpoint(sourceSpan, model, req, options);
  if (!resolvedApiKey && !req.upstreamUrl && !options.fetchImpl) {
    throw new Error(
      `No API key found for "${model}". Pass apiKey in the Replay form or set OPENAI_API_KEY / ANTHROPIC_API_KEY / DEEPSEEK_API_KEY / GEMINI_API_KEY in your environment.`,
    );
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const payload = buildProviderPayload(sourceSpan, model, temperature, finalMessages, true);
  const headers: Record<string, string> = { ...payload.headers };
  if (resolvedApiKey) {
    if (payload.provider === 'anthropic') headers['x-api-key'] = resolvedApiKey;
    else if (payload.provider === 'gemini') headers['x-goog-api-key'] = resolvedApiKey;
    else headers['authorization'] = `Bearer ${resolvedApiKey}`;
  }

  const startedAt = Date.now();
  const response = await fetchFn(`${baseUrl}${payload.url}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload.body),
  });

  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok || !contentType.toLowerCase().includes('text/event-stream') || !response.body) {
    const endedAt = Date.now();
    const rawText = await response.text();
    let jsonBody: unknown = rawText;
    try {
      jsonBody = JSON.parse(rawText);
    } catch {
      // keep raw
    }
    const parsed = parseProviderResponse(payload.provider, jsonBody, response.status);
    if (parsed.reasoningText) callbacks.onReasoning?.(parsed.reasoningText);
    if (parsed.outputText) callbacks.onText?.(parsed.outputText);
    const usage = ensureUsage(parsed.usage, finalMessages, parsed.outputText, parsed.toolCalls);
    const latencyMs = Math.max(1, endedAt - startedAt);
    const finalModel = parsed.model ?? model;
    const replayedSpan: Span = {
      id: `replay_${randomUUID().slice(0, 10)}`,
      traceId: sourceSpan.traceId,
      parentSpanId: sourceSpan.id,
      stepIndex: sourceSpan.stepIndex,
      provider: payload.provider,
      model: finalModel,
      requestedModel: model,
      endpoint: payload.url,
      method: 'POST',
      statusCode: response.status,
      status: response.status >= 400 ? 'error' : 'replayed',
      stream: false,
      startedAt,
      endedAt,
      temperature,
      maxTokens: sourceSpan.maxTokens,
      messages: finalMessages,
      reasoningText: parsed.reasoningText,
      outputText: parsed.outputText,
      toolCalls: parsed.toolCalls,
      errorMessage: parsed.errorMessage,
      metrics: {
        latencyMs,
        ttftMs: null,
        tokensPerSec:
          usage.completionTokens > 0
            ? Number((usage.completionTokens / (latencyMs / 1000)).toFixed(1))
            : null,
        costUsd: calculateCostUsd(finalModel, usage),
        usage,
      },
      requestHeaders: { 'content-type': 'application/json' },
      rawRequest: payload.body,
      rawResponse: jsonBody,
      replayMeta: { sourceSpanId: sourceSpan.id, mode: 'live', mutations },
    };
    return {
      originalSpan: sourceSpan,
      replayedSpan,
      diff: buildReplayDiff(sourceSpan, replayedSpan),
    };
  }

  const accumulator = new StreamResponseAccumulator(payload.provider);
  const decoder = new TextDecoder('utf-8');
  let emittedTextLen = 0;
  let emittedReasoningLen = 0;

  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunkText = decoder.decode(value, { stream: true });
      accumulator.ingestChunk(chunkText, Date.now());

      const snapshot = accumulator.peek();
      if (snapshot.reasoningText.length > emittedReasoningLen) {
        callbacks.onReasoning?.(snapshot.reasoningText.slice(emittedReasoningLen));
        emittedReasoningLen = snapshot.reasoningText.length;
      }
      if (snapshot.outputText.length > emittedTextLen) {
        callbacks.onText?.(snapshot.outputText.slice(emittedTextLen));
        emittedTextLen = snapshot.outputText.length;
      }
    }
  } finally {
    reader.releaseLock();
  }

  const tail = decoder.decode();
  if (tail) accumulator.ingestChunk(tail, Date.now());

  const endedAt = Date.now();
  const finalStream = accumulator.finalize(endedAt);
  const finalModel = finalStream.model ?? model;
  const latencyMs = Math.max(1, endedAt - startedAt);
  const ttftMs =
    finalStream.firstTokenAtMs !== null
      ? Math.max(1, finalStream.firstTokenAtMs - startedAt)
      : null;
  const usage = ensureUsage(
    finalStream.usage,
    finalMessages,
    `${finalStream.reasoningText ?? ''}${finalStream.outputText}`,
    finalStream.toolCalls,
  );

  const replayedSpan: Span = {
    id: `replay_${randomUUID().slice(0, 10)}`,
    traceId: sourceSpan.traceId,
    parentSpanId: sourceSpan.id,
    stepIndex: sourceSpan.stepIndex,
    provider: payload.provider,
    model: finalModel,
    requestedModel: model,
    endpoint: payload.url,
    method: 'POST',
    statusCode: response.status,
    status: 'replayed',
    stream: true,
    startedAt,
    endedAt,
    temperature,
    maxTokens: sourceSpan.maxTokens,
    messages: finalMessages,
    reasoningText: finalStream.reasoningText,
    outputText: finalStream.outputText,
    toolCalls: finalStream.toolCalls,
    metrics: {
      latencyMs,
      ttftMs,
      tokensPerSec:
        usage.completionTokens > 0
          ? Number((usage.completionTokens / (latencyMs / 1000)).toFixed(1))
          : null,
      costUsd: calculateCostUsd(finalModel, usage),
      usage,
    },
    requestHeaders: { 'content-type': 'application/json' },
    rawRequest: payload.body,
    rawResponse: { streamed: true, chunkSampleCount: finalStream.rawChunks.length },
    replayMeta: { sourceSpanId: sourceSpan.id, mode: 'live', mutations },
  };

  return {
    originalSpan: sourceSpan,
    replayedSpan,
    diff: buildReplayDiff(sourceSpan, replayedSpan),
  };
}

export async function executeParallelModelCompare(
  sourceSpan: Span,
  req: CompareModelsRequest,
  options: ReplayOptions = {},
): Promise<ModelCompareResult> {
  const uniqueModels = [...new Set(req.models.map((m) => m.trim()).filter(Boolean))].slice(0, 5);
  if (uniqueModels.length === 0) {
    throw new Error('At least one candidate model is required for A/B comparison');
  }

  const settled = await Promise.allSettled(
    uniqueModels.map((model) =>
      executeTimeTravelReplay(sourceSpan, { ...req, model }, options),
    ),
  );

  const entries: ModelCompareEntry[] = settled.map((item, idx) => {
    const model = uniqueModels[idx]!;
    if (item.status === 'fulfilled') {
      return { model, ok: true, result: item.value };
    }
    return {
      model,
      ok: false,
      error: item.reason instanceof Error ? item.reason.message : String(item.reason),
    };
  });

  const successful = entries.filter((e) => e.ok && e.result && e.result.replayedSpan.status !== 'error');
  const fastest = successful.reduce<ModelCompareEntry | undefined>(
    (best, cur) =>
      !best || cur.result!.replayedSpan.metrics.latencyMs < best.result!.replayedSpan.metrics.latencyMs
        ? cur
        : best,
    undefined,
  );
  const cheapest = successful.reduce<ModelCompareEntry | undefined>(
    (best, cur) =>
      !best || cur.result!.replayedSpan.metrics.costUsd < best.result!.replayedSpan.metrics.costUsd
        ? cur
        : best,
    undefined,
  );

  return {
    sourceSpanId: sourceSpan.id,
    entries,
    fastestModel: fastest?.model,
    cheapestModel: cheapest?.model,
  };
}
