import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import {
  buildMcpSpan,
  isJsonRpcRequest,
  parseMcpRequest,
  parseMcpResponse,
  type ParsedMcpRequest,
} from '../core/mcp-parser.js';
import type { TraceStore } from '../storage/trace-store.js';

export interface McpStdioOptions {
  command: string;
  args: string[];
  traceId?: string;
  input?: Readable;
  output?: Writable;
  stderr?: Writable;
  env?: NodeJS.ProcessEnv;
}

interface PendingRpc {
  startedAt: number;
  request: ParsedMcpRequest;
  rawRequest: unknown;
}

/**
 * Transparent stdio interceptor for local MCP servers (e.g., Claude Desktop / Cursor / Windsurf).
 * Pipes newline-delimited JSON-RPC 2.0 frames verbatim between client stdin/stdout and the child
 * MCP server while recording tool/resource calls into TraceStore with exact latency.
 */
export class McpStdioInterceptor {
  private readonly store: TraceStore;
  private readonly options: McpStdioOptions;
  private readonly traceId: string;
  private readonly pending = new Map<string, PendingRpc>();
  private child?: ChildProcessWithoutNullStreams;

  constructor(store: TraceStore, options: McpStdioOptions) {
    this.store = store;
    this.options = options;
    this.traceId = options.traceId?.trim() || `trace_mcp_${randomUUID().slice(0, 8)}`;
  }

  getTraceId(): string {
    return this.traceId;
  }

  run(): Promise<number> {
    const input = this.options.input ?? process.stdin;
    const output = this.options.output ?? process.stdout;
    const errOut = this.options.stderr ?? process.stderr;

    const child = spawn(this.options.command, this.options.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.options.env ?? process.env,
    });
    this.child = child;

    const inDecoder = new StringDecoder('utf8');
    let inBuf = '';
    const outDecoder = new StringDecoder('utf8');
    let outBuf = '';

    const endpoint = `stdio://${this.options.command}`;

    const onClientData = (chunk: Buffer) => {
      // Forward immediately to child MCP server (zero blocking)
      child.stdin.write(chunk);

      inBuf += inDecoder.write(chunk);
      const lines = inBuf.split('\n');
      inBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (isJsonRpcRequest(parsed)) {
            const req = parseMcpRequest(parsed);
            if (req.jsonRpcId !== undefined) {
              this.pending.set(String(req.jsonRpcId), {
                startedAt: Date.now(),
                request: req,
                rawRequest: parsed,
              });
            }
          }
        } catch {
          // Ignore non-JSON frames
        }
      }
    };

    const onClientEnd = () => {
      child.stdin.end();
    };

    input.on('data', onClientData);
    input.on('end', onClientEnd);

    child.stdout.on('data', (chunk: Buffer) => {
      // Forward immediately to MCP client (zero blocking)
      output.write(chunk);

      outBuf += outDecoder.write(chunk);
      const lines = outBuf.split('\n');
      outBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          const id = parsed.id;
          if (id === undefined || id === null) continue;
          const key = String(id);
          const pendingReq = this.pending.get(key);
          if (!pendingReq) continue;
          this.pending.delete(key);

          const endedAt = Date.now();
          const resp = parseMcpResponse(parsed, false);
          const span = buildMcpSpan({
            traceId: this.traceId,
            stepIndex: this.store.nextStepIndex(this.traceId),
            transport: 'stdio',
            endpoint,
            statusCode: resp.isError ? 500 : 200,
            startedAt: pendingReq.startedAt,
            endedAt,
            request: pendingReq.request,
            response: resp,
            requestHeaders: { 'x-mcp-transport': 'stdio' },
            rawRequest: pendingReq.rawRequest,
          });
          this.store.addSpan(span);
        } catch {
          // Ignore non-JSON lines
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      errOut.write(chunk);
    });

    return new Promise<number>((resolve, reject) => {
      child.on('error', (err) => {
        input.off('data', onClientData);
        input.off('end', onClientEnd);
        reject(err);
      });
      child.on('close', (code) => {
        input.off('data', onClientData);
        input.off('end', onClientEnd);
        resolve(code ?? 0);
      });
    });
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    this.child?.kill(signal);
  }
}
