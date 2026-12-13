import assert from 'node:assert/strict';
import test from 'node:test';
import { redactHeaders, redactText, redactUnknown } from '../src/core/redactor.js';

test('redactText strips API keys, Bearer tokens, JWTs, and emails', () => {
  const raw = [
    'OpenAI: sk-proj-abc1234567890XYZ987654',
    'Anthropic: sk-ant-api03-abcdef1234567890',
    'Google: AIzaSyD-1234567890abcdefghijk',
    'Header: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890xyz',
    'Contact: founder@example.com',
  ].join('\n');

  const safe = redactText(raw);
  assert.ok(!safe.includes('sk-proj-'));
  assert.ok(!safe.includes('sk-ant-'));
  assert.ok(!safe.includes('AIzaSyD'));
  assert.ok(!safe.includes('eyJhbGci'));
  assert.ok(!safe.includes('founder@example.com'));
  assert.ok(safe.includes('[REDACTED_API_KEY]'));
  assert.ok(safe.includes('[REDACTED_ANTHROPIC_KEY]'));
  assert.ok(safe.includes('[REDACTED_GOOGLE_KEY]'));
  assert.ok(safe.includes('[REDACTED_EMAIL]'));
});

test('redactHeaders masks authorization and API key headers while preserving safe headers', () => {
  const safe = redactHeaders({
    Authorization: 'Bearer sk-supersecret1234567890',
    'x-api-key': 'sk-ant-1234567890abcdef',
    'content-type': 'application/json',
  });
  assert.equal(safe['authorization'], '[REDACTED_HEADER]');
  assert.equal(safe['x-api-key'], '[REDACTED_HEADER]');
  assert.equal(safe['content-type'], 'application/json');
});

test('redactUnknown recursively redacts secret keys in nested objects', () => {
  const safe = redactUnknown({
    nested: { apiKey: 'raw-secret', api_key: 'raw-secret-2', user: 'alice@corp.io' },
  });
  assert.equal(safe.nested.api_key, '[REDACTED_SECRET]');
  assert.equal(safe.nested.user, '[REDACTED_EMAIL]');
});
