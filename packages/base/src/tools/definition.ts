import type { Static, TSchema } from "typebox";
import type { ToolFailureCode } from "./errors.js";
import type { ToolIdentity } from "./contracts.js";
import type { ToolMeterCategory } from "./budget-contract.js";
import type { ToolSet } from "./tool-set.js";

export type { ToolMeterCategory } from "./budget-contract.js";

export type ToolActor =
  | "main_agent"
  | "capability"
  | "child_agent"
  | "direct_ui"
  | "developer_probe";

export interface ToolRunContext {
  /** Assigned by the Runner, matching the audited execution identity. */
  readonly executionId?: string;
  traceId: string;
  actor: ToolActor;
  projectId?: string;
  agentTurnIndex?: number;
  batchId?: string;
  toolCallId?: string;
  /** Called exactly when an external Provider/transport dispatch begins. */
  markBudgetConsumed?: () => void;
  toolSet?: ToolSet;
  /**
   * Immutable authorization fingerprint of the ToolSet snapshot captured by
   * the Runner (see ExecutorScope). A plain string, never the ToolSet itself:
   * executors can bind scope-owned state to it but cannot alter authorization.
   */
  toolSetFingerprint?: string;
  confirmations?: ReadonlySet<string>;
}

export type ToolEffect =
  | "network.read.public"
  | "system.read"
  | "local.compute"
  | "conversation.read"
  | "project.read"
  | "project.write"
  | "project.execute"
  | "imported_file.read"
  | "external.open"
  | "document.write";

export interface ToolRetryPolicy {
  readonly maxRetries: 0 | 1 | 2;
  readonly backoffMs: number;
}

export interface ToolMeter {
  readonly category: ToolMeterCategory;
  readonly countsBytes: boolean;
  readonly countsTime: boolean;
  /** Omit for normal executor-entry accounting; retrieval tools opt into a later marker. */
  readonly commitOn?: "external_dispatch";
}

export interface ToolProgress {
  kind: string;
  message?: string;
  bytes?: number;
  percent?: number;
}

export interface ToolExecutor<TInput, TOutput> {
  (
    input: TInput,
    context: ToolRunContext,
    signal: AbortSignal,
    onProgress?: (progress: ToolProgress) => void,
  ): Promise<TOutput>;
}

export interface ToolDefinition<TInput extends TSchema, TOutput extends TSchema> {
  readonly identity: ToolIdentity;
  readonly label: string;
  readonly description: string;
  /** Short end-user copy for deterministic feature listings. */
  readonly userFacing?: { readonly name: string; readonly description: string };
  readonly inputSchema: TInput;
  readonly outputSchema: TOutput;
  readonly effect: ToolEffect;
  readonly timeoutMs: number;
  readonly retry: ToolRetryPolicy;
  readonly concurrency: number;
  readonly meter: ToolMeter;
  readonly model?: {
    readonly formatOutput: (output: Static<TOutput>, context?: Readonly<Pick<ToolRunContext, "traceId" | "actor" | "toolCallId" | "executionId">>) => string;
    /** Trusted recovery copy from a stable code only; never receives raw input or exceptions. */
    readonly formatFailure?: (code: ToolFailureCode) => string | undefined;
  };
  readonly execute: ToolExecutor<Static<TInput>, Static<TOutput>>;
}
