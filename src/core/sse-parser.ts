import type { CanonicalToolCall, ProviderKind, TokenUsage } from '../types/trace.js';

export interface SseEvent {
  event?: string;
  data: string;
}

/**
 * Incremental, chunk-boundary-safe Server-Sent Events (SSE) parser.
 * Properly handles CRLF/LF delimiters and events split across arbitrary TCP packets.
 */
export class IncrementalSseParser {
  private buffer = '';

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];

    // Split on blank line (\r\n\r\n or \n\n)
    let boundary = this.findNextBoundary();
    while (boundary !== null) {
      const rawBlock = this.buffer.slice(0, boundary.index);
      this.buffer = this.buffer.slice(boundary.index + boundary.length);
      const parsed = this.parseBlock(rawBlock);
      if (parsed) {
        events.push(parsed);
      }
      boundary = this.findNextBoundary();
    }

    return events;
  }

  flush(): SseEvent[] {
    if (!this.buffer.trim()) {
      this.buffer = '';
      return [];
    }
    const parsed = this.parseBlock(this.buffer);
    this.buffer = '';
    return parsed ? [parsed] : [];
  }

  private findNextBoundary(): { index: number; length: number } | null {
    const lfIdx = this.buffer.indexOf('\n\n');
    const crlfIdx = this.buffer.indexOf('\r\n\r\n');

    if (lfIdx === -1 && crlfIdx === -1) return null;
    if (lfIdx === -1) return { index: crlfIdx, length: 4 };
    if (crlfIdx === -1) return { index: lfIdx, length: 2 };
    return lfIdx < crlfIdx ? { index: lfIdx, length: 2 } : { index: crlfIdx, length: 4 };
  }

  private parseBlock(block: string): SseEvent | null {
    const lines = block.split(/\r?\n/);
    let eventName: string | undefined;
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      const colonIdx = line.indexOf(':');
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
      if (field === 'event') {
        eventName = value;
      } else if (field === 'data') {
        dataLines.push(value);
      }
    }

    if (dataLines.length === 0) return null;
    return {
      event: eventName,
      data: dataLines.join('\n'),
    };
  }
}

export interface StreamAccumulatorResult {
  model?: string;
  reasoningText?: string;
  outputText: string;
  toolCalls: CanonicalToolCall[];
  usage?: TokenUsage;
  firstTokenAtMs: number | null;
  rawChunks: unknown[];
}

interface PartialToolCall {
  id: string;
  name: string;
  arguments: string;
}

/**
 * Reconstructs a complete canonical assistant response (text, reasoning, tool_calls, usage, TTFT)
 * from provider-specific SSE streams without buffering or delaying downstream delivery.
 */
export class StreamResponseAccumulator {
  private readonly parser = new IncrementalSseParser();
  private readonly provider: ProviderKind;
  private model?: string;
  private reasoningParts: string[] = [];
  private outputParts: string[] = [];
  private toolCallMap = new Map<number, PartialToolCall>();
  private usage?: TokenUsage;
  private firstTokenAtMs: number | null = null;
  private rawChunks: unknown[] = [];

  constructor(provider: ProviderKind) {
    this.provider = provider;
  }

  ingestChunk(utf8Chunk: string, nowMs: number = Date.now()): void {
    const events = this.parser.push(utf8Chunk);
    for (const ev of events) {
      this.handleEvent(ev, nowMs);
    }
  }

  /** Non-destructive snapshot of accumulated reasoning & text so far (does not flush SSE buffer). */
  peek(): { reasoningText: string; outputText: string } {
    return {
      reasoningText: this.reasoningParts.join(''),
      outputText: this.outputParts.join(''),
    };
  }

