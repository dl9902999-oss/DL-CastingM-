import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import ts from 'typescript';
const sql = readFileSync('supabase_quality_workflow.sql', 'utf8');
const body = sql.split('CREATE FUNCTION public.quality_workflow_sources()')[1].split('AS $$')[1].split('$$;')[0];
// 只轉換PostgreSQL限定語法；剩餘量CTE直接取自交付草案，不重寫計算公式。
const query = body.replace(/public\./g, '').replace(/::uuid|::text/g, '').replace(/SELECT coalesce\(jsonb_agg[\s\S]*$/, 'SELECT * FROM all_sources;');
const python = `import sys,json,sqlite3,math
v=json.load(sys.stdin)
c=sqlite3.connect(':memory:'); c.row_factory=sqlite3.Row
c.create_function('trunc',1,lambda x: math.trunc(x) if x is not None else None)
c.executescript('''CREATE TABLE melt_pourings(batch_id text,quantity numeric);
CREATE TABLE molding_batches(id text,batch_no text,work_order_id text,work_order_item_id text,product_name text,material text);
CREATE TABLE work_orders(id text,order_no text,customer text);
CREATE TABLE quality_workflow_jobs(id text,source_kind text,source_id text,quantity integer,inspection_id text);
CREATE TABLE quality_inspections(id text,batch_id text,type text,quality_source_allocated_quantity integer);
CREATE TABLE outsource_orders(id text,outsource_no text,batch_id text,work_order_id text,work_order_item_id text,order_no text,customer text,product_name text,material text,quantity integer,status text);
INSERT INTO molding_batches VALUES('b','B1','w','i','品項','材質');
INSERT INTO work_orders VALUES('w','W1','客戶');''')
c.executemany('INSERT INTO melt_pourings VALUES(?,?)',[('b',x) for x in v['state']['pours']])
c.executemany('INSERT INTO quality_workflow_jobs VALUES(?,?,?,?,?)',[(j['id'],j['source_kind'],j['source_id'],j['quantity'],j.get('inspection_id')) for j in v['state']['jobs']])
c.executemany('INSERT INTO quality_inspections VALUES(?,?,?,?)',[(i['id'],'b',i.get('type','CASTING'),i.get('allocated')) for i in v['state']['legacy']])
c.executemany('INSERT INTO outsource_orders VALUES(?,?,?,?,?,?,?,?,?,?,?)',[(o['id'],'OS1','b','w','i','W1','客戶','品項','材質',o['quantity'],'RETURNED') for o in v['state']['outsourcing']])
print(json.dumps([dict(r) for r in c.execute(v['query'])],ensure_ascii=False))
`;
let checks = 0;
const eq = (a,b,label) => { assert.deepEqual(a,b,label); checks++; };
const state = () => ({ pours:[5], jobs:[], legacy:[], outsourcing:[] });
function sources(s) {
  const run = spawnSync(process.env.PYTHON || 'python', ['-X', 'utf8', '-c', python], { input: JSON.stringify({ state:s, query }), encoding:'utf8' });
  assert.equal(run.status,0,run.stderr); return JSON.parse(run.stdout);
}
let response;
const context = vm.createContext({ exports:{}, Error, require:name=>{assert.equal(name,'./supabase');return {supabase:{rpc:async()=>response}};} });
vm.runInContext(ts.transpileModule(readFileSync('src/lib/qualityWorkflow.ts','utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,context);
const service=context.exports;
const commandFor=s=>JSON.parse(JSON.stringify(service.qualityStartCommand(sources(s)[0])));
// 模擬序列化交易及請求帳本；不是PostgreSQL鎖/隔離等級執行測試。
function server(s) {
 const ledger=new Map(); let queue=Promise.resolve();
 return (command,id)=>{
  const task=queue.then(()=>{
   const previous=ledger.get(id);
   if(previous){if(JSON.stringify(command)!==previous.key)throw Error('異命令');return previous.result;}
   const row=sources(s).find(r=>r.source_kind===command.source_kind&&r.source_id===command.source_id);
   if(!row)throw Error('零剩餘');
   if(row.blocked_reason)throw Error(row.blocked_reason);
   if(row.quantity<=0||row.allocated_quantity!==command.expected_allocated_quantity||row.quantity!==command.expected_quantity)throw Error('分配已變更');
   const result={id:`j${s.jobs.length+1}`};s.jobs.push({...row,id:result.id});
   ledger.set(id,{key:JSON.stringify(command),result});return result;
  });queue=task.catch(()=>{});return task;
 };
}
const s=state(), start=server(s), first=commandFor(s);
eq(first.expected_quantity,5,'首次5件');
const result=await start(first,'r1');s.jobs[0].stage='COMPLETED';
eq(sources(s).length,0,'首次已分配，零剩餘');
s.pours.push(5);
eq(sources(s)[0].quantity,5,'第二次澆5件只剩5');
eq(sources(s)[0].allocated_quantity,5,'扣舊job全數量');
eq(service.pendingQualitySources({sources:sources(s),jobs:s.jobs}).length,1,'前端不按來源ID去掉第二次');
eq(await start(first,'r1'),result,'同ID回覆遺失重試回原結果');
eq(s.jobs.length,1,'重試不消耗第二次澆注');
await assert.rejects(start(first,'different-id'),/分配已變更/);checks++;
const second=commandFor(s);await start(second,'r2');
eq(s.jobs.map(j=>j.quantity),[5,5],'兩筆各5');eq(sources(s).length,0,'沒有重複消耗');
await assert.rejects(start(second,'r3'),/零剩餘/);checks++;
await assert.rejects(start({...second,expected_quantity:1},'r2'),/異命令/);checks++;
const concurrent=state(), parallelStart=server(concurrent), same=commandFor(concurrent);
const results=await Promise.allSettled([parallelStart(same,'a'),parallelStart(same,'b')]);
eq(results.filter(r=>r.status==='fulfilled').length,1,'並發不同ID只一次分配');eq(concurrent.jobs.length,1,'並發單一job');
const sameId=state(), sameStart=server(sameId), sameCommand=commandFor(sameId);
const duplicates=await Promise.all([sameStart(sameCommand,'same'),sameStart(sameCommand,'same')]);eq(duplicates[0],duplicates[1],'並發同ID回相同結果');eq(sameId.jobs.length,1,'同ID一次');
const changed=state(), changedCommand=commandFor(changed);changed.pours.push(5);
await assert.rejects(server(changed)(changedCommand,'stale'),/分配已變更/);checks++;
const legacy=state();legacy.pours=[10];legacy.legacy=[{id:'old',allocated:5}];
eq(sources(legacy)[0].quantity,5,'明確legacy分配扣量');
legacy.legacy.push({id:'recheck',allocated:0});eq(sources(legacy)[0].quantity,5,'已審核重檢不重複消耗');
legacy.jobs=[{id:'old-job',source_kind:'CASTING',source_id:'b',quantity:5,inspection_id:'old'}];
eq(sources(legacy)[0].quantity,5,'job關聯的歷史檢驗不雙扣');
legacy.legacy.push({id:'unknown'});const blocked=sources(legacy)[0];eq(blocked.allocated_quantity,null,'未知分配不可偽造');assert.match(blocked.blocked_reason,/不明/);checks++;
eq(service.pendingQualitySources({sources:[blocked],jobs:legacy.jobs}).length,1,'保留阻擋提示');
assert.throws(()=>service.qualityStartCommand(blocked),/不明/);checks++;
await assert.rejects(server(legacy)({...first,expected_quantity:5},'unknown'),/不明/);checks++;
const over=state();over.jobs=[{id:'old',source_kind:'CASTING',source_id:'b',quantity:8}];assert.match(sources(over)[0].blocked_reason,/超過/);checks++;
const zero=state();zero.pours=[0];eq(sources(zero).length,0,'零澆注無來源');
const outsource=state();outsource.pours=[];outsource.outsourcing=[{id:'o',quantity:5}];const outStart=server(outsource);const outCommand=commandFor(outsource);
await outStart(outCommand,'o1');eq(sources(outsource).length,0,'委外整單一次');await assert.rejects(outStart(outCommand,'o2'),/零剩餘/);checks++;
const inProgress=state();inProgress.pours=[10];inProgress.jobs=[{id:'j',source_kind:'CASTING',source_id:'b',quantity:5,stage:'IN_PROGRESS'}];eq(sources(inProgress)[0].quantity,5,'進行中也占用');
response={data:{contract_version:2,sources:[],jobs:[],orders:[],outsourcing:[]},error:null};await assert.rejects(service.readQualityWorkflow(),/版本尚未更新/);checks++;
const startSql=sql.split("IF action='start' THEN")[1].split("ELSIF action IN")[0];
assert.ok(sql.indexOf('pg_advisory_xact_lock')<sql.indexOf("IF action='start' THEN"));checks++;
assert.ok(sql.indexOf('RETURN previous.response')<sql.indexOf("IF action='start' THEN"));checks++;
for(const marker of ['expected_allocated_quantity','expected_quantity','blocked_reason',"(source->>'quantity')::integer"]){assert.ok(startSql.includes(marker));checks++;}
assert.ok(!sql.includes('UNIQUE(source_kind,source_id)'));checks++;
assert.match(sql,/CREATE UNIQUE INDEX quality_workflow_outsource_once[\s\S]*?WHERE source_kind='OUTSOURCE'/);checks++;
const output=`通過 ${checks} 項：5+5分批、零剩餘、同ID重試、不同ID重複／並發、過期畫面、舊job、明確歷史分配、不明legacy阻擋、關聯明細不雙扣及OUTSOURCE整單一次。\n來源CTE經最小語法轉換於SQLite記憶體執行；交易以序列化mock＋SQL鎖／冪等靜態檢查，未執行PostgreSQL交易或正式DB。\n`;
const evidence = process.env.QUALITY_TEST_OUTPUT || '../../work/local-fix-20261203/';
mkdirSync(evidence, { recursive: true });
writeFileSync(`${evidence}/pouring-regression.txt`,output);console.log(output);
