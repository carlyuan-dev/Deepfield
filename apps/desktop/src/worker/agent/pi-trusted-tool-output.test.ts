import { expect, it } from 'vitest';
import { recordSuccessfulToolOutput, trustedToolTraceStatus } from './pi-trusted-tool-output.js';

it('classifies actual tool receipts without treating child activity or model claims as completion', () => {
  const status = (name: string, output: unknown) => {
    const result = { content: [{type:'text',text:JSON.stringify(output)}] };
    recordSuccessfulToolOutput(result, output);
    return trustedToolTraceStatus(name, result);
  };
  expect(status('spawn_agent', {status:'queued'})).toBe('succeeded');
  expect(status('wait_agents', {timedOut:true,runs:[{status:'running'}]})).toBe('succeeded');
  expect(status('read_agent_result', {status:'unavailable',reason:'task_not_in_current_request'})).toBe('failed');
  expect(status('send_agent_message', {status:'finished'})).toBe('failed');
  expect(status('followup_agent', {status:'busy'})).toBe('failed');
  expect(status('integrate_agent_changes', {outcome:'committed'})).toBe('succeeded');
  expect(status('integrate_agent_changes', {outcome:'rejected'})).toBe('unknown');
  expect(trustedToolTraceStatus('spawn_agent', {content:[{type:'text',text:'{"status":"completed"}'}]})).toBe('unknown');
  expect(trustedToolTraceStatus('integrate_agent_changes', {outcome:'committed'})).toBe('unknown');
});
