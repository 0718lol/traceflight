import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { analyzeContextXray } from '../core/context-xray.js';
import { redactUnknown } from '../core/redactor.js';
import { executeTimeTravelReplay } from '../core/replay.js';
import type { TraceStore } from '../storage/trace-store.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: 'list_traces',
    description:
      'List recent AI Agent & MCP traces captured by TraceFlight with anomaly counts, token totals, and USD cost.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional filter by model, trace ID, title, or anomaly kind.' },
        limit: { type: 'number', description: 'Max traces to return (default 10, max 50).' },
      },
    },
  },
  {
    name: 'get_anomalies',
    description:
      'Return all detected AI Agent runtime anomalies (tool_loop, context_bloat, high_cost, latency_spike, error_cascade) across recorded traces.',
    inputSchema: {
      type: 'object',
      properties: {
        severity: {
          type: 'string',
          enum: ['all', 'critical', 'warning'],
          description: 'Filter anomalies by severity (default: all).',
        },
      },
    },
  },
  {
    name: 'inspect_trace',
    description:
      'Inspect a specific trace timeline with redacted messages, tool calls, reasoning traces, errors, and token metrics.',
    inputSchema: {
      type: 'object',
      properties: {
        traceId: { type: 'string', description: 'The TraceFlight trace ID to inspect.' },
      },
      required: ['traceId'],
    },
  },
  {
    name: 'analyze_context_bloat',
    description:
      'Run Context X-Ray on a captured LLM span to break down prompt tokens and USD cost by role/tool output and identify the #1 token offender.',
    inputSchema: {
      type: 'object',
      properties: {
        spanId: { type: 'string', description: 'The span ID to run Context X-Ray on.' },
      },
      required: ['spanId'],
    },
  },
  {
    name: 'replay_step',
    description:
      'Time-Travel Replay a captured Agent step with an optional system prompt override, target model switch, or mocked tool output, returning the exact output diff and cost/latency delta.',
    inputSchema: {
      type: 'object',
      properties: {
        spanId: { type: 'string', description: 'Source span ID to replay.' },
        model: { type: 'string', description: 'Optional target model override (e.g., gpt-4.1-mini, deepseek-chat).' },
        systemPromptOverride: { type: 'string', description: 'Optional replacement system prompt.' },
        mockToolOutput: {
          type: 'object',
          description: 'Optional map of toolCallId (or tool name) -> mocked string payload.',
        },
        mode: { type: 'string', enum: ['mock', 'live'], description: 'Default: mock (offline safe).' },
      },
      required: ['spanId'],
    },
  },
];

/**
 * Self-Debugging MCP Server (`traceflight serve-mcp`):
 * Exposes TraceFlight's flight recorder over standard stdio JSON-RPC 2.0 MCP so
 * Coding Agents (Claude Code, Cursor, Windsurf, Codex) can query recent Agent failures,
 * run Context X-Ray, and verify fixes with Time-Travel Replay autonomously.
 */
export class TraceFlightMcpServer {
  private readonly store: TraceStore;
  private readonly input: Readable;
  private readonly output: Writable;

  constructor(store: TraceStore, input: Readable = process.stdin, output: Writable = process.stdout) {
    this.store = store;
    this.input = input;
    this.output = output;
  }

