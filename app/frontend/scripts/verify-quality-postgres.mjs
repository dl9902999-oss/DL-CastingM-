// PGlite只放在work測試目錄，不是應用相依套件；本測試不載入環境檔或正式資料。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
const { PGlite } = await import(pathToFileURL(resolve(process.env.PGLITE_MODULE || '../../work/local-fix-20261203/pg-test/node_modules/@electric-sql/pglite/dist/index.js')).href);
const db = new PGlite();
let checks = 0;
const eq = (actual, expected, label) => { assert.deepEqual(actual, expected, label); checks++; };
const reject = async (sql, params = []) => { await assert.rejects(db.query(sql, params)); checks++; };
try {
  await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);');
  const schema = readFileSync('supabase_schema_v2.sql', 'utf8');
  for (const match of schema.matchAll(/CREATE TABLE IF NOT EXISTS[\s\S]*?\);/g)) await db.exec(match[0]);
  await db.exec(readFileSync('supabase_work_order_items.sql', 'utf8'));
  await db.exec(readFileSync('supabase_quality_workflow.sql', 'utf8')); checks++;
  const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
  const command = async (value, id = randomUUID()) => (await rows('SELECT public.quality_workflow_command($1::uuid,$2::jsonb) AS result', [id, JSON.stringify(value)]))[0].result;
  const order = async (items = true) => {
    const id = randomUUID();
    await db.query('INSERT INTO work_orders(id,order_no,customer,product_name,material,quantity,estimated_weight,items) VALUES($1,$2,\'mock\',\'mock\',\'iron\',10,2,$3::jsonb)', [id, id, JSON.stringify(items ? [{ id: 'i', product_name: 'mock', material: 'iron', quantity: 10, estimated_weight: 2 }] : [])]);
    return id;
  };
  const mold = (w, qty, item = 'i') => db.query('INSERT INTO molding_batches(batch_no,work_order_id,work_order_item_id,quantity_planned) VALUES($1,$2,$3,$4) RETURNING id', [randomUUID(), w, item, qty]);
  const w = await order();
  const make = { action: 'manufacture', work_order_id: w, work_order_item_id: 'i', quantity: 11, supplier: 'mock supplier' };
  const request = randomUUID(); const failed = await command(make, request);
  eq(failed.outcome, 'rejected', '明確超量回滾');
  eq((await rows('SELECT count(*)::int AS n FROM outsource_orders'))[0].n, 0, '拒絕無建單');
  eq(await command(make, request), failed, '拒絕收據重試一致');
  const made = await command({ ...make, quantity: 6 }); assert.ok(made.id); checks++;
  await reject('INSERT INTO molding_batches(batch_no,work_order_id,work_order_item_id,quantity_planned) VALUES(\'over\',$1,\'i\',10)', [w]);
  const b = (await mold(w, 4)).rows[0].id;
  await reject('UPDATE molding_batches SET quantity_planned=5 WHERE id=$1', [b]);
  await reject('UPDATE work_orders SET items=jsonb_set(items,\'{0,quantity}\',\'9\') WHERE id=$1', [w]);
  await reject('UPDATE work_orders SET items=jsonb_set(items,\'{0,id}\',\'"changed"\') WHERE id=$1', [w]);
  eq((await command({ ...make, quantity: 1 })).outcome, 'rejected', '造模先占用也不可超量委外');
  const legacy = await order(false);
  const legacyMade = await command({ ...make, work_order_id: legacy, work_order_item_id: 'legacy', quantity: 6 }); assert.ok(legacyMade.id); checks++;
  await mold(legacy, 4, null);
  await reject('UPDATE work_orders SET quantity=9 WHERE id=$1', [legacy]);
  // 無批次委外：回廠→檢驗→核可→入庫，完整執行同一份SQL而非重寫模型。
  await command({ action: 'return', outsource_id: made.id });
  const started = await command({ action: 'start', source_kind: 'OUTSOURCE', source_id: made.id, expected_allocated_quantity: 0, expected_quantity: 6 }); assert.ok(started.id); checks++;
  const complete = await command({ action: 'complete', job_id: started.id, inspection: { inspector: 'mock QC', inspected_quantity: 6, pass_quantity: 6, item_results: [], attachments: [] } }); assert.ok(complete.id, JSON.stringify(complete)); checks++;
  const approved = await command({ action: 'approve', job_id: started.id }); assert.ok(approved.id, JSON.stringify(approved)); checks++;
  const releaseId = randomUUID(); const released = await command({ action: 'release', job_id: started.id, destination: 'WAREHOUSE', location: 'mock A1' }, releaseId); assert.ok(released.id, JSON.stringify(released)); checks++;
  const entry = (await rows('SELECT * FROM warehouse_entries WHERE id=$1', [released.id]))[0];
  eq(entry.batch_id, null, '無批次入庫成功'); eq(entry.work_order_item_id, 'i', '保留品項'); eq(Number(entry.estimated_weight), 2, '保存單重'); eq(entry.product_name, 'mock', '保存品名');
  await db.query('UPDATE warehouse_entries SET location=\'mock A2\',quantity=5 WHERE id=$1', [released.id]);
  eq((await rows('SELECT batch_id FROM warehouse_entries WHERE id=$1', [released.id]))[0].batch_id, null, '編輯不虛構批次');
  eq((await command({ action: 'release', job_id: started.id, destination: 'WAREHOUSE', location: 'mock A1' }, releaseId)).id, released.id, '重試不重複入庫');
  // 雙擊/回覆遺失的同ID序列重送；不宣稱PGlite單連線等同多連線壓力測試。
  const w2 = await order(); const req2 = randomUUID(); const cmd2 = { ...make, work_order_id: w2, quantity: 2 };
  const twice = await Promise.all([command(cmd2, req2), command(cmd2, req2)]);
  eq(twice[0].id, twice[1].id, '同ID冪等');
  eq((await rows('SELECT count(*)::int AS n FROM outsource_orders WHERE work_order_id=$1', [w2]))[0].n, 1, '同ID僅一單');
  const w3 = await order(); const castBatch = (await mold(w3, 10)).rows[0].id;
  const meltId = randomUUID();
  await db.query('INSERT INTO melt_records(id,melt_no,melt_date) VALUES($1,$2,\'2026-12-03\')', [meltId, meltId]);
  await db.query('INSERT INTO melt_pourings(melt_id,batch_id,quantity) VALUES($1,$2,5)', [meltId, castBatch]);
  const startCasting = { action: 'start', source_kind: 'CASTING', source_id: castBatch, expected_allocated_quantity: 0, expected_quantity: 5 };
  const cast = await command(startCasting); assert.ok(cast.id, JSON.stringify(cast)); checks++;
  await db.query('INSERT INTO melt_pourings(melt_id,batch_id,quantity) VALUES($1,$2,5)', [meltId, castBatch]);
  eq((await command(startCasting)).outcome, 'rejected', '過期畫面不能占用新增5件');
  const cast2 = await command({ ...startCasting, expected_allocated_quantity: 5 }); assert.ok(cast2.id, JSON.stringify(cast2)); checks++;
  for (const job of [cast, cast2]) {
    const c = await command({ action: 'complete', job_id: job.id, inspection: { inspector: 'mock QC', inspected_quantity: 5, pass_quantity: 5, item_results: [], attachments: [] } }); assert.ok(c.id, JSON.stringify(c)); checks++;
    const a = await command({ action: 'approve', job_id: job.id }); assert.ok(a.id, JSON.stringify(a)); checks++;
  }
  const direct = await command({ action: 'release', job_id: cast.id, destination: 'SHIPMENT', ship_date: '2026-12-03' }); assert.ok(direct.id, JSON.stringify(direct)); checks++;
  eq((await rows('SELECT quantity FROM shipment_orders WHERE id=$1', [direct.id]))[0].quantity, 5, '仍允許直接出貨');
  const machining = await command({ action: 'release', job_id: cast2.id, destination: 'OUTSOURCE', kind: 'MACHINING', supplier: 'mock' }); assert.ok(machining.id, JSON.stringify(machining)); checks++;
  eq((await rows('SELECT kind FROM outsource_orders WHERE id=$1', [machining.id]))[0].kind, 'MACHINING', '加工不重複占用製造安排');
  console.log(`PostgreSQL/PGlite實際交易 ${checks} 項通過；原SQL草案及既有品項觸發器共同執行。未連正式Supabase；尚非實際RLS角色或多連線並發驗證。`);
} finally { await db.close(); }
