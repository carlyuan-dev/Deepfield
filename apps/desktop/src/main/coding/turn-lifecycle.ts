import type { AgentWorkerEvent } from '@deepfield/contracts';

/** Completion becomes visible only after the trusted workspace owner finishes. */
export async function* codingTurnLifecycle(
  events: () => AsyncIterable<AgentWorkerEvent>, finish: (successful: boolean) => Promise<void>,
): AsyncGenerator<AgentWorkerEvent> {
  let terminal: AgentWorkerEvent | undefined;
  let failed = false;
  let exhausted = false;
  try {
    for await (const event of events()) {
      if (event.type === 'failed') failed = true;
      if (event.type === 'completed' || event.type === 'handed_off') terminal = event;
      else yield event;
    }
    exhausted = true;
  } finally {
    await finish(exhausted && !failed && terminal?.type === 'completed');
  }
  if (terminal) yield terminal;
}
