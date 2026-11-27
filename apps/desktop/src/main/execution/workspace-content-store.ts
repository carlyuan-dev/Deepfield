import { assertWorkspaceLinksUnchanged, type LinkTreeEntry } from './workspace-links.js';
import { WORKSPACE_REFERENCE_METADATA_BYTES } from './workspace-metadata-limits.js';
import { constants, type BigIntStats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateWorkspaceMetadata, workspaceContent, workspaceReference, type WorkspaceCheckpoint, type WorkspaceEntry } from './workspace-checkpoint.js';

export interface WorkspaceOwner { kind: 'session' | 'checkpoint' | 'candidate' | 'apply' | 'transfer'; id: string; generation: string }
export interface WorkspaceReference { id: string; owner: WorkspaceOwner }
export interface WorkspaceBudget {
  reserve(bytes: number): Promise<() => void>;
  /** Short namespace changes only; reserve and body I/O happen outside. */
  mutate<T>(work: () => Promise<T>): Promise<T>;
}
export interface WorkspaceAuthorization { readonly runId: string; readonly generation: string }
const scopes = new WeakMap<WorkspaceAuthorization, { group: string; contents: Set<string>; links?: LinkTreeEntry[] }>();
const contentKey = (entry: WorkspaceEntry) => `${entry.sha256}:${entry.bytes}`;
const storeTails = new Map<string, Promise<unknown>>();
type BudgetState = { tail: Promise<unknown>; reserved: number };
const budgets = new Map<string, BudgetState>();
async function treeBytes(path: string): Promise<number> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return info.size; // Account for link metadata, never traverse its target.
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) throw new Error('workspace_storage_unsafe');
  let size = 0;
  for (const name of await readdir(path)) size += await treeBytes(join(path, name));
  return size;
}
async function budgetState(group: string) {
  // macOS /tmp and /private/tmp must share one publication/sampling queue.
  const key = await realpath(resolve(group));
  const state = budgets.get(key) ?? { tail: Promise.resolve(), reserved: 0 };
  budgets.set(key, state); return { key, state };
}
function budgetWork<T>(state: BudgetState, work: () => Promise<T>): Promise<T> {
  const pending = state.tail.then(work); state.tail = pending.catch(() => {}); return pending;
}
/** Namespace publication/removal and sampling share a queue. An active writer's
 * full reservation remains charged until its queued release follows any scan. */
export function createWorkspaceBudget(group: string, limit = 2 * 1024 ** 3): WorkspaceBudget {
  return {
    async reserve(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('workspace_budget_invalid');
      const { key, state } = await budgetState(group);
      return budgetWork(state, async () => {
        if (await treeBytes(key) + state.reserved + bytes > limit) throw new Error('workspace_storage_limit');
        state.reserved += bytes; let released = false;
        return () => { if (!released) { released = true; void budgetWork(state, async () => { state.reserved -= bytes; }); } };
      });
    },
    async mutate(work) { const { state } = await budgetState(group); return budgetWork(state, work); },
  };
}
const sameOwner = (a: WorkspaceOwner, b: WorkspaceOwner) => a.kind === b.kind && a.id === b.id && a.generation === b.generation;
function validOwner(owner: WorkspaceOwner) {
  if (!owner || !['session', 'checkpoint', 'candidate', 'apply', 'transfer'].includes(owner.kind) ||
    typeof owner.id !== 'string' || !owner.id || owner.id.length > 256 || typeof owner.generation !== 'string' || !owner.generation || owner.generation.length > 128) throw new Error('workspace_owner_invalid');
}
const validID = (id: string) => { if (!/^[a-f0-9-]{36}$/u.test(id)) throw new Error('workspace_reference_invalid'); };
const validHash = (hash: string) => { if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error('workspace_object_invalid'); };
const referenceStatKeys = ['dev', 'ino', 'size', 'ctimeNs', 'mtimeNs', 'mode', 'uid', 'nlink'] as const;
type ReferenceIdentity = Readonly<Pick<BigIntStats, typeof referenceStatKeys[number]>>;
function referenceIdentity(info: BigIntStats): ReferenceIdentity {
  if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.getuid?.() ?? -1) ||
    (info.mode & 0o777n) !== 0o400n || info.size > BigInt(WORKSPACE_REFERENCE_METADATA_BYTES)) throw new Error('workspace_reference_changed');
  return Object.freeze(Object.fromEntries(referenceStatKeys.map(key => [key, info[key]]))) as ReferenceIdentity;
}
function assertReferenceIdentity(actual: ReferenceIdentity, expected: ReferenceIdentity) {
  if (referenceStatKeys.some(key => actual[key] !== expected[key])) throw new Error('workspace_reference_changed');
}

