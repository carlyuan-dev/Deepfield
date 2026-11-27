import type { ExecutionWorkspacePaths } from '@deepfield/base/execution';
import { randomUUID } from 'node:crypto';

export interface RecordedCommandOutput {
  workspace?: 'working' | 'baseline';
  workspacePaths?: ExecutionWorkspacePaths;
  baselineDigest?: string; environmentId?: string; commandDigest?: string;
  executionId?: string; executionGeneration?: string; stop?: 'stopped';
  elapsedMs?: number; preparationMs?: number; commandMs?: number; cleanupMs?: number;
  status: 'completed' | 'failed';
  exitCode: number;
  timedOut: boolean;
  /** Applied host limit when a larger requested duration was reduced. */
  effectiveTimeoutSeconds?: number;
  /** Whether execution itself omitted output, independently of model display. */
  truncated: boolean;
  output: string;
}

/** Request-local, immutable receipts. No host paths or filesystem operations. */
export class CommandOutputStore {
  readonly #entries = new Map<string, { receipt: RecordedCommandOutput; bytes: number }>();
  readonly #maxBytes: number;
  readonly #maxEntries: number;
  #bytes = 0;
  #closed = false;

  constructor(options: { maxBytes?: number; maxEntries?: number } = {}) {
    this.#maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
    this.#maxEntries = options.maxEntries ?? 64;
    if (!Number.isSafeInteger(this.#maxBytes) || this.#maxBytes < 1 || this.#maxBytes > 4 * 1024 * 1024 ||
        !Number.isSafeInteger(this.#maxEntries) || this.#maxEntries < 1 || this.#maxEntries > 64) throw new Error('invalid_output_store_limits');
  }

  put(receipt: RecordedCommandOutput): string {
    if (this.#closed) throw new Error('command_output_unavailable');
    const bytes = Buffer.byteLength(receipt.output);
    if (bytes > this.#maxBytes || bytes > 3 * 64 * 1024) throw new Error('command_output_too_large');
    while (this.#entries.size >= this.#maxEntries || this.#bytes + bytes > this.#maxBytes) {
      const id = this.#entries.keys().next().value!;
      this.#bytes -= this.#entries.get(id)!.bytes;
      this.#entries.delete(id);
    }
    const id = randomUUID();
    this.#entries.set(id, { receipt: structuredClone(receipt), bytes });
    this.#bytes += bytes;
    return id;
  }

  read(outputId: string, offset = 0, limit = 4000, query?: string) {
    const entry = this.#entries.get(outputId);
    if (this.#closed || !entry) throw new Error('command_output_unavailable');
    const { output, ...receipt } = structuredClone(entry.receipt);
    const characters = Array.from(output);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > characters.length ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 10000 ||
        (query !== undefined && (!query || Array.from(query).length > 200))) throw new Error('invalid_output_range');
    let start = offset;
    let matched: boolean | undefined;
    if (query !== undefined) {
      const tail = characters.slice(offset).join('');
      const found = tail.indexOf(query);
      matched = found >= 0;
      start = matched ? offset + Array.from(tail.slice(0, found)).length : characters.length;
    }
    const end = Math.min(start + limit, characters.length);
    return { outputId, recorded: true as const, ...receipt, startCharacter: start, endCharacter: end,
      totalCharacters: characters.length, ...(matched === undefined ? {} : { matched }),
      ...(end < characters.length ? { nextOffset: end } : {}), output: characters.slice(start, end).join('') };
  }

  close(): void { this.#closed = true; this.#entries.clear(); this.#bytes = 0; }
}
