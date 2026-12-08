import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const compile = file => ts.transpileModule(readFileSync(file,'utf8'), { compilerOptions: { module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020 } }).outputText;
const authContext = readFileSync('src/contexts/AuthContext.tsx','utf8');
assert.match(authContext,/本機登入成功，但雲端身分驗證未成功.*品質清單不會載入、操作也不會保存/);
const load = (file,deps,globals={}) => {
 const context=vm.createContext({exports:{},Error,console,...globals,require:name=>{assert.ok(Object.hasOwn(deps,name),`禁止依賴 ${name}`);return deps[name];}});
 vm.runInContext(compile(file),context);return context.exports;
};
let response, calls=[];
const service=load('src/lib/qualityWorkflow.ts',{'./supabase':{supabase:{rpc:async(name,args)=>{calls.push({name,args});return response;}}}});
const empty={contract_version:3,sources:[],jobs:[],outsourcing:[],orders:[]};
response={data:empty,error:null};assert.equal((await service.readQualityWorkflow()).jobs.length,0);
response={data:null,error:{code:'42501',message:'permission denied'}};
await assert.rejects(service.readQualityWorkflow,/資料庫拒絕品質流程存取.*管理員檢查品質流程授權/);
response={data:null,error:{code:'42501',message:'請以已授權的正式帳號登入'}};
await assert.rejects(service.readQualityWorkflow,/雲端工作階段已建立.*員工帳號尚未獲品質流程權限/);
response={data:null,error:{code:'42501',message:'permission denied for function read_quality_workflow'}};
await assert.rejects(service.readQualityWorkflow,/只有員工編號的本機登入.*原員工密碼與雲端帳號密碼不同/);
response={data:null,error:{code:'',message:'TypeError: Failed to fetch'}};
await assert.rejects(service.readQualityWorkflow,/無法連線至品質雲端服務.*確認網路連線/);
response={data:null,error:{code:'PGRST202',message:'schema cache'}};
await assert.rejects(service.readQualityWorkflow,/品質／委外雲端流程尚未啟用或版本未同步/);
response={data:{jobs:[]},error:null};await assert.rejects(service.readQualityWorkflow,/不完整/);
response={data:{...empty,contract_version:1},error:null};await assert.rejects(service.readQualityWorkflow,/版本尚未更新/);
response={data:{...empty,contract_version:undefined},error:null};await assert.rejects(service.readQualityWorkflow,/版本尚未更新/);
response={data:{id:'confirmed'},error:null};
for(const command of [{action:'start',source_kind:'CASTING',source_id:'batch',expected_allocated_quantity:0,expected_quantity:5},{action:'save_draft',job_id:'j',draft:{attachments:['data:image/jpeg;base64,example'],item_results:[]}},{action:'approve',job_id:'j'},{action:'complete',job_id:'j',inspection:{}},{action:'release',job_id:'j',destination:'SHIPMENT'},{action:'manufacture',work_order_id:'w',work_order_item_id:'i',quantity:2,supplier:'廠商'},{action:'return',outsource_id:'o'}]){
 assert.equal((await service.runQualityCommand(command,'request')).id,'confirmed');assert.equal(calls.at(-1).args.p_request_id,'request');assert.equal(calls.at(-1).args.p_command,command);
}
response={data:null,error:{message:'數量超限'}};await assert.rejects(()=>service.runQualityCommand({},'r'),/數量超限/);
response={data:{},error:null};await assert.rejects(()=>service.runQualityCommand({},'r'),/未確認成功/);
const sources=[{source_kind:'CASTING',source_id:'1',quantity:5},{source_kind:'OUTSOURCE',source_id:'1',quantity:5},{source_kind:'OUTSOURCE',source_id:'2',quantity:5}];
assert.equal(service.pendingQualitySources({...empty,sources,jobs:[{source_kind:'CASTING',source_id:'1'}]}).length,3);
assert.equal(service.pendingQualitySources({...empty,sources,jobs:sources}).length,1);

