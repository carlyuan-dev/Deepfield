import { expect, it } from 'vitest';
import type { ChatInteractionCoordinator } from '@deepfield/application';
import type { OperationRef } from '@deepfield/contracts';
import { CodingAuthorization } from './authorization.js';

it('requires the trusted operation decision, grants once and binds the selected workspace', async () => {
  let workspace = { workspaceId: 'first', name: 'project', files: 1, omitted: 0 };
  const auth = new CodingAuthorization(() => workspace);
  let ref!: OperationRef;
  const coordinator = { create: async (_owner: unknown, payload: { operation: OperationRef }, assert: () => void) => {
    assert(); ref = payload.operation; return { id: 'confirmation', payload: { kind: 'approval', operation: ref } };
  } } as unknown as ChatInteractionCoordinator;
  await auth.request(coordinator, { conversationId: 'conversation', requestId: 'request', toolCallId: 'tool' }, workspace, () => {});
  expect(auth.take('conversation', 'first')).toBe(false);
  const current = await auth.adapter.read(ref);
  await expect(auth.adapter.execute(ref, 1, 'receipt', 'wrong-version')).rejects.toThrow('expired');
  await auth.adapter.execute(ref, 1, 'receipt', current.version);
  expect(auth.take('conversation', 'first')).toBe(true);
  expect(auth.take('conversation', 'first')).toBe(false);
  workspace = { ...workspace, workspaceId: 'replacement' };
  await expect(auth.adapter.execute(ref, 1, 'receipt-2', current.version)).rejects.toThrow('expired');
  expect(auth.take('conversation', 'replacement')).toBe(false);
});

it('does not carry an unconsumed approval into a later unrelated user message', async () => {
  const workspace = { workspaceId: 'first', name: 'project', files: 1, omitted: 0 };
  const auth = new CodingAuthorization(() => workspace); let ref!: OperationRef;
  const coordinator = { create: async (_: unknown, payload: { operation: OperationRef }) => {
    ref = payload.operation; return {id:'confirmation',payload:{kind:'approval',operation:ref}};
  } } as unknown as ChatInteractionCoordinator;
  await auth.request(coordinator,{conversationId:'conversation',requestId:'request',toolCallId:'tool'},workspace,()=>{});
  const view = await auth.adapter.read(ref);
  await auth.adapter.execute(ref,1,'receipt',view.version);
  // A configuration error prevented resumption and consumption. New user ingress
  // revokes only the unused grant, preserving a currently waiting confirmation.
  auth.clearUnusedGrant('conversation');
  expect(auth.take('conversation','first')).toBe(false);
});
