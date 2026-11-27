import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { boundedCommand } from './bounded-command.js';
// Opt in with a pinned upstream checkout and its Python environment.
const miniRoot=process.env.CODING_MINI_ROOT??'';
const python=process.env.CODING_MINI_PYTHON??'';
const reasoning={type:'reasoning',id:'rs_1',summary:[],encrypted_content:'opaque-encrypted-original'};
function response(command:string,call:string, extras:unknown[]=[]) {return {object:'response',id:`resp_${call}`,status:'completed',output:[...extras,{type:'function_call',id:`fc_${call}`,call_id:call,name:'bash',arguments:JSON.stringify({command})}]};}
async function bridge(replies:unknown[], modelApi='responses', modelName='gpt-6.1-sol') {
  const input=[{miniRoot,modelName,modelApi,problem:'Repair answer to return 42'},...replies].map(x=>JSON.stringify(x)).join('\n')+'\n';
  const configDirectory=mkdtempSync(join(tmpdir(),'deepfield-mini-config-'));
  try {
    const output=await boundedCommand(python,['-I','-u',resolve('scripts/coding-eval/mini-bridge.py')],{input,env:{MSWEA_SILENT_STARTUP:'1',MSWEA_GLOBAL_CONFIG_DIR:configDirectory},timeoutMs:20000});
    return output.toString().trim().split('\n').map(line=>JSON.parse(line));
  } finally {
    rmSync(configDirectory,{recursive:true,force:true});
  }
}
describe.skipIf(!existsSync(python)||!existsSync(miniRoot))('fixed upstream Responses bridge without model or Docker calls',()=>{
  it('executes two native bash tool rounds, replays encrypted output unchanged and preserves Submitted',async()=>{
    const first=response('echo 42','call_1',[reasoning]);
    const events=await bridge([{id:1,value:first},{id:2,value:{output:'42\n',returncode:0,exception_info:''}},{id:3,value:response('echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT && cat patch.txt','call_2')},{id:4,value:{output:'COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\npatch-bytes\n',returncode:0,exception_info:''}}]);
    const models=events.filter(e=>e.method==='model');expect(models).toHaveLength(2);
    expect(models[0].payload.tools).toEqual([expect.objectContaining({type:'function',name:'bash',parameters:expect.objectContaining({required:['command']})})]);
    expect(models[0].payload.tools[0]).not.toHaveProperty('function');
    expect(models[1].payload.messages.slice(2,4)).toEqual(first.output);
    expect(models[1].payload.messages[4]).toMatchObject({type:'function_call_output',call_id:'call_1'});expect(models[1].payload.messages[4].output).toContain('42');
    expect(events.filter(e=>e.method==='exec').map(e=>e.payload)).toEqual([{command:'echo 42',tool_call_id:'call_1'},{command:'echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT && cat patch.txt',tool_call_id:'call_2'}]);
    expect(events.at(-1)).toMatchObject({kind:'done',decisions:2,failure:null,outcome:{exit_status:'Submitted',submission:'patch-bytes\n'}});
  });
  it.each(['qwen3.8-max-0902','deepseek-flash'])('retains the native %s completions tool parser, reasoning and observation protocol',async(modelName)=>{
    const chat=(command:string,id:string)=>({choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:'inspect',reasoning_content:'native Qwen reasoning α\nnext',tool_calls:[{id,type:'function',function:{name:'bash',arguments:JSON.stringify({command})}}]}}]});
    const events=await bridge([{id:1,value:chat('echo 42','c1')},{id:2,value:{output:'42\n',returncode:0,exception_info:''}},{id:3,value:chat('echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT && cat patch.txt','c2')},{id:4,value:{output:'COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\npatch\n',returncode:0,exception_info:''}}],'chat-completions',modelName);
    const models=events.filter(e=>e.method==='model');
    expect(models[0].payload.tools[0]).toMatchObject({type:'function',function:{name:'bash'}});
    expect(models[1].payload.messages.find((message:any)=>message.role==='assistant')).toMatchObject({content:'inspect',reasoning_content:'native Qwen reasoning α\nnext'});
    expect(models[1].payload.messages.at(-1)).toMatchObject({role:'tool',tool_call_id:'c1',content:expect.stringContaining('42')});
    expect(events.at(-1)).toMatchObject({kind:'done',decisions:2,outcome:{exit_status:'Submitted',submission:'patch\n'}});
  });
  it('uses upstream Responses FormatError recovery and length status before a normal submission',async()=>{
    const events=await bridge([{id:1,value:{object:'response',status:'incomplete',incomplete_details:{reason:'max_output_tokens'},output:[]}},{id:2,value:response('echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT','call_2')},{id:3,value:{output:'COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT\npatch\n',returncode:0,exception_info:''}}]);
    const recovery=events.filter(e=>e.method==='model')[1].payload.messages.at(-1);
    expect(recovery).toMatchObject({type:'message',role:'user',content:[{type:'input_text',text:expect.any(String)}]});
    expect(recovery.content[0].text).toContain('finish_reason=length');
    expect(events.at(-1)).toMatchObject({kind:'done',outcome:{exit_status:'Submitted'},decisions:2});
  });
});
