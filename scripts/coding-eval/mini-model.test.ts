import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { createUsageRepository, migrate } from '@deepfield/persistence';
import { createMainUsageRuntime } from '../../apps/desktop/src/main/usage-runtime.js';
import type { LlmRuntimeSnapshot } from '@deepfield/contracts';
import { createMiniModelTransport } from './mini-model.js';
const profile: LlmRuntimeSnapshot = { id:'openai-test', name:'Synthetic', provider:'openai', protocol:'openai_compatible', baseUrl:'https://api.openai.com/v1', modelId:'gpt-6.1-sol', apiKey:'test-secret-never-log', contextWindow:65536 };
const result = { id:'resp_1', object:'response', status:'completed', output:[{id:'rs_1',type:'reasoning',summary:[],encrypted_content:'opaque-round-1'}, {id:'fc_1', type:'function_call', call_id:'call_1', name:'bash', arguments:'{"command":"echo 42"}'}], usage:{input_tokens:100,output_tokens:12,input_tokens_details:{cached_tokens:80}} };
async function setup(fetcher: typeof fetch, change: Partial<LlmRuntimeSnapshot> = {}) {
  const db = new DatabaseSync(':memory:'); migrate(db); const repository=createUsageRepository(db), usage=createMainUsageRuntime(repository), controller=new AbortController();
  const model=createMiniModelTransport({profile:{...profile,...change},requestId:'responses-test',recorder:usage.recorder,signal:controller.signal,fetcher});
  return {model,controller,async rows(){await usage.recorder.flush();return repository.readRange({serviceKind:'llm',from:'1970-01-01T00:00:00.000Z',to:'9999-12-31T23:59:59.999Z',timeZone:'UTC'});},async close(){await usage.shutdown();db.close();}};
}
it('uses stateless Responses settings and retains native output plus actual usage', async () => {
  const bodies:any[]=[]; const run=await setup(async(url,init)=>{expect(String(url)).toBe('https://api.openai.com/v1/responses');bodies.push(JSON.parse(String(init!.body)));return Response.json(result);});
  try {
    const first=await run.model.query([{role:'user',content:'repair'}],[{type:'function',name:'bash'}]);
    expect(first).toMatchObject(result);
    await run.model.query([...result.output,{type:'function_call_output',call_id:'call_1',output:'42'}],[]);
    expect(bodies[0]).toMatchObject({store:false,max_output_tokens:8192,reasoning:{effort:'low',summary:'auto'},include:['reasoning.encrypted_content'],input:[{role:'user',content:'repair'}]});
    expect(bodies[0]).not.toHaveProperty('messages'); expect(bodies[0]).not.toHaveProperty('max_tokens');
    expect(bodies[1].input).toEqual([...result.output,{type:'function_call_output',call_id:'call_1',output:'42'}]);
    expect(await run.rows()).toEqual(expect.arrayContaining([expect.objectContaining({inputTokens:100,outputTokens:12,cacheReadTokens:80,outcome:'succeeded'})]));
  }finally{await run.close();}
});
it('records malformed Responses and HTTP failures without leaking credentials, retaining usage on invalid output',async()=>{
  let n=0; const run=await setup(async()=>++n===1?Response.json({...result,output:null}):new Response(profile.apiKey,{status:401}));
  try{
    await expect(run.model.query([],[])).rejects.toMatchObject({code:'model_response_invalid',retryable:true});
    await expect(run.model.query([],[])).rejects.toMatchObject({code:'model_http_401',retryable:false});
    const rows=await run.rows();expect(rows).toHaveLength(2);expect(rows[0]).toMatchObject({inputTokens:100,outputTokens:12,cacheReadTokens:80,outcome:'failed'});expect(JSON.stringify(rows)).not.toContain(profile.apiKey);expect(run.model.attempts).toBe(2);
  }finally{await run.close();}
});
it('sanitizes Responses artifacts and treats invalid counters as unknown',async()=>{
  const run=await setup(async()=>Response.json({...result,id:profile.apiKey,usage:{input_tokens:-1,output_tokens:'invalid'},output:[{type:'function_call',call_id:'c',name:'bash',arguments:JSON.stringify({command:profile.apiKey})}]}));
  try{expect(JSON.stringify(await run.model.query([],[]))).not.toContain(profile.apiKey);expect((await run.rows())[0]).toMatchObject({inputTokens:null,outputTokens:null});}finally{await run.close();}
});
it.each([{provider:'qwen',modelId:'gpt-6.1-sol'}, {baseUrl:'https://gateway.invalid/v1'}, {modelId:'gpt-4.1'}])('keeps compatible completions for %j',async(change)=>{
  const run=await setup(async(url,init)=>{expect(String(url)).toContain('/chat/completions');expect(JSON.parse(String(init!.body))).toHaveProperty('messages');return Response.json({choices:[{message:{role:'assistant',content:'ok'}}]});},change);
  try{await run.model.query([],[]);}finally{await run.close();}
});
it('cancels in-flight Responses while recording the actual started attempt',async()=>{
  const run=await setup(async(_url,init)=>new Promise((_resolve,reject)=>{init!.signal!.addEventListener('abort',()=>reject(new Error(profile.apiKey)),{once:true});queueMicrotask(()=>run.controller.abort());}));
  try{await expect(run.model.query([],[])).rejects.toMatchObject({code:'cancelled',retryable:false});expect((await run.rows())[0]).toMatchObject({outcome:'cancelled'});expect(run.model.attempts).toBe(1);}finally{await run.close();}
});

