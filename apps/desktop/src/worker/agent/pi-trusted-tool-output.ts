// Trusted, in-memory tool output channel. Object identity prevents serialized
// model content from becoming an execution receipt; entries follow GC.
const successfulOutputs = new WeakMap<object, unknown>();

export function recordSuccessfulToolOutput(result: object, output: unknown): void {
  successfulOutputs.set(result, output);
}

export function successfulToolOutput(result: object): unknown {
  return successfulOutputs.get(result);
}
