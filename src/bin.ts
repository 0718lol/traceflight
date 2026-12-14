#!/usr/bin/env node
/**
 * Clean CLI entrypoint that suppresses Node's noisy ExperimentalWarning for built-in
 * `node:sqlite` before dynamically loading the TraceFlight CLI.
 */
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
  const msg = typeof warning === 'string' ? warning : warning.message;
  const type = typeof args[0] === 'string' ? args[0] : (warning instanceof Error ? warning.name : '');
  if (type === 'ExperimentalWarning' && msg.includes('SQLite')) {
    return;
  }
  return (origEmitWarning as (...a: unknown[]) => void)(warning, ...args);
}) as typeof process.emitWarning;

await import('./cli.js');
