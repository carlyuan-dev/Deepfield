// Trusted, in-memory tool output channel. Object identity prevents serialized
// model content from becoming an execution receipt; entries follow GC.
const successfulOutputs = new WeakMap<object, unknown>();
const failedOutputs = new WeakSet<object>();

/** A validated host rejection is observable, but cannot authorize completion. */
export function recordFailedToolOutput(result: object): void {
  failedOutputs.add(result);
}

export function recordSuccessfulToolOutput(result: object, output: unknown): void {
  successfulOutputs.set(result, output);
}

export function successfulToolOutput(result: object): unknown {
  return successfulOutputs.get(result);
}
import type { TraceStatus } from '@deepfield/base/trace';


/** Execution status comes from the adapter's private receipt, not model text.
 * Success here describes the tool operation, not completion of a child task. */
export function trustedToolTraceStatus(name: string, result: object): TraceStatus {
  if (failedOutputs.has(result)) return 'failed';
  if (!successfulOutputs.has(result)) return 'unknown';
  const output = successfulOutputs.get(result);
  const receipt = output && typeof output === 'object' ? output as Record<string, unknown> : undefined;
  if (name === 'integrate_agent_changes') return receipt?.outcome === 'committed' ? 'succeeded' : 'unknown';
  const taskTools = ['send_agent_message', 'followup_agent', 'read_agent_result', 'cancel_agent'];
  if (taskTools.includes(name) && receipt?.status === 'unavailable' && receipt.reason === 'task_not_in_current_request') return 'failed';
  if (name === 'send_agent_message' && receipt?.status === 'finished') return 'failed';
  if (name === 'followup_agent' && receipt?.status === 'busy') return 'failed';
  return 'succeeded';
}
