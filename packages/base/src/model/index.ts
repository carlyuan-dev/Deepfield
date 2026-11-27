import type { LlmRuntimeSnapshot } from "../config/llm.js";

export type * from "./contracts.js";
export type * from "./observation.js";
export { ModelGatewayError, classifyModelGatewayError } from "./errors.js";
export type { ModelGatewayErrorCategory, ModelTransportFailure } from "./errors.js";

/** Pure routing predicate shared by callers without loading provider runtimes. */
export function usesOfficialOpenAIResponses(snapshot: LlmRuntimeSnapshot): boolean {
  return snapshot.provider === "openai" && snapshot.protocol === "openai_compatible"
    && new URL(snapshot.baseUrl).origin === "https://api.openai.com"
    && /^gpt-6(?:[.-]|$)/.test(snapshot.modelId);
}
