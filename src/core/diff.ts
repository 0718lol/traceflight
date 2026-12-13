import type { DiffLine, ReplayResult, Span } from '../types/trace.js';

/**
 * Computes a deterministic line-level diff via Longest Common Subsequence (LCS).
 * Falls back cleanly on very large texts to bound worst-case time/memory complexity.
 */
export function computeLineDiff(beforeText: string, afterText: string): DiffLine[] {
  const a = beforeText === '' ? [] : beforeText.split('\n');
  const b = afterText === '' ? [] : afterText.split('\n');

  if (a.length === 0 && b.length === 0) return [];
  if (a.length === 0) return b.map((text) => ({ type: 'added', text }));
  if (b.length === 0) return a.map((text) => ({ type: 'removed', text }));

  // Bound DP matrix size to avoid O(N*M) blowup on gigantic dumps
  if (a.length * b.length > 250_000) {
    return [
      ...a.map((text): DiffLine => ({ type: 'removed', text })),
      ...b.map((text): DiffLine => ({ type: 'added', text })),
    ];
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1;
      } else {
        row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
      }
    }
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({ type: 'unchanged', text: a[i]! });
      i++;
      j++;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      lines.push({ type: 'removed', text: a[i]! });
      i++;
      j = j;
    } else {
      lines.push({ type: 'added', text: b[j]! });
      j++;
    }
  }
  while (i < m) {
    lines.push({ type: 'removed', text: a[i]! });
    i++;
  }
  while (j < n) {
    lines.push({ type: 'added', text: b[j]! });
    j++;
  }

  return lines;
}

export function buildReplayDiff(originalSpan: Span, replayedSpan: Span): ReplayResult['diff'] {
  const formatOutput = (s: Span): string => {
    const parts: string[] = [];
    if (s.outputText.trim()) parts.push(s.outputText.trim());
    if (s.toolCalls.length > 0) {
      parts.push(
        ...s.toolCalls.map((tc) => `[tool_call] ${tc.name}(${tc.arguments})`),
      );
    }
    return parts.join('\n');
  };

  const origTools = originalSpan.toolCalls.map((tc) => `${tc.name}(${tc.arguments})`);
  const newTools = replayedSpan.toolCalls.map((tc) => `${tc.name}(${tc.arguments})`);

  return {
    outputLines: computeLineDiff(formatOutput(originalSpan), formatOutput(replayedSpan)),
    promptTokenDelta:
      replayedSpan.metrics.usage.promptTokens - originalSpan.metrics.usage.promptTokens,
    completionTokenDelta:
      replayedSpan.metrics.usage.completionTokens - originalSpan.metrics.usage.completionTokens,
    totalTokenDelta:
      replayedSpan.metrics.usage.totalTokens - originalSpan.metrics.usage.totalTokens,
    costUsdDelta: Number(
      (replayedSpan.metrics.costUsd - originalSpan.metrics.costUsd).toFixed(6),
    ),
    latencyMsDelta: replayedSpan.metrics.latencyMs - originalSpan.metrics.latencyMs,
    toolCallChanges: {
      original: origTools,
      replayed: newTools,
      changed: JSON.stringify(origTools) !== JSON.stringify(newTools),
    },
  };
}
