/**
 * Drop-in zero-dependency streaming multi-step Agent example routed through TraceFlight.
 *
 * 1. Terminal 1: npm start
 * 2. Terminal 2: OPENAI_API_KEY=sk-... node examples/openai-agent.mjs
 *    (or DEEPSEEK_API_KEY=sk-... BASE_URL=http://127.0.0.1:4318/deepseek/v1 MODEL=deepseek-chat node examples/openai-agent.mjs)
 */

const baseUrl = (process.env.BASE_URL ?? 'http://127.0.0.1:4318/v1').replace(/\/$/, '');
const apiKey = process.env.OPENAI_API_KEY ?? process.env.DEEPSEEK_API_KEY;
const model = process.env.MODEL ?? 'gpt-4o-mini';

if (!apiKey) {
  console.error('Set OPENAI_API_KEY or DEEPSEEK_API_KEY first.');
  process.exit(1);
}

const tools = [
  {
    type: 'function',
    function: {
      name: 'lookup_order',
      description: 'Look up an order status by order ID',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
];

const messages = [
  { role: 'system', content: 'You are a concise support agent. Always call lookup_order for order IDs.' },
  { role: 'user', content: 'Where is my order #ORD-2026?' },
];

const res = await fetch(`${baseUrl}/chat/completions`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
  },
  body: JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, tools, messages }),
});

console.log('Captured Trace ID:', res.headers.get('x-traceflight-trace-id'));
console.log(await res.text());
console.log('\nOpen http://127.0.0.1:4319 to inspect Context X-Ray, Time-Travel Replay & A/B Arena.');
