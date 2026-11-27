const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict'),ts=require('/workspace/app/frontend/node_modules/typescript');
const root='/workspace/app/frontend/';
const source=fs.readFileSync(root+'src/pages/Shipment.tsx','utf8');
const ast=ts.createSourceFile('Shipment.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
const names=['loadData','handleError','handleSubmit','handleShip','handleDelete'];const found={};
function visit(n){if(ts.isVariableDeclaration(n)&&names.includes(n.name.getText(ast)))found[n.name.getText(ast)]='const '+n.getText(ast)+';';ts.forEachChild(n,visit);}visit(ast);
assert.equal(Object.keys(found).length,5);
const compile=s=>ts.transpileModule(s,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
const items={exports:{}};vm.runInNewContext(compile(fs.readFileSync(root+'src/lib/workOrderItems.ts','utf8')),items);
let checks=0;function eq(a,b){assert.deepEqual(JSON.parse(JSON.stringify(a)),JSON.parse(JSON.stringify(b)));checks++;}
function harness({edit=false,fail=false,refreshFail=false,quantity=2}={}){
 let release;const gate=new Promise(r=>release=r);const calls=[],toasts=[],events=[];
 const ctx={exports:{},Error,console:{error(){}},...items.exports,mutationInFlight:{current:false},submitting:false,editingId:edit?'s1':null,isDialogOpen:true,shipments:[],workOrders:[{id:'w1',order_no:'WO1',customer:'測試',items:[{id:'i1',quantity:10,product_name:'品項一'},{id:'i2',quantity:20}]}],form:{work_order_id:'w1',work_order_item_id:'i1',quantity,ship_date:'2026-11-28',status:'Pending'},toast:t=>toasts.push(t)};
 for(const key of ['Shipments','WorkOrders','Submitting','IsDialogOpen','EditingId','Form'])ctx['set'+key]=v=>{ctx[key[0].toLowerCase()+key.slice(1)]=v;events.push(key);};
 for(const [name,op]of [['dsCreateShipmentOrder','create'],['dsUpdateShipmentOrder','update'],['dsDeleteShipmentOrder','delete']])ctx[name]=async(...args)=>{calls.push({op,args});await gate;if(fail)throw Error('mock rejected');return {id:'s1'};};
 ctx.dsGetShipmentOrders=async()=>{if(refreshFail)throw Error('mock refresh rejected');return [];};ctx.dsGetWorkOrders=async()=>ctx.workOrders;
 vm.createContext(ctx);vm.runInContext(compile(names.map(n=>found[n]).join('\n')+'\nexports.handlers={handleSubmit,handleShip,handleDelete};'),ctx);
 return {ctx,calls,toasts,events,release,handlers:ctx.exports.handlers};
}
(async()=>{
 const fixed=process.argv.includes('--fixed');const evidence=[];
 for(const [name,edit]of [['handleSubmit',false],['handleSubmit',true],['handleShip',false],['handleDelete',false]]){
  const h=harness({edit});const a=h.handlers[name]('s1'),b=h.handlers[name]('s1');eq(h.calls.length,fixed?1:2);eq(h.toasts.length,0);h.release();await Promise.all([a,b]);evidence.push(`${name}${edit?'(編輯)':''}: 延遲連點送出 ${h.calls.length} 次`);
 }
 for(const [name,edit]of [['handleSubmit',false],['handleSubmit',true],['handleShip',false],['handleDelete',false]]){
  const h=harness({edit,fail:true});const before=JSON.stringify(h.ctx.form);const p=h.handlers[name]('s1');h.release();await p;eq(JSON.stringify(h.ctx.form),before);eq(h.ctx.isDialogOpen,true);eq(h.toasts.length,1);eq(h.toasts[0].variant,'destructive');eq(h.ctx.submitting,false);eq(h.ctx.mutationInFlight.current,false);await h.handlers[name]('s1');eq(h.calls.length,2);
 }
 for(const quantity of [0,1.5,11]){const h=harness({quantity});await h.handlers.handleSubmit();eq(h.calls.length,0);eq(h.ctx.mutationInFlight.current,false);}
 const direct=harness();const p=direct.handlers.handleSubmit();eq(direct.calls[0].args[0].work_order_item_id,'i1');eq(direct.calls[0].args[0].quantity,2);direct.release();await p;eq(direct.ctx.isDialogOpen,false);
 if(fixed){const h=harness();const p=h.handlers.handleSubmit();await h.handlers.handleShip('s1');await h.handlers.handleDelete('s1');eq(h.calls.length,1);h.release();await p;eq(h.ctx.mutationInFlight.current,false);}
 // 只記錄讀取失敗與寫入失敗的區別，不擴大本批修正範圍。
 for(const name of ['handleSubmit','handleShip','handleDelete']){const h=harness({refreshFail:true});const p=h.handlers[name]('s1');h.release();await p;eq(h.ctx.mutationInFlight.current,false);evidence.push(`${name}: 寫入mock成功／刷新失敗後提示=${h.toasts.map(t=>t.title).join(' → ')}`);}
 console.log(JSON.stringify({mode:fixed?'修正後':'修改前',checks,evidence},null,2));
})().catch(e=>{console.error(e);process.exitCode=1;});