/** Host-private, task-group-scoped immutable objects. References authorize a
 * manifest, not an arbitrary hash. Pins are durable and never expire by TTL. */
export class WorkspaceContentStore {
  private root: string;
  readonly budget: WorkspaceBudget;
  constructor(readonly group: string) { this.root = join(group, 'workspace-content'); this.budget = createWorkspaceBudget(group); }
  async initialize() {
    await mkdir(this.group, { recursive: true, mode: 0o700 });
    await this.budget.mutate(async () => {
      for (const path of [this.group, this.root, join(this.root, 'objects'), join(this.root, 'references')]) {
        await mkdir(path, { recursive: true, mode: 0o700 });
        const info = await lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error('workspace_storage_unsafe');
      }
      this.root = await realpath(this.root);
      await this.sync(this.root); await this.sync(this.group);
    });
  }
  createAuthorization(identity: { runId: string; generation: string }, baseline?: WorkspaceCheckpoint): WorkspaceAuthorization {
    validOwner({ kind: 'session', id: identity.runId, generation: identity.generation });
    const authorization = Object.freeze({ runId: identity.runId, generation: identity.generation });
    scopes.set(authorization, { group: this.root, contents: new Set() });
    if (baseline) this.grantBaseline(authorization, baseline);
    return authorization;
  }
  private scope(authorization: WorkspaceAuthorization) {
    const scope = scopes.get(authorization);
    if (!scope || scope.group !== this.root) throw new Error('workspace_content_unauthorized');
    return scope;
  }
  assertAuthorization(authorization: WorkspaceAuthorization, identity: { runId: string; generation: string }) {
    this.scope(authorization);
    if (authorization.runId !== identity.runId || authorization.generation !== identity.generation) throw new Error('workspace_content_unauthorized');
  }
  /** Trusted host-selected import/integration baseline, never a guest manifest. */
  grantBaseline(authorization: WorkspaceAuthorization, baseline: WorkspaceCheckpoint) {
    const scope = this.scope(authorization);
    const tree = validateWorkspaceMetadata({ ...baseline, entries: baseline.entries.map(({ contentBase64: _body, ...row }) => row) });
    if (scope.links) assertWorkspaceLinksUnchanged(scope.links, tree.entries);
    else scope.links = tree.entries.filter(row => row.kind === 'symlink').map(row => ({ path: row.path, kind: 'symlink', target: row.target! }));
    for (const row of tree.entries) if (row.kind === 'file') scope.contents.add(contentKey(row));
  }
  assertBaselineLinks(authorization: WorkspaceAuthorization, entries: readonly WorkspaceEntry[]) {
    assertWorkspaceLinksUnchanged(this.scope(authorization).links ?? [], entries);
  }
  async hasAuthorized(authorization: WorkspaceAuthorization, entry: WorkspaceEntry) {
    return this.scope(authorization).contents.has(contentKey(entry)) && await this.has(entry.sha256!, entry.bytes);
  }
  private async object(hash: string, bytes: number) {
    validHash(hash);
    const file = await open(join(this.root, 'objects', hash), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o400 || info.size !== bytes) throw new Error('workspace_object_changed');
      const digest = createHash('sha256'), buffer = Buffer.alloc(65536); let total = 0;
      for (;;) { const { bytesRead } = await file.read(buffer, 0, buffer.length, null); if (!bytesRead) break; total += bytesRead; digest.update(buffer.subarray(0, bytesRead)); }
      if (total !== bytes || digest.digest('hex') !== hash) throw new Error('workspace_object_changed');
      return file;
    } catch (error) { await file.close(); throw error; }
  }
  async has(hash: string, bytes: number) {
    try { const file = await this.object(hash, bytes); await file.close(); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  }
  /** Reserve a bounded receive once. The writer is scoped to this callback and
   * cannot outlive its charge; byte validation and publication remain per-file. */
  async withWriteReservation<T>(bytes: number, work: (put: (entry: WorkspaceEntry, read: AsyncIterable<Uint8Array>) => Promise<void>) => Promise<T>, signal?: AbortSignal, authorization?: WorkspaceAuthorization): Promise<T> {
    signal?.throwIfAborted();
    if (authorization) this.scope(authorization);
    const release = await this.budget.reserve(bytes);
    let remaining = bytes, active = true, writeFailed = false;
    let writeError: unknown;
    const pending = new Set<Promise<void>>();
    const put = (entry: WorkspaceEntry, read: AsyncIterable<Uint8Array>) => {
      const writing = (async () => {
        if (!active) throw new Error('workspace_reservation_closed');
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || entry.bytes > remaining) throw new Error('workspace_storage_limit');
        remaining -= entry.bytes;
        await this.writeObject(entry, read, signal, authorization);
      })();
      pending.add(writing);
      void writing.then(() => pending.delete(writing), error => {
        if (!writeFailed) { writeFailed = true; writeError = error; }
        pending.delete(writing);
      });
      return writing;
    };
    try { return await work(put); }
    finally {
      active = false; await Promise.allSettled([...pending]); release();
      if (writeFailed) throw writeError;
    }
  }
  /** Used only while receiving an authorized complete manifest. */
  async put(entry: WorkspaceEntry, read: AsyncIterable<Uint8Array>, signal?: AbortSignal, authorization?: WorkspaceAuthorization) {
    const release = await this.budget.reserve(entry.bytes);
    try { await this.writeObject(entry, read, signal, authorization); } finally { release(); }
  }
  private async writeObject(entry: WorkspaceEntry, read: AsyncIterable<Uint8Array>, signal?: AbortSignal, authorization?: WorkspaceAuthorization) {
    const scope = authorization ? this.scope(authorization) : undefined;
    if (entry.kind !== 'file' || !entry.sha256) throw new Error('workspace_object_invalid');
    validHash(entry.sha256);
    const temporary = join(this.root, 'objects', `.receiving-${randomUUID()}`);
    try {
      const file = await this.budget.mutate(() => open(temporary, 'wx', 0o600));
      try {
        let total = 0; const digest = createHash('sha256');
        const iterator = read[Symbol.asyncIterator](); let complete = false;
        try { for (;;) {
          let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined;
          let item: IteratorResult<Uint8Array>;
          try { item = await Promise.race([iterator.next(), new Promise<never>((_, reject) => {
            abort = () => reject(signal?.reason ?? new Error('workspace_transfer_cancelled'));
            signal?.addEventListener('abort', abort, { once: true });
            timer = setTimeout(() => reject(new Error('workspace_transfer_stalled')), 30_000); if (signal?.aborted) abort();
          })]); } finally { if (timer) clearTimeout(timer); if (abort) signal?.removeEventListener('abort', abort); }
          if (item.done) { complete = true; break; }
          const part = item.value; signal?.throwIfAborted();
          if (!(part instanceof Uint8Array) || !part.length || part.length > 256 * 1024 || part.length > entry.bytes - total) throw new Error('workspace_object_content');
          const chunk = Buffer.from(part); await file.writeFile(chunk); total += chunk.length; digest.update(chunk);
        } } finally { if (!complete) void iterator.return?.().catch(() => {}); }
        signal?.throwIfAborted();
        if (total !== entry.bytes || digest.digest('hex') !== entry.sha256) throw new Error('workspace_object_content');
        await file.chmod(0o400); await file.sync();
      } finally { await file.close(); }
      signal?.throwIfAborted();
      // Byte proof is required even when another owner already stored this
      // hash. Reuse its verified immutable object without replacing its inode.
      await this.budget.mutate(async () => {
        if (!await this.has(entry.sha256!, entry.bytes)) {
          await rename(temporary, join(this.root, 'objects', entry.sha256!));
          await this.sync(join(this.root, 'objects'));
        }
      });
      scope?.contents.add(contentKey(entry));
    } finally { await this.budget.mutate(() => rm(temporary, { force: true })); }
  }
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const pending = (storeTails.get(this.root) ?? Promise.resolve()).then(work);
    storeTails.set(this.root, pending.catch(() => {})); return pending;
  }
  private async sync(path: string) { const file = await open(path, 'r'); try { await file.sync(); } finally { await file.close(); } }
  async pin(tree: WorkspaceCheckpoint, owner: WorkspaceOwner): Promise<WorkspaceReference> { return this.writeReference(tree, owner, false); }
  /** Durable in-progress lease exists before the first object write. */
  async hold(tree: WorkspaceCheckpoint, owner: WorkspaceOwner): Promise<WorkspaceReference> { return this.writeReference(tree, owner, true); }
  private writeReference(tree: WorkspaceCheckpoint, owner: WorkspaceOwner, pending: boolean): Promise<WorkspaceReference> {
    return this.exclusive(() => this.writeReferenceLocked(tree, owner, pending));
  }
  private async writeReferenceLocked(tree: WorkspaceCheckpoint, owner: WorkspaceOwner, pending: boolean): Promise<WorkspaceReference> {
    validOwner(owner);
    const metadata = validateWorkspaceMetadata({ revision: tree.revision, digest: tree.digest, entries: tree.entries.map(({ contentBase64: _content, ...row }) => row) });
    for (const entry of metadata.entries) if (!pending && entry.kind === 'file' && !await this.has(entry.sha256!, entry.bytes)) throw new Error('workspace_object_missing');
    const reference = { id: randomUUID(), owner: { ...owner } };
    const text = JSON.stringify({ version: 2, pending, ...reference, ...metadata });
    const release = await this.budget.reserve(Buffer.byteLength(text));
    const temporary = join(this.root, 'references', `.${reference.id}.tmp`);
    try {
      const file = await this.budget.mutate(() => open(temporary, 'wx', 0o600));
      try { await file.writeFile(text); await file.chmod(0o400); await file.sync(); } finally { await file.close(); }
      await this.budget.mutate(async () => {
        await rename(temporary, join(this.root, 'references', reference.id + '.json')); await this.sync(join(this.root, 'references'));
      });
    } finally { try { await this.budget.mutate(() => rm(temporary, { force: true })); } finally { release(); } }
    return reference;
  }
  async load(reference: WorkspaceReference): Promise<WorkspaceCheckpoint> { return this.loadReference(reference); }
  private async loadReference(reference: WorkspaceReference, allowPending = false): Promise<WorkspaceCheckpoint> {
    validID(reference.id); validOwner(reference.owner);
    reference = Object.freeze({ id: reference.id, owner: Object.freeze({ ...reference.owner }) });
    const file = await open(join(this.root, 'references', reference.id + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let value: WorkspaceCheckpoint & WorkspaceReference & { pending?: boolean };
    let identity: ReferenceIdentity;
    try {
      identity = referenceIdentity(await file.stat({ bigint: true }));
      value = JSON.parse(await file.readFile('utf8')) as typeof value;
      assertReferenceIdentity(referenceIdentity(await file.stat({ bigint: true })), identity);
    } finally { await file.close(); }
    if (value.id !== reference.id || !sameOwner(value.owner, reference.owner)) throw new Error('workspace_owner_mismatch');
    if (value.pending && !allowPending) throw new Error('workspace_reference_pending');
    const tree = validateWorkspaceMetadata(value);
    // Each reader owns an immutable authorization snapshot, separate from the
    // public tree. Pending leases are metadata-only and never grant reads.
    for (const row of tree.entries) if (!value.pending && row.kind === 'file') {
      const entry = Object.freeze({ ...row });
      row[workspaceContent] = () => this.readLoaded(reference, identity, entry);
    }
    tree[workspaceReference] = reference;
    return tree;
  }
  async *read(reference: WorkspaceReference, path: string): AsyncGenerator<Uint8Array> {
    const tree = await this.load(reference);
    const entry = tree.entries.find(row => row.path === path && row.kind === 'file');
    if (!entry) throw new Error('workspace_content_unauthorized');
    yield* entry[workspaceContent]!();
  }
  private async *readLoaded(reference: WorkspaceReference, identity: ReferenceIdentity, entry: Readonly<WorkspaceEntry>): AsyncGenerator<Uint8Array> {
    // Recheck the live pin for every new read. No retained reference handle or
    // global cache can keep a released/replaced pin usable.
    const pin = await open(join(this.root, 'references', reference.id + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { assertReferenceIdentity(referenceIdentity(await pin.stat({ bigint: true })), identity); }
    finally { await pin.close(); }
    const file = await this.object(entry.sha256!, entry.bytes);
    try {
      let offset = 0; const buffer = Buffer.alloc(65536);
      for (;;) { const { bytesRead } = await file.read(buffer, 0, buffer.length, offset); if (!bytesRead) break; offset += bytesRead; yield Buffer.from(buffer.subarray(0, bytesRead)); }
    } finally { await file.close(); }
  }
  async grant(reference: WorkspaceReference, owner: WorkspaceOwner) { return this.pin(await this.load(reference), owner); }
  /** Used by a recovered operation after its durable result has been checked. */
  async releaseOwner(owner: WorkspaceOwner, resolved: boolean) {
    validOwner(owner);
    if (!resolved) throw new Error('workspace_owner_unresolved');
    for (const name of await readdir(join(this.root, 'references'))) {
      if (!name.endsWith('.json')) continue;
      const file = await open(join(this.root, 'references', name), constants.O_RDONLY | constants.O_NOFOLLOW);
      let value: WorkspaceReference;
      try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.size > WORKSPACE_REFERENCE_METADATA_BYTES || (info.mode & 0o777) !== 0o400) throw new Error('workspace_reference_changed');
        value = JSON.parse(await file.readFile('utf8')) as WorkspaceReference;
      } finally { await file.close(); }
      validID(value.id); validOwner(value.owner);
      if (name !== value.id + '.json') throw new Error('workspace_reference_changed');
      if (sameOwner(value.owner, owner)) await this.release(value, true);
    }
  }
  /** Caller must prove stop/resolution first. Unknown states retain their pins. */
  async release(reference: WorkspaceReference, resolved: boolean) {
    if (!resolved) throw new Error('workspace_owner_unresolved');
    await this.exclusive(async () => {
      await this.loadReference(reference, true);
      await this.budget.mutate(async () => {
        await rm(join(this.root, 'references', reference.id + '.json')); await this.sync(join(this.root, 'references'));
      });
    });
  }
  /** Called only after the root and every child have trusted stop receipts.
   * Durable candidate/Apply references outlive all execution generations. */
  async releaseStoppedGenerations(generations: ReadonlySet<string>) {
    await this.exclusive(async () => {
      for (const name of await readdir(join(this.root, 'references'))) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5); validID(id);
        const file = await open(join(this.root, 'references', name), constants.O_RDONLY | constants.O_NOFOLLOW);
        let value: WorkspaceCheckpoint & WorkspaceReference;
        try { const info = await file.stat(); if (!info.isFile() || info.nlink !== 1 || info.size > WORKSPACE_REFERENCE_METADATA_BYTES) throw new Error('workspace_reference_changed'); value = JSON.parse(await file.readFile('utf8')) as typeof value; }
        finally { await file.close(); }
        validOwner(value.owner); validateWorkspaceMetadata(value);
        if (value.id !== id) throw new Error('workspace_reference_changed');
        if (generations.has(value.owner.generation) && ['session', 'checkpoint', 'transfer'].includes(value.owner.kind)) await this.budget.mutate(() => rm(join(this.root, 'references', name)));
      }
      await this.sync(join(this.root, 'references'));
    });
    await this.collect();
  }
  async collect() { return this.exclusive(() => this.collectLocked()); }
  private async collectLocked() {
    const live = new Set<string>();
    for (const name of await readdir(join(this.root, 'references'))) {
      if (!name.endsWith('.json')) continue;
      const file = await open(join(this.root, 'references', name), constants.O_RDONLY | constants.O_NOFOLLOW);
      let value: WorkspaceCheckpoint & WorkspaceReference & { pending?: boolean };
      try { const info = await file.stat(); if (!info.isFile() || info.size > WORKSPACE_REFERENCE_METADATA_BYTES) throw new Error('workspace_reference_changed'); value = JSON.parse(await file.readFile('utf8')) as typeof value; }
      finally { await file.close(); }
      // Corrupt or unresolved ownership fails closed before deleting any object.
      validOwner(value.owner); const tree = validateWorkspaceMetadata(value);
      for (const row of tree.entries) if (row.sha256) live.add(row.sha256);
    }
    for (const name of await readdir(join(this.root, 'objects'))) if (/^[a-f0-9]{64}$/u.test(name) && !live.has(name)) await this.budget.mutate(() => rm(join(this.root, 'objects', name)));
    await this.sync(join(this.root, 'objects'));
  }
}
