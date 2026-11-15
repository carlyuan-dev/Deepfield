import { spawn } from 'node:child_process';

/** Trusted command/argv only; no shell and no inherited credentials/config. */
export async function boundedCommand(executable: string, args: string[], options: {
  input?: string | Buffer; env?: Record<string, string | undefined>; cwd?: string;
  timeoutMs?: number; maxBytes?: number;
} = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { env: { PATH: process.env.PATH, ...options.env }, ...(options.cwd ? { cwd: options.cwd } : {}), stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = []; let bytes = 0, diagnostic = '', failure: Error | undefined;
    const timer = setTimeout(() => { failure = new Error('coding_eval_command_timeout'); child.kill('SIGKILL'); }, options.timeoutMs ?? 45000);
    child.on('error', error => { failure = error; });
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > (options.maxBytes ?? 32 * 1024 * 1024)) { failure = new Error('coding_eval_command_output_limit'); child.kill('SIGKILL'); }
      else chunks.push(chunk);
    });
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString('utf8')).slice(-4000); });
    child.stdin.on('error', error => { failure ??= error; });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure || code !== 0) reject(failure ?? new Error(`coding_eval_command_failed:${args[0]}:${diagnostic}`));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(options.input);
  });
}
