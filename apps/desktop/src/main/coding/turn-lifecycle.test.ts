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
