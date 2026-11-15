import { basename } from 'node:path';
import { mkdir } from 'node:fs/promises';
import type { InteractionOwner, OperationRef, OperationResult } from '@deepfield/contracts';
import type { ChatInteractionCoordinator, OperationAdapter } from '@deepfield/application';
import type { CodingWorkspaceHost } from './workspace-host.js';
import { applyFrozenCodingChanges, reconcileCodingApply, type CodingApplyReceipt } from './apply.js';

/** Final source writes use the same trusted decision/receipt path as other Chat operations. */
export class CodingApplyAuthorization {
  readonly adapter:OperationAdapter;
  constructor(private readonly host:CodingWorkspaceHost, private readonly helperPath:string, private readonly storage:string,
    private readonly findReceipt:(receiptId:string)=>OperationRef|undefined) {
    this.adapter={
      read:async ref=>{
        const {candidate}=this.resolve(ref,true);
        return {version:candidate.changeSet.revision,summary:`将 ${candidate.changeSet.changes.length} 个文件的变更应用到「${basename(candidate.snapshot.sourcePath)}」。`,confirmationText:'可先查看文件差异。原文件若已被修改，将停止写回并保留成果。'};
      },
      execute:async(ref,_revision,receiptId,expected)=>{
        const {candidate}=this.resolve(ref,true);
        if(candidate.changeSet.revision!==expected)throw new Error('coding_apply_revision_changed');
        await mkdir(this.storage,{recursive:true,mode:0o700});
        const result=await applyFrozenCodingChanges({helperPath:this.helperPath,storage:this.storage,snapshot:candidate.snapshot,changeSet:candidate.changeSet,operationId:receiptId});
        await this.host.markApplied(candidate.conversationId,candidate.changeSet.taskId,result.status);
        const outcome=this.outcome(result);if(outcome==='unknown')throw new Error('coding_apply_unknown');return outcome;
      },
      reconcile:async receiptId=>{
        const ref=this.findReceipt(receiptId);if(!ref)return 'unknown';
        const {candidate}=this.resolve(ref,false);
        const result=await reconcileCodingApply({helperPath:this.helperPath,storage:this.storage,snapshot:candidate.snapshot,operationId:receiptId,...candidate.changeSet});
        if(result)await this.host.markApplied(candidate.conversationId,candidate.changeSet.taskId,result.status);
        return result?this.outcome(result):'unknown';
      },
    };
  }
  private resolve(ref:OperationRef, selected:boolean) {
    if(ref.provider!=='coding.apply'||ref.contractVersion!=='1')throw new Error('coding_apply_unavailable');
    const value=JSON.parse(ref.operationId) as {conversationId:string;taskId:string;revision:string};
    const candidate=this.host.candidate(value.conversationId,value.taskId,selected);
    if(value.revision!==candidate.changeSet.revision)throw new Error('coding_apply_revision_changed');
    return {candidate};
  }
  private outcome(result:CodingApplyReceipt):OperationResult|'unknown' {
    if(result.status==='unknown')return 'unknown';
    if(result.status==='applied')return {status:'succeeded',summary:`已将 ${result.files.length} 个文件的变更应用到原目录。`};
    const applied=result.files.filter(file=>file.state==='applied').length;
    return {status:'failed',summary:result.status==='partial'?`已应用 ${applied} 个文件，其余文件未完成。已保留恢复记录，请先核对原目录，勿重复提交。`:'原目录已变化或不支持安全写回，本次未完成应用。隔离副本成果保留，可查看差异。'};
  }
  async request(coordinator:ChatInteractionCoordinator,owner:InteractionOwner,assertCurrent:()=>void, requested?:{taskId:string;revision:string}) {
    const current=this.host.result(owner.conversationId);
    if(current?.applyStatus)return {status:'unavailable',message:current.applyStatus==='applied'?'这些变更已应用到原目录，无需重复执行。':'上次应用存在冲突或待核实项，请先检查已保存的结果，不重复写入。'};
    if(!current||!current.changes.length)return {status:'unavailable',message:'当前没有可应用的文件变更。请先在隔离副本中完成并检查代码任务。'};
    if(requested&&(requested.taskId!==current.taskId||requested.revision!==current.revision))throw new Error('coding_apply_revision_changed');
    this.host.candidate(owner.conversationId,current.taskId,true);
    const interaction=await coordinator.create(owner,{kind:'approval',summary:'',operation:{provider:'coding.apply',contractVersion:'1',operationId:JSON.stringify({conversationId:owner.conversationId,taskId:current.taskId,revision:current.revision})}},assertCurrent);
    return {status:'waiting',interactionId:interaction.id};
  }
}
