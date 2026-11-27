import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  LlmRuntimeSnapshot,
  SearchRuntimeSnapshot,
} from "@deepfield/contracts/model-config";
import type { SearchProvider } from "@deepfield/base/search";
import type { RuntimeSystemContextOptions } from "./runtime-system-context.js";
import type {
  PiRunDiagnostic,
  PiRuntime,
  PiToolSessionProvider,
  SkillCatalogProvider,
} from "./pi-runtime.js";
import type { ExecutionHandoff } from "./execution-handoff.js";
import type { ModelRequestObserver } from "@deepfield/capability-sdk/model-observation";

export interface PiAgentExecutorDependencies {
  runtime: PiRuntime;
  getApiKey: (
    snapshot: LlmRuntimeSnapshot,
    providerId: string,
  ) => Promise<string>;
  createSearchProvider: (snapshot: SearchRuntimeSnapshot) => SearchProvider;
}

export interface PiAgentExecutorOptions {
  /** Trusted Chat binding; enables Coding work-budget guidance and explicit result submission. */
  coding?: boolean;
  tools?: AgentTool<any>[];
  skills?: SkillCatalogProvider;
  runtimeContext?: RuntimeSystemContextOptions;
  toolSessions?: PiToolSessionProvider;
  toolActor?: "main_agent" | "capability" | "child_agent";
  diagnosticSink?: (diagnostic: PiRunDiagnostic) => void;
  handoff?: ExecutionHandoff;
  hasPendingMessages?: () => boolean;
  /** Monotonic host fact: this request coordinator has held at least one task. */
  hasRequestCollaborationTasks?: () => boolean;
  observeModelRequest?: ModelRequestObserver;
}
