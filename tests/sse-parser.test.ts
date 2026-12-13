import assert from 'node:assert/strict';
import test from 'node:test';
import { IncrementalSseParser, StreamResponseAccumulator } from '../src/core/sse-parser.js';

test('IncrementalSseParser handles events split across arbitrary TCP chunk boundaries', () => {
  const parser = new IncrementalSseParser();
  const ev1 = parser.push('event: message\ndata: {"hel');
  assert.equal(ev1.length, 0);

  const ev2 = parser.push('lo":"world"}\n\ndata: second\r\n\r\n');
  assert.equal(ev2.length, 2);
  assert.equal(ev2[0]?.event, 'message');
  assert.equal(ev2[0]?.data, '{"hello":"world"}');
  assert.equal(ev2[1]?.data, 'second');
});

test('StreamResponseAccumulator reconstructs OpenAI streaming text, split tool_calls, usage, and TTFT', () => {
  const acc = new StreamResponseAccumulator('openai');
  acc.ingestChunk(
    'data: {"model":"gpt-4o","choices":[{"delta":{"role":"assistant","content":"Checking "}}]}\n\n',
    1050,
  );
  acc.ingestChunk(
    'data: {"choices":[{"delta":{"content":"order..."}}]}\n\n',
    1090,
  );
  acc.ingestChunk(
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"search_orders","arguments":"{\\"order_id\\":"}}]}}]}\n\n',
    1120,
  );
  acc.ingestChunk(
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ORD-42\\"}"}}]}}]}\n\n',
    1150,
  );
  acc.ingestChunk(
    'data: {"choices":[],"usage":{"prompt_tokens":420,"completion_tokens":35,"total_tokens":455,"prompt_tokens_details":{"cached_tokens":100}}}\n\n',
    1200,
  );
  acc.ingestChunk('data: [DONE]\n\n', 1210);

  const result = acc.finalize(1220);
  assert.equal(result.model, 'gpt-4o');
  assert.equal(result.outputText, 'Checking order...');
  assert.equal(result.firstTokenAtMs, 1050);
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0]?.name, 'search_orders');
  assert.equal(result.toolCalls[0]?.arguments, '{"order_id":"ORD-42"}');
  assert.deepEqual(result.usage, {
    promptTokens: 420,
    completionTokens: 35,
    totalTokens: 455,
    cachedTokens: 100,
  });
});

test('StreamResponseAccumulator reconstructs Anthropic SSE text + tool_use input_json_delta', () => {
  const acc = new StreamResponseAccumulator('anthropic');
  acc.ingestChunk(
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4","usage":{"input_tokens":300,"output_tokens":0}}}\n\n',
    2000,
  );
  acc.ingestChunk(
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Patching file."}}\n\n',
    2100,
  );
  acc.ingestChunk(
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_9","name":"apply_patch"}}\n\n',
    2150,
  );
  acc.ingestChunk(
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}\n\n',
    2180,
  );
  acc.ingestChunk(
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":44}}\n\n',
    2250,
  );

  const res = acc.finalize(2260);
  assert.equal(res.model, 'claude-sonnet-4');
  assert.equal(res.outputText, 'Patching file.');
  assert.equal(res.firstTokenAtMs, 2100);
  assert.equal(res.toolCalls[0]?.name, 'apply_patch');
  assert.equal(res.toolCalls[0]?.arguments, '{"path":"a.ts"}');
  assert.equal(res.usage?.promptTokens, 300);
  assert.equal(res.usage?.completionTokens, 44);
});
