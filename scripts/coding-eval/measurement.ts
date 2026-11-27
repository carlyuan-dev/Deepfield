import {performance} from 'node:perf_hooks';
import type {UsageAttempt} from '@deepfield/base/usage';
import {estimateModelCost, type TaskMeasurement} from './metrics.js';

export interface EvaluationMeasurement {
  version:1; startedAt:string; finishedAt:string;
  preparationMs:number; taskWallMs:number|null; totalMs:number;
  sentRequests:number; uniqueUsageAttempts:number; requestsReconciled:boolean;
}
/** Counts actual transport invocations, independently of Usage delivery. Never
 * stores URLs, headers, credentials or prompt bodies. One meter per task tree. */
export function createEvaluationMeter(now:()=>number=()=>performance.now()) {
 const started=now(),startedAt=new Date().toISOString();
 let ready:number|undefined,sentRequests=0,finished:EvaluationMeasurement|undefined;
 return {
  ready(){ready??=now();},
  wrap(transport:typeof fetch):typeof fetch{return async(...args)=>{if(finished)throw new Error('measurement_closed');sentRequests++;return transport(...args);};},
  finish(usage:readonly UsageAttempt[]):EvaluationMeasurement{
   if(finished)return finished;
   const ended=now();
   if(!Number.isFinite(ended)||ended<started||(ready!==undefined&&(ready<started||ready>ended)))throw new Error('measurement_clock_invalid');
   const final=estimateModelCost(usage,[],{usageComplete:true});
   const uniqueUsageAttempts=final.attemptCount;
   const settled=!final.attempts.some(row=>row.reasons.includes('running')||row.reasons.includes('attempt_count_incomplete'));
   finished={version:1,startedAt,finishedAt:new Date().toISOString(),preparationMs:(ready??ended)-started,taskWallMs:ready===undefined?null:ended-ready,totalMs:ended-started,
    sentRequests,uniqueUsageAttempts,requestsReconciled:sentRequests===uniqueUsageAttempts&&settled};
   return finished;
  }
 };
}
export type OfficialGrade={status:'pending'|'infrastructure_failed'|'no_candidate'}|{status:'completed';resolved:boolean};
/** Grading is supplied by the independent official scorer, never inferred from
 * a completed agent reply. Historical missing measurements remain missing. */
export function toTaskMeasurement(id:string,result:{status:string;usage:readonly UsageAttempt[];usageComplete:boolean;candidate?:unknown;measurement?:EvaluationMeasurement},grade:OfficialGrade):TaskMeasurement{
 const measurement=result.measurement;
 const usageComplete=result.usageComplete&&measurement?.requestsReconciled===true;
 if(grade.status==='completed'&&(!result.candidate||result.status!=='completed'))throw new Error('measurement_grade_without_candidate');
 if(grade.status==='no_candidate'&&result.candidate)throw new Error('measurement_candidate_conflict');
 const pending=grade.status!=='completed'&&grade.status!=='no_candidate'&&result.status!=='failed'&&result.status!=='cancelled';
 if(pending)return{id,status:'pending',wallMs:null,usage:result.usage,usageComplete};
 const wallMs=measurement?.taskWallMs;
 if(wallMs===undefined||wallMs===null)throw new Error('measurement_timing_missing');
 return{id,status:grade.status==='completed'?(grade.resolved?'succeeded':'failed'):result.status==='cancelled'?'cancelled':'failed',wallMs,usage:result.usage,usageComplete};
}
