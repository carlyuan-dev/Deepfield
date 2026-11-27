import { randomBytes } from 'node:crypto';
import type { ExecutionSearchPage, ExecutionReadPage } from '@deepfield/base/execution';
import { ToolExecutionError } from '@deepfield/base/tools/runtime';

import { formatReadObservation, formatCommandObservation, formatSearchObservation, type CommandObservationReceipt } from './coding-output-projection.js';

const PREFIX = 'sr:';
/** Display-only references owned by one Coding session. The host still validates
 * the original path/version cursor on every read; a reference grants no access. */
export class SearchProjectionStore {
  readonly #entries = new Map<string, { path: string; cursor: string; key: string; bytes: number }>();
  readonly #keys = new Map<string, string>();
  readonly #outputs = new Set<string>();
  readonly #displays = new Map<string, { text: string; bytes: number; references: string[] }>();
  readonly #environments = new Map<string, string>();
  #displayBytes = 0;
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #prefix = PREFIX + randomBytes(12).toString('base64url') + ':';
  #sequence = 0;
  #bytes = 0;
  #closed = false;
  constructor(options: { maxEntries?: number; maxBytes?: number } = {}) {
    this.#maxEntries = options.maxEntries ?? 2048;
    this.#maxBytes = options.maxBytes ?? 1024 * 1024;
    if (!Number.isSafeInteger(this.#maxEntries) || this.#maxEntries < 1 || this.#maxEntries > 2048 ||
        !Number.isSafeInteger(this.#maxBytes) || this.#maxBytes < 1 || this.#maxBytes > 1024 * 1024) throw Error('invalid_search_reference_limits');
  }
  remember(executionId: string, page: ExecutionSearchPage): void {
    if (this.#closed || !executionId || executionId.length > 128) return;
    for (const match of page.matches) if (match.readCursor) this.#rememberCursor(match.path, match.readCursor);
    // At most 128 execution identities (each <=128 chars), separately bounded.
    while (this.#outputs.size >= 128) this.#outputs.delete(this.#outputs.values().next().value!);
    this.#outputs.add(executionId);
  }
  #rememberCursor(path: string, cursor: string): string | undefined {
    const key = JSON.stringify([path, cursor]);
    if (this.#closed) return undefined;
    const existing = this.#keys.get(key);
    if (existing) return existing;
    // Account for both indexes and copied fields, not just the cursor payload.
    const bytes = Buffer.byteLength(key) * 2 + 128;
    if (bytes > this.#maxBytes || this.#sequence >= Number.MAX_SAFE_INTEGER) return undefined;
    while (this.#entries.size >= this.#maxEntries || this.#bytes + bytes > this.#maxBytes) {
      const id = this.#entries.keys().next().value!, old = this.#entries.get(id)!;
      this.#entries.delete(id); this.#keys.delete(old.key); this.#bytes -= old.bytes;
    }
    const id = this.#prefix + (++this.#sequence).toString(36);
    this.#entries.set(id, { path, cursor, key, bytes }); this.#keys.set(key, id); this.#bytes += bytes;
    return id;
  }
  // Display snapshots share the existing session lifetime, with a separate
  // 1 MiB / 128 output bound. Formatting never registers references or state.
  #rememberDisplay(executionId: string, text: string, references: string[] = []): void {
    if (this.#closed || !executionId || executionId.length > 128) return;
    const bytes = Buffer.byteLength(text) + Buffer.byteLength(executionId) + references.reduce((bytes, ref) => bytes + Buffer.byteLength(ref) + 32, 0) + 64;
    if (bytes > this.#maxBytes) return;
    const previous = this.#displays.get(executionId);
    if (previous) { this.#displayBytes -= previous.bytes; this.#displays.delete(executionId); }
    while (this.#displays.size >= 128 || this.#displayBytes + bytes > this.#maxBytes) {
      const id = this.#displays.keys().next().value!;
      this.#displayBytes -= this.#displays.get(id)!.bytes; this.#displays.delete(id);
    }
    this.#displays.set(executionId, { text, bytes, references }); this.#displayBytes += bytes;
  }
  rememberRead(executionId: string, page: ExecutionReadPage): void {
    if (this.#closed || !executionId || executionId.length > 128) return;
    const cursor = page.kind === 'text' && page.nextCursor ? this.#rememberCursor(page.path, page.nextCursor) ?? page.nextCursor : undefined;
    this.#rememberDisplay(executionId, formatReadObservation(page, cursor), cursor?.startsWith(PREFIX) ? [cursor] : []);
  }
  rememberCommand(executionId: string, receipt: CommandObservationReceipt): void {
    if (this.#closed || !executionId || executionId.length > 128) return;
    let ref = receipt.environmentId ? this.#environments.get(receipt.environmentId) : undefined;
    if (!ref && receipt.environmentId && /^[a-f0-9]{64}$/.test(receipt.environmentId) && this.#environments.size < 16) {
      ref = this.#prefix.replace(/^sr:/, 'env:') + (this.#environments.size + 1).toString(36);
      this.#environments.set(receipt.environmentId, ref);
    }
    this.#rememberDisplay(executionId, formatCommandObservation(receipt, ref));
  }
  display(executionId: string): string | undefined {
    const display = this.#closed ? undefined : this.#displays.get(executionId);
    return display && display.references.every(ref => this.#entries.has(ref)) ? display.text : undefined;
  }
  resolve(path: string, cursor: string): string {
    if (!cursor.startsWith(PREFIX)) return cursor;
    const entry = this.#closed ? undefined : this.#entries.get(cursor);
    if (!entry) throw new ToolExecutionError('content_unavailable');
    if (entry.path !== path) throw new ToolExecutionError('invalid_input');
    return entry.cursor;
  }
  format(page: ExecutionSearchPage, executionId: string): string {
    if (this.#closed || !this.#outputs.has(executionId)) return JSON.stringify(page);
    return formatSearchObservation(page, (path, cursor) => this.#keys.get(JSON.stringify([path, cursor])));
  }

  close(): void {
    this.#closed = true; this.#entries.clear(); this.#keys.clear(); this.#outputs.clear(); this.#displays.clear(); this.#environments.clear(); this.#displayBytes = 0; this.#bytes = 0;
  }
}
