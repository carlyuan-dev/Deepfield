/** Host-granted session. Paths are relative to its private workspace, never host paths. */
export interface ExecutionIdentity { taskId: string; generation: string }
export interface ExecutionFile { path: string; kind: 'file' | 'directory'; bytes: number }
export interface ExecutionText { text: string; version: string }
/** Continuation offsets index files in the ordered scoped tree, not match rows. */
export interface ExecutionSearchResult {
  matches: { path: string; line: number; text: string }[];
  truncated: boolean;
  nextOffset?: number;
}
export interface ExecutionCommandResult { exitCode: number; timedOut: boolean; output: string; truncated: boolean }
export interface ExecutionTerminal {
  stop: 'stopped' | 'unknown';
  /** Opaque host-owned frozen artifact reference; never a model-chosen destination. */
  artifactId?: string;
}
export interface ExecutionSessionPort {
  read(path: string): Promise<ExecutionText>;
  list(path: string): Promise<ExecutionFile[]>;
  search(path: string, query: string, offset?: number, limit?: number): Promise<ExecutionSearchResult>;
  write(path: string, text: string, expectedVersion: string | null): Promise<{ version: string }>;
  exec(command: string, timeoutSeconds: number): Promise<ExecutionCommandResult>;
  close(): Promise<ExecutionTerminal>;
  cancel(): Promise<ExecutionTerminal>;
}
export type ExecutionMutation =
  | { kind: 'write'; path: string; text: string; expectedVersion: string | null }
  | { kind: 'exec'; command: string; timeoutSeconds: number };
export type ExecutionMutationResult = { version: string } | ExecutionCommandResult;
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
