/** One bounded reader and acknowledged writer for a trusted Docker controller. */
import { spawn } from 'node:child_process';
import { WorkspaceFrameBudget } from '../../apps/desktop/src/main/execution/workspace-frame-budget.js';
import type { WorkspaceChannel } from '../../apps/desktop/src/main/execution/workspace-transfer.js';

export function openDockerChannel(executable: string, args: string[], host: string, signal: AbortSignal, milliseconds = 5 * 60_000, budget = new WorkspaceFrameBudget(), maximumFrame = 32 * 1024 * 1024) {
  signal.throwIfAborted();
  const child = spawn(executable, args, { env: { PATH: process.env.PATH, DOCKER_HOST: host }, stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostic = '', failure: Error | undefined;
  const abort = () => { failure ??= signal.reason instanceof Error ? signal.reason : new Error('execution_cancelled'); child.kill('SIGKILL'); child.stdin.destroy(); child.stdout.destroy(failure); };
  const timer = setTimeout(() => { failure = new Error('docker_control_timeout'); abort(); }, milliseconds);
  signal.addEventListener('abort', abort, { once: true });
  child.on('error', error => { failure = error; });
  child.stdin.on('error', error => { failure ??= error; });
  child.stdout.on('error', () => { /* The sole iterator observes the failure. */ });
  child.stderr.on('data', (chunk: Buffer) => { diagnostic += chunk.toString('utf8').slice(0, Math.max(0, 4096 - diagnostic.length)); });
  const closed = new Promise<void>((resolve, reject) => child.once('close', code => {
    clearTimeout(timer); signal.removeEventListener('abort', abort);
    if (failure || code !== 0) reject(failure ?? new Error(`docker_control_failed:${diagnostic.slice(0, 1500)}`)); else resolve();
  }));
  void closed.catch(() => {});
  if (signal.aborted) abort();
  async function* frames() {
    let pending = Buffer.alloc(0);
    for await (const raw of child.stdout) {
      const chunk = Buffer.from(raw as Uint8Array); let start = 0;
      for (;;) {
        const end = chunk.indexOf(10, start);
        if (end < 0) break;
        if (pending.length + end - start > maximumFrame) throw new Error('execution_frame_limit');
        const line = Buffer.concat([pending, chunk.subarray(start, end)]); pending = Buffer.alloc(0); start = end + 1;
        const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('execution_frame_invalid');
        budget.accept(value as Record<string, unknown>, line.length + 1); yield value as Record<string, unknown>;
      }
      if (pending.length + chunk.length - start > maximumFrame) throw new Error('execution_frame_limit');
      pending = Buffer.concat([pending, chunk.subarray(start)]);
    }
    if (pending.length) throw new Error('execution_unexpected_eof');
    await closed;
  }
  const iterator = frames()[Symbol.asyncIterator]();
  const channel: WorkspaceChannel = {
    async send(frame) {
      signal.throwIfAborted(); const data = JSON.stringify(frame) + '\n';
      if (Buffer.byteLength(data) > 32 * 1024 * 1024) throw new Error('execution_frame_limit');
      await new Promise<void>((resolve, reject) => child.stdin.write(data, error => error ? reject(error) : resolve()));
    },
    async next() { const row = await iterator.next(); if (row.done) throw new Error('execution_unexpected_eof'); return row.value; },
  };
  return { channel,
    async complete() { child.stdin.end(); if (!(await iterator.next()).done) throw new Error('execution_trailing_frame'); await closed; },
    destroy() { child.kill('SIGKILL'); child.stdin.destroy(); child.stdout.destroy(); },
  };
}
