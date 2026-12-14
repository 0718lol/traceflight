export type ProviderKind = 'openai' | 'anthropic' | 'gemini' | 'mcp' | 'otel' | 'claude_hook' | 'unknown';

export type SpanStatus = 'ok' | 'error' | 'replayed' | 'aborted' | 'blocked';

export type SpanKind = 'llm' | 'mcp_tool' | 'hook_event';

export interface McpSpanMeta {
  jsonRpcId?: string | number;
  rpcMethod: string;
  toolName?: string;
  transport: 'http' | 'stdio';
  isToolError?: boolean;
}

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

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  estimated?: boolean;
}

export interface SpanMetrics {
  latencyMs: number;
  ttftMs: number | null;
  tokensPerSec: number | null;
  costUsd: number;
  usage: TokenUsage;
  backpressureEvents?: number;
}

export interface Span {
  id: string;
  traceId: string;
  parentSpanId?: string;
  stepIndex: number;
  spanKind?: SpanKind;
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
  temperature?: number;
  maxTokens?: number;
  messages: CanonicalMessage[];
  reasoningText?: string;
  outputText: string;
  toolCalls: CanonicalToolCall[];
  errorMessage?: string;
  metrics: SpanMetrics;
  requestHeaders: Record<string, string>;
  rawRequest: unknown;
  rawResponse: unknown;
  mcpMeta?: McpSpanMeta;
  replayMeta?: {
    sourceSpanId: string;
    mode: 'live' | 'mock';
    mutations: string[];
  };
}

export type AnomalyKind =
  | 'tool_loop'
  | 'context_bloat'
  | 'high_cost'
  | 'latency_spike'
  | 'error_cascade'
  | 'prompt_injection'
  | 'model_substitution';

export type AnomalySeverity = 'warning' | 'critical';

export interface TraceAnomaly {
  id: string;
  kind: AnomalyKind;
  severity: AnomalySeverity;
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

export interface ReplayRequest {
  sourceSpanId: string;
  model?: string;
  temperature?: number;
  messages?: CanonicalMessage[];
  mockToolOutputs?: Record<string, string>;
  upstreamUrl?: string;
  apiKey?: string;
}

export interface GuardrailPolicy {
  enabled: boolean;
  maxTraceCostUsd: number | null;
  maxIdenticalToolLoops: number | null;
  blockSecretExfiltration: boolean;
  enableDevCache: boolean;
}

export interface GuardrailDecision {
  blocked: boolean;
  reason?: string;
  rule?: 'max_trace_cost' | 'max_tool_loops' | 'secret_exfiltration';
  matchedSecrets?: string[];
}

export interface FtsSearchHit {
  spanId: string;
  traceId: string;
  model: string;
  status: SpanStatus;
  startedAt: number;
  snippet: string;
}

export interface ModelAnalyticsRow {
  model: string;
  provider: ProviderKind;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalCostUsd: number;
  avgLatencyMs: number;
  avgTtftMs: number | null;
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
  byModel: ModelAnalyticsRow[];
  byProvider: Array<{ provider: ProviderKind; requests: number; totalCostUsd: number; totalTokens: number }>;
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
    promptTokenDelta: number;
    completionTokenDelta: number;
    totalTokenDelta: number;
    costUsdDelta: number;
    latencyMsDelta: number;
    toolCallChanges: {
      original: string[];
      replayed: string[];
      changed: boolean;
    };
  };
}
