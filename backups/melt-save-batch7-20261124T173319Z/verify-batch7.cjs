const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('/workspace/app/frontend/node_modules/typescript');
const root = '/workspace/app/frontend/';
const read = name => fs.readFileSync(root + name, 'utf8');
const clone = x => JSON.parse(JSON.stringify(x));
let checks = 0;
const equal = (a, b) => { assert.deepEqual(clone(a), clone(b)); checks++; };
const ok = x => { assert.ok(x); checks++; };
function extract(file, names) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const results = new Map();
  function visit(node) {
    if (node.name && names.includes(node.name.getText(source))) {
      const name = node.name.getText(source);
      if (ts.isFunctionDeclaration(node)) results.set(name, node.getText(source));
      if (ts.isVariableDeclaration(node)) results.set(name, `const ${node.getText(source)};`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return names.map(name => { assert.ok(results.has(name), name); return results.get(name); }).join('\n');
}
function execute(source, globals = {}, deps = {}) {
  const context = vm.createContext({ exports: {}, Error, console: {error(){},warn(){}}, ...globals,
    require: name => { if (!Object.hasOwn(deps, name)) throw Error('禁止外部依賴：' + name); return deps[name]; }
  });
  vm.runInContext(ts.transpileModule(source, {compilerOptions: {module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText, context);
  return context;
}
const page = 'src/pages/MeltingManagement.tsx';
const formCode = extract(page, ['roundWeight','mergeDuplicateMaterials','validateTime','calcMeltMinutes','calcFe','resetFormState','handleSave']);
const mapperCode = extract('src/lib/supabaseStore.ts', ['mapMeltRecord','mapMeltMaterial','mapMeltChemistry']);
const syncCode = extract('src/lib/store.ts', ['_bgSyncChains','_bgSyncQueued','_editLockTables','beginEditTransaction','endEditTransaction','bgSyncCollection']);
const tables = ['melt_records','melt_materials','melt_chemistry','melt_pourings'];
const keys = ['foundry_melt_records','foundry_melt_materials','foundry_melt_chemistry','foundry_melt_pourings'];
function harness(edit = false, duplicates = false) {
  let uuid = 0, mode = 'error', gate, commits = 0, uploads = 0;
  const calls = [], events = [], toasts = [], cache = new Map(), server = new Map();
  const storage = {getItem:key=>cache.get(key)??null,setItem:(key,value)=>cache.set(key,value)};
  const crypto = {randomUUID:()=>`mock-id-${++uuid}`};
  const initial = {record:{id:'draft',melt_no:'TEST-7'},materials:[{id:'old-m',melt_id:'draft',raw_material:'生鐵',charge_weight:1,secondary_weight:2}],chemistry:[{id:'old-c',melt_id:'draft',sample_stage:'IN_FURNACE',c_val:3}],pourings:[],target_range:{}};
  if (edit) server.set('draft', clone(initial));
  keys.forEach((key,i)=>cache.set(key,JSON.stringify(i===0?[{id:'other'},initial.record]:[{id:'other-child',melt_id:'other'},...(i===1?initial.materials:i===2?initial.chemistry:[])])));
  const guard = execute(read('src/lib/pendingSyncGuard.ts'),{localStorage:storage}).exports;
  const pouring = execute(read('src/lib/pouringData.ts'),{crypto}).exports;
  const maps = execute(mapperCode).exports;
  const validation = execute(read('src/lib/meltValidation.ts')).exports;
  const sync = execute(syncCode + '\nexports.locked=()=>[..._editLockTables]; exports.setChain=(key,value)=>{_bgSyncChains[key]=value}; exports.enqueue=bgSyncCollection;', {
    setTimeout, clearTimeout, _bgSyncEnabled:true,
    KEY_MAP:Object.fromEntries(tables.map((table,i)=>[table,keys[i]])),localStorage:storage,
    purgeRemovedFromStorage:guard.purgeRemovedFromStorage,filterRemovedIds:guard.filterRemovedIds,
    sbStore:{sbUpsertBatch:async()=>{uploads++;}}
  }).exports;
  async function rpc(name, params) {
    equal(name,'save_melt_bundle');calls.push(clone(params));events.push('rpc');
    equal(sync.locked().sort(), [...tables].sort());
    if (mode==='deferred') await gate;
    if (mode==='throw') throw Error('模擬傳輸中斷');
    if (mode==='error') return {data:null,error:{message:'模擬保存失敗'}};
    if (mode==='incomplete') return {data:{record:{id:params.p_id},materials:[]},error:null};
    if (mode==='conflict') return {data:null,error:{message:'MELT_CONFLICT'}};
    if (JSON.stringify(server.get(params.p_id)??null)!==JSON.stringify(params.p_expected)) return {data:null,error:{message:'MELT_CONFLICT'}};
    const data={record:{...params.p_record,total_charge_weight:params.p_materials.reduce((s,m)=>s+m.charge_weight+m.secondary_weight,0)},materials:params.p_materials.map((m,i)=>({...m,id:`material-${commits}-${i}`,melt_id:params.p_id,subtotal:m.charge_weight+m.secondary_weight})),chemistry:params.p_chemistry.map((c,i)=>({id:`chem-${commits}-${i}`,melt_id:params.p_id,sample_stage:c.sample_stage,...Object.fromEntries(['C','Si','Mn','P','S','Ni','Cr','Mo','Cu','Fe'].map(el=>[el.toLowerCase()+'_val',c[el]]))})),pourings:params.p_pourings,target_range:params.p_target_range};
    server.set(params.p_id,clone(data));commits++;
    if(mode==='lost') return {data:null,error:{message:'模擬提交後回應遺失'}};
    return {data:clone(data),error:null};
  }
  const api=execute(read('src/lib/meltBundle.ts'),{localStorage:storage},{'./meltActor':{meltActor:()=> '隔離測試'},'./supabase':{supabase:{rpc}},'./supabaseStore':maps,'./pouringData':pouring,'./realtimeSync':{markRecentWrite:table=>events.push('recent:'+table)},'./pendingSyncGuard':guard}).exports;
  const globals={saving:false,pouringSnapshot:[],pouringLoadError:'',sequenceError:'',sequencePreview:{invalid:false,current:{melt_no:'TEST-7',heat_anchor:null}},heatChanged:false,heatInput:'',loadingRecord:false,isEdit:edit,body:1,rebuild:false,draftId:'draft',meltSnapshot:edit?clone(initial):null,
    form:{melt_no:'TEST-7',melt_date:'2026-11-24',material_grade:'FCD',furnace_no:'1-1',power_kwh:500,power_start_time:'23:30',tap_time:'01:15',tap_temp:1500,created_by:'測試',remark:'保留草稿'},
    materials:duplicates?[{raw_material:' 生鐵 ',charge_weight:100.1,secondary_weight:20.2},{raw_material:'生鐵',charge_weight:0.2,secondary_weight:0.3},{raw_material:'回爐料',charge_weight:50,secondary_weight:5}]:[{raw_material:'生鐵',charge_weight:100.3,secondary_weight:20.5},{raw_material:'回爐料',charge_weight:50,secondary_weight:5}],
    targetRange:{C_min:3,C_max:4},chemRows:{IN_FURNACE:{C:3.2,Si:2},AFTER_FURNACE:{C:3.1,Si:1.9}},autoCalcFe:true,residualWeight:'10',timeError:'',meltMinutes:105,
    selectedPouringBatches:[{batch_id:'batch',batch_no:'TEST-B',customer:'測試',product_name:'測試件',material:'FCD',quantity:2,estimated_weight:30,estimated_pouring_weight:35,pouring_weights:[31,32]}],
    crypto,localDate:()=> '2026-11-24',window:{confirm:()=>true},toast:t=>toasts.push(clone(t)),unsaved:{clearDirty:()=>events.push('clear')},onOpenChange:v=>events.push('open:'+v),onSaved:()=>events.push('saved'),onSavedAndNew:()=>events.push('new'),...validation,...pouring,...sync,saveMeltBundle:api.saveMeltBundle};
  let ctx;
  for(const name of ['Saving','MeltSnapshot','PouringSnapshot','SelectedPouringBatches','Materials','Form','TargetRange','ChemRows','ResidualWeight','TimeError','LoadingRecord','DraftId','HeatInput','HeatChanged','Rebuild','PouringLoadError','LegacyPouringNotice','PouringBatchSearch']) globals['set'+name]=value=>{const key=name[0].toLowerCase()+name.slice(1);ctx[key]=typeof value==='function'?value(ctx[key]):value;events.push('set:'+key);};
  ctx=execute(formCode+'\nexports.submit=handleSave; exports.minutes=calcMeltMinutes;',globals);
  return {ctx,cache,server,calls,toasts,events,sync,guard,storage,submit:ctx.exports.submit,setMode:v=>mode=v,setGate:v=>gate=v,commits:()=>commits,uploads:()=>uploads};
}
const draft = h => clone({form:h.ctx.form,materials:h.ctx.materials,chemRows:h.ctx.chemRows,targetRange:h.ctx.targetRange,residualWeight:h.ctx.residualWeight,pourings:h.ctx.selectedPouringBatches,id:h.ctx.draftId,snapshot:h.ctx.meltSnapshot});
const success = h => h.toasts.some(t=>['熔解紀錄已建立','熔解紀錄已更新'].includes(t.title));
(async()=>{
  for(const edit of [false,true]) for(const mode of ['error','throw','incomplete','conflict']) for(const andNew of [false,true]) {
    const h=harness(edit);h.setMode(mode);const before=draft(h),cache=clone([...h.cache]);await h.submit(andNew);
    equal(draft(h),before);equal([...h.cache],cache);equal(success(h),false);equal(h.commits(),0);equal(h.ctx.saving,false);equal(h.sync.locked(),[]);equal(h.uploads(),0);ok(!h.events.some(e=>['clear','saved','new','open:false'].includes(e)));ok(h.toasts.some(t=>t.title==='整筆儲存未完成'));
  }
  for(const edit of [false,true]) for(const andNew of [false,true]) {
    const h=harness(edit,true);await h.submit(andNew);equal(success(h),false);equal(h.ctx.materials,[{raw_material:'生鐵',charge_weight:100.3,secondary_weight:20.5},{raw_material:'回爐料',charge_weight:50,secondary_weight:5}]);
    h.setMode('success');await h.submit(andNew);equal(h.calls.length,2);equal(h.calls[0].p_id,h.calls[1].p_id);equal(h.calls[0].p_expected,h.calls[1].p_expected);equal(h.calls[0].p_materials,h.calls[1].p_materials);equal(h.commits(),1);equal(h.server.size,1);equal(success(h),true);equal(h.uploads(),0);equal(h.sync.locked(),[]);
    const payload=h.calls[1];equal(payload.p_materials,h.calls[0].p_materials);equal(payload.p_chemistry.map(c=>c.sample_stage),['TARGET','IN_FURNACE','AFTER_FURNACE']);equal(payload.p_target_range,{C_min:3,C_max:4});equal(payload.p_record.residual_weight,10);equal(payload.p_record.melt_minutes,105);equal(payload.p_pourings[0].pouring_weights,[31,32]);equal(payload.p_pourings[0].total_pouring_weight,63);
    equal(JSON.parse(h.cache.get(keys[0])).filter(r=>r.id==='draft').length,1);equal(JSON.parse(h.cache.get(keys[1])).filter(r=>r.melt_id==='draft').length,2);equal(JSON.parse(h.cache.get(keys[2])).filter(r=>r.melt_id==='draft').length,3);equal(JSON.parse(h.cache.get(keys[3])).filter(r=>r.melt_id==='draft').length,1);keys.forEach((key,i)=>ok(JSON.parse(h.cache.get(key)).some(r=>i===0?r.id==='other':r.melt_id==='other')));
    if(edit) {ok(h.guard.getDeletedIds('melt_materials').has('old-m'));ok(h.guard.getDeletedIds('melt_chemistry').has('old-c'));}
    if(andNew){equal(h.ctx.form.melt_no,'');equal(h.ctx.materials,[]);ok(h.ctx.draftId!=='draft');ok(h.events.includes('new'));} else {equal(h.ctx.draftId,'draft');ok(h.events.includes('open:false'));ok(h.events.includes('saved'));}
  }
  for(const table of ['melt_records','melt_materials','melt_chemistry','melt_chemistries','melt_pourings']) {
    const h=harness();h.storage.setItem('foundry_pending_sync',JSON.stringify([{id:'p',table,action:'update',timestamp:0}]));const before=draft(h);await h.submit(false);equal(h.calls.length,0);equal(draft(h),before);equal(success(h),false);equal(h.sync.locked(),[]);h.storage.setItem('foundry_pending_sync','[]');h.setMode('success');await h.submit(false);equal(h.commits(),1);
  }
  for(const edit of [false,true]) {
    const h=harness(edit);h.setMode('lost');const before=draft(h),cache=clone([...h.cache]);await h.submit(false);equal(h.commits(),1);equal(success(h),false);equal(draft(h),before);equal([...h.cache],cache);h.setMode('success');await h.submit(false);equal(h.commits(),1);equal(h.server.size,1);equal(success(h),false);equal(draft(h),before);ok(h.toasts.at(-1).description.includes('其他人'));equal(h.calls[0].p_id,h.calls[1].p_id);
  }
  {
    const h=harness();let release;h.setMode('deferred');h.setGate(new Promise(r=>release=r));const pending=h.submit(false);await new Promise(r=>setImmediate(r));equal(h.calls.length,1);equal(h.ctx.saving,true);await h.submit(false);equal(h.calls.length,1);for(const table of tables) await h.sync.enqueue(table);equal(h.uploads(),0);release();await pending;equal(h.commits(),1);equal(h.sync.locked(),[]);
  }
  {
    const h=harness();let release;h.sync.setChain('melt_records',new Promise(r=>release=r));h.setMode('success');const pending=h.submit(false);await new Promise(r=>setImmediate(r));equal(h.calls.length,0);equal(h.sync.locked().length,4);release();await pending;equal(h.commits(),1);
  }
  for(const patch of [{pouringSnapshot:null},{pouringLoadError:'讀取失敗'},{loadingRecord:true},{sequenceError:'載入失敗'},{materials:[{raw_material:'生鐵',charge_weight:1,secondary_weight:-1}]},{selectedPouringBatches:[{batch_id:'batch',quantity:2,pouring_weights:[1]}]}]) {
    const h=harness();Object.assign(h.ctx,patch);const before=draft(h);await h.submit(false);equal(h.calls.length,0);equal(draft(h),before);equal(success(h),false);equal(h.sync.locked(),[]);
  }
  console.log(`通過：${checks} 項斷言；原始 handleSave／saveMeltBundle／同步鎖及mapper／pending guard皆於隔離VM執行。`);
  console.log('限制：RPC為依本機SQL快照衝突契約建立的mock，未執行SQL；提交後遺失回應的重試會拒絕舊快照並保留草稿，不視為已確認成功。React重新渲染、正式DB與跨裝置時序未驗證。');
})().catch(error=>{console.error(error);process.exitCode=1;});
