import { randomUUID } from 'node:crypto';
import type { Span } from '../types/trace.js';
import { estimateTokens } from './pricing.js';
import { sanitizeForStorage } from './redactor.js';

export interface ClaudeCodeHookPayload {
  session_id?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_response?: unknown;
  prompt?: string;
  cwd?: string;
  transcript_path?: string;
}

/**
 * Converts a native Claude Code Hook event (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`,
 * `Stop`, `SubagentStop`) into a canonical TraceFlight Span.
 * Works even for Claude Pro/Max OAuth subscriptions that do not route via ANTHROPIC_BASE_URL.
 */
export function parseClaudeCodeHookEvent(body: unknown, stepIndex: number): Span {
  const payload = (body && typeof body === 'object' ? body : {}) as ClaudeCodeHookPayload;
  const now = Date.now();
  const sessionId = (payload.session_id ?? randomUUID().slice(0, 10)).replace(/[^a-zA-Z0-9_-]/g, '');
  const traceId = `hook_${sessionId.slice(0, 20)}`;
  const eventName = payload.hook_event_name ?? 'HookEvent';
  const toolName = payload.tool_name;

  const argsJson =
    payload.tool_input !== undefined
      ? JSON.stringify(sanitizeForStorage(payload.tool_input))
      : '{}';
  const respText =
    payload.tool_response !== undefined
      ? sanitizeForStorage(
          typeof payload.tool_response === 'string'
            ? payload.tool_response
            : JSON.stringify(payload.tool_response, null, 2),
        )
      : payload.prompt
        ? sanitizeForStorage(payload.prompt)
        : `Event: ${eventName}`;

  const isError =
    typeof payload.tool_response === 'object' &&
    payload.tool_response !== null &&
    Boolean((payload.tool_response as Record<string, unknown>).is_error || (payload.tool_response as Record<string, unknown>).error);

  const promptTokens = estimateTokens(argsJson);
  const completionTokens = estimateTokens(respText);

  return {
    id: `hook_${randomUUID().slice(0, 10)}`,
    traceId,
    stepIndex,
    spanKind: 'hook_event',
    provider: 'claude_hook',
    model: toolName ? `hook:${toolName}` : `hook:${eventName}`,
    endpoint: '/api/hooks/claude-code',
    method: 'HOOK',
    statusCode: isError ? 500 : 200,
    status: isError ? 'error' : 'ok',
    stream: false,
    startedAt: now,
    endedAt: now + 5,
    messages: [
      {
        role: 'user',
        name: eventName,
        content: toolName ? `[${eventName}] ${toolName}\n${argsJson}` : `[${eventName}] ${payload.prompt ?? payload.cwd ?? ''}`,
      },
    ],
    outputText: respText.slice(0, 4000),
    toolCalls: toolName
      ? [{ id: `hk_${randomUUID().slice(0, 8)}`, name: toolName, arguments: argsJson }]
      : [],
    errorMessage: isError ? respText.slice(0, 240) : undefined,
    metrics: {
      latencyMs: 5,
      ttftMs: null,
      tokensPerSec: null,
      costUsd: 0,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        estimated: true,
      },
    },
    requestHeaders: { 'x-traceflight-source': 'claude-code-hook' },
    rawRequest: sanitizeForStorage(payload),
    rawResponse: { recorded: true },
  };
}

/**
 * Generates a drop-in `.claude/settings.local.json` hooks config snippet pointing at TraceFlight.
 */
export function buildClaudeCodeHooksConfig(studioPort = 4319): Record<string, unknown> {
  const cmd = `curl -sS -X POST http://127.0.0.1:${studioPort}/api/hooks/claude-code -H "content-type: application/json" --data-binary @- >/dev/null 2>&1 || true`;
  const hookEntry = [{ matcher: '.*', hooks: [{ type: 'command', command: cmd }] }];
  return {
    hooks: {
      PreToolUse: hookEntry,
      PostToolUse: hookEntry,
      SubagentStop: hookEntry,
      Stop: hookEntry,
    },
  };
}
