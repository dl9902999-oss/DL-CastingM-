import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const compile = file => ts.transpileModule(readFileSync(file,'utf8'), { compilerOptions: { module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020 } }).outputText;
const load = (file,deps,globals={}) => {
 const context=vm.createContext({exports:{},Error,console,...globals,require:name=>{assert.ok(Object.hasOwn(deps,name),`禁止依賴 ${name}`);return deps[name];}});
 vm.runInContext(compile(file),context);return context.exports;
};
let response, calls=[];
const service=load('src/lib/qualityWorkflow.ts',{'./supabase':{supabase:{rpc:async(name,args)=>{calls.push({name,args});return response;}}}});
const empty={sources:[],jobs:[],outsourcing:[],orders:[]};
response={data:empty,error:null};assert.equal((await service.readQualityWorkflow()).jobs.length,0);
response={data:null,error:{code:'PGRST202',message:'schema cache'}};
await assert.rejects(service.readQualityWorkflow,/尚未啟用/);
response={data:{jobs:[]},error:null};await assert.rejects(service.readQualityWorkflow,/不完整/);
response={data:{id:'confirmed'},error:null};
for(const command of [{action:'start',source_kind:'CASTING',source_id:'batch'},{action:'complete',job_id:'j',inspection:{}},{action:'release',job_id:'j',destination:'SHIPMENT'},{action:'manufacture',work_order_id:'w',work_order_item_id:'i',quantity:2,supplier:'廠商'},{action:'return',outsource_id:'o'}]){
 assert.equal((await service.runQualityCommand(command,'request')).id,'confirmed');assert.equal(calls.at(-1).args.p_request_id,'request');assert.equal(calls.at(-1).args.p_command,command);
}
response={data:null,error:{message:'數量超限'}};await assert.rejects(()=>service.runQualityCommand({},'r'),/數量超限/);
response={data:{},error:null};await assert.rejects(()=>service.runQualityCommand({},'r'),/未確認成功/);
const sources=[{source_kind:'CASTING',source_id:'1'},{source_kind:'OUTSOURCE',source_id:'1'},{source_kind:'OUTSOURCE',source_id:'2'}];
assert.equal(service.pendingQualitySources({...empty,sources,jobs:[{source_kind:'CASTING',source_id:'1'}]}).length,2);
assert.equal(service.pendingQualitySources({...empty,sources,jobs:sources}).length,0);

// 原始hook以隔離React狀態容器執行；沒有載入真Supabase、fetch或瀏覽器。
let slots=[],cursor=0,effects=[],messages=[],requests=[],readFails=false,writeFails=false,deferred=null,uuid=0;
const react={useState:initial=>{const i=cursor++;if(!(i in slots))slots[i]=initial;return[slots[i],v=>{slots[i]=typeof v==='function'?v(slots[i]):v;}];},useRef:initial=>{const i=cursor++;if(!(i in slots))slots[i]={current:initial};return slots[i];},useCallback:fn=>fn,useEffect:fn=>effects.push(fn)};
const hooks=load('src/hooks/useQualityWorkflow.ts',{'react':react,'@/hooks/use-toast':{toast:m=>messages.push(m)},'@/lib/qualityWorkflow':{
 readQualityWorkflow:async()=>{if(readFails)throw Error('mock清單讀取失敗');return empty;},
 runQualityCommand:async(command,id)=>{requests.push({command,id});if(deferred)await deferred;if(writeFails)throw Error('mock寫入失敗');return{id:'ok'};}
}},{crypto:{randomUUID:()=>`request-${++uuid}`}});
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
const access=load('src/lib/pageAccess.ts',{});
assert.equal(access.canAccessPage({role:'QC'},'/outsourcing'),true);
assert.equal(access.canAccessPage({role:'Warehouse'},'/outsourcing'),false);
assert.equal(access.canAccessPage({role:'Admin',permissions:[]},'/outsourcing'),false);
assert.equal(access.canAccessPage({role:'Production',permissions:['/outsourcing']},'/outsourcing'),true);
const sql=readFileSync('supabase_quality_workflow.sql','utf8');
for(const marker of ["UNIQUE(source_kind,source_id)","SECURITY INVOKER","ENABLE ROW LEVEL SECURITY","previous.command IS DISTINCT FROM p_command","job.stage<>required_stage","status='RETURNED'","public.melt_pourings","'MANUFACTURING'","source_job_id uuid UNIQUE"]){assert.ok(sql.includes(marker),marker);}
assert.ok(!sql.includes('USING (true)'));assert.ok(!sql.includes('SECURITY DEFINER'));
console.log('通過：原始服務五類操作契約、雙來源去重、缺少migration阻擋、hook失敗重試同ID／延遲連點／成功刷新失敗／來源權限回歸。SQL僅靜態契約檢查，未執行資料庫交易。');
