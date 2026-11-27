import type { AgentWorkerEvent } from '@deepfield/contracts';

/** Completion becomes visible only after the trusted workspace owner finishes. */
export async function* codingTurnLifecycle(
  events: () => AsyncIterable<AgentWorkerEvent>, finish: (successful: boolean) => Promise<boolean | void>,
  editableRequestId?: string,
): AsyncGenerator<AgentWorkerEvent> {
  let terminal: AgentWorkerEvent | undefined;
  let failed = false;
  let exhausted = false;
  let published: boolean | void = false;
  const failedEvent = (code: string, message: string): AgentWorkerEvent => ({ requestId: editableRequestId!, type: 'failed', code, message });
  const reportFailure = (stage: string, error: unknown) => {
    const reason = error instanceof Error && /^(?:candidate|coding|execution|workspace)_[a-z_]+$/u.test(error.message) ? error.message : 'execution_failed';
    console.warn('[coding] turn_failed', { requestId: editableRequestId, stage, reason });
  };
  try {
    for await (const event of events()) {
      if (event.type === 'failed') {
        failed = true;
        if (editableRequestId) { terminal = event; continue; }
      }
      if (event.type === 'completed' || event.type === 'handed_off') { if (!failed) terminal = event; }
      else yield event;
    }
    exhausted = true;
  } catch (error) {
    if (!editableRequestId) throw error;
    reportFailure('stream', error);
    terminal = failedEvent('worker_stream_failed', 'Coding worker stream failed');
  } finally {
    try { published = await finish(exhausted && !failed && terminal?.type === 'completed'); }
    catch (error) {
      if (!editableRequestId) throw error;
      reportFailure('finalize', error);
      if (terminal?.type !== 'failed') terminal = failedEvent('coding_finalize_failed', 'Coding candidate finalization failed');
    }
  }
  if (editableRequestId && terminal?.type !== 'handed_off') {
    if (terminal?.type === 'completed' && published === true) { yield terminal; return; }
    const failure = terminal?.type === 'failed' ? terminal : failedEvent('coding_candidate_not_published', 'Coding candidate was not published');
    if (failure.type === 'failed') yield { ...failure, outcomeText: failure.code === 'cancelled'
      ? '本轮已取消，未发布可应用的修改候选。本轮未写回原目录。'
      : '本轮未完成，未发布可应用的修改候选。本轮未写回原目录；生成过程中的完成说明不能作为交付结果。' };
    return;
  }
  if (terminal) yield terminal;
}
