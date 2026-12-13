import { randomUUID } from 'node:crypto';
import type {
  CanonicalMessage,
  CanonicalToolCall,
  ReplayRequest,
  ReplayResult,
  Span,
} from '../types/trace.js';
import { ensureUsage, parseProviderResponse } from './adapters.js';
import { buildReplayDiff } from './diff.js';
import { calculateCostUsd, estimateTokens } from './pricing.js';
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
  if (req.model && req.model !== source.model) {
    mutations.push(`model: ${source.model} -> ${req.model}`);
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
    if (origSys !== nextSys) {
      mutations.push('edited system prompt');
    } else {
      mutations.push('edited message history');
    }
  }
  if (mutations.length === 0) {
    mutations.push('exact step replay');
  }
  return mutations;
}

/**
 * Deterministic offline Time-Travel simulator so users and interviewers can test
 * prompt fixes, model switches, and mocked tool outputs with zero API keys.
 */
function simulateMockReplay(
  source: Span,
  model: string,
  messages: CanonicalMessage[],
  mutations: string[],
): { outputText: string; toolCalls: CanonicalToolCall[]; latencyMs: number; ttftMs: number } {
  const sysPrompt = messages.find((m) => m.role === 'system')?.content.toLowerCase() ?? '';
  const hasLoopGuard =
    sysPrompt.includes('never repeat') ||
    sysPrompt.includes('do not repeat') ||
    sysPrompt.includes('max 1 retry') ||
    sysPrompt.includes('stop retrying') ||
    sysPrompt.includes('escalate') ||
    sysPrompt.includes('不要重复') ||
    sysPrompt.includes('停止重试');

  const toolMessages = messages.filter((m) => m.role === 'tool');
  const lastToolMsg = toolMessages[toolMessages.length - 1];
  const toolMocked = mutations.some((m) => m.startsWith('mocked tool outputs'));
  const switchedToFasterModel =
    model.includes('mini') || model.includes('flash') || model.includes('haiku');

  let outputText = '';
  let toolCalls: CanonicalToolCall[] = [];

  if (toolMocked && lastToolMsg) {
    outputText =
      `Verified mocked tool result (${lastToolMsg.name ?? lastToolMsg.toolCallId ?? 'tool'}).\n` +
      `Root cause resolved without further tool retries. Returning final answer directly to the user:\n` +
      `Summary: ${lastToolMsg.content.slice(0, 220)}`;
  } else if (hasLoopGuard && source.toolCalls.length > 0) {
    const toolName = source.toolCalls[0]?.name ?? 'tool';
    outputText =
      `[Loop Guard Triggered] Previous call to \`${toolName}\` already returned an empty/error payload.\n` +
      `Instead of repeating the identical tool invocation, escalating gracefully with a clear action plan for the user.`;
  } else if (source.errorMessage) {
    outputText =
      `Recovered on replay (${model}): Validated input schema and produced a clean structured response without upstream error.`;
  } else if (source.toolCalls.length > 0 && mutations.includes('edited system prompt')) {
    outputText =
      `Applied updated system instructions under ${model}.\n` +
      `Skipped redundant tool call and synthesized the answer directly from existing conversation context.`;
  } else {
    outputText = source.outputText
      ? `${source.outputText}\n\n[Replayed via ${model} — ${mutations.join('; ')}]`
      : `Completed step replay on ${model} (${mutations.join('; ')}).`;
    toolCalls = source.toolCalls;
  }

  const baseLatency = Math.max(180, Math.round(source.metrics.latencyMs * (switchedToFasterModel ? 0.42 : 0.65)));
  const ttftMs = Math.max(85, Math.round(baseLatency * 0.28));

  return { outputText, toolCalls, latencyMs: baseLatency, ttftMs };
}

