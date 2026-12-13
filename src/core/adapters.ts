import type {
  CanonicalMessage,
  CanonicalToolCall,
  ProviderKind,
  TokenUsage,
} from '../types/trace.js';
import { estimateTokens } from './pricing.js';
import { truncateBinaryPayload } from './redactor.js';

export interface ParsedRequest {
  provider: ProviderKind;
  model: string;
  stream: boolean;
  temperature?: number;
  maxTokens?: number;
  messages: CanonicalMessage[];
}

export interface ParsedResponse {
  model?: string;
  reasoningText?: string;
  outputText: string;
  toolCalls: CanonicalToolCall[];
  usage?: TokenUsage;
  errorMessage?: string;
}

export function detectProvider(pathname: string, headers: Record<string, string>): ProviderKind {
  const lowerPath = pathname.toLowerCase();
  if (lowerPath.includes('/anthropic') || lowerPath.endsWith('/messages') || headers['anthropic-version']) {
    return 'anthropic';
  }
  if (
    lowerPath.includes('/gemini') ||
    lowerPath.includes(':generatecontent') ||
    lowerPath.includes(':streamgeneratecontent') ||
    headers['x-goog-api-key']
  ) {
    return 'gemini';
  }
  if (
    lowerPath.includes('/chat/completions') ||
    lowerPath.includes('/responses') ||
    lowerPath.startsWith('/v1/')
  ) {
    return 'openai';
  }
  return 'unknown';
}

function stringifyContent(content: unknown): string {
  if (typeof content === 'string') return truncateBinaryPayload(content);
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return truncateBinaryPayload(part);
        if (part && typeof part === 'object') {
          const obj = part as Record<string, unknown>;
          if (typeof obj.text === 'string') return truncateBinaryPayload(obj.text);
          if (obj.type === 'image_url') {
            const img = obj.image_url as Record<string, unknown> | undefined;
            return `[image_url] ${truncateBinaryPayload(String(img?.url ?? ''))}`;
          }
          if (obj.type === 'tool_result') {
            return `[tool_result:${String(obj.tool_use_id ?? '')}] ${stringifyContent(obj.content)}`;
          }
          if (obj.type === 'tool_use') {
            return `[tool_use:${String(obj.name ?? '')}] ${JSON.stringify(obj.input ?? {})}`;
          }
          return truncateBinaryPayload(JSON.stringify(obj));
        }
        return String(part);
      })
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return truncateBinaryPayload(JSON.stringify(content));
}

