import {expect,it} from 'vitest';
import {createEvaluationMeter, toTaskMeasurement} from './measurement.js';
it('separates preparation from task duration and counts failed transport sends',async()=>{
 let now=0; const meter=createEvaluationMeter(()=>now);
 const send=meter.wrap(async()=>{throw new Error('offline');});
 now=50;meter.ready();now=70;await expect(send('https://fixture.invalid')).rejects.toThrow('offline');
 now=100;const result=meter.finish([]);
 expect(result).toMatchObject({version:1,preparationMs:50,taskWallMs:50,totalMs:100,sentRequests:1,uniqueUsageAttempts:0,requestsReconciled:false});
});
it('counts a settled task without an accepted patch as a failure, preserving elapsed time',()=>{
 let now=0;const meter=createEvaluationMeter(()=>now);meter.ready();now=50;
 const result={status:'completed',usageComplete:true,usage:[],measurement:meter.finish([])};
 expect(toTaskMeasurement('no-patch',result,{status:'no_candidate'})).toMatchObject({status:'failed',wallMs:50,usageComplete:true});
 expect(()=>toTaskMeasurement('has-patch',{...result,candidate:{}},{status:'no_candidate'})).toThrow('measurement_candidate_conflict');
 expect(toTaskMeasurement('scorer-failed',{...result,candidate:{}},{status:'infrastructure_failed'})).toMatchObject({status:'pending',wallMs:null});
});
it('does not equate execution completion with official grading success or invent historical timing',()=>{
 const result={status:'completed' as const,usageComplete:true,usage:[],candidate:{}};
 expect(toTaskMeasurement('task',result,{status:'pending'})).toMatchObject({status:'pending',wallMs:null,usageComplete:false});
 expect(()=>toTaskMeasurement('task',result,{status:'completed',resolved:true})).toThrow('measurement_timing_missing');
 let now=0;const meter=createEvaluationMeter(()=>now);meter.ready();now=20;
 const measured={...result,measurement:meter.finish([])};
 expect(toTaskMeasurement('task',measured,{status:'completed',resolved:false})).toMatchObject({status:'failed',wallMs:20});
 expect(toTaskMeasurement('task',measured,{status:'completed',resolved:true})).toMatchObject({status:'succeeded',wallMs:20,usageComplete:true});
 expect(()=>toTaskMeasurement('task',{...measured,candidate:undefined},{status:'completed',resolved:true})).toThrow('measurement_grade_without_candidate');
});
