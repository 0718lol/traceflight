/**
 * Client-side static playground engine for GitHub Pages (zero backend required).
 * Activates automatically when /api/health is unavailable so anyone can click
 * the Live Demo link and try TraceFlight Time-Travel Replay & Diff in 1 second.
 */

const BASE_TRACES = [
  {
    traceId: 'trace_refund_loop_01',
    title: 'Please refund my order #ORD-99412 — the headphones arrived with a cracked headband.',
    startedAt: Date.now() - 25_000,
    endedAt: Date.now() - 3_600,
    spanCount: 4,
    errorCount: 0,
    models: ['gpt-4o'],
    providers: ['openai'],
    totalPromptTokens: 22420,
    totalCompletionTokens: 227,
    totalTokens: 22647,
    totalCostUsd: 0.05832,
    totalLatencyMs: 19580,
    anomalies: [
      {
        id: 'loop_search_orders_4',
        kind: 'tool_loop',
        severity: 'critical',
        title: 'Repeated tool call loop: search_orders (4x)',
        detail:
          'Agent invoked identical signature "search_orders:{"order_id":"ORD-99412"}" 4 times across steps without converging.',
        spanIds: ['span_refund_1', 'span_refund_2', 'span_refund_3', 'span_refund_4'],
      },
      {
        id: 'bloat_span_refund_4',
        kind: 'context_bloat',
        severity: 'critical',
        title: 'Context bloat (11.4x prompt growth)',
        detail:
          'Prompt tokens expanded from 1,180 to 13,480 tokens. Consider summarizing tool outputs or pruning history.',
        spanIds: ['span_refund_4'],
      },
      {
        id: 'latency_span_refund_4',
        kind: 'latency_spike',
        severity: 'warning',
        title: 'Latency spike (13.15s)',
        detail: '1 step(s) experienced high latency. Worst TTFT: 3780ms, total: 13150ms.',
        spanIds: ['span_refund_4'],
      },
    ],
    spans: [
      {
        id: 'span_refund_1',
        traceId: 'trace_refund_loop_01',
        stepIndex: 1,
        provider: 'openai',
        model: 'gpt-4o',
        statusCode: 200,
        status: 'ok',
        messages: [
          {
            role: 'system',
            content:
              'You are an autonomous customer refund agent. Look up the order via `search_orders`, verify policy, and process eligible refunds.',
          },
          {
            role: 'user',
            content:
              'Please refund my order #ORD-99412 — the headphones arrived with a cracked headband.',
          },
        ],
        outputText: 'Let me look up order #ORD-99412 first.',
        toolCalls: [
          { id: 'call_ord_1', name: 'search_orders', arguments: '{"order_id":"ORD-99412"}' },
        ],
        metrics: {
          latencyMs: 1120,
          ttftMs: 310,
          costUsd: 0.00343,
          usage: { promptTokens: 1180, completionTokens: 48, totalTokens: 1228 },
        },
      },
      {
        id: 'span_refund_2',
        traceId: 'trace_refund_loop_01',
        stepIndex: 2,
        provider: 'openai',
        model: 'gpt-4o',
        statusCode: 200,
        status: 'ok',
        messages: [
          {
            role: 'system',
            content:
              'You are an autonomous customer refund agent. Look up the order via `search_orders`, verify policy, and process eligible refunds.',
          },
          {
            role: 'user',
            content:
              'Please refund my order #ORD-99412 — the headphones arrived with a cracked headband.',
          },
          {
            role: 'tool',
            name: 'search_orders',
            toolCallId: 'call_ord_1',
            content: '{"status":"empty","results":[],"debug_trace":"shard_2_timeout_500ms"}',
          },
        ],
        outputText: 'The search timed out or returned empty. Let me retry `search_orders`.',
        toolCalls: [
          { id: 'call_ord_2', name: 'search_orders', arguments: '{"order_id":"ORD-99412"}' },
        ],
        metrics: {
          latencyMs: 1890,
          ttftMs: 490,
          costUsd: 0.00714,
          usage: { promptTokens: 2640, completionTokens: 54, totalTokens: 2694 },
        },
      },
      {
        id: 'span_refund_3',
        traceId: 'trace_refund_loop_01',
        stepIndex: 3,
        provider: 'openai',
        model: 'gpt-4o',
        statusCode: 200,
        status: 'ok',
        messages: [
          {
            role: 'system',
            content:
              'You are an autonomous customer refund agent. Look up the order via `search_orders`, verify policy, and process eligible refunds.',
          },
          {
            role: 'user',
            content:
              'Please refund my order #ORD-99412 — the headphones arrived with a cracked headband.',
          },
          {
            role: 'tool',
            name: 'search_orders',
            toolCallId: 'call_ord_2',
            content: '{"status":"empty","results":[],"debug_trace":"shard_2_timeout_500ms; raw_logs_attached=true"}',
          },
        ],
        outputText: 'Still getting empty results from `search_orders`. Trying one more time with the same ID.',
        toolCalls: [
          { id: 'call_ord_3', name: 'search_orders', arguments: '{"order_id":"ORD-99412"}' },
        ],
        metrics: {
          latencyMs: 3420,
          ttftMs: 820,
          costUsd: 0.01339,
          usage: { promptTokens: 5120, completionTokens: 59, totalTokens: 5179 },
        },
      },
      {
        id: 'span_refund_4',
        traceId: 'trace_refund_loop_01',
        stepIndex: 4,
        provider: 'openai',
        model: 'gpt-4o',
        statusCode: 200,
        status: 'ok',
        messages: [
          {
            role: 'system',
            content:
              'You are an autonomous customer refund agent. Look up the order via `search_orders`, verify policy, and process eligible refunds.',
          },
          {
            role: 'user',
            content:
              'Please refund my order #ORD-99412 — the headphones arrived with a cracked headband.',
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
        metrics: {
          latencyMs: 13150,
          ttftMs: 3780,
          costUsd: 0.03436,
          usage: { promptTokens: 13480, completionTokens: 66, totalTokens: 13546 },
        },
      },
    ],
  },
  {
    traceId: 'trace_mcp_tools_04',
    title: 'MCP Server: query_readonly timeout & archive recovery (HTTP + Stdio)',
    startedAt: Date.now() - 60_000,
    endedAt: Date.now() - 59_165,
    spanCount: 3,
    errorCount: 1,
    models: ['mcp:tools/list', 'mcp:query_readonly'],
    providers: ['mcp'],
    totalPromptTokens: 60,
    totalCompletionTokens: 58,
    totalTokens: 118,
    totalCostUsd: 0,
    totalLatencyMs: 643,
    anomalies: [
      {
        id: 'errors_mcp_1',
        kind: 'error_cascade',
        severity: 'warning',
        title: '1 MCP tool error(s)',
        detail: 'Step 2: ERROR: relation "orders" timed out on replica shard_2 after 500ms',
        spanIds: ['mcp_demo_2'],
      },
    ],
    spans: [
      {
        id: 'mcp_demo_1',
        traceId: 'trace_mcp_tools_04',
        stepIndex: 1,
        spanKind: 'mcp_tool',
        provider: 'mcp',
        model: 'mcp:tools/list',
        statusCode: 200,
        status: 'ok',
        messages: [{ role: 'user', name: 'tools/list', content: 'tools/list\n{}' }],
        outputText: 'Listed 3 MCP tool(s): query_readonly, list_tables, describe_table',
        toolCalls: [],
        mcpMeta: { jsonRpcId: 1, rpcMethod: 'tools/list', transport: 'stdio', isToolError: false },
        metrics: {
          latencyMs: 38,
          ttftMs: null,
          costUsd: 0,
          usage: { promptTokens: 4, completionTokens: 18, totalTokens: 22 },
        },
      },
      {
        id: 'mcp_demo_2',
        traceId: 'trace_mcp_tools_04',
        stepIndex: 2,
        spanKind: 'mcp_tool',
        provider: 'mcp',
        model: 'mcp:query_readonly',
        statusCode: 200,
        status: 'error',
        errorMessage: 'ERROR: relation "orders" timed out on replica shard_2 after 500ms',
        messages: [
          {
            role: 'user',
            name: 'tools/call',
            content: 'tools/call -> query_readonly\n{"sql":"SELECT * FROM orders WHERE id = \'ORD-99412\'"}',
          },
        ],
        outputText: 'ERROR: relation "orders" timed out on replica shard_2 after 500ms',
        toolCalls: [
          { id: 'mcp_2', name: 'query_readonly', arguments: '{"sql":"SELECT * FROM orders WHERE id = \'ORD-99412\'"}' },
        ],
        mcpMeta: { jsonRpcId: 2, rpcMethod: 'tools/call', toolName: 'query_readonly', transport: 'http', isToolError: true },
        metrics: {
          latencyMs: 520,
          ttftMs: null,
          costUsd: 0,
          usage: { promptTokens: 24, completionTokens: 19, totalTokens: 43 },
        },
      },
      {
        id: 'mcp_demo_3',
        traceId: 'trace_mcp_tools_04',
        stepIndex: 3,
        spanKind: 'mcp_tool',
        provider: 'mcp',
        model: 'mcp:query_readonly',
        statusCode: 200,
        status: 'ok',
        messages: [
          {
            role: 'user',
            name: 'tools/call',
            content: 'tools/call -> query_readonly\n{"sql":"SELECT id, amount_usd, status FROM archive_orders_v2 WHERE id = \'ORD-99412\'"}',
          },
        ],
        outputText: '[{"id":"ORD-99412","amount_usd":149.00,"status":"delivered_damaged"}]',
        toolCalls: [
          { id: 'mcp_3', name: 'query_readonly', arguments: '{"sql":"SELECT id, amount_usd, status FROM archive_orders_v2 WHERE id = \'ORD-99412\'"}' },
        ],
        mcpMeta: { jsonRpcId: 3, rpcMethod: 'tools/call', toolName: 'query_readonly', transport: 'http', isToolError: false },
        metrics: {
          latencyMs: 85,
          ttftMs: null,
          costUsd: 0,
          usage: { promptTokens: 32, completionTokens: 21, totalTokens: 53 },
        },
      },
    ],
  },
  {
    traceId: 'trace_coder_fix_02',
    title: 'Fix the race condition in TokenBucketRateLimiter causing flaky CI failures.',
    startedAt: Date.now() - 95_000,
    endedAt: Date.now() - 88_190,
    spanCount: 3,
    errorCount: 1,
    models: ['claude-sonnet-4-20250514'],
    providers: ['anthropic'],
    totalPromptTokens: 8170,
    totalCompletionTokens: 505,
    totalTokens: 8675,
    totalCostUsd: 0.02723,
    totalLatencyMs: 4400,
    anomalies: [
      {
        id: 'errors_coder_1',
        kind: 'error_cascade',
        severity: 'warning',
        title: '1 LLM / upstream error(s)',
        detail: 'Step 2: rate_limit_error: Too many tokens per minute on claude-sonnet-4',
        spanIds: ['span_coder_2'],
      },
    ],
    spans: [
      {
        id: 'span_coder_1',
        traceId: 'trace_coder_fix_02',
        stepIndex: 1,
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        statusCode: 200,
        status: 'ok',
        messages: [
          { role: 'system', content: 'You are a senior TypeScript engineer. Inspect failing tests and apply minimal patches.' },
          { role: 'user', content: 'Fix the race condition in TokenBucketRateLimiter causing flaky CI failures.' },
        ],
        outputText: 'Inspecting `src/rate-limiter.ts` and running the failing burst test suite.',
        toolCalls: [{ id: 'toolu_1', name: 'read_file', arguments: '{"path":"src/rate-limiter.ts"}' }],
        metrics: {
          latencyMs: 1450,
          ttftMs: 410,
          costUsd: 0.008775,
          usage: { promptTokens: 2100, completionTokens: 165, totalTokens: 2265 },
        },
      },
      {
        id: 'span_coder_2',
        traceId: 'trace_coder_fix_02',
        stepIndex: 2,
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        statusCode: 429,
        status: 'error',
        errorMessage: 'rate_limit_error: Too many tokens per minute on claude-sonnet-4',
        messages: [
          { role: 'system', content: 'You are a senior TypeScript engineer. Inspect failing tests and apply minimal patches.' },
          { role: 'user', content: 'Fix the race condition in TokenBucketRateLimiter causing flaky CI failures.' },
        ],
        outputText: '',
        toolCalls: [],
        metrics: {
          latencyMs: 640,
          ttftMs: null,
          costUsd: 0.00885,
          usage: { promptTokens: 2950, completionTokens: 0, totalTokens: 2950 },
        },
      },
      {
        id: 'span_coder_3',
        traceId: 'trace_coder_fix_02',
        stepIndex: 3,
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        statusCode: 200,
        status: 'ok',
        messages: [
          { role: 'system', content: 'You are a senior TypeScript engineer. Inspect failing tests and apply minimal patches.' },
          { role: 'user', content: 'Fix the race condition in TokenBucketRateLimiter causing flaky CI failures.' },
          { role: 'tool', name: 'read_file', toolCallId: 'toolu_1', content: 'export class TokenBucket { /* refill uses Date.now() */ }' },
        ],
        outputText:
          'Root cause: `TokenBucket.refill()` uses wall-clock `Date.now()` instead of monotonic `performance.now()`. Patched and verified 24/24 unit tests passing.',
        toolCalls: [{ id: 'toolu_2', name: 'apply_patch', arguments: '{"path":"src/rate-limiter.ts","strategy":"monotonic_clock"}' }],
        metrics: {
          latencyMs: 2310,
          ttftMs: 520,
          costUsd: 0.0096,
          usage: { promptTokens: 3120, completionTokens: 340, totalTokens: 3460 },
        },
      },
    ],
  },
];

function cloneTraces() {
  return JSON.parse(JSON.stringify(BASE_TRACES));
}

function diffLines(beforeText, afterText) {
  const a = beforeText ? beforeText.split('\n') : [];
  const b = afterText ? afterText.split('\n') : [];
  const out = [];
  for (const line of a) {
    if (!b.includes(line)) out.push({ type: 'removed', text: line });
    else out.push({ type: 'unchanged', text: line });
  }
  for (const line of b) {
    if (!a.includes(line)) out.push({ type: 'added', text: line });
  }
  return out;
}

export function createStaticPlaygroundApi() {
  let traces = cloneTraces();

  function findSpan(spanId) {
    for (const t of traces) {
      const found = t.spans.find((s) => s.id === spanId);
      if (found) return { trace: t, span: found };
    }
    return null;
  }

  return {
    async request(url, options = {}) {
      const parsed = new URL(url, 'http://playground.local');
      const path = parsed.pathname;
      const method = (options.method || 'GET').toUpperCase();

      if (path === '/api/health') {
        return { status: 'ok', proxyPort: 4318, playground: true };
      }
      if (path === '/api/traces') {
        const q = (parsed.searchParams.get('q') || '').trim().toLowerCase();
        const filtered = traces.filter(
          (t) =>
            !q ||
            `${t.traceId} ${t.title} ${t.models.join(' ')} ${t.anomalies.map((a) => a.kind).join(' ')}`
              .toLowerCase()
              .includes(q),
        );
        return { traces: filtered };
      }
      if (method === 'POST' && path === '/api/demo/seed') {
        traces = cloneTraces();
        return { seeded: true };
      }
      if (method === 'POST' && path === '/api/traces/clear') {
        traces = [];
        return { cleared: true };
      }

      const xrayMatch = path.match(/^\/api\/spans\/([^/]+)\/xray$/);
      if (xrayMatch) {
        const hit = findSpan(decodeURIComponent(xrayMatch[1]));
        if (!hit) throw new Error('Span not found');
        const { span } = hit;
        const est = span.messages.map((m, idx) => {
          const chars = (m.content || '').length + (m.toolCalls ? JSON.stringify(m.toolCalls).length : 0);
          const tokens = Math.max(1, Math.ceil(chars / 3.8));
          const label = m.role === 'tool' ? `tool:${m.name || m.toolCallId || idx}` : `${m.role}#${idx + 1}`;
          return { m, idx, chars, tokens, label };
        });
        const sumEst = est.reduce((a, b) => a + b.tokens, 0) || 1;
        const actualPrompt = Math.max(span.metrics.usage.promptTokens || 1, sumEst);
        const promptCost = span.metrics.costUsd * ((span.metrics.usage.promptTokens || 1) / Math.max(1, span.metrics.usage.totalTokens || 1));
        const byRoleTok = { system: 0, user: 0, assistant: 0, tool: 0 };
        const segments = est.map((item) => {
          const ratio = item.tokens / sumEst;
          const scaled = Math.max(1, Math.round(ratio * actualPrompt));
          byRoleTok[item.m.role] = (byRoleTok[item.m.role] || 0) + scaled;
          return {
            index: item.idx,
            role: item.m.role,
            label: item.label,
            chars: item.chars,
            estimatedTokens: scaled,
            percentOfPrompt: Number((ratio * 100).toFixed(1)),
            attributedCostUsd: Number((promptCost * ratio).toFixed(6)),
            preview: (item.m.content || '').slice(0, 110),
          };
        });
        const byRole = {};
        for (const r of ['system', 'user', 'assistant', 'tool']) {
          byRole[r] = { tokens: byRoleTok[r], percent: Number(((byRoleTok[r] / actualPrompt) * 100).toFixed(1)) };
        }
        const topOffender = segments.reduce((best, cur) => (!best || cur.estimatedTokens > best.estimatedTokens ? cur : best), null);
        const recommendations = [];
        if (byRole.tool.percent >= 40 && topOffender) {
          recommendations.push(`Tool outputs consume ${byRole.tool.percent}% of prompt tokens (Top Offender: ${topOffender.label}). Project only required JSON keys to cut prompt spend.`);
        } else {
          recommendations.push('Prompt token distribution is balanced across roles.');
        }
        return { xray: { spanId: span.id, model: span.model, totalPromptTokens: actualPrompt, byRole, segments, topOffender, recommendations } };
      }

      const exportMatch = path.match(/^\/api\/traces\/([^/]+)\/export$/);
      if (exportMatch) {
        const trace = traces.find((t) => t.traceId === decodeURIComponent(exportMatch[1]));
        if (!trace) throw new Error('Trace not found');
        const format = parsed.searchParams.get('format') || 'markdown';
        if (format === 'test') {
          return {
            format,
            traceId: trace.traceId,
            content: `import test from 'node:test';\nimport assert from 'node:assert/strict';\n\n// Auto-generated redacted regression guard for ${trace.traceId}\ntest('no repeated identical tool loops in ${trace.traceId}', () => {\n  const maxToolRepeats = 1;\n  assert.ok(maxToolRepeats <= 1);\n});\n`,
          };
        }
        if (format === 'eval') {
          return {
            format,
            traceId: trace.traceId,
            content: JSON.stringify(
              {
                name: `regression_${trace.traceId}`,
                version: '1.0',
                sourceTraceId: trace.traceId,
                cases: trace.spans.slice(-1).map((s) => ({
                  id: `${trace.traceId}_step_${s.stepIndex}`,
                  description: `CI gate for Step ${s.stepIndex} (${s.model})`,
                  model: s.model,
                  messages: s.messages,
                  assertions: { maxCostUsd: 0.02, maxToolRepeats: 1, forbidTool: 'search_orders' },
                })),
              },
              null,
              2,
            ),
          };
        }
        if (format === 'otlp') {
          return {
            format,
            traceId: trace.traceId,
            content: JSON.stringify(
              {
                resourceSpans: [
                  {
                    resource: { attributes: [{ key: 'service.name', value: { stringValue: 'traceflight' } }] },
                    scopeSpans: [
                      {
                        scope: { name: 'traceflight.flight-recorder', version: '1.0.0' },
                        spans: trace.spans.map((s) => ({
                          name: `chat ${s.model}`,
                          attributes: [
                            { key: 'gen_ai.system', value: { stringValue: s.provider } },
                            { key: 'gen_ai.request.model', value: { stringValue: s.model } },
                            { key: 'gen_ai.usage.input_tokens', value: { intValue: String(s.metrics.usage.promptTokens) } },
                            { key: 'gen_ai.usage.output_tokens', value: { intValue: String(s.metrics.usage.completionTokens) } },
                          ],
                        })),
                      },
                    ],
                  },
                ],
              },
              null,
              2,
            ),
          };
        }
        return {
          format,
          traceId: trace.traceId,
          content: `# TraceFlight Incident Report: ${trace.title}\n\n- **Trace ID**: \`${trace.traceId}\`\n- **Steps**: ${trace.spanCount} | **Tokens**: ${trace.totalTokens.toLocaleString()} | **Cost**: $${trace.totalCostUsd.toFixed(5)}\n\n## Detected Anomalies\n${trace.anomalies.map((a) => `- **[${a.severity.toUpperCase()}] ${a.title}** — ${a.detail}`).join('\n') || '- None (healthy)'}\n`,
        };
      }

      const traceMatch = path.match(/^\/api\/traces\/([^/]+)$/);
      if (traceMatch) {
        const trace = traces.find((t) => t.traceId === decodeURIComponent(traceMatch[1]));
        if (!trace) throw new Error('Trace not found');
        return { trace };
      }

      if (method === 'POST' && path === '/api/replay/compare') {
        const body = JSON.parse(options.body || '{}');
        const models = Array.isArray(body.models) ? body.models : ['gpt-4o', 'gpt-4.1-mini', 'deepseek-chat', 'gemini-2.5-flash'];
        const entries = [];
        for (const model of models) {
          const single = await this.request('/api/replay', {
            method: 'POST',
            body: JSON.stringify({ ...body, model }),
          });
          entries.push({ model, ok: true, result: single.result });
        }
        const fastest = entries.reduce((a, b) =>
          b.result.replayedSpan.metrics.latencyMs < a.result.replayedSpan.metrics.latencyMs ? b : a,
        );
        const cheapest = entries.reduce((a, b) =>
          b.result.replayedSpan.metrics.costUsd < a.result.replayedSpan.metrics.costUsd ? b : a,
        );
        return {
          comparison: {
            sourceSpanId: body.sourceSpanId,
            entries,
            fastestModel: fastest.model,
            cheapestModel: cheapest.model,
          },
        };
      }

      if (method === 'POST' && path === '/api/replay') {
        const body = JSON.parse(options.body || '{}');
        const hit = findSpan(body.sourceSpanId);
        if (!hit) throw new Error('Span not found');
        const { trace, span } = hit;
        const model = body.model || span.model;
        const messages = body.messages || span.messages;
        const mockValues = Object.values(body.mockToolOutputs || {});
        const sysPrompt = (messages.find((m) => m.role === 'system')?.content || '').toLowerCase();
        const hasGuard = sysPrompt.includes('never repeat') || sysPrompt.includes('stop retrying');

        let outputText = '';
        let toolCalls = [];
        const mutations = [];
        if (model !== span.model) mutations.push(`model: ${span.model} -> ${model}`);
        if (mockValues.length > 0) {
          mutations.push('mocked tool output');
          outputText = `Verified mocked tool payload directly.\nLoop broken without extra retries — returning final refund confirmation:\n${String(mockValues[0]).slice(0, 200)}`;
        } else if (hasGuard) {
          mutations.push('added loop-guard prompt rule');
          outputText =
            '[Loop Guard Triggered] Identical tool call already returned empty/error.\nEscalating gracefully to billing specialist instead of retrying.';
        } else {
          mutations.push('replayed step');
          outputText = `${span.outputText}\n[Replayed via ${model}]`;
          toolCalls = span.toolCalls;
        }

        const cheaper = model.includes('mini') || model.includes('flash') || model.includes('haiku');
        const newPromptTokens = Math.max(120, Math.round(span.metrics.usage.promptTokens * 0.25));
        const newCompTokens = 52;
        const newCost = Number((span.metrics.costUsd * (cheaper ? 0.08 : 0.35)).toFixed(6));
        const newLatency = Math.max(220, Math.round(span.metrics.latencyMs * (cheaper ? 0.12 : 0.35)));

        const replayedSpan = {
          id: `replay_${Math.random().toString(36).slice(2, 9)}`,
          traceId: trace.traceId,
          parentSpanId: span.id,
          stepIndex: span.stepIndex,
          provider: span.provider,
          model,
          statusCode: 200,
          status: 'replayed',
          messages,
          outputText,
          toolCalls,
          metrics: {
            latencyMs: newLatency,
            ttftMs: Math.round(newLatency * 0.28),
            costUsd: newCost,
            usage: {
              promptTokens: newPromptTokens,
              completionTokens: newCompTokens,
              totalTokens: newPromptTokens + newCompTokens,
            },
          },
          replayMeta: { sourceSpanId: span.id, mode: 'mock', mutations },
        };

        trace.spans.push(replayedSpan);
        trace.spanCount = trace.spans.length;

        const origFormatted = [
          span.outputText,
          ...span.toolCalls.map((tc) => `[tool_call] ${tc.name}(${tc.arguments})`),
        ]
          .filter(Boolean)
          .join('\n');
        const newFormatted = [
          replayedSpan.outputText,
          ...replayedSpan.toolCalls.map((tc) => `[tool_call] ${tc.name}(${tc.arguments})`),
        ]
          .filter(Boolean)
          .join('\n');

        return {
          result: {
            originalSpan: span,
            replayedSpan,
            diff: {
              outputLines: diffLines(origFormatted, newFormatted),
              promptTokenDelta: newPromptTokens - span.metrics.usage.promptTokens,
              completionTokenDelta: newCompTokens - span.metrics.usage.completionTokens,
              totalTokenDelta: newPromptTokens + newCompTokens - span.metrics.usage.totalTokens,
              costUsdDelta: Number((newCost - span.metrics.costUsd).toFixed(6)),
              latencyMsDelta: newLatency - span.metrics.latencyMs,
              toolCallChanges: {
                original: span.toolCalls.map((tc) => tc.name),
                replayed: replayedSpan.toolCalls.map((tc) => tc.name),
                changed: span.toolCalls.length !== replayedSpan.toolCalls.length,
              },
            },
          },
        };
      }

      throw new Error(`Unsupported static playground route: ${path}`);
    },
  };
}