export function parseProviderRequest(
  provider: ProviderKind,
  pathname: string,
  body: unknown,
): ParsedRequest {
  const obj = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  if (provider === 'anthropic') {
    const messages: CanonicalMessage[] = [];
    if (obj.system) {
      messages.push({ role: 'system', content: stringifyContent(obj.system) });
    }
    if (Array.isArray(obj.messages)) {
      for (const rawMsg of obj.messages as Array<Record<string, unknown>>) {
        const role = rawMsg.role === 'assistant' ? 'assistant' : 'user';
        const contentBlocks = Array.isArray(rawMsg.content) ? rawMsg.content : null;
        if (contentBlocks) {
          const toolCalls: CanonicalToolCall[] = [];
          const textParts: string[] = [];
          for (const block of contentBlocks as Array<Record<string, unknown>>) {
            if (block.type === 'text' && typeof block.text === 'string') {
              textParts.push(block.text);
            } else if (block.type === 'tool_use') {
              toolCalls.push({
                id: String(block.id ?? ''),
                name: String(block.name ?? ''),
                arguments: JSON.stringify(block.input ?? {}),
              });
            } else if (block.type === 'tool_result') {
              messages.push({
                role: 'tool',
                toolCallId: typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined,
                content: stringifyContent(block.content),
              });
            }
          }
          if (textParts.length > 0 || toolCalls.length > 0) {
            messages.push({
              role,
              content: textParts.join('\n'),
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            });
          }
        } else {
          messages.push({ role, content: stringifyContent(rawMsg.content) });
        }
      }
    }
    return {
      provider,
      model: typeof obj.model === 'string' ? obj.model : 'claude-unknown',
      stream: Boolean(obj.stream),
      temperature: typeof obj.temperature === 'number' ? obj.temperature : undefined,
      maxTokens: typeof obj.max_tokens === 'number' ? obj.max_tokens : undefined,
      messages,
    };
  }

  if (provider === 'gemini') {
    const modelMatch = pathname.match(/models\/([^/:]+)/i);
    const model =
      typeof obj.model === 'string'
        ? obj.model
        : (modelMatch?.[1] ?? 'gemini-unknown');
    const messages: CanonicalMessage[] = [];
    const sysInst = obj.systemInstruction as Record<string, unknown> | undefined;
    if (sysInst && Array.isArray(sysInst.parts)) {
      messages.push({ role: 'system', content: stringifyContent(sysInst.parts) });
    }
    if (Array.isArray(obj.contents)) {
      for (const item of obj.contents as Array<Record<string, unknown>>) {
        const rawRole = String(item.role ?? 'user');
        const role: CanonicalMessage['role'] =
          rawRole === 'model' ? 'assistant' : rawRole === 'function' ? 'tool' : 'user';
        messages.push({ role, content: stringifyContent(item.parts) });
      }
    }
    const genCfg = obj.generationConfig as Record<string, unknown> | undefined;
    return {
      provider,
      model,
      stream: pathname.toLowerCase().includes('streamgeneratecontent'),
      temperature: typeof genCfg?.temperature === 'number' ? genCfg.temperature : undefined,
      maxTokens: typeof genCfg?.maxOutputTokens === 'number' ? genCfg.maxOutputTokens : undefined,
      messages,
    };
  }

  // OpenAI-compatible (Chat Completions + Responses fallback)
  const messages: CanonicalMessage[] = [];
  if (Array.isArray(obj.messages)) {
    for (const rawMsg of obj.messages as Array<Record<string, unknown>>) {
      const rawRole = String(rawMsg.role ?? 'user');
      const role: CanonicalMessage['role'] =
        rawRole === 'system' || rawRole === 'developer'
          ? 'system'
          : rawRole === 'assistant'
            ? 'assistant'
            : rawRole === 'tool' || rawRole === 'function'
              ? 'tool'
              : 'user';

      const toolCalls: CanonicalToolCall[] = [];
      if (Array.isArray(rawMsg.tool_calls)) {
        for (const tc of rawMsg.tool_calls as Array<Record<string, unknown>>) {
          const fn = tc.function as Record<string, unknown> | undefined;
          toolCalls.push({
            id: String(tc.id ?? ''),
            name: String(fn?.name ?? ''),
            arguments: String(fn?.arguments ?? ''),
          });
        }
      }

      messages.push({
        role,
        content: stringifyContent(rawMsg.content),
        name: typeof rawMsg.name === 'string' ? rawMsg.name : undefined,
        toolCallId: typeof rawMsg.tool_call_id === 'string' ? rawMsg.tool_call_id : undefined,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      });
    }
  } else if (typeof obj.input === 'string') {
    if (typeof obj.instructions === 'string') {
      messages.push({ role: 'system', content: obj.instructions });
    }
    messages.push({ role: 'user', content: obj.input });
  }

  return {
    provider: provider === 'unknown' ? 'openai' : provider,
    model: typeof obj.model === 'string' ? obj.model : 'unknown-model',
    stream: Boolean(obj.stream),
    temperature: typeof obj.temperature === 'number' ? obj.temperature : undefined,
    maxTokens:
      typeof obj.max_tokens === 'number'
        ? obj.max_tokens
        : typeof obj.max_completion_tokens === 'number'
          ? obj.max_completion_tokens
          : undefined,
    messages,
  };
}

