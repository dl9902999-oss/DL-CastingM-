const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict'),ts=require('/workspace/app/frontend/node_modules/typescript');
const root='/workspace/app/frontend/';const source=fs.readFileSync(root+'src/pages/Shipment.tsx','utf8');
const ast=ts.createSourceFile('Shipment.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
const names=['loadData','handleError','refreshAfterWrite','handleSubmit','handleShip','handleDelete'],found={};
function visit(n){if(ts.isVariableDeclaration(n)&&names.includes(n.name.getText(ast)))found[n.name.getText(ast)]='const '+n.getText(ast)+';';ts.forEachChild(n,visit);}visit(ast);
const compile=s=>ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
const items={exports:{}};vm.runInNewContext(compile(fs.readFileSync(root+'src/lib/workOrderItems.ts','utf8')),items);
let checks=0;const eq=(a,b)=>{assert.deepEqual(JSON.parse(JSON.stringify(a)),JSON.parse(JSON.stringify(b)));checks++;};
const fixed=process.argv.includes('--fixed');
function harness({edit=false,writeFail=false,refreshFail=false}={}){
 let releaseWrite,releaseRead,reads=0;const writeGate=new Promise(r=>releaseWrite=r),readGate=new Promise(r=>releaseRead=r);const calls=[],toasts=[];
 const ctx={exports:{},Error,console:{error(){}},...items.exports,mutationInFlight:{current:false},submitting:false,editingId:edit?'s1':null,isDialogOpen:true,shipments:[],workOrders:[{id:'w1',order_no:'WO1',customer:'測試',items:[{id:'i1',quantity:10},{id:'i2',quantity:20}]}],form:{work_order_id:'w1',work_order_item_id:'i1',quantity:2,ship_date:'2026-11-29',status:'Pending'},toast:t=>toasts.push(t)};
 for(const key of ['Shipments','WorkOrders','Submitting','IsDialogOpen','EditingId','Form'])ctx['set'+key]=v=>ctx[key[0].toLowerCase()+key.slice(1)]=v;
 for(const name of ['dsCreateShipmentOrder','dsUpdateShipmentOrder','dsDeleteShipmentOrder'])ctx[name]=async(...args)=>{calls.push({name,args});await writeGate;if(writeFail)throw Error('mock寫入拒絕');return {id:'s1'};};
 ctx.dsGetShipmentOrders=async()=>{reads++;await readGate;if(refreshFail)throw Error('mock刷新拒絕');return [];};ctx.dsGetWorkOrders=async()=>{await readGate;return ctx.workOrders;};
 vm.createContext(ctx);vm.runInContext(compile(names.filter(n=>found[n]).map(n=>found[n]).join('\n')+'\nexports.handlers={handleSubmit,handleShip,handleDelete};'),ctx);
 return {ctx,calls,toasts,releaseWrite,releaseRead,reads:()=>reads,run:name=>ctx.exports.handlers[name]('s1')};
}
(async()=>{
 const evidence=[];
 for(const [name,edit,title]of [['handleSubmit',false,'出貨單已建立'],['handleSubmit',true,'出貨單已更新'],['handleShip',false,'已標記為已出貨'],['handleDelete',false,'出貨單已刪除']]){
  for(const refreshFail of [false,true]){
   const h=harness({edit,refreshFail});const p=h.run(name);await h.run(name);eq(h.calls.length,1);eq(h.ctx.mutationInFlight.current,true);h.releaseWrite();await new Promise(r=>setImmediate(r));eq(h.reads(),1);await h.run(name);eq(h.calls.length,1);eq(h.ctx.mutationInFlight.current,true);
   if(fixed&&name==='handleSubmit'){eq(h.ctx.isDialogOpen,false);eq(h.ctx.editingId,null);eq(h.ctx.form.quantity,0);}
   h.releaseRead();await p;eq(h.ctx.mutationInFlight.current,false);eq(h.ctx.submitting,false);
   if(fixed){eq(h.toasts.length,1);eq(h.toasts[0].title,refreshFail?title+'，但清單未更新':title);if(refreshFail)eq(h.toasts[0].description.includes('請勿重複送出'),true);if(name==='handleSubmit'){eq(h.ctx.isDialogOpen,false);eq(h.ctx.form.work_order_id,'');await h.run(name);eq(h.calls.length,1);}}
   else if(refreshFail){eq(h.toasts.at(-1).variant,'destructive');if(name==='handleSubmit'){eq(h.ctx.isDialogOpen,true);eq(h.ctx.form.quantity,2);eq(h.toasts.length,2);}}
   if(refreshFail)evidence.push({operation:edit?'edit':name,title:h.toasts.map(t=>t.title),dialogOpen:h.ctx.isDialogOpen,quantity:h.ctx.form.quantity});
  }
  const h=harness({edit,writeFail:true});const before=JSON.stringify(h.ctx.form);const p=h.run(name);h.releaseWrite();h.releaseRead();await p;eq(h.reads(),0);eq(JSON.stringify(h.ctx.form),before);eq(h.ctx.isDialogOpen,true);eq(h.toasts.length,1);eq(h.toasts[0].variant,'destructive');eq(h.ctx.mutationInFlight.current,false);eq(h.ctx.submitting,false);await h.run(name);eq(h.calls.length,2);
 }
 for(const quantity of [0,1.5,11]){const h=harness();h.ctx.form.quantity=quantity;await h.run('handleSubmit');eq(h.calls.length,0);}
 const h=harness();h.ctx.form.work_order_item_id='missing';await h.run('handleSubmit');eq(h.calls.length,0);
 const direct=harness();const p=direct.run('handleSubmit');eq(direct.calls[0].args[0].work_order_item_id,'i1');eq(direct.calls[0].args[0].quantity,2);await direct.run('handleShip');await direct.run('handleDelete');eq(direct.calls.length,1);direct.releaseWrite();direct.releaseRead();await p;
 console.log(JSON.stringify({phase:fixed?'修正後':'修改前',checks,evidence},null,2));
})().catch(e=>{console.error(e);process.exitCode=1;});
