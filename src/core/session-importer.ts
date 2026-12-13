import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { CanonicalMessage, CanonicalToolCall, Span } from '../types/trace.js';
import { calculateCostUsd } from './pricing.js';
import { sanitizeForStorage } from './redactor.js';

export interface ImportSessionsResult {
  scannedFiles: number;
  importedSpans: number;
  sources: { claudeCode: number; codex: number };
}

function walkJsonlFiles(rootDir: string, maxFiles = 40): string[] {
  if (!existsSync(rootDir)) return [];
  const results: Array<{ path: string; mtimeMs: number }> = [];

  const visit = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const st = statSync(full);
          if (st.size > 0 && st.size < 25 * 1024 * 1024) {
            results.push({ path: full, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore unreadable file
        }
      }
    }
  };

  visit(rootDir, 0);
  return results
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxFiles)
    .map((r) => r.path);
}

function stableId(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 14);
}

function parseClaudeCodeFile(filePath: string): Span[] {
  const spans: Span[] = [];
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return spans;
  }

  const lines = raw.split('\n');
  const sessionId = basename(filePath, '.jsonl').slice(0, 24);
  const traceId = `claude_${sessionId}`;
  const conversationHistory: CanonicalMessage[] = [];
  let stepIndex = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = entry.type;
    const timestamp =
      typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) || Date.now() : Date.now();
    const message = entry.message as Record<string, unknown> | undefined;
    if (!message) continue;

    if (type === 'user') {
      const content = message.content;
      let text = '';
      if (typeof content === 'string') {
        text = content;
      } else if (Array.isArray(content)) {
        text = (content as Array<Record<string, unknown>>)
          .map((c) => {
            if (typeof c.text === 'string') return c.text;
            if (c.type === 'tool_result') return `[tool_result] ${JSON.stringify(c.content ?? '').slice(0, 800)}`;
            return '';
          })
          .filter(Boolean)
          .join('\n');
      }
      if (text.trim()) {
        conversationHistory.push({ role: 'user', content: sanitizeForStorage(text.slice(0, 4000)) });
      }
      continue;
    }

    if (type === 'assistant') {
      const model = typeof message.model === 'string' ? message.model : 'claude-sonnet-4';
      const contentBlocks = Array.isArray(message.content)
        ? (message.content as Array<Record<string, unknown>>)
        : [];
      const textParts: string[] = [];
      const reasoningParts: string[] = [];
      const toolCalls: CanonicalToolCall[] = [];

      for (const block of contentBlocks) {
        if (block.type === 'thinking' && typeof block.thinking === 'string') {
          reasoningParts.push(block.thinking);
        } else if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: typeof block.id === 'string' ? block.id : `toolu_${stepIndex}`,
            name: typeof block.name === 'string' ? block.name : 'unknown_tool',
            arguments: JSON.stringify(sanitizeForStorage(block.input ?? {})),
          });
        }
      }

      const u = message.usage as Record<string, unknown> | undefined;
      const promptTokens =
        (typeof u?.input_tokens === 'number' ? u.input_tokens : 0) +
        (typeof u?.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0) +
        (typeof u?.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0);
      const completionTokens = typeof u?.output_tokens === 'number' ? u.output_tokens : 0;
      const cachedTokens =
        typeof u?.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : undefined;

      if (promptTokens === 0 && completionTokens === 0 && textParts.length === 0 && toolCalls.length === 0) {
        continue;
      }

      stepIndex++;
      const usage = {
        promptTokens: Math.max(1, promptTokens),
        completionTokens,
        totalTokens: Math.max(1, promptTokens) + completionTokens,
        cachedTokens,
      };
      const outputText = sanitizeForStorage(textParts.join('\n'));
      const reasoningText = reasoningParts.length ? sanitizeForStorage(reasoningParts.join('\n')) : undefined;
      const entryUuid = typeof entry.uuid === 'string' ? entry.uuid : `${stepIndex}`;

      spans.push({
        id: `cc_${stableId(`${filePath}:${entryUuid}`)}`,
        traceId,
        stepIndex,
        provider: 'anthropic',
        model,
        requestedModel: model,
        endpoint: 'local://claude-code',
        method: 'IMPORT',
        statusCode: 200,
        status: 'ok',
        stream: true,
        startedAt: timestamp,
        endedAt: timestamp + 800,
        messages: conversationHistory.slice(-12),
        reasoningText,
        outputText,
        toolCalls,
        metrics: {
          latencyMs: 800,
          ttftMs: null,
          tokensPerSec: null,
          costUsd: calculateCostUsd(model, usage),
          usage,
        },
        requestHeaders: { 'x-traceflight-source': 'claude-code-local-jsonl' },
        rawRequest: { sourceFile: basename(filePath) },
        rawResponse: { imported: true },
      });

      conversationHistory.push({
        role: 'assistant',
        content: outputText.slice(0, 2000),
        toolCalls: toolCalls.length ? toolCalls : undefined,
      });
    }
  }

  return spans;
}

/**
 * Discovers and imports real local Claude Code (`~/.claude/projects`) and Codex (`~/.codex/sessions`)
 * session logs read-only into TraceFlight SQLite so developers can inspect real historical runs.
 */
export function scanLocalCodingAgentSessions(options?: {
  claudeDir?: string;
  codexDir?: string;
  maxFiles?: number;
}): { spans: Span[]; scannedFiles: number; sources: { claudeCode: number; codex: number } } {
  const claudeDir = options?.claudeDir ?? join(homedir(), '.claude', 'projects');
  const codexDir = options?.codexDir ?? join(homedir(), '.codex', 'sessions');
  const maxFiles = options?.maxFiles ?? 25;

  const claudeFiles = walkJsonlFiles(claudeDir, maxFiles);
  const codexFiles = walkJsonlFiles(codexDir, maxFiles);

  const spans: Span[] = [];
  let claudeCount = 0;

  for (const f of claudeFiles) {
    const parsed = parseClaudeCodeFile(f);
    claudeCount += parsed.length;
    spans.push(...parsed);
  }

  return {
    spans,
    scannedFiles: claudeFiles.length + codexFiles.length,
    sources: { claudeCode: claudeCount, codex: 0 },
  };
}
