import { expect, it } from 'vitest';
import type { AgentWorkerEvent } from '@deepfield/contracts';
import { codingTurnLifecycle } from './turn-lifecycle.js';

it('freezes only an explicit successful completion, before publishing completion', async () => {
  const actions: string[] = [];
  async function* events(): AsyncGenerator<AgentWorkerEvent> { yield {requestId:'r',type:'completed',text:'done'}; }
  for await (const event of codingTurnLifecycle(events, async successful => { actions.push(successful ? 'freeze' : 'cancel'); })) actions.push(event.type);
  expect(actions).toEqual(['freeze','completed']);
});
it.each(['throw','eof','handoff','failed'] as const)('never publishes a candidate after %s', async mode => {
  let published = false, cancelled = false;
  async function* events(): AsyncGenerator<AgentWorkerEvent> {
    if(mode === 'throw') throw new Error('worker disconnected after writing');
    if(mode === 'handoff') yield {requestId:'r',type:'handed_off'};
    if(mode === 'failed') yield {requestId:'r',type:'failed',code:'INTERNAL.UNKNOWN',message:'failed'};
  }
  try { for await(const _ of codingTurnLifecycle(events,async success=>{published=success;cancelled=!success;})) {} } catch(error) { expect(mode).toBe('throw'); }
  expect(published).toBe(false); expect(cancelled).toBe(true);
});

it('cleans up when the worker cannot synchronously create its stream', async () => {
  let cancelled = false;
  const stream = codingTurnLifecycle(() => { throw new Error('post failed'); }, async successful => { cancelled = !successful; });
  await expect(stream.next()).rejects.toThrow('post failed');
  expect(cancelled).toBe(true);
});

it.each(['agent_error', 'cancelled', 'freeze_error', 'missing_candidate', 'stream_error', 'eof'] as const)('replaces an unaccepted Coding conclusion after %s and keeps failure diagnostics', async mode => {
  const forwarded: AgentWorkerEvent[] = [];
  let finished = false;
  async function* events(): AsyncGenerator<AgentWorkerEvent> {
    yield { requestId: 'r', type: 'text_delta', delta: '修复完成，验证通过。' };
    if (mode === 'stream_error') throw new Error('worker disconnected');
    if (mode === 'eof') return;
    if (mode === 'agent_error' || mode === 'cancelled') yield { requestId: 'r', type: 'failed', code: mode, message: 'original failure' };
    else yield { requestId: 'r', type: 'completed', text: '修复完成，验证通过。' };
  }
  for await (const event of codingTurnLifecycle(events, async () => {
    finished = true;
    if (mode === 'freeze_error') throw new Error('candidate_changed');
    return false;
  }, 'r')) {
    if (event.type === 'failed') expect(finished).toBe(true);
    forwarded.push(event);
  }
  expect(forwarded.some(event => event.type === 'completed')).toBe(false);
  const failure = forwarded.at(-1);
  expect(failure).toMatchObject({ type: 'failed', outcomeText: expect.stringContaining('未发布可应用的修改候选') });
  if (mode === 'cancelled' || mode === 'agent_error') expect(failure).toMatchObject({ code: mode, message: 'original failure' });
});

it('publishes a normal editable completion only after the current request candidate is accepted', async () => {
  const forwarded: AgentWorkerEvent[] = [];
  async function* events(): AsyncGenerator<AgentWorkerEvent> { yield { requestId: 'r', type: 'completed', text: '目标修改及检查完成。' }; }
  for await (const event of codingTurnLifecycle(events, async successful => successful, 'r')) forwarded.push(event);
  expect(forwarded).toEqual([{ requestId: 'r', type: 'completed', text: '目标修改及检查完成。' }]);
});