export function parseProviderResponse(
  provider: ProviderKind,
  body: unknown,
  statusCode: number,
): ParsedResponse {
  if (!body || typeof body !== 'object') {
    return {
      outputText: typeof body === 'string' ? body : '',
      toolCalls: [],
      errorMessage: statusCode >= 400 ? `HTTP ${statusCode}` : undefined,
    };
  }

  const obj = body as Record<string, unknown>;

  if (statusCode >= 400 || obj.error) {
    const errObj = obj.error as Record<string, unknown> | string | undefined;
    const errMsg =
      typeof errObj === 'string'
        ? errObj
        : typeof errObj?.message === 'string'
          ? errObj.message
          : `HTTP ${statusCode}`;
    return {
      outputText: '',
      toolCalls: [],
      errorMessage: errMsg,
    };
  }

  if (provider === 'anthropic') {
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const toolCalls: CanonicalToolCall[] = [];
    if (Array.isArray(obj.content)) {
      for (const block of obj.content as Array<Record<string, unknown>>) {
        if (block.type === 'thinking' && typeof block.thinking === 'string') {
          thinkingParts.push(block.thinking);
        } else if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: String(block.id ?? ''),
            name: String(block.name ?? ''),
            arguments: JSON.stringify(block.input ?? {}),
          });
        }
      }
    }
    const u = obj.usage as Record<string, unknown> | undefined;
    const usage: TokenUsage | undefined =
      u && typeof u.input_tokens === 'number'
        ? {
            promptTokens: u.input_tokens,
            completionTokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
            totalTokens:
              u.input_tokens + (typeof u.output_tokens === 'number' ? u.output_tokens : 0),
            cachedTokens:
              typeof u.cache_read_input_tokens === 'number'
                ? u.cache_read_input_tokens
                : undefined,
          }
        : undefined;

    return {
      model: typeof obj.model === 'string' ? obj.model : undefined,
      reasoningText: thinkingParts.length > 0 ? thinkingParts.join('\n') : undefined,
      outputText: textParts.join('\n'),
      toolCalls,
      usage,
    };
  }

  if (provider === 'gemini') {
    const candidates = Array.isArray(obj.candidates) ? obj.candidates : [];
    const first = candidates[0] as Record<string, unknown> | undefined;
    const content = first?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    const textParts: string[] = [];
    const toolCalls: CanonicalToolCall[] = [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as Record<string, unknown>;
      if (typeof part.text === 'string') {
        textParts.push(part.text);
      } else if (part.functionCall && typeof part.functionCall === 'object') {
        const fc = part.functionCall as Record<string, unknown>;
        toolCalls.push({
          id: `gemini_call_${i}`,
          name: String(fc.name ?? ''),
          arguments: JSON.stringify(fc.args ?? {}),
        });
      }
    }

    const u = obj.usageMetadata as Record<string, unknown> | undefined;
    const usage: TokenUsage | undefined =
      u && typeof u.promptTokenCount === 'number'
        ? {
            promptTokens: u.promptTokenCount,
            completionTokens:
              typeof u.candidatesTokenCount === 'number' ? u.candidatesTokenCount : 0,
            totalTokens:
              typeof u.totalTokenCount === 'number'
                ? u.totalTokenCount
                : u.promptTokenCount +
                  (typeof u.candidatesTokenCount === 'number' ? u.candidatesTokenCount : 0),
            cachedTokens:
              typeof u.cachedContentTokenCount === 'number'
                ? u.cachedContentTokenCount
                : undefined,
          }
        : undefined;

    return {
      outputText: textParts.join('\n'),
      toolCalls,
      usage,
    };
  }

  // OpenAI-compatible (including DeepSeek reasoning_content & prompt_cache_hit_tokens)
  const choices = Array.isArray(obj.choices) ? obj.choices : [];
  const first = choices[0] as Record<string, unknown> | undefined;
  const msg = first?.message as Record<string, unknown> | undefined;
  const reasoningText =
    typeof msg?.reasoning_content === 'string' && msg.reasoning_content
      ? msg.reasoning_content
      : undefined;
  const outputText = stringifyContent(msg?.content ?? obj.output_text ?? '');
  const toolCalls: CanonicalToolCall[] = [];

  if (Array.isArray(msg?.tool_calls)) {
    for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
      const fn = tc.function as Record<string, unknown> | undefined;
      toolCalls.push({
        id: String(tc.id ?? ''),
        name: String(fn?.name ?? ''),
        arguments: String(fn?.arguments ?? ''),
      });
    }
  }

  const u = obj.usage as Record<string, unknown> | undefined;
  const promptDetails = u?.prompt_tokens_details as Record<string, unknown> | undefined;
  const usage: TokenUsage | undefined =
    u && typeof u.prompt_tokens === 'number'
      ? {
          promptTokens: u.prompt_tokens,
          completionTokens: typeof u.completion_tokens === 'number' ? u.completion_tokens : 0,
          totalTokens:
            typeof u.total_tokens === 'number'
              ? u.total_tokens
              : u.prompt_tokens + (typeof u.completion_tokens === 'number' ? u.completion_tokens : 0),
          cachedTokens:
            typeof promptDetails?.cached_tokens === 'number'
              ? promptDetails.cached_tokens
              : typeof u.prompt_cache_hit_tokens === 'number'
                ? u.prompt_cache_hit_tokens
                : undefined,
        }
      : undefined;

  return {
    model: typeof obj.model === 'string' ? obj.model : undefined,
    reasoningText,
    outputText,
    toolCalls,
    usage,
  };
}

export function ensureUsage(
  usage: TokenUsage | undefined,
  messages: CanonicalMessage[],
  outputText: string,
  toolCalls: CanonicalToolCall[],
): TokenUsage {
  if (usage && usage.totalTokens > 0) {
    return usage;
  }
  const promptSource = messages
    .map((m) => `${m.role}:${m.content}${m.toolCalls ? JSON.stringify(m.toolCalls) : ''}`)
    .join('\n');
  const completionSource = `${outputText}${toolCalls.length ? JSON.stringify(toolCalls) : ''}`;
  const promptTokens = estimateTokens(promptSource);
  const completionTokens = estimateTokens(completionSource);
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimated: true,
  };
}