// 原始hook以隔離React狀態容器執行；沒有載入真Supabase、fetch或瀏覽器。
let slots=[],cursor=0,effects=[],messages=[],requests=[],readFails=false,writeFails=false,deferred=null,uuid=0;
const react={useState:initial=>{const i=cursor++;if(!(i in slots))slots[i]=initial;return[slots[i],v=>{slots[i]=typeof v==='function'?v(slots[i]):v;}];},useRef:initial=>{const i=cursor++;if(!(i in slots))slots[i]={current:initial};return slots[i];},useCallback:fn=>fn,useEffect:fn=>effects.push(fn)};
const retryStorage = new Map();
const hooks=load('src/hooks/useQualityWorkflow.ts',{'react':react,'@/contexts/AuthContext':{useAuth:()=>({user:{id:'quality-test'}})},'@/hooks/use-toast':{toast:m=>messages.push(m)},'@/lib/qualityWorkflow':{
 readQualityWorkflow:async()=>{if(readFails)throw Error('mock清單讀取失敗');return empty;},
 runQualityCommand:async(command,id)=>{requests.push({command,id});if(deferred)await deferred;if(writeFails)throw Error('mock寫入失敗');return{id:'ok'};}
}},{crypto:{randomUUID:()=>`request-${++uuid}`},localStorage:{getItem:key=>retryStorage.get(key)??null,setItem:(key,value)=>retryStorage.set(key,value),removeItem:key=>retryStorage.delete(key)}});
const render=()=>{cursor=0;effects=[];return hooks.useQualityWorkflow();};
let h=render();effects[0]();await new Promise(r=>setImmediate(r));h=render();assert.equal(h.loading,false);
const command={action:'return',outsource_id:'o'};
writeFails=true;assert.equal(await h.execute(command,'完成'),false);const failedId=requests.at(-1).id;
h=render();writeFails=false;assert.equal(await h.execute(command,'完成'),true);assert.equal(requests.at(-1).id,failedId);assert.equal(messages.at(-1).title,'完成');
h=render();let release;deferred=new Promise(r=>release=r);const first=h.execute(command,'完成');const count=requests.length;assert.equal(await h.execute(command,'完成'),false);assert.equal(requests.length,count);release();await first;deferred=null;
h=render();readFails=true;let cleared=false;assert.equal(await h.execute(command,'已回廠',()=>{cleared=true;}),true);assert.equal(cleared,true);assert.equal(messages.at(-1).title,'已回廠，但清單未更新');
h=render();const before=requests.length;assert.equal(await h.execute(command,'完成'),false);assert.equal(requests.length,before);
readFails=false;await h.reload();h=render();assert.equal(h.error,'');
writeFails=true;await h.execute(command,'完成');h=render();const pending=requests.length;await h.execute({action:'return',outsource_id:'other'},'完成');assert.equal(requests.length,pending);
// 擷取原始函式並注入隔離狀態，測試實際表單接線而非重寫業務邏輯。
function originalFunction(file, name, globals) {
 const source=ts.createSourceFile(file,readFileSync(file,'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 let initializer;
 const visit=node=>{if(ts.isVariableDeclaration(node)&&node.name.getText(source)===name)initializer=node.initializer;ts.forEachChild(node,visit);};
 visit(source);assert.ok(initializer,`找不到原始函式 ${name}`);
 const context=vm.createContext({...globals});
 const code=ts.transpileModule(`const fn=${initializer.getText(source)};`,{compilerOptions:{target:ts.ScriptTarget.ES2020}}).outputText;
 vm.runInContext(code,context);return vm.runInContext('fn',context);
}
const clone=value=>JSON.parse(JSON.stringify(value));
const allJobs=['IN_PROGRESS','COMPLETED','APPROVED','RELEASED'].map((stage,i)=>({id:String(i),stage}));
assert.deepEqual(clone(service.qualityJobsForList(allJobs,'progress')).map(j=>j.stage),['IN_PROGRESS']);
assert.deepEqual(clone(service.qualityJobsForList(allJobs,'completed')).map(j=>j.stage),['COMPLETED']);
assert.deepEqual(clone(service.qualityJobsForList(allJobs,'approved')).map(j=>j.stage),['APPROVED','RELEASED']);
const measured=[{item:'尺寸',result:'X',measured_value:'12.34',standard_value:'12±0.5',remarks:'待複測'},{item:'',result:'OK',measured_value:'5'}];
const draft={heat_no:'爐A',inspector:'',pass_quantity:0,sampling_method:'抽檢',remarks:'尚未完成',item_results:measured,attachments:['data:image/jpeg;base64,test']};
const job={id:'job',source_kind:'OUTSOURCE',batch_id:null,source_no:'OS-1',quantity:10,work_order_id:'w',order_no:'W1',customer:'客戶',product_name:'品項',material:'鐵',draft};
let formState, restoredItems, restoredPhotos, currentJob, dialogOpen=true, submitted=[], success=true;
const state={
 setWorkflowJob:value=>{currentJob=value;},setEditingInspectionId:()=>{},setInspForm:value=>{formState=value;},
 setItemResults:value=>{restoredItems=value;},setPhotos:value=>{restoredPhotos=value;},setShowInspectionDialog:value=>{dialogOpen=value;},
 getInspectionItems:()=>['預設'],
};
const open=originalFunction('src/pages/Quality.tsx','openWorkflowInspection',state);
open(job);assert.equal(currentJob.id,'job');assert.equal(formState.inspected_quantity,10);assert.equal(formState.pass_quantity,0);
assert.equal(formState.batch_id,'');assert.equal(formState.inspector,'');assert.equal(formState.heat_no,'爐A');
assert.equal(formState.remarks,'尚未完成');assert.deepEqual(clone(restoredItems),measured);assert.deepEqual(clone(restoredPhotos),draft.attachments);
open({...job,draft:{item_results:[],attachments:[]}});assert.equal(restoredItems.length,0);assert.equal(restoredPhotos.length,0);
open({...job,draft:{}});assert.equal(formState.pass_quantity,10);assert.equal(restoredItems[0].item,'預設');
open(job);
const formGlobals={...state,workflowJob:job,submitting:false,photoUploading:false,inspForm:formState,itemResults:restoredItems,photos:restoredPhotos,
 toast:()=>{},refresh:()=>{},workflow:{busy:false,execute:async(command,message,onConfirmed)=>{submitted.push(clone(command));if(success)onConfirmed();return success;}}};
const save=originalFunction('src/pages/Quality.tsx','saveWorkflowDraft',formGlobals);
success=false;await save();assert.equal(dialogOpen,true);assert.equal(currentJob.id,'job');assert.equal(submitted.at(-1).action,'save_draft');assert.deepEqual(submitted.at(-1).draft,draft);
success=true;await save();assert.equal(dialogOpen,false);assert.equal(currentJob,null);
const beforeUpload=submitted.length;
await originalFunction('src/pages/Quality.tsx','saveWorkflowDraft',{...formGlobals,photoUploading:true})();assert.equal(submitted.length,beforeUpload);
await originalFunction('src/pages/Quality.tsx','saveWorkflowDraft',{...formGlobals,inspForm:{...formState,pass_quantity:11}})();assert.equal(submitted.length,beforeUpload);
await originalFunction('src/pages/Quality.tsx','submitInspection',formGlobals)();assert.equal(submitted.length,beforeUpload,'缺少檢驗員不得完成');
for(const [pass,items,expected] of [[10,[{item:'尺寸',result:'OK'}],'PASS'],[9,[{item:'尺寸',result:'PNG'}],'CONDITIONAL'],[10,[{item:'尺寸',result:'ANG'}],'FAIL']]) {
 const complete=originalFunction('src/pages/Quality.tsx','submitInspection',{...formGlobals,inspForm:{...formState,inspector:'檢驗員',pass_quantity:pass},itemResults:items});
 await complete();assert.equal(submitted.at(-1).action,'complete');assert.equal(submitted.at(-1).inspection.result,expected);assert.deepEqual(submitted.at(-1).inspection.attachments,draft.attachments);
}
let tab='',approvalCleared=false;
const boardGlobals={workflow:formGlobals.workflow,approval:{...job,stage:'COMPLETED'},setApproval:value=>{approvalCleared=value===null;},setTab:value=>{tab=value;}};
await originalFunction('src/components/QualityWorkflowBoard.tsx','approve',boardGlobals)();
assert.deepEqual(submitted.at(-1),{action:'approve',job_id:'job'});assert.equal(tab,'approved');assert.equal(approvalCleared,true);
let routeClosed=false;
for(const destination of ['WAREHOUSE','SHIPMENT','OUTSOURCE']) {
 const routeGlobals={workflow:formGlobals.workflow,routingJob:{...job,stage:'APPROVED'},destination,location:' A1 ',shipDate:'2026-12-02',kind:'MACHINING',supplier:' 廠商 ',setRoutingJob:value=>{routeClosed=value===null;}};
 await originalFunction('src/components/QualityWorkflowBoard.tsx','routeApprovedJob',routeGlobals)();
 assert.equal(submitted.at(-1).action,'release');assert.equal(submitted.at(-1).destination,destination);assert.equal(routeClosed,true);
 const count=submitted.length;
 await originalFunction('src/components/QualityWorkflowBoard.tsx','routeApprovedJob',{...routeGlobals,routingJob:{...job,stage:'COMPLETED'}})();
 await originalFunction('src/components/QualityWorkflowBoard.tsx','routeApprovedJob',{...routeGlobals,routingJob:{...job,stage:'RELEASED'}})();assert.equal(submitted.length,count);
}
const access=load('src/lib/pageAccess.ts',{});
assert.equal(access.canAccessPage({role:'QC'},'/outsourcing'),true);
assert.equal(access.canAccessPage({role:'Warehouse'},'/outsourcing'),false);
assert.equal(access.canAccessPage({role:'Admin',permissions:[]},'/outsourcing'),false);
assert.equal(access.canAccessPage({role:'Production',permissions:['/outsourcing']},'/outsourcing'),true);
const sql=readFileSync('supabase_quality_workflow.sql','utf8');
const compatibilitySql=readFileSync('supabase_quality_membership_compatibility.sql','utf8');
const compatibilityRollbackSql=readFileSync('supabase_quality_membership_compatibility_rollback.sql','utf8');
for(const marker of ["CREATE UNIQUE INDEX quality_workflow_outsource_once","SECURITY INVOKER","SECURITY DEFINER","ENABLE ROW LEVEL SECURITY","previous.command IS DISTINCT FROM p_command","job.stage<>required_stage","status='RETURNED'","public.melt_pourings","'MANUFACTURING'","source_job_id uuid UNIQUE"]){assert.ok(sql.includes(marker),marker);}
assert.ok(!sql.includes('USING (true)'));
const readSql=sql.split('CREATE FUNCTION public.read_quality_workflow()')[1].split('END; $$;')[0];
assert.match(readSql,/m\.permissions\s*@>\s*ARRAY\['\/quality'\]::text\[\]/);
assert.match(readSql,/m\.role\s+IN\s*\('Admin','Production','QC','Warehouse'\)/);
assert.doesNotMatch(sql,/m\.enabled\b/,'正式員工映射表沒有 enabled 欄位');
assert.match(compatibilitySql,/pg_get_functiondef\('public\.read_quality_workflow\(\)'::regprocedure\)/);
assert.match(compatibilitySql,/pg_get_functiondef\('public\.quality_workflow_command\(uuid,jsonb\)'::regprocedure\)/);
assert.match(compatibilitySql,/position\('m\.enabled' IN .*\)=0/s,'hotfix 必須拒絕非預期的正式函式版本');
assert.match(compatibilitySql,/EXECUTE updated_read;\s*EXECUTE updated_command;/);
assert.match(compatibilitySql,/AND m\.role IN \('Admin','Production','QC','Warehouse'\) AND m\.permissions @> ARRAY\['\/quality'\]/);
assert.doesNotMatch(compatibilitySql,/GRANT .*anon|USING\s*\(true\)/i,'hotfix 不可公開或擴大資料權限');
assert.match(compatibilityRollbackSql,/中止回復/);
assert.match(compatibilityRollbackSql,/m\.enabled AND m\.permissions && ARRAY\['\/quality','\/outsourcing'\]/);
const commandAuth=sql.split('CREATE FUNCTION public.quality_workflow_command')[1].split('END; $$;')[0];
assert.match(commandAuth,/CASE WHEN action IN \('manufacture','return'\) THEN '\/outsourcing' ELSE '\/quality' END/);
assert.match(commandAuth,/m\.role\s+IN\s*\('Admin','Production','QC','Warehouse'\)/);
const approveSql=sql.split("ELSIF action='approve' THEN")[1].split("ELSIF action='complete' THEN")[0];
assert.ok(approveSql.includes("stage='APPROVED'"));assert.ok(!approveSql.includes('INSERT INTO'));
const draftSql=sql.split("IF action='save_draft' THEN")[1].split("ELSIF action='approve' THEN")[0];
assert.ok(draftSql.includes('draft=payload,draft_updated_at=now()'));assert.ok(!draftSql.includes("stage='COMPLETED'"));assert.ok(!draftSql.includes('INSERT INTO'));
assert.ok(sql.includes("WHEN action='approve' THEN 'COMPLETED' ELSE 'APPROVED'"));assert.ok(sql.includes("'contract_version',3"));
console.log('通過：七類服務命令、版本阻擋、四清單歸類、原始表單草稿保存／續編／照片與量測保留／失敗保留輸入／完成判定、核可與三去向分離、hook同ID重試及連點保護、權限回歸。SQL僅靜態契約檢查，未執行資料庫交易。');
