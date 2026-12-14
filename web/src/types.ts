export type ProviderKind = 'openai' | 'anthropic' | 'gemini' | 'mcp' | 'otel' | 'claude_hook' | 'unknown';
export type SpanStatus = 'ok' | 'error' | 'replayed' | 'aborted' | 'blocked';

export interface CanonicalToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface CanonicalMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: CanonicalToolCall[];
}

export interface Span {
  id: string;
  traceId: string;
  parentSpanId?: string;
  stepIndex: number;
  spanKind?: 'llm' | 'mcp_tool';
  provider: ProviderKind;
  model: string;
  requestedModel?: string;
  endpoint: string;
  method: string;
  statusCode: number;
  status: SpanStatus;
  stream: boolean;
  startedAt: number;
  endedAt: number;
  messages: CanonicalMessage[];
  reasoningText?: string;
  outputText: string;
  toolCalls: CanonicalToolCall[];
  errorMessage?: string;
  metrics: {
    latencyMs: number;
    ttftMs: number | null;
    tokensPerSec: number | null;
    costUsd: number;
    backpressureEvents?: number;
    usage: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      cachedTokens?: number;
      estimated?: boolean;
    };
  };
  mcpMeta?: {
    jsonRpcId?: string | number;
    rpcMethod: string;
    toolName?: string;
    transport: 'http' | 'stdio';
    isToolError?: boolean;
  };
  replayMeta?: {
    sourceSpanId: string;
    mode: 'live' | 'mock';
    mutations: string[];
  };
}

export interface TraceAnomaly {
  id: string;
  kind: string;
  severity: 'warning' | 'critical';
  title: string;
  detail: string;
  spanIds: string[];
}

export interface TraceSummary {
  traceId: string;
  title: string;
  startedAt: number;
  endedAt: number;
  spanCount: number;
  errorCount: number;
  models: string[];
  providers: ProviderKind[];
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  totalLatencyMs: number;
  anomalies: TraceAnomaly[];
}

export interface TraceDetail extends TraceSummary {
  spans: Span[];
}

export interface GuardrailPolicy {
  enabled: boolean;
  maxTraceCostUsd: number | null;
  maxIdenticalToolLoops: number | null;
  blockSecretExfiltration: boolean;
  enableDevCache: boolean;
}

export interface AnalyticsSummary {
  totalTraces: number;
  totalSpans: number;
  totalCostUsd: number;
  totalTokens: number;
  totalCachedTokens: number;
  errorCount: number;
  abortedCount: number;
  blockedCount: number;
  avgTtftMs: number | null;
  avgLatencyMs: number;
  byModel: Array<{
    model: string;
    provider: ProviderKind;
    requests: number;
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number;
    totalCostUsd: number;
    avgLatencyMs: number;
    avgTtftMs: number | null;
  }>;
  byProvider: Array<{
    provider: ProviderKind;
    requests: number;
    totalCostUsd: number;
    totalTokens: number;
  }>;
}

export interface ContextXrayReport {
  spanId: string;
  model: string;
  totalPromptTokens: number;
  totalAttributedPromptCostUsd: number;
  byRole: Record<'system' | 'user' | 'assistant' | 'tool', { tokens: number; percent: number }>;
  topOffender: {
    label: string;
    percentOfPrompt: number;
    attributedCostUsd: number;
  } | null;
  recommendations: string[];
}

export interface DiffLine {
  type: 'unchanged' | 'added' | 'removed';
  text: string;
}

export interface ReplayResult {
  originalSpan: Span;
  replayedSpan: Span;
  diff: {
    outputLines: DiffLine[];
    totalTokenDelta: number;
    costUsdDelta: number;
    latencyMsDelta: number;
    toolCallChanges: { changed: boolean };
  };
}
