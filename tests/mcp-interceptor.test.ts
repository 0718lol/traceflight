import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { parseMcpRequest, parseMcpResponse } from '../src/core/mcp-parser.js';
import { McpStdioInterceptor } from '../src/proxy/mcp-stdio.js';
import { TraceProxyServer } from '../src/proxy/proxy-server.js';
import { TraceStore } from '../src/storage/trace-store.js';

test('parseMcpRequest & parseMcpResponse handle tools/call, SSE frames, and tool errors', () => {
  const req = parseMcpRequest({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: { name: 'query_db', arguments: { sql: 'SELECT 1' } },
  });
  assert.equal(req.jsonRpcId, 42);
  assert.equal(req.rpcMethod, 'tools/call');
  assert.equal(req.toolName, 'query_db');
  assert.equal(req.argumentsJson, '{"sql":"SELECT 1"}');

  const sseResp = parseMcpResponse(
    'event: message\ndata: {"jsonrpc":"2.0","id":42,"result":{"isError":true,"content":[{"type":"text","text":"permission denied"}]}}\n\n',
    true,
  );
  assert.equal(sseResp.isError, true);
  assert.equal(sseResp.outputText, 'permission denied');
});

test('E2E: MCP Streamable HTTP proxy intercepts /mcp JSON-RPC tool calls with secret redaction', async () => {
  const mockMcpServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body) as { id: number; params?: { name?: string } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          result: {
            content: [{ type: 'text', text: `Executed ${parsed.params?.name} for user alice@example.com` }],
          },
        }),
      );
    });
  });

  await new Promise<void>((r) => mockMcpServer.listen(0, '127.0.0.1', () => r()));
  const addr = mockMcpServer.address();
  const upstreamPort = typeof addr === 'object' && addr ? addr.port : 0;

  const store = new TraceStore();
  const proxy = new TraceProxyServer(store, {
    host: '127.0.0.1',
    port: 0,
    mcpUpstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const bound = await proxy.start();

  try {
    const res = await fetch(`http://127.0.0.1:${bound.port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'mcp-session-id': 'sess_test_99',
        authorization: 'Bearer sk-proj-supersecret1234567890',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'fetch_invoice', arguments: { id: 'INV-88' } },
      }),
    });

    assert.equal(res.status, 200);
    const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
    assert.ok(json.result.content[0]?.text.includes('Executed fetch_invoice'));

    const trace = store.getTrace('trace_mcp_sess_test_99');
    assert.ok(trace, 'Expected MCP trace grouped by mcp-session-id');
    assert.equal(trace.spans.length, 1);
    const span = trace.spans[0]!;
    assert.equal(span.provider, 'mcp');
    assert.equal(span.spanKind, 'mcp_tool');
    assert.equal(span.mcpMeta?.toolName, 'fetch_invoice');
    assert.equal(span.mcpMeta?.transport, 'http');
    assert.equal(span.requestHeaders['authorization'], '[REDACTED_HEADER]');
    assert.ok(span.outputText.includes('[REDACTED_EMAIL]'), 'Expected PII email redacted in MCP span');
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => mockMcpServer.close(() => r()));
  }
});

test('E2E: McpStdioInterceptor wraps a child MCP stdio server transparently and records spans', async () => {
  const store = new TraceStore();
  const fakeClientIn = new PassThrough();
  const fakeClientOut = new PassThrough();
  const fakeStderr = new PassThrough();

  // Inline Node child process acting as a minimal stdio JSON-RPC MCP server
  const childScript = `
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        const resp = {
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'stdio_ok:' + msg.params.name }] }
        };
        process.stdout.write(JSON.stringify(resp) + '\\n');
      }
    });
  `;

  const interceptor = new McpStdioInterceptor(store, {
    command: process.execPath,
    args: ['-e', childScript],
    traceId: 'trace_stdio_e2e',
    input: fakeClientIn,
    output: fakeClientOut,
    stderr: fakeStderr,
  });

  const runPromise = interceptor.run();
  const received: string[] = [];
  fakeClientOut.on('data', (c: Buffer) => received.push(c.toString('utf8')));

  fakeClientIn.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: { name: 'run_sql', arguments: { table: 'orders' } },
    })}\n`,
  );
  fakeClientIn.end();

  const exitCode = await runPromise;
  assert.equal(exitCode, 0);
  assert.ok(received.join('').includes('stdio_ok:run_sql'));

  const trace = store.getTrace('trace_stdio_e2e');
  assert.ok(trace);
  assert.equal(trace.spans.length, 1);
  assert.equal(trace.spans[0]?.mcpMeta?.transport, 'stdio');
  assert.equal(trace.spans[0]?.mcpMeta?.toolName, 'run_sql');
  assert.equal(trace.spans[0]?.outputText, 'stdio_ok:run_sql');
});
