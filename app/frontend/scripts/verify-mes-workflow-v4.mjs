import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';

const db=new PGlite();
const sql=(s,args=[])=>db.query(s,args);
const migrate=(file)=>db.exec(readFileSync(file,'utf8'));
const run=async(cmd,id=randomUUID())=>(await sql('select public.quality_workflow_command_v4($1,$2) result',[id,JSON.stringify(cmd)])).rows[0].result.id;
const read=async()=>(await sql('select public.read_quality_workflow_v4() result')).rows[0].result;
const as=async(id)=>{
 await db.exec('reset role');
 if(id){
   await sql("select set_config('request.jwt.claim.sub',$1,false)",[id]);
   await db.exec('set role authenticated');
 }
};
try{
 await db.exec(`create role anon; create role authenticated; create role service_role; create schema auth;
 create table auth.users (id uuid primary key);
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 grant usage on schema auth to authenticated;
 create table public.employee_memberships(auth_user_id uuid primary key,employee_id text,name text,role text,permissions text[]);`);
 await migrate('supabase_schema.sql');
 await migrate('supabase_work_order_items.sql');
 await db.exec('grant select,insert,update,delete on all tables in schema public to authenticated,anon;');
 if(process.argv[2])await migrate(process.argv[2]);
 await migrate('supabase_mes_workflow_v4.sql');
 const inspector=randomUUID(), supervisor=randomUUID(), shipper=randomUUID(), outsider=randomUUID();
 await sql("insert into auth.users values ($1),($2),($3),($4)",[inspector,supervisor,shipper,outsider]);
 await sql(`insert into employee_memberships values
  ($1,'TEST-QC','品檢員','QC',array['/quality']),
  ($2,'TEST-ADM','主管','Admin',array['/quality','/outsourcing','/molding','/work-orders','/warehouse']),
  ($3,'TEST-SHIP','出貨員','Warehouse',array['/shipment'])`,[inspector,supervisor,shipper]);
 const w=randomUUID(),b=randomUUID(),w2=randomUUID(),w3=randomUUID(),b3=randomUUID(),h1=randomUUID(),h2=randomUUID();
 for(const [id,no,qty] of [[w,'WO-TEST-1',9],[w2,'WO-TEST-2',10],[w3,'WO-TEST-3',9]]){
  const items=[{id:'i',product_name:'測試鑄件',material:'FC250',quantity:qty,estimated_weight:1}];
  await sql(`insert into work_orders(id,order_no,customer,product_name,material,quantity,items) values ($1,$2,'TEST','TEST','FC250',$3,$4)`,[id,no,qty,JSON.stringify(items)]);
 }
 await sql("insert into molding_batches(id,batch_no,work_order_id,work_order_item_id,quantity_planned) values ($1,'MB-TEST',$2,'i',9),($3,'MB-TEST-3',$4,'i',9)",[b,w,b3,w3]);
 await sql("insert into melt_records(id,melt_no,melt_date,furnace_no) values ($1,'HEAT-1',current_date,'1'),($2,'HEAT-2',current_date,'2')",[h1,h2]);
 await sql('insert into melt_pourings(batch_id,melt_id,quantity) values ($1,$2,6)',[b,h1]);
 await as(outsider);
 await assert.rejects(read,/雲端員工帳號/);
 await as(inspector);
 const start=(source)=>run({action:'start',source_kind:source.source_kind,source_id:source.source_id,expected_allocated_quantity:source.allocated_quantity,expected_quantity:source.quantity});
 const source=(snapshot,id)=>snapshot.sources.find(x=>x.source_id===id);
 const complete=(id,q)=>run({action:'complete',job_id:id,inspection:{inspector:'測試品檢員',inspected_quantity:q,pass_quantity:q,item_results:[{item:'尺寸',result:'OK'}],attachments:[]}});
 const approve=(id)=>run({action:'approve',job_id:id});
 const j=await start(source(await read(),b));
 await complete(j,6);
 await assert.rejects(()=>approve(j),/另一位/);
 await as(null);
 await sql('insert into melt_pourings(batch_id,melt_id,quantity) values ($1,$2,3)',[b,h2]);
 await as(supervisor);
 const snap=await read();
 assert.equal(snap.jobs.find(x=>x.id===j).inspection.inspected_quantity,6);
 assert.equal(snap.jobs.find(x=>x.id===j).submitted_by,inspector);
 assert.deepEqual(snap.jobs.find(x=>x.id===j).pouring_heats.map(x=>[x.melt_id,x.quantity]),[[h1,6]]);
 assert.equal(source(snap,b).quantity,3);
 assert.deepEqual(source(snap,b).pouring_heats.map(x=>[x.melt_id,x.quantity]),[[h2,3]]);
 await approve(j);
 assert.equal((await read()).jobs.find(x=>x.id===j).approved_by,supervisor);
 const direct={action:'release',job_id:j,destination:'SHIPMENT',ship_date:'2026-12-20'};
 const releaseRequest=randomUUID();
 const doc=await run(direct,releaseRequest);
 assert.equal(await run(direct,releaseRequest),doc,'斷線後原請求不建立第二張');
 await assert.rejects(()=>run(direct),/狀態已變更/);
 await assert.rejects(()=>sql("insert into warehouse_entries(batch_no,location,quantity) values ('TEST','A1',1)"),/permission denied/);
 await assert.rejects(()=>sql("insert into shipment_orders(shipment_no,customer,quantity,ship_date) values ('TEST','A',1,current_date)"),/permission denied/);
 console.log('通過：跨帳號交接、避免自行核可、6+3 分爐追溯、同請求放行只建一張單');
 await as(null);
 await sql('insert into melt_pourings(batch_id,melt_id,quantity) values ($1,$2,3)',[b3,h1]);
 await as(supervisor);
 const o=await run({action:'manufacture',work_order_id:w2,work_order_item_id:'i',quantity:6,supplier:'測試廠商'});
 await assert.rejects(()=>sql("insert into molding_batches(batch_no,work_order_id,work_order_item_id,quantity_planned) values ('TEST-over',$1,'i',5)",[w2]),/委外合計超過/);
 await sql("insert into molding_batches(batch_no,work_order_id,work_order_item_id,quantity_planned) values ('TEST-ok',$1,'i',4)",[w2]);
 await assert.rejects(()=>sql("update work_orders set items=jsonb_set(items,'{0,quantity}','9') where id=$1",[w2]),/已造模與已委外/);
 const receipt=await run({action:'return',outsource_id:o,quantity:2});
 await assert.rejects(()=>run({action:'return',outsource_id:o,quantity:5}),/未回廠/);
 assert.equal((await read()).outsourcing.find(x=>x.id===o).returned_quantity,2);
 assert.equal(source(await read(),receipt).quantity,2);
 await as(inspector);
 const jr=await start(source(await read(),receipt));await complete(jr,2);
 await as(supervisor);await approve(jr);
 const stock=await run({action:'release',job_id:jr,destination:'WAREHOUSE',location:'RT-A'});
 const stockRead=(await sql('select public.mes_stock_v4() result')).rows[0].result;
 assert.equal(stockRead.find(x=>x.id===stock).remaining,2);
 assert.match(stockRead.find(x=>x.id===stock).batch_no,/^RT-/);
 await as(shipper);
 const stockRequest=randomUUID(), stockShip=()=>sql('select public.mes_ship_stock_v4($1,$2,2,current_date) id',[stockRequest,stock]);
 const sd=(await stockShip()).rows[0].id;
 assert.equal((await stockShip()).rows[0].id,sd);
 await assert.rejects(()=>sql('select public.mes_ship_stock_v4($1,$2,1,current_date)',[randomUUID(),stock]),/可用庫存/);
 await sql('select public.mes_confirm_shipment_v4($1)',[sd]);
 await sql('select public.mes_confirm_shipment_v4($1)',[sd]);
 assert.equal((await sql('select public.mes_shipments_v4() result')).rows[0].result.find(x=>x.id===sd).status,'Shipped');
 assert.equal((await sql('select public.mes_stock_v4() result')).rows[0].result.find(x=>x.id===stock).remaining,0);
 await as(null);
 assert.equal(Number((await sql('select count(*) n from shipment_orders')).rows[0].n),2);
 console.log('通過：造模／委外共用餘量、分批回廠、回廠批入庫、庫存出貨防超量與防重複');
} finally{ await db.close(); }
