import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { AgentWorkerRequest } from '@deepfield/contracts';
import type { HostClient } from '../host-client.js';
import type { ExecutionHandoff } from '../agent/execution-handoff.js';

/** Only requests scope. The worker can never grant it or select host paths. */
export function createPiCodingScopeTools(request: AgentWorkerRequest, host: Pick<HostClient, 'request'>, handoff: ExecutionHandoff): AgentTool<any>[] {
  if (!request.context.coding || request.context.coding.editable) return [];
  const definitions=[{name:'prepare_coding_task',label:'准备代码任务',method:'coding.prepare',description:'Prepare an isolated editable copy of the user-selected project when code changes or execution are requested. This requests scope once; never writes the original directory.'},{name:'prepare_coding_apply',label:'准备应用代码变更',method:'coding.apply.prepare',description:'Request final user confirmation to apply the already completed, reviewed code changes to the original project. Use only when the user asks to apply saved changes. Do not run a new coding task or repeat existing edits. Host checks the frozen candidate and detects original-file conflicts.'}] as const;
  return definitions.map(definition=>({ name:definition.name,label:definition.label,
    description:definition.description,
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async (id, _input, signal) => {
      signal?.throwIfAborted();
      const reply = await host.request(definition.method, { chatRequestId: request.requestId, toolCallId: id }) as { result: { status?: string } };
      signal?.throwIfAborted();
      if (reply.result?.status === 'waiting') handoff.request();
      return { content: [{ type: 'text', text: JSON.stringify(reply.result) }], details: {} };
    },
  }));
}