it.each([
  {output:[{type:'function_call',name:'bash',arguments:'{}'}]},
  {output:[null]},
  {status:'failed',error:{message:profile.apiKey}},
])('rejects unusable Responses while accounting its supplier usage: %j',async(change)=>{
  const run=await setup(async()=>Response.json({...result,...change}));
  try{await expect(run.model.query([],[])).rejects.toMatchObject({retryable:true});expect((await run.rows())[0]).toMatchObject({outcome:'failed',inputTokens:100,outputTokens:12,cacheReadTokens:80});}finally{await run.close();}
});

it('uses Qwen low, preserves native reasoning_content through replay and bills the full completion', async () => {
  const bodies: any[] = [];
  const native = { role: 'assistant', content: 'inspect', reasoning_content: 'native reasoning α\nnext', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{"command":"true"}' } }] };
  const run = await setup(async (_url, init) => { bodies.push(JSON.parse(String(init!.body))); return Response.json({ choices: [{ finish_reason: 'tool_calls', message: native }], usage: { prompt_tokens: 100, completion_tokens: 80, completion_tokens_details: { reasoning_tokens: 60 } } }); }, { provider: 'qwen', modelId: 'qwen3-coder-plus', baseUrl: 'https://fixture.invalid/v1' });
  try {
    const first = await run.model.query([{ role: 'user', content: 'repair' }], []);
    expect(first.choices[0].message).toEqual(native);
    await run.model.query([{ role: 'user', content: 'repair' }, first.choices[0].message, { role: 'tool', tool_call_id: 'c1', content: 'ok' }], []);
    for (const body of bodies) expect(body).toMatchObject({ enable_thinking: true, reasoning_effort: 'low' });
    expect(bodies[1].messages[1]).toEqual(native);
    expect((await run.rows()).map(row => row.outputTokens)).toEqual([80, 80]);
  } finally { await run.close(); }
});

it('matches DeepSeek Flash production low parameters and replays native tool reasoning without moving it into content', async () => {
  const { PiModelGateway } = await import('@deepfield/base/model/runtime');
  const { Type } = await import('typebox');
  const profile: LlmRuntimeSnapshot = { id: 'deepseek-offline', name: 'DeepSeek Flash', provider: 'deepseek', protocol: 'openai_compatible', baseUrl: 'https://api.deepseek.com', modelId: 'deepseek-flash', contextWindow: 128000, apiKey: 'offline-key' };
  const bodiesD: any[] = [], bodiesM: any[] = [];
  const native = { role: 'assistant', content: 'inspect', reasoning_content: 'native reasoning α\nnext', tool_calls: [{ id: 'call_ds', type: 'function', function: { name: 'bash', arguments: '{"command":"true"}' } }] };
  const usage = { prompt_tokens: 100, completion_tokens: 80, prompt_cache_hit_tokens: 64 };
  const gateway = new PiModelGateway({ usage: { startAttempt: () => ({ operationId: 'op', attemptId: 'attempt', update() {}, finish() {} }) }, snapshotIdentity: () => ({}), fetch: async (_url, init) => {
    bodiesD.push(JSON.parse(String(init!.body)));
    return new Response('data: ' + JSON.stringify({ id: 'ds', choices: [{ index: 0, delta: { ...native, role: undefined, tool_calls: native.tool_calls.map(call => ({ ...call, index: 0 })) }, finish_reason: 'tool_calls' }], usage }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const model = gateway.createModel(profile), stream = gateway.createStream(profile);
  const user = { role: 'user' as const, content: 'repair', timestamp: 1 };
  const context = { messages: [user] as import('@earendil-works/pi-ai').Message[], tools: [{ name: 'bash', description: 'Run command', parameters: Type.Object({ command: Type.String() }) }] };
  const firstD = await stream(model, context, { apiKey: profile.apiKey, reasoning: 'low' }).result();
  expect(firstD.stopReason).toBe('toolUse');
  const call = firstD.content.find(block => block.type === 'toolCall')!;
  context.messages.push(firstD, { role: 'toolResult', toolName: 'bash', toolCallId: call.id, content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 2 });
  await stream(model, context, { apiKey: profile.apiKey, reasoning: 'low' }).result();
  const run = await setup(async (_url, init) => { bodiesM.push(JSON.parse(String(init!.body))); return Response.json({ choices: [{ finish_reason: 'tool_calls', message: native }], usage }); }, profile);
  try {
    const firstM = await run.model.query([{ role: 'user', content: 'repair' }], [{ type: 'function', function: { name: 'bash' } }]);
    expect(firstM.choices[0].message).toEqual(native);
    await run.model.query([{ role: 'user', content: 'repair' }, firstM.choices[0].message, { role: 'tool', tool_call_id: 'call_ds', content: 'ok' }], [{ type: 'function', function: { name: 'bash' } }]);
    const parameters = (body: any) => ({ model: body.model, max_tokens: body.max_tokens, thinking: body.thinking, reasoning_effort: body.reasoning_effort, parallel_tool_calls: body.parallel_tool_calls });
    expect(parameters(bodiesD[0])).toEqual({ model: 'deepseek-flash', max_tokens: 8192, thinking: { type: 'enabled' }, reasoning_effort: 'low', parallel_tool_calls: undefined });
    expect(parameters(bodiesM[0])).toEqual(parameters(bodiesD[0]));
    for (const body of [...bodiesD, ...bodiesM]) {
      expect(parameters(body)).toEqual(parameters(bodiesD[0]));
      expect(body).not.toHaveProperty('temperature'); expect(body).not.toHaveProperty('enable_thinking');
    }
    for (const body of [bodiesD[1], bodiesM[1]]) {
      const assistant = body.messages.find((message: any) => message.role === 'assistant');
      expect(assistant).toMatchObject(native);
      expect(assistant.content).toBe('inspect');
    }
    expect((await run.rows()).map(row => ({ output: row.outputTokens, cache: row.cacheReadTokens }))).toEqual([{ output: 80, cache: 64 }, { output: 80, cache: 64 }]);
    if (process.env.CODING_PARITY_EVIDENCE) {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(process.env.CODING_PARITY_EVIDENCE, JSON.stringify({ kind: 'offline-actual-serialization', model: profile.modelId, contextWindow: profile.contextWindow, D: bodiesD, M: bodiesM, actualApiCalls: 0, dockerCalls: 0 }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
  } finally { await run.close(); }
});
