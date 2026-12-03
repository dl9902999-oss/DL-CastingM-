import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const load = (file, deps = {}) => {
  const context = vm.createContext({ exports: {}, Error, require: name => { assert.ok(name in deps, name); return deps[name]; } });
  vm.runInContext(ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, context);
  return context.exports;
};
let checks = 0;
const check = (fn) => { fn(); checks++; };
const items = load('src/lib/workOrderItems.ts');
const allocation = load('src/lib/productionAllocation.ts', { './workOrderItems': items });
const warehouse = load('src/lib/warehouseEntry.ts', { './workOrderItems': items });
const order = { id: 'w', quantity: 10, product_name: '舊品名', estimated_weight: 3, items: [{ id: 'i', quantity: 10, product_name: '品項A', estimated_weight: 2 }] };
const batch = { id: 'b', work_order_id: 'w', work_order_item_id: 'i', quantity_planned: 4, batch_no: 'B1' };
const outsource = { work_order_id: 'w', work_order_item_id: 'i', quantity: 6 };
check(() => allocation.assertProductionAllocation(order, [batch], [outsource]));
check(() => assert.throws(() => allocation.assertProductionAllocation(order, [{ ...batch, quantity_planned: 10 }], [outsource]), /合計/));
check(() => assert.throws(() => allocation.assertProductionAllocation({ ...order, items: [{ ...order.items[0], quantity: 9 }] }, [batch], [outsource]), /合計/));
check(() => assert.throws(() => allocation.assertProductionAllocation({ ...order, items: [{ ...order.items[0], id: 'other' }] }, [], [outsource]), /不能刪除/));
check(() => allocation.assertProductionAllocation({ ...order, items: [] }, [{ ...batch, work_order_item_id: undefined }], [{ ...outsource, work_order_item_id: 'legacy' }]));
check(() => assert.throws(() => allocation.assertProductionAllocation(order, [batch], [{ ...outsource, quantity: NaN }]), /無效/));
check(() => allocation.assertProductionAllocation(order, [batch], [{ ...outsource, work_order_id: 'other', quantity: 99 }]));
const entry = { id: 'e', batch_id: '', batch_no: 'OS1', quantity: 6, work_order_id: 'w', work_order_item_id: 'i', quality_job_id: 'j', product_name: '品項快照', estimated_weight: 2 };
check(() => assert.equal(warehouse.warehouseProduct(entry, [], [order]).name, '品項快照'));
check(() => assert.equal(warehouse.warehouseProduct(entry, [], [order]).weight, 12));
check(() => assert.equal(warehouse.warehouseProduct({ ...entry, estimated_weight: 0 }, [], [order]).weight, 0));
check(() => assert.equal(warehouse.warehouseProduct({ id: 'old', batch_id: '', quantity: 2 }, [], []).weight, null));
const edit = warehouse.warehouseEdit(entry, { batch_id: 'unrelated', location: ' A1 ', quantity: 5 }, []);
check(() => assert.equal(edit.batch_id, undefined));
check(() => assert.equal(edit.location, 'A1'));
check(() => assert.equal(edit.quantity, 5));
check(() => assert.throws(() => warehouse.warehouseEdit(entry, { batch_id: '', location: 'A', quantity: 1.5 }, []), /正整數/));
check(() => assert.equal(warehouse.warehouseEdit({ id: 'legacy', batch_id: 'b', quantity: 1 }, { batch_id: 'b', location: 'A', quantity: 2 }, [batch]).batch_no, 'B1'));
let reply;
const service = load('src/lib/qualityWorkflow.ts', { './supabase': { supabase: { rpc: async () => reply } } });
reply = { data: { outcome: 'rejected', request_id: 'r', message: '超量' }, error: null };
await assert.rejects(service.runQualityCommand({ action: 'manufacture' }, 'r'), err => err.name === 'QualityCommandRejected'); checks++;
reply = { data: { outcome: 'rejected', request_id: 'wrong', message: '超量' }, error: null };
await assert.rejects(service.runQualityCommand({ action: 'manufacture' }, 'r'), err => err.name !== 'QualityCommandRejected'); checks++;
reply = { data: null, error: { code: 'P0001', message: '舊伺服器錯誤' } };
await assert.rejects(service.runQualityCommand({ action: 'manufacture' }, 'r'), err => err.name !== 'QualityCommandRejected'); checks++;
// 實際資料服務入口：超量/讀取失敗必須在雲端寫入或離線排隊前阻止。
function functionsFrom(file, names, globals) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const text = source.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text)).map(n => n.getText(source)).join('\n');
  const context = vm.createContext({ exports: {}, Error, ...globals });
  vm.runInContext(ts.transpileModule(`${text}\nObject.assign(exports,{${names.join(',')}});`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, context);
  return context.exports;
}
let allocationReply = { data: [outsource], error: null }, written = 0;
const query = { select: () => query, eq: () => query, then: (resolve) => Promise.resolve(allocationReply).then(resolve) };
const ds = functionsFrom('src/lib/dataService.ts', ['readManufactureAllocations', 'dsCreateMoldingBatch', 'dsUpdateMoldingBatch', 'dsUpdateWorkOrder'], {
  assertProductionAllocation: allocation.assertProductionAllocation,
  dsGetWorkOrders: async () => [order], dsGetMoldingBatches: async () => [batch],
  sbStore: { supabaseClient: () => ({ from: () => query }) }, localStore: {},
  withRLSFallback: async () => { written++; return {}; },
});
await assert.rejects(ds.dsCreateMoldingBatch({ ...batch, quantity_planned: 1 }), /合計/); checks++;
await assert.rejects(ds.dsUpdateMoldingBatch('b', { quantity_planned: 5 }), /合計/); checks++;
await assert.rejects(ds.dsUpdateWorkOrder('w', { items: [{ ...order.items[0], quantity: 9 }] }), /合計/); checks++;
check(() => assert.equal(written, 0));
await ds.dsUpdateMoldingBatch('b', { quantity_planned: 4 }); check(() => assert.equal(written, 1));
allocationReply = { data: null, error: { code: '42501' } };
await assert.rejects(ds.dsUpdateMoldingBatch('b', { quantity_planned: 4 }), /無法核對/); checks++;
check(() => assert.equal(written, 1));
allocationReply = { data: null, error: { code: 'PGRST205' } };
await ds.dsUpdateMoldingBatch('b', { quantity_planned: 5 }); check(() => assert.equal(written, 2));
const cloud = functionsFrom('src/lib/supabaseStore.ts', ['warehouseSourceFields', 'sbGetWarehouseEntries', 'sbUpdateWarehouseEntry'], {
  supabase: { from: () => ({ select: () => ({ order: async () => ({ data: [entry], error: null }) }), update: () => ({ eq: () => ({ select: () => ({ single: async () => ({ data: entry, error: null }) }) }) }) }) },
});
check(() => assert.equal((warehouse.warehouseProduct(entry, [], [order])).weight, 12));
const fetched = (await cloud.sbGetWarehouseEntries())[0];
check(() => assert.equal(fetched.quality_job_id, 'j'));
check(() => assert.equal(fetched.estimated_weight, 2));
const updated = await cloud.sbUpdateWarehouseEntry('e', { location: 'A1', quantity: 5 });
check(() => assert.equal(updated.work_order_item_id, 'i'));
console.log(`本機相容與業務回歸 ${checks} 項通過（隔離資料，無正式資料連線）。`);
