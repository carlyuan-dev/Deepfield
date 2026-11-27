import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { AppError, appResult, CODING_CHANNELS } from '@deepfield/contracts';
import type { IpcMainLike } from '../ipc.js';
import type { CodingEnvironment } from '@deepfield/contracts';
import type { CodingWorkspaceHost } from './workspace-host.js';

export function registerCodingIpc(ipc: IpcMainLike, host: () => CodingWorkspaceHost | undefined, pick: () => Promise<string | undefined>, prepareApply?: (conversationId:string,taskId:string,revision:string)=>Promise<void>, environment?: () => { getStatus(): CodingEnvironment; repair(): Promise<unknown> } | undefined) {
  ipc.handle(CODING_CHANNELS.changePage, (_event, ...args) => appResult(async () => {
    const schema = Type.Tuple([Type.String({ minLength: 1, maxLength: 200 }), Type.String({ minLength: 1, maxLength: 200 }), Type.String({ pattern: '^[a-f0-9]{64}$' }),
      Type.String({ minLength: 1, maxLength: 4096 }), Type.Union([Type.Literal('before'), Type.Literal('after')]), Type.Integer({ minimum: 0, maximum: 64 * 1024 * 1024 })]);
    if (!Value.Check(schema, args)) throw new AppError('INPUT.INVALID');
    const current = host(); if (!current) throw new AppError('INTERNAL.UNKNOWN');
    return current.changePage(...args);
  }));
  for (const action of ['environment', 'repairEnvironment'] as const) {
    ipc.handle(CODING_CHANNELS[action], (_event, ...args) => appResult(async () => {
      if (args.length) throw new AppError('INPUT.INVALID');
      const runtime = environment?.();
      if (!runtime) throw new AppError('INTERNAL.UNKNOWN');
      if (action === 'repairEnvironment') await runtime.repair();
      return runtime.getStatus();
    }));
  }
  ipc.handle(CODING_CHANNELS.prepareApply,(_event,...args)=>appResult(async()=>{
    if(!Value.Check(Type.Tuple([Type.String({minLength:1,maxLength:200}),Type.String({minLength:1,maxLength:200}),Type.String({pattern:'^[a-f0-9]{64}$'})]),args)||!prepareApply)throw new AppError('INPUT.INVALID');
    await prepareApply(args[0],args[1],args[2]);return null;
  }));
  const argsSchema = Type.Tuple([Type.String({ minLength: 1, maxLength: 200 })]);
  for (const action of ['get', 'choose', 'clear', 'result'] as const) {
    ipc.handle(CODING_CHANNELS[action], (_event, ...args) => appResult(async () => {
      if (!Value.Check(argsSchema, args)) throw new AppError('INPUT.INVALID');
      const current = host();
      if (!current) { if (action === 'get' || action === 'result') return null; throw new AppError('INTERNAL.UNKNOWN'); }
      return action === 'choose' ? current.choose(args[0], pick) : current[action](args[0]);
    }));
  }
  return () => { for (const channel of Object.values(CODING_CHANNELS)) ipc.removeHandler(channel); };
}