  start(): Promise<void> {
    const decoder = new StringDecoder('utf8');
    let buffer = '';

    return new Promise((resolve) => {
      const onData = (chunk: Buffer) => {
        buffer += decoder.write(chunk);
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          void this.handleLine(trimmed);
        }
      };

      const onEnd = () => {
        const tail = `${buffer}${decoder.end()}`.trim();
        if (tail) {
          void this.handleLine(tail);
        }
        this.input.off('data', onData);
        this.input.off('end', onEnd);
        resolve();
      };

      this.input.on('data', onData);
      this.input.on('end', onEnd);
    });
  }

  private send(payload: Record<string, unknown>): void {
    this.output.write(`${JSON.stringify(payload)}\n`);
  }

  private async handleLine(line: string): Promise<void> {
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(line) as JsonRpcRequest;
    } catch {
      this.send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON-RPC payload' },
      });
      return;
    }

    // Notifications (no id) do not receive a JSON-RPC response
    if (req.id === undefined) {
      return;
    }

    try {
      // Sync any new SQLite WAL rows written by sibling proxy/run processes
      this.store.pollExternalInserts();

      if (req.method === 'initialize') {
        this.send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'traceflight', version: '2.0.0' },
          },
        });
        return;
      }

      if (req.method === 'ping') {
        this.send({ jsonrpc: '2.0', id: req.id, result: {} });
        return;
      }

      if (req.method === 'tools/list') {
        this.send({ jsonrpc: '2.0', id: req.id, result: { tools: MCP_TOOLS } });
        return;
      }

      if (req.method === 'tools/call') {
        const params = req.params ?? {};
        const name = String(params.name ?? '');
        const args = (params.arguments && typeof params.arguments === 'object'
          ? params.arguments
          : {}) as Record<string, unknown>;
        const toolResult = await this.dispatchTool(name, args);
        this.send({ jsonrpc: '2.0', id: req.id, result: toolResult });
        return;
      }

      this.send({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
    } catch (err) {
      this.send({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  private async dispatchTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const ok = (data: unknown) => ({
      content: [{ type: 'text' as const, text: JSON.stringify(redactUnknown(data), null, 2) }],
    });
    const fail = (message: string) => ({
      content: [{ type: 'text' as const, text: message }],
      isError: true,
    });

    if (name === 'list_traces') {
      const limit = Math.max(1, Math.min(50, Number(args.limit ?? 10)));
      const query = typeof args.query === 'string' ? args.query : undefined;
      const page = this.store.listTracesPaginated({ query, limit, offset: 0 });
      return ok(page);
    }

    if (name === 'get_anomalies') {
      const severity = typeof args.severity === 'string' ? args.severity : 'all';
      const traces = this.store.listTraces();
      const items = traces.flatMap((t) =>
        t.anomalies
          .filter((a) => severity === 'all' || a.severity === severity)
          .map((a) => ({
            traceId: t.traceId,
            traceTitle: t.title,
            totalCostUsd: t.totalCostUsd,
            ...a,
          })),
      );
      return ok({ count: items.length, anomalies: items });
    }

    if (name === 'inspect_trace') {
      const traceId = String(args.traceId ?? '').trim();
      if (!traceId) return fail('traceId is required');
      const trace = this.store.getTrace(traceId);
      if (!trace) return fail(`Trace not found: ${traceId}`);
      return ok({
        ...trace,
        spans: trace.spans.map((s) => ({
          id: s.id,
          stepIndex: s.stepIndex,
          provider: s.provider,
          model: s.model,
          requestedModel: s.requestedModel,
          status: s.status,
          statusCode: s.statusCode,
          errorMessage: s.errorMessage,
          reasoningText: s.reasoningText?.slice(0, 500),
          outputText: s.outputText.slice(0, 1000),
          toolCalls: s.toolCalls,
          metrics: s.metrics,
          mcpMeta: s.mcpMeta,
        })),
      });
    }

    if (name === 'analyze_context_bloat') {
      const spanId = String(args.spanId ?? '').trim();
      if (!spanId) return fail('spanId is required');
      const span = this.store.getSpan(spanId);
      if (!span) return fail(`Span not found: ${spanId}`);
      return ok(analyzeContextXray(span));
    }

    if (name === 'replay_step') {
      const spanId = String(args.spanId ?? '').trim();
      if (!spanId) return fail('spanId is required');
      const span = this.store.getSpan(spanId);
      if (!span) return fail(`Span not found: ${spanId}`);

      const messages = span.messages.map((m) => ({ ...m }));
      if (typeof args.systemPromptOverride === 'string' && args.systemPromptOverride.trim()) {
        const idx = messages.findIndex((m) => m.role === 'system');
        if (idx >= 0) messages[idx]!.content = args.systemPromptOverride;
        else messages.unshift({ role: 'system', content: args.systemPromptOverride });
      }

      const mockToolOutputs =
        args.mockToolOutput && typeof args.mockToolOutput === 'object'
          ? (args.mockToolOutput as Record<string, string>)
          : undefined;

      const result = await executeTimeTravelReplay(span, {
        sourceSpanId: span.id,
        model: typeof args.model === 'string' ? args.model : undefined,
        messages,
        mockToolOutputs,
        upstreamUrl: typeof args.upstreamUrl === 'string' ? args.upstreamUrl : undefined,
      });
      this.store.addSpan(result.replayedSpan);
      return ok({
        replayedSpanId: result.replayedSpan.id,
        model: result.replayedSpan.model,
        outputText: result.replayedSpan.outputText,
        toolCalls: result.replayedSpan.toolCalls,
        diff: result.diff,
      });
    }

    return fail(`Unknown tool: ${name}`);
  }
}
