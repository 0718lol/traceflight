import type { Span } from '../types/trace.js';
import { calculateCostUsd } from '../core/pricing.js';

/**
 * Generates realistic multi-step AI Agent traces demonstrating real production failure modes:
 * 1. Infinite Tool-Call Loop + Context Bloat (Customer Refund Agent)
 * 2. Coding Agent failing a unit test, diagnosing root cause, and recovering
 * 3. Multi-provider (Anthropic + Gemini) RAG & Extraction pipeline
 */
export function buildDemoSpans(now: number = Date.now()): Span[] {
  const spans: Span[] = [];

  // =========================================================================
  // Trace 1: Infinite Tool-Call Loop + Context Bloat (Classic Agent Bug!)
  // =========================================================================
  const t1 = 'trace_refund_loop_01';
  const t1Base = now - 25_000;
  const sysRefund =
    'You are an autonomous customer refund agent. Look up the order via `search_orders`, verify policy, and process eligible refunds.';

  const t1Steps: Array<{
    step: number;
    offsetMs: number;
    latencyMs: number;
    ttftMs: number;
    promptTokens: number;
    completionTokens: number;
    messages: Span['messages'];
    outputText: string;
    toolCalls: Span['toolCalls'];
  }> = [
    {
      step: 1,
      offsetMs: 0,
      latencyMs: 1_120,
      ttftMs: 310,
      promptTokens: 1_180,
      completionTokens: 48,
      messages: [
        { role: 'system', content: sysRefund },
        {
          role: 'user',
          content: 'Please refund my order #ORD-99412 — the headphones arrived with a cracked headband.',
        },
      ],
      outputText: 'Let me look up order #ORD-99412 first.',
      toolCalls: [
        { id: 'call_ord_1', name: 'search_orders', arguments: '{"order_id":"ORD-99412"}' },
      ],
    },
    {
      step: 2,
      offsetMs: 1_650,
      latencyMs: 1_890,
      ttftMs: 490,
      promptTokens: 2_640,
      completionTokens: 54,
      messages: [
        { role: 'system', content: sysRefund },
        {
          role: 'user',
          content: 'Please refund my order #ORD-99412 — the headphones arrived with a cracked headband.',
        },
        {
          role: 'assistant',
          content: 'Let me look up order #ORD-99412 first.',
          toolCalls: [
            { id: 'call_ord_1', name: 'search_orders', arguments: '{"order_id":"ORD-99412"}' },
          ],
        },
        {
          role: 'tool',
          name: 'search_orders',
          toolCallId: 'call_ord_1',
          content:
            '{"status":"empty","results":[],"debug_trace":"shard_2_timeout_500ms; full_catalog_dump_size=1420_rows"}',
        },
      ],
      outputText: 'The search timed out or returned empty. Let me retry `search_orders`.',
      toolCalls: [
        { id: 'call_ord_2', name: 'search_orders', arguments: '{"order_id":"ORD-99412"}' },
      ],
    },
    {
      step: 3,
      offsetMs: 4_100,
      latencyMs: 3_420,
      ttftMs: 820,
      promptTokens: 5_120,
      completionTokens: 59,
      messages: [
        { role: 'system', content: sysRefund },
        {
          role: 'user',
          content: 'Please refund my order #ORD-99412 — the headphones arrived with a cracked headband.',
        },
        {
          role: 'tool',
          name: 'search_orders',
          toolCallId: 'call_ord_1',
          content: '{"status":"empty","results":[],"debug_trace":"shard_2_timeout_500ms"}',
        },
        {
          role: 'tool',
          name: 'search_orders',
          toolCallId: 'call_ord_2',
          content:
            '{"status":"empty","results":[],"debug_trace":"shard_2_timeout_500ms; raw_logs_attached=true"}',
        },
      ],
      outputText: 'Still getting empty results from `search_orders`. Trying one more time with the same ID.',
      toolCalls: [
        { id: 'call_ord_3', name: 'search_orders', arguments: '{"order_id":"ORD-99412"}' },
      ],
    },
    {
      step: 4,
      offsetMs: 8_200,
      latencyMs: 13_150,
      ttftMs: 3_780,
      promptTokens: 13_480,
      completionTokens: 66,
      messages: [
        { role: 'system', content: sysRefund },
        {
          role: 'user',
          content: 'Please refund my order #ORD-99412 — the headphones arrived with a cracked headband.',
        },
        {
          role: 'tool',
          name: 'search_orders',
          toolCallId: 'call_ord_3',
          content:
            '{"status":"empty","results":[],"error":"UPSTREAM_SHARD_DEGRADED","hint":"Query archive_orders_v2 or escalate to billing"}',
        },
      ],
      outputText: 'Retrying `search_orders` for ORD-99412 again...',
      toolCalls: [
        { id: 'call_ord_4', name: 'search_orders', arguments: '{"order_id":"ORD-99412"}' },
      ],
    },
  ];

  for (const s of t1Steps) {
    const usage = {
      promptTokens: s.promptTokens,
      completionTokens: s.completionTokens,
      totalTokens: s.promptTokens + s.completionTokens,
    };
    const model = 'gpt-4o';
    const costUsd = calculateCostUsd(model, usage);
    spans.push({
      id: `span_refund_${s.step}`,
      traceId: t1,
      stepIndex: s.step,
      provider: 'openai',
      model,
      endpoint: '/v1/chat/completions',
      method: 'POST',
      statusCode: 200,
      status: 'ok',
      stream: true,
      startedAt: t1Base + s.offsetMs,
      endedAt: t1Base + s.offsetMs + s.latencyMs,
      temperature: 0.2,
      messages: s.messages,
      outputText: s.outputText,
      toolCalls: s.toolCalls,
      metrics: {
        latencyMs: s.latencyMs,
        ttftMs: s.ttftMs,
        tokensPerSec: Number((s.completionTokens / (s.latencyMs / 1000)).toFixed(1)),
        costUsd,
        usage,
      },
      requestHeaders: {
        'content-type': 'application/json',
        authorization: '[REDACTED_HEADER]',
        'x-traceflight-trace-id': t1,
      },
      rawRequest: { model, stream: true, temperature: 0.2, messages: s.messages },
      rawResponse: { id: `chatcmpl_${s.step}`, model, usage },
    });
  }

  // =========================================================================
  // Trace 2: Autonomous Coding Agent (Test Failure -> Diagnosis -> Green Build)
  // =========================================================================
  const t2 = 'trace_coder_fix_02';
  const t2Base = now - 95_000;
  const sysCoder =
    'You are a senior TypeScript engineer. Inspect failing tests, apply minimal targeted patches, and verify all tests pass.';

  const t2Steps = [
    {
      step: 1,
      offsetMs: 0,
      latencyMs: 1_450,
      ttftMs: 410,
      statusCode: 200,
      status: 'ok' as const,
      promptTokens: 2_100,
      completionTokens: 165,
      messages: [
        { role: 'system' as const, content: sysCoder },
        {
          role: 'user' as const,
          content: 'Fix the race condition in `TokenBucketRateLimiter` causing flaky CI failures under burst traffic.',
        },
      ],
      outputText: 'Inspecting `src/rate-limiter.ts` and running the failing burst test suite.',
      toolCalls: [
        { id: 'toolu_1', name: 'read_file', arguments: '{"path":"src/rate-limiter.ts"}' },
      ],
    },
    {
      step: 2,
      offsetMs: 2_100,
      latencyMs: 640,
      ttftMs: null,
      statusCode: 429,
      status: 'error' as const,
      errorMessage: 'rate_limit_error: Too many tokens per minute on claude-sonnet-4',
      promptTokens: 2_950,
      completionTokens: 0,
      messages: [
        { role: 'system' as const, content: sysCoder },
        {
          role: 'user' as const,
          content: 'Fix the race condition in `TokenBucketRateLimiter` causing flaky CI failures under burst traffic.',
        },
        {
          role: 'tool' as const,
          name: 'read_file',
          toolCallId: 'toolu_1',
          content: 'export class TokenBucket { /* refill uses Date.now() without monotonic guard */ }',
        },
      ],
      outputText: '',
      toolCalls: [],
    },
    {
      step: 3,
      offsetMs: 4_500,
      latencyMs: 2_310,
      ttftMs: 520,
      statusCode: 200,
      status: 'ok' as const,
      promptTokens: 3_120,
      completionTokens: 340,
      messages: [
        { role: 'system' as const, content: sysCoder },
        {
          role: 'user' as const,
          content: 'Fix the race condition in `TokenBucketRateLimiter` causing flaky CI failures under burst traffic.',
        },
        {
          role: 'tool' as const,
          name: 'read_file',
          toolCallId: 'toolu_1',
          content: 'export class TokenBucket { /* refill uses Date.now() without monotonic guard */ }',
        },
      ],
      outputText:
        'Root cause identified: `TokenBucket.refill()` uses wall-clock `Date.now()` instead of monotonic `performance.now()` and drops fractional tokens on sub-millisecond bursts.\n\nPatched to use `performance.now()` with floating-point accumulator and clamped delta >= 0. All 24/24 unit tests now pass.',
      toolCalls: [
        {
          id: 'toolu_2',
          name: 'apply_patch',
          arguments: '{"path":"src/rate-limiter.ts","strategy":"monotonic_clock"}',
        },
      ],
    },
  ];

  for (const s of t2Steps) {
    const usage = {
      promptTokens: s.promptTokens,
      completionTokens: s.completionTokens,
      totalTokens: s.promptTokens + s.completionTokens,
      cachedTokens: s.step === 3 ? 1_800 : undefined,
    };
    const model = 'claude-sonnet-4-20250514';
    const costUsd = calculateCostUsd(model, usage);
    spans.push({
      id: `span_coder_${s.step}`,
      traceId: t2,
      stepIndex: s.step,
      provider: 'anthropic',
      model,
      endpoint: '/anthropic/v1/messages',
      method: 'POST',
      statusCode: s.statusCode,
      status: s.status,
      stream: s.status !== 'error',
      startedAt: t2Base + s.offsetMs,
      endedAt: t2Base + s.offsetMs + s.latencyMs,
      temperature: 0,
      messages: s.messages,
      outputText: s.outputText,
      toolCalls: s.toolCalls,
      errorMessage: s.errorMessage,
      metrics: {
        latencyMs: s.latencyMs,
        ttftMs: s.ttftMs,
        tokensPerSec:
          s.completionTokens > 0
            ? Number((s.completionTokens / (s.latencyMs / 1000)).toFixed(1))
            : null,
        costUsd,
        usage,
      },
      requestHeaders: {
        'content-type': 'application/json',
        'x-api-key': '[REDACTED_HEADER]',
        'anthropic-version': '2023-06-01',
      },
      rawRequest: { model, messages: s.messages },
      rawResponse: s.errorMessage ? { error: { message: s.errorMessage } } : { model, usage },
    });
  }

  // =========================================================================
  // Trace 3: Fast Gemini 2.5 Flash Structured Extraction (Healthy Baseline)
  // =========================================================================
  const t3 = 'trace_rag_extract_03';
  const t3Base = now - 180_000;
  const gUsage = { promptTokens: 1_920, completionTokens: 280, totalTokens: 2_200, cachedTokens: 900 };
  const gModel = 'gemini-2.5-flash';
  spans.push({
    id: 'span_gemini_1',
    traceId: t3,
    stepIndex: 1,
    provider: 'gemini',
    model: gModel,
    endpoint: '/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent',
    method: 'POST',
    statusCode: 200,
    status: 'ok',
    stream: true,
    startedAt: t3Base,
    endedAt: t3Base + 890,
    temperature: 0.1,
    messages: [
      {
        role: 'system',
        content: 'Extract structured SLA terms and renewal dates as strict JSON with source citations.',
      },
      {
        role: 'user',
        content: 'Analyze the Q4 vendor MSA contract and highlight auto-renewal notice deadlines.',
      },
    ],
    outputText:
      '```json\n{\n  "uptime_sla": "99.95%",\n  "renewal_window_days": 60,\n  "auto_renewal_deadline": "2026-10-31",\n  "citation": "Section 8.2 (Term & Termination)"\n}\n```',
    toolCalls: [],
    metrics: {
      latencyMs: 890,
      ttftMs: 195,
      tokensPerSec: 314.6,
      costUsd: calculateCostUsd(gModel, gUsage),
      usage: gUsage,
    },
    requestHeaders: {
      'content-type': 'application/json',
      'x-goog-api-key': '[REDACTED_HEADER]',
    },
    rawRequest: { model: gModel },
    rawResponse: { usageMetadata: gUsage },
  });

  // =========================================================================
  // Trace 4: MCP Server Tool Calls (JSON-RPC 2.0 HTTP + Stdio Interception)
  // =========================================================================
  const t4 = 'trace_mcp_tools_04';
  const t4Base = now - 60_000;
  spans.push(
    {
      id: 'mcp_demo_1',
      traceId: t4,
      stepIndex: 1,
      spanKind: 'mcp_tool',
      provider: 'mcp',
      model: 'mcp:tools/list',
      endpoint: 'stdio://npx @modelcontextprotocol/server-postgres',
      method: 'STDIO',
      statusCode: 200,
      status: 'ok',
      stream: false,
      startedAt: t4Base,
      endedAt: t4Base + 38,
      messages: [{ role: 'user', name: 'tools/list', content: 'tools/list\n{}' }],
      outputText: 'Listed 3 MCP tool(s): query_readonly, list_tables, describe_table',
      toolCalls: [],
      metrics: {
        latencyMs: 38,
        ttftMs: null,
        tokensPerSec: null,
        costUsd: 0,
        usage: { promptTokens: 4, completionTokens: 18, totalTokens: 22, estimated: true },
      },
      requestHeaders: { 'x-mcp-transport': 'stdio' },
      rawRequest: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      rawResponse: { jsonrpc: '2.0', id: 1, result: { tools: ['query_readonly', 'list_tables', 'describe_table'] } },
      mcpMeta: { jsonRpcId: 1, rpcMethod: 'tools/list', transport: 'stdio', isToolError: false },
    },
    {
      id: 'mcp_demo_2',
      traceId: t4,
      stepIndex: 2,
      spanKind: 'mcp_tool',
      provider: 'mcp',
      model: 'mcp:query_readonly',
      endpoint: '/mcp',
      method: 'POST',
      statusCode: 200,
      status: 'error',
      stream: false,
      startedAt: t4Base + 120,
      endedAt: t4Base + 640,
      messages: [
        {
          role: 'user',
          name: 'tools/call',
          content: 'tools/call -> query_readonly\n{"sql":"SELECT * FROM orders WHERE id = \'ORD-99412\'"}',
        },
      ],
      outputText: 'ERROR: relation "orders" timed out on replica shard_2 after 500ms',
      toolCalls: [
        {
          id: 'mcp_2',
          name: 'query_readonly',
          arguments: '{"sql":"SELECT * FROM orders WHERE id = \'ORD-99412\'"}',
        },
      ],
      errorMessage: 'ERROR: relation "orders" timed out on replica shard_2 after 500ms',
      metrics: {
        latencyMs: 520,
        ttftMs: null,
        tokensPerSec: null,
        costUsd: 0,
        usage: { promptTokens: 24, completionTokens: 19, totalTokens: 43, estimated: true },
      },
      requestHeaders: { 'content-type': 'application/json', 'mcp-session-id': 'sess_demo_04' },
      rawRequest: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'query_readonly' } },
      rawResponse: { jsonrpc: '2.0', id: 2, result: { isError: true } },
      mcpMeta: {
        jsonRpcId: 2,
        rpcMethod: 'tools/call',
        toolName: 'query_readonly',
        transport: 'http',
        isToolError: true,
      },
    },
    {
      id: 'mcp_demo_3',
      traceId: t4,
      stepIndex: 3,
      spanKind: 'mcp_tool',
      provider: 'mcp',
      model: 'mcp:query_readonly',
      endpoint: '/mcp',
      method: 'POST',
      statusCode: 200,
      status: 'ok',
      stream: false,
      startedAt: t4Base + 750,
      endedAt: t4Base + 835,
      messages: [
        {
          role: 'user',
          name: 'tools/call',
          content: 'tools/call -> query_readonly\n{"sql":"SELECT id, amount_usd, status FROM archive_orders_v2 WHERE id = \'ORD-99412\'"}',
        },
      ],
      outputText: '[{"id":"ORD-99412","amount_usd":149.00,"status":"delivered_damaged"}]',
      toolCalls: [
        {
          id: 'mcp_3',
          name: 'query_readonly',
          arguments: '{"sql":"SELECT id, amount_usd, status FROM archive_orders_v2 WHERE id = \'ORD-99412\'"}',
        },
      ],
      metrics: {
        latencyMs: 85,
        ttftMs: null,
        tokensPerSec: null,
        costUsd: 0,
        usage: { promptTokens: 32, completionTokens: 21, totalTokens: 53, estimated: true },
      },
      requestHeaders: { 'content-type': 'application/json', 'mcp-session-id': 'sess_demo_04' },
      rawRequest: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'query_readonly' } },
      rawResponse: { jsonrpc: '2.0', id: 3, result: { isError: false } },
      mcpMeta: {
        jsonRpcId: 3,
        rpcMethod: 'tools/call',
        toolName: 'query_readonly',
        transport: 'http',
        isToolError: false,
      },
    },
  );

  return spans;
}