  finalize(nowMs: number = Date.now()): StreamAccumulatorResult {
    for (const ev of this.parser.flush()) {
      this.handleEvent(ev, nowMs);
    }

    const toolCalls: CanonicalToolCall[] = Array.from(this.toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
        name: tc.name,
        arguments: tc.arguments,
      }));

    const reasoningText = this.reasoningParts.join('');
    return {
      model: this.model,
      reasoningText: reasoningText || undefined,
      outputText: this.outputParts.join(''),
      toolCalls,
      usage: this.usage,
      firstTokenAtMs: this.firstTokenAtMs,
      rawChunks: this.rawChunks,
    };
  }

  private markFirstToken(nowMs: number): void {
    if (this.firstTokenAtMs === null) {
      this.firstTokenAtMs = nowMs;
    }
  }

  private handleEvent(ev: SseEvent, nowMs: number): void {
    const payload = ev.data.trim();
    if (!payload || payload === '[DONE]') return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return;
    }

    // Keep bounded sample of raw chunks for debugging inspection
    if (this.rawChunks.length < 200) {
      this.rawChunks.push(parsed);
    }

    if (this.provider === 'anthropic') {
      this.handleAnthropicChunk(parsed, nowMs);
    } else if (this.provider === 'gemini') {
      this.handleGeminiChunk(parsed, nowMs);
    } else {
      this.handleOpenAiChunk(parsed, nowMs);
    }
  }

  private handleOpenAiChunk(chunk: Record<string, unknown>, nowMs: number): void {
    if (typeof chunk.model === 'string') {
      this.model = chunk.model;
    }

    // OpenAI Responses API SSE event format
    const eventType = chunk.type;
    if (eventType === 'response.output_text.delta' && typeof chunk.delta === 'string') {
      this.markFirstToken(nowMs);
      this.outputParts.push(chunk.delta);
      return;
    }
    if (eventType === 'response.reasoning_summary_text.delta' && typeof chunk.delta === 'string') {
      this.markFirstToken(nowMs);
      this.reasoningParts.push(chunk.delta);
      return;
    }
    if (eventType === 'response.output_item.added') {
      const item = chunk.item as Record<string, unknown> | undefined;
      if (item?.type === 'function_call') {
        const idx = typeof chunk.output_index === 'number' ? chunk.output_index : this.toolCallMap.size;
        this.markFirstToken(nowMs);
        this.toolCallMap.set(idx, {
          id: typeof item.call_id === 'string' ? item.call_id : `resp_call_${idx}`,
          name: typeof item.name === 'string' ? item.name : '',
          arguments: typeof item.arguments === 'string' ? item.arguments : '',
        });
      }
      return;
    }
    if (eventType === 'response.function_call_arguments.delta' && typeof chunk.delta === 'string') {
      const idx = typeof chunk.output_index === 'number' ? chunk.output_index : 0;
      const existing = this.toolCallMap.get(idx) ?? { id: `resp_call_${idx}`, name: '', arguments: '' };
      existing.arguments += chunk.delta;
      this.toolCallMap.set(idx, existing);
      this.markFirstToken(nowMs);
      return;
    }
    if (eventType === 'response.completed') {
      const resp = chunk.response as Record<string, unknown> | undefined;
      if (typeof resp?.model === 'string') this.model = resp.model;
      const ru = resp?.usage as Record<string, unknown> | undefined;
      if (ru && typeof ru.input_tokens === 'number') {
        const promptTokens = ru.input_tokens;
        const completionTokens = typeof ru.output_tokens === 'number' ? ru.output_tokens : 0;
        const inputDetails = ru.input_tokens_details as Record<string, unknown> | undefined;
        const cachedTokens =
          typeof inputDetails?.cached_tokens === 'number' ? inputDetails.cached_tokens : undefined;
        this.usage = {
          promptTokens,
          completionTokens,
          totalTokens:
            typeof ru.total_tokens === 'number' ? ru.total_tokens : promptTokens + completionTokens,
          cachedTokens,
        };
      }
      return;
    }

    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    const firstChoice = choices[0] as Record<string, unknown> | undefined;
    const delta = firstChoice?.delta as Record<string, unknown> | undefined;

    if (delta) {
      // DeepSeek Reasoner & OpenAI-compatible reasoning_content deltas
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        this.markFirstToken(nowMs);
        this.reasoningParts.push(delta.reasoning_content);
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        this.markFirstToken(nowMs);
        this.outputParts.push(delta.content);
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const item of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = typeof item.index === 'number' ? item.index : 0;
          const existing = this.toolCallMap.get(idx) ?? { id: '', name: '', arguments: '' };
          if (typeof item.id === 'string' && item.id) {
            existing.id = item.id;
          }
          const fn = item.function as Record<string, unknown> | undefined;
          if (fn) {
            if (typeof fn.name === 'string' && fn.name) {
              existing.name += fn.name;
              this.markFirstToken(nowMs);
            }
            if (typeof fn.arguments === 'string' && fn.arguments) {
              existing.arguments += fn.arguments;
              this.markFirstToken(nowMs);
            }
          }
          this.toolCallMap.set(idx, existing);
        }
      }
    }

    const usage = chunk.usage as Record<string, unknown> | undefined;
    if (usage && typeof usage.prompt_tokens === 'number') {
      const promptTokens = usage.prompt_tokens;
      const completionTokens =
        typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0;
      const totalTokens =
        typeof usage.total_tokens === 'number'
          ? usage.total_tokens
          : promptTokens + completionTokens;
      const promptDetails = usage.prompt_tokens_details as Record<string, unknown> | undefined;
      const cachedTokens =
        typeof promptDetails?.cached_tokens === 'number'
          ? promptDetails.cached_tokens
          : typeof usage.prompt_cache_hit_tokens === 'number'
            ? usage.prompt_cache_hit_tokens
            : undefined;
      this.usage = { promptTokens, completionTokens, totalTokens, cachedTokens };
    }
  }

  private handleAnthropicChunk(chunk: Record<string, unknown>, nowMs: number): void {
    const type = chunk.type;
    if (type === 'message_start') {
      const msg = chunk.message as Record<string, unknown> | undefined;
      if (typeof msg?.model === 'string') {
        this.model = msg.model;
      }
      const u = msg?.usage as Record<string, unknown> | undefined;
      if (u && typeof u.input_tokens === 'number') {
        const promptTokens = u.input_tokens;
        const completionTokens = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
        const cachedTokens =
          typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : undefined;
        this.usage = {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          cachedTokens,
        };
      }
    } else if (type === 'content_block_start') {
      const idx = typeof chunk.index === 'number' ? chunk.index : 0;
      const block = chunk.content_block as Record<string, unknown> | undefined;
      if (block?.type === 'tool_use') {
        this.markFirstToken(nowMs);
        this.toolCallMap.set(idx, {
          id: typeof block.id === 'string' ? block.id : `toolu_${idx}`,
          name: typeof block.name === 'string' ? block.name : '',
          arguments: '',
        });
      }
    } else if (type === 'content_block_delta') {
      const idx = typeof chunk.index === 'number' ? chunk.index : 0;
      const delta = chunk.delta as Record<string, unknown> | undefined;
      if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        this.markFirstToken(nowMs);
        this.reasoningParts.push(delta.thinking);
      } else if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        this.markFirstToken(nowMs);
        this.outputParts.push(delta.text);
      } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        this.markFirstToken(nowMs);
        const existing = this.toolCallMap.get(idx) ?? {
          id: `toolu_${idx}`,
          name: '',
          arguments: '',
        };
        existing.arguments += delta.partial_json;
        this.toolCallMap.set(idx, existing);
      }
    } else if (type === 'message_delta') {
      const u = chunk.usage as Record<string, unknown> | undefined;
      if (u && typeof u.output_tokens === 'number') {
        const promptTokens = this.usage?.promptTokens ?? 0;
        const completionTokens = u.output_tokens;
        this.usage = {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          cachedTokens: this.usage?.cachedTokens,
        };
      }
    }
  }

  private handleGeminiChunk(chunk: Record<string, unknown>, nowMs: number): void {
    const candidates = Array.isArray(chunk.candidates) ? chunk.candidates : [];
    const first = candidates[0] as Record<string, unknown> | undefined;
    const content = first?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as Record<string, unknown>;
      if (typeof part.text === 'string' && part.text.length > 0) {
        this.markFirstToken(nowMs);
        this.outputParts.push(part.text);
      } else if (part.functionCall && typeof part.functionCall === 'object') {
        this.markFirstToken(nowMs);
        const fc = part.functionCall as Record<string, unknown>;
        const idx = this.toolCallMap.size;
        this.toolCallMap.set(idx, {
          id: `gemini_call_${idx}`,
          name: typeof fc.name === 'string' ? fc.name : 'unknown_function',
          arguments: JSON.stringify(fc.args ?? {}),
        });
      }
    }

    const usageMeta = chunk.usageMetadata as Record<string, unknown> | undefined;
    if (usageMeta && typeof usageMeta.promptTokenCount === 'number') {
      const promptTokens = usageMeta.promptTokenCount;
      const completionTokens =
        typeof usageMeta.candidatesTokenCount === 'number' ? usageMeta.candidatesTokenCount : 0;
      const totalTokens =
        typeof usageMeta.totalTokenCount === 'number'
          ? usageMeta.totalTokenCount
          : promptTokens + completionTokens;
      const cachedTokens =
        typeof usageMeta.cachedContentTokenCount === 'number'
          ? usageMeta.cachedContentTokenCount
          : undefined;
      this.usage = { promptTokens, completionTokens, totalTokens, cachedTokens };
    }
  }
}
