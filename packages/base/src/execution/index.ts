/** Host-granted session. Paths are relative to its private workspace, never host paths. */
export interface ExecutionIdentity { taskId: string; generation: string }
export interface ExecutionFile { path: string; kind: 'file' | 'directory' | 'symlink'; bytes: number; target?: string }
export interface ExecutionText { text: string; version: string }
/** Continuation offsets index files in the ordered scoped tree, not match rows. */
export interface ExecutionSearchResult {
  matches: { path: string; line: number; text: string }[];
  truncated: boolean;
  nextOffset?: number;
}
export interface ExecutionReadPageOptions { cursor?: string; offset?: number; limit?: number }
export type ExecutionReadPage =
  | { kind: 'binary'; path: string; version: string; bytes: number }
  | { kind: 'text'; path: string; version: string; bytes: number; text: string; startByte: number; endByte: number;
      startLine: number; endLine: number; fragment: boolean; eof: boolean; nextCursor?: string };
export interface ExecutionListPageOptions { cursor?: string; offset?: number; limit?: number }
export interface ExecutionListPage { entries: ExecutionFile[]; version: string; complete: boolean; nextCursor?: string }
export interface ExecutionSearchPageOptions { cursor?: string; offset?: number; limit?: number }
export interface ExecutionSearchPage {
  matches: { path: string; line: number; text: string; byteOffset?: number; version?: string; readCursor?: string }[];
  scannedBytes: number; hashedBytes: number; scannedFiles: number; complete: boolean;
  uncovered: { path: string; reason: 'binary' | 'size' | 'budget' | 'match_excerpt' | 'legacy_backend'; count?: number }[];
  nextCursor?: string; nextOffset?: number;
}
/** Backend-confirmed paths into one private copy, scoped to a single execution.
 * These identify mount topology, not immutable contents or equality across sessions. */
export interface ExecutionWorkspacePaths { workingDirectory: string; sameCopyPaths: string[] }
export interface ExecutionCommandResult { exitCode: number; timedOut: boolean; output: string; truncated: boolean }
export interface ExecutionTerminal {
  stop: 'stopped' | 'unknown';
  /** Opaque host-owned frozen artifact reference; never a model-chosen destination. */
  artifactId?: string;
}
/** Opaque immutable host snapshot, never a model-supplied filesystem path. */
export interface ExecutionCheckpoint { checkpointId: string; revision: number; digest: string }
export interface ExecutionIntegration {
  checkpointId: string;
  expectedRevision: number;
  expectedDigest: string;
}
export type ExecutionIntegrationResult =
  | { outcome: 'committed'; revision: number; digest: string }
  | { outcome: 'rolled_back'; revision: number; digest: string; error: 'integration_failed' };
export interface ExecutionSessionPort {
  read(path: string): Promise<ExecutionText>;
  readPage?(path: string, options?: ExecutionReadPageOptions): Promise<ExecutionReadPage>;
  listPage?(path: string, options?: ExecutionListPageOptions): Promise<ExecutionListPage>;
  searchPage?(path: string, query: string, options?: ExecutionSearchPageOptions): Promise<ExecutionSearchPage>;
  list(path: string): Promise<ExecutionFile[]>;
  search(path: string, query: string, offset?: number, limit?: number): Promise<ExecutionSearchResult>;
  write(path: string, text: string, expectedVersion: string | null): Promise<{ version: string }>;
  exec(command: string, timeoutSeconds: number): Promise<ExecutionCommandResult>;
  checkpoint?(): Promise<ExecutionCheckpoint>;
  integrate?(input: ExecutionIntegration): Promise<ExecutionIntegrationResult>;
  close(): Promise<ExecutionTerminal>;
  cancel(): Promise<ExecutionTerminal>;
}
export type ExecutionMutation =
  | { kind: 'write'; path: string; text: string; expectedVersion: string | null }
  | { kind: 'exec'; command: string; timeoutSeconds: number }
  | ({ kind: 'integrate' } & ExecutionIntegration);
export type ExecutionMutationResult = { version: string } | ExecutionCommandResult | ExecutionIntegrationResult;
/** A trusted backend proved rejection before any mutation occurred. */
export class ExecutionRejectedError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'ExecutionRejectedError'; }
}
export interface ExecutionReceipt extends ExecutionIdentity {
  operationId: string;
  fingerprint: string;
  state: 'pending' | 'completed' | 'rejected' | 'unknown';
  rejectionCode?: string;
  result?: ExecutionMutationResult;
}
/** Put resolves only after durable storage. One task owner serializes these calls. */
export interface ExecutionReceiptStore {
  get(identity: ExecutionIdentity, operationId: string): Promise<ExecutionReceipt | undefined>;
  put(receipt: ExecutionReceipt): Promise<void>;
}