function buildProviderPayload(
  source: Span,
  model: string,
  temperature: number | undefined,
  messages: CanonicalMessage[],
  stream = false,
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  if (source.provider === 'anthropic') {
    const sys = messages.find((m) => m.role === 'system')?.content;
    const conv = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content,
      }));
    return {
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

  if (source.provider === 'gemini') {
    const sys = messages.find((m) => m.role === 'system')?.content;
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    return {
      url: `/v1beta/models/${encodeURIComponent(model)}:${action}`,
      headers: { 'content-type': 'application/json' },
      body: {
        ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
        contents,
        ...(temperature !== undefined ? { generationConfig: { temperature } } : {}),
      },
    };
  }

  // OpenAI-compatible (preserving original tools / tool_choice / response_format schemas)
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

  const requestedMode = req.mode ?? (req.apiKey || req.upstreamUrl ? 'live' : 'mock');
  const startedAt = Date.now();

  let replayedSpan: Span;

  if (requestedMode === 'live') {
    const fetchFn = options.fetchImpl ?? fetch;
    const payload = buildProviderPayload(sourceSpan, model, temperature, finalMessages);

    const defaultOpenAiOrDeepSeek = model.toLowerCase().startsWith('deepseek')
      ? (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com')
      : (options.defaultOpenAiBaseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com');

    const baseUrl = (
      req.upstreamUrl ??
      (sourceSpan.provider === 'anthropic'
        ? (options.defaultAnthropicBaseUrl ?? 'https://api.anthropic.com')
        : sourceSpan.provider === 'gemini'
          ? (options.defaultGeminiBaseUrl ?? 'https://generativelanguage.googleapis.com')
          : defaultOpenAiOrDeepSeek)
    ).replace(/\/$/, '');

    const headers: Record<string, string> = { ...payload.headers };
    if (req.apiKey) {
      if (sourceSpan.provider === 'anthropic') {
        headers['x-api-key'] = req.apiKey;
      } else if (sourceSpan.provider === 'gemini') {
        headers['x-goog-api-key'] = req.apiKey;
      } else {
        headers['authorization'] = `Bearer ${req.apiKey}`;
      }
    }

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
      // keep raw string
    }

    const parsed = parseProviderResponse(sourceSpan.provider, jsonBody, response.status);
    const usage = ensureUsage(parsed.usage, finalMessages, parsed.outputText, parsed.toolCalls);
    const latencyMs = Math.max(1, endedAt - startedAt);
    const costUsd = calculateCostUsd(parsed.model ?? model, usage);

    replayedSpan = {
      id: `replay_${randomUUID().slice(0, 10)}`,
      traceId: sourceSpan.traceId,
      parentSpanId: sourceSpan.id,
      stepIndex: sourceSpan.stepIndex,
      provider: sourceSpan.provider,
      model: parsed.model ?? model,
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
        costUsd,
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
  } else {
    const sim = simulateMockReplay(sourceSpan, model, finalMessages, mutations);
    const promptText = finalMessages.map((m) => `${m.role}:${m.content}`).join('\n');
    const promptTokens = estimateTokens(promptText);
    const completionTokens = estimateTokens(
      `${sim.outputText}${sim.toolCalls.length ? JSON.stringify(sim.toolCalls) : ''}`,
    );
    const usage = {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      estimated: true,
    };
    const costUsd = calculateCostUsd(model, usage);
    const endedAt = startedAt + sim.latencyMs;

    replayedSpan = {
      id: `replay_${randomUUID().slice(0, 10)}`,
      traceId: sourceSpan.traceId,
      parentSpanId: sourceSpan.id,
      stepIndex: sourceSpan.stepIndex,
      provider: sourceSpan.provider,
      model,
      endpoint: sourceSpan.endpoint,
      method: 'POST',
      statusCode: 200,
      status: 'replayed',
      stream: false,
      startedAt,
      endedAt,
      temperature,
      maxTokens: sourceSpan.maxTokens,
      messages: finalMessages,
      outputText: sim.outputText,
      toolCalls: sim.toolCalls,
      metrics: {
        latencyMs: sim.latencyMs,
        ttftMs: sim.ttftMs,
        tokensPerSec: Number((completionTokens / (sim.latencyMs / 1000)).toFixed(1)),
        costUsd,
        usage,
      },
      requestHeaders: { 'x-traceflight-replay-mode': 'mock' },
      rawRequest: { model, temperature, messages: finalMessages },
      rawResponse: { simulated: true, outputText: sim.outputText, toolCalls: sim.toolCalls },
      replayMeta: {
        sourceSpanId: sourceSpan.id,
        mode: 'mock',
        mutations,
      },
    };
  }

  return {
    originalSpan: sourceSpan,
    replayedSpan,
    diff: buildReplayDiff(sourceSpan, replayedSpan),
  };
}

/**
 * Streaming SSE Time-Travel Replay: streams real-time reasoning & output tokens
 * from upstream (or deterministic chunked simulation in mock mode) while measuring
 * exact TTFT and returning the full ReplayResult + diff upon completion.
 */
export async function executeStreamingTimeTravelReplay(
  sourceSpan: Span,
  req: ReplayRequest,
  callbacks: StreamingReplayCallbacks = {},
  options: ReplayOptions = {},
): Promise<ReplayResult> {
  const requestedMode = req.mode ?? (req.apiKey || req.upstreamUrl ? 'live' : 'mock');
  if (requestedMode !== 'live') {
    const result = await executeTimeTravelReplay(sourceSpan, { ...req, mode: 'mock' }, options);
    const words = result.replayedSpan.outputText.split(/(\s+)/);
    for (const part of words) {
      if (part) callbacks.onText?.(part);
    }
    return result;
  }

  const model = req.model?.trim() || sourceSpan.requestedModel || sourceSpan.model;
  const temperature = req.temperature ?? sourceSpan.temperature;
  const baseMessages = req.messages ?? sourceSpan.messages;
  const { messages: finalMessages, mutatedTools } = applyToolOutputMocks(
    baseMessages,
    req.mockToolOutputs,
  );
  const mutations = buildMutationsList(sourceSpan, req, mutatedTools, finalMessages);

  const fetchFn = options.fetchImpl ?? fetch;
  const payload = buildProviderPayload(sourceSpan, model, temperature, finalMessages, true);
  const defaultOpenAiOrDeepSeek = model.toLowerCase().startsWith('deepseek')
    ? (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com')
    : (options.defaultOpenAiBaseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com');

  const baseUrl = (
    req.upstreamUrl ??
    (sourceSpan.provider === 'anthropic'
      ? (options.defaultAnthropicBaseUrl ?? 'https://api.anthropic.com')
      : sourceSpan.provider === 'gemini'
        ? (options.defaultGeminiBaseUrl ?? 'https://generativelanguage.googleapis.com')
        : defaultOpenAiOrDeepSeek)
  ).replace(/\/$/, '');

  const headers: Record<string, string> = { ...payload.headers };
  if (req.apiKey) {
    if (sourceSpan.provider === 'anthropic') headers['x-api-key'] = req.apiKey;
    else if (sourceSpan.provider === 'gemini') headers['x-goog-api-key'] = req.apiKey;
    else headers['authorization'] = `Bearer ${req.apiKey}`;
  }

  const startedAt = Date.now();
  const response = await fetchFn(`${baseUrl}${payload.url}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload.body),
  });

  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok || !contentType.toLowerCase().includes('text/event-stream') || !response.body) {
    // Graceful fallback for error payloads or non-SSE responses
    const endedAt = Date.now();
    const rawText = await response.text();
    let jsonBody: unknown = rawText;
    try {
      jsonBody = JSON.parse(rawText);
    } catch {
      // keep raw
    }
    const parsed = parseProviderResponse(sourceSpan.provider, jsonBody, response.status);
    if (parsed.reasoningText) callbacks.onReasoning?.(parsed.reasoningText);
    if (parsed.outputText) callbacks.onText?.(parsed.outputText);
    const usage = ensureUsage(parsed.usage, finalMessages, parsed.outputText, parsed.toolCalls);
    const latencyMs = Math.max(1, endedAt - startedAt);
    const replayedSpan: Span = {
      id: `replay_${randomUUID().slice(0, 10)}`,
      traceId: sourceSpan.traceId,
      parentSpanId: sourceSpan.id,
      stepIndex: sourceSpan.stepIndex,
      provider: sourceSpan.provider,
      model: parsed.model ?? model,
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
        costUsd: calculateCostUsd(parsed.model ?? model, usage),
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

  const accumulator = new StreamResponseAccumulator(sourceSpan.provider);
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

      // Emit incremental reasoning & text deltas non-destructively for live Studio streaming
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
    provider: sourceSpan.provider,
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

/**
 * Parallel Multi-Model A/B Replay Arena: replays the exact same captured Agent step
 * concurrently across up to 5 candidate models and ranks them by latency and USD cost.
 */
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

  const successful = entries.filter((e) => e.ok && e.result);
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
