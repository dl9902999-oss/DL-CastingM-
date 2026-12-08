import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync('src/lib/qualityWorkflow.ts', 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const storage = new Map([['foundry_current_user', JSON.stringify({ id: 'local-1', employee_id: 'A001' })]]);
const records = { shipments: [], warehouse: [] };
let failNextShipment = false;
const order = { id: 'wo-1', order_no: 'WO-1', customer: '客戶', quantity: 10, product_name: '舊品項', material: '鐵',
  estimated_weight: 1, mold_supply: '', mold_type: '', pattern_id: '', heat_treatment: '', due_date: '', remarks: '', mold_photos: [], drawing_photos: [],
  status: 'Open', created_at: '', updated_at: '', items: [{ id: 'item-1', line_no: '1', product_name: '鑄件', material: 'FC250', quantity: 10,
    estimated_weight: 2, mold_supply: '', mold_type: '', pattern_id: '', heat_treatment: '', group: '', remarks: '' }] };
const batch = { id: 'batch-1', batch_no: 'MB-1', work_order_id: 'wo-1', work_order_item_id: 'item-1', order_no: 'WO-1', customer: '客戶',
  product_name: '鑄件', material: 'FC250', quantity_planned: 6, quantity_completed: 6, estimated_pouring_weight: 0, remarks: '', molding_photos: [],
  closing_photos: [], status: 'Completed', created_at: '', updated_at: '' };
const pourings = [
  { id: 'p-1', melt_id: 'm-1', batch_id: 'batch-1', batch_no: 'MB-1', customer: '客戶', product_name: '鑄件', material: 'FC250', quantity: 4 },
  { id: 'p-2', melt_id: 'm-2', batch_id: 'batch-1', batch_no: 'MB-1', customer: '客戶', product_name: '鑄件', material: 'FC250', quantity: 3 },
  { id: 'p-3', melt_id: 'm-1', batch_id: 'batch-1', batch_no: 'MB-1', customer: '客戶', product_name: '鑄件', material: 'FC250', quantity: 2 },
];
const melts = [
  { id: 'm-1', melt_no: 'ML-1', furnace_no: '1-1', heat_sequence: 12 },
  { id: 'm-2', melt_no: 'ML-2', furnace_no: '2-1', heat_sequence: 8 },
];
let inspections = [];
let uuid = 0;
const windowEvents = [];
const deps = {
  './dataService': {
    dsGetMeltPourings: async () => pourings,
    dsGetMeltRecords: async () => melts,
    dsGetMoldingBatches: async () => [batch],
    dsGetQualityInspections: async () => inspections,
    dsGetWorkOrders: async () => [order],
    dsCreateShipmentOrder: async row => {
      records.shipments.push(row);
      const result = { ...row, id: `shipment-${records.shipments.length}` };
      if (failNextShipment) { failNextShipment = false; throw new Error('模擬出貨建立後連線中斷'); }
      return result;
    },
    dsCreateWarehouseEntry: async row => { records.warehouse.push(row); return { ...row, id: `warehouse-${records.warehouse.length}` }; },
  },
};
const context = vm.createContext({
  exports: {}, Error, Date, JSON, Map, Set, Promise,
  console,
  crypto: { randomUUID: () => `id-${++uuid}` },
  localStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  },
  window: { dispatchEvent: event => { windowEvents.push(event.type); } },
  Event: class { constructor(type) { this.type = type; } },
  require: name => { assert.ok(Object.hasOwn(deps, name), `禁止使用未測試依賴 ${name}`); return deps[name]; },
});
vm.runInContext(compiled, context);
const service = context.exports;

let snapshot = await service.readQualityWorkflow();
assert.equal(snapshot.sources.length, 1);
assert.equal(snapshot.sources[0].source_no, 'MB-1');
assert.equal(snapshot.sources[0].total_quantity, 9, '同批多次澆注需加總');
assert.equal(snapshot.sources[0].quantity, 9);
assert.equal(JSON.stringify(snapshot.sources[0].pouring_heats.map(row => [row.melt_no, row.furnace_no, row.heat_sequence, row.quantity])), JSON.stringify([
  ['ML-1', '1-1', 12, 6], ['ML-2', '2-1', 8, 3],
]), '待檢來源要依實際熔解爐次彙整，保留各爐澆注數量');
assert.equal(service.pendingQualitySources(snapshot).length, 1);

await assert.rejects(service.runQualityCommand({ action: 'start', source_kind: 'CASTING', source_id: 'batch-1', expected_allocated_quantity: 0, expected_quantity: 8 }, 'stale'), /來源數量已更新/);
const started = await service.runQualityCommand({ action: 'start', source_kind: 'CASTING', source_id: 'batch-1', expected_allocated_quantity: 0, expected_quantity: 9 }, 'start-1');
assert.ok(started.id);
assert.deepEqual(await service.runQualityCommand({ action: 'start', source_kind: 'CASTING', source_id: 'batch-1', expected_allocated_quantity: 0, expected_quantity: 9 }, 'start-1'), started,
  '重送同一識別碼不得重複建立工作');
snapshot = await service.readQualityWorkflow();
assert.equal(snapshot.jobs.length, 1);
assert.equal(JSON.stringify(snapshot.jobs[0].pouring_heats), JSON.stringify(snapshot.sources[0]?.pouring_heats || [
  { melt_id: 'm-1', melt_no: 'ML-1', furnace_no: '1-1', heat_sequence: 12, quantity: 6 },
  { melt_id: 'm-2', melt_no: 'ML-2', furnace_no: '2-1', heat_sequence: 8, quantity: 3 },
]), '開始檢驗後仍須保存澆注爐次');
assert.equal(service.pendingQualitySources(snapshot).length, 0, '已分配來源不可再次待檢');

await service.runQualityCommand({ action: 'save_draft', job_id: started.id, draft: { inspector: '', pass_quantity: 0,
  item_results: [{ item: '尺寸', result: 'X', measured_value: '12.3' }], attachments: ['data:image/jpeg;base64,test'] } }, 'draft-1');
snapshot = await service.readQualityWorkflow();
assert.equal(snapshot.jobs[0].draft.attachments.length, 1, '草稿須保留照片');
assert.equal(snapshot.jobs[0].stage, 'IN_PROGRESS', '草稿不得完成檢驗');
const inspection = { type: 'CASTING', batch_id: 'batch-1', batch_no: 'MB-1', inspector: '檢驗員', heat_no: 'H1', result: 'PASS',
  inspected_quantity: 9, pass_quantity: 9, defect_count: 0, yield_rate: 100, item_results: [{ item: '尺寸', result: 'OK' }], attachments: [], remarks: '' };
await assert.rejects(service.runQualityCommand({ action: 'complete', job_id: started.id, inspection: { ...inspection, inspected_quantity: 10 } }, 'invalid-complete'), /檢驗數量或合格數量無效/);
await service.runQualityCommand({ action: 'complete', job_id: started.id, inspection }, 'complete-1');
snapshot = await service.readQualityWorkflow();
assert.equal(snapshot.jobs[0].stage, 'COMPLETED');
assert.equal(snapshot.jobs[0].inspection.inspected_quantity, 9);
await service.runQualityCommand({ action: 'approve', job_id: started.id }, 'approve-1');
snapshot = await service.readQualityWorkflow();
assert.equal(snapshot.jobs[0].stage, 'APPROVED');
await service.runQualityCommand({ action: 'release', job_id: started.id, destination: 'SHIPMENT', ship_date: '2026-12-08' }, 'ship-1');
assert.equal(records.shipments.length, 1, '核可後直接出貨需建立既有出貨單');
snapshot = await service.readQualityWorkflow();
assert.equal(snapshot.jobs[0].stage, 'RELEASED');
await assert.rejects(service.runQualityCommand({ action: 'release', job_id: started.id, destination: 'SHIPMENT', ship_date: '2026-12-08' }, 'ship-again'), /不可重複處置/);

await assert.rejects(service.runQualityCommand({ action: 'manufacture', work_order_id: 'wo-1', work_order_item_id: 'item-1', quantity: 5, supplier: '廠商' }, 'overbook'), /超出可安排數量/);
const manufactured = await service.runQualityCommand({ action: 'manufacture', work_order_id: 'wo-1', work_order_item_id: 'item-1', quantity: 4, supplier: '廠商' }, 'manufacture-1');
await service.runQualityCommand({ action: 'return', outsource_id: manufactured.id }, 'return-1');
snapshot = await service.readQualityWorkflow();
const returned = snapshot.sources.find(row => row.source_kind === 'OUTSOURCE');
assert.equal(returned.quantity, 4, '委外回廠須重新進入待檢');
await service.runQualityCommand({ action: 'start', source_kind: 'OUTSOURCE', source_id: returned.source_id, expected_allocated_quantity: 0, expected_quantity: 4 }, 'outsource-start');
snapshot = await service.readQualityWorkflow();
assert.equal(snapshot.jobs.filter(row => row.source_kind === 'OUTSOURCE').length, 1);

inspections = [{ id: 'legacy-inspection', inspection_no: 'QI-OLD', batch_id: 'batch-1' }];
snapshot = await service.readQualityWorkflow();
assert.equal(snapshot.sources.find(row => row.source_kind === 'CASTING').allocated_quantity, null,
  '舊檢驗來源分配量未知時必須阻擋，不可猜測');
assert.match(snapshot.sources.find(row => row.source_kind === 'CASTING').blocked_reason, /分配量不明/);

storage.set('foundry_current_user', JSON.stringify({ id: 'local-2', employee_id: 'Q001' }));
snapshot = await service.readQualityWorkflow();
assert.equal(snapshot.jobs.length, 0, '流程資料應依登入員工隔離於本機儲存');
storage.set('foundry_current_user', JSON.stringify({ id: 'local-1', employee_id: 'A001' }));
snapshot = await service.readQualityWorkflow();
assert.equal(snapshot.jobs.length, 2, '切回原員工後原本機流程仍在');
assert.ok(windowEvents.length > 0, '本機變更須通知同頁其他清單更新');

const pendingDispositionJob = { id: 'manual-check-job', source_kind: 'CASTING', source_id: 'batch-1', source_no: 'MB-1', batch_id: 'batch-1',
  work_order_id: 'wo-1', work_order_item_id: 'item-1', order_no: 'WO-1', customer: '客戶', product_name: '鑄件', material: 'FC250',
  total_quantity: 1, allocated_quantity: 1, quantity: 1, blocked_reason: null, stage: 'APPROVED', draft: {}, draft_updated_at: null,
  approved_at: new Date().toISOString(), inspection_id: 'inspection-1', pass_quantity: 1, result: 'PASS', destination: null, destination_id: null, created_at: new Date().toISOString() };
storage.set('foundry_quality_workflow_local_v1:A001', JSON.stringify({ version: 1, jobs: [pendingDispositionJob], outsourcing: [], requests: {} }));
failNextShipment = true;
await assert.rejects(service.runQualityCommand({ action: 'release', job_id: pendingDispositionJob.id, destination: 'SHIPMENT', ship_date: '2026-12-08' }, 'uncertain-shipment'), /模擬出貨建立後連線中斷/);
assert.equal(service.requiresManualDispositionCheck('uncertain-shipment'), true, '去向單結果不明時須要求人工核對');
await assert.rejects(service.runQualityCommand({ action: 'release', job_id: pendingDispositionJob.id, destination: 'SHIPMENT', ship_date: '2026-12-08' }, 'uncertain-shipment'), /已停止自動重送/);
assert.equal(records.shipments.length, 2, '不明去向結果不得再次建立出貨單');
assert.match(readFileSync('src/components/QualityWorkflowBoard.tsx', 'utf8'), /不會同步到雲端或其他裝置/);
assert.match(readFileSync('src/components/QualityWorkflowBoard.tsx', 'utf8'), /澆注爐次追蹤/);
assert.doesNotMatch(source, /supabase\.rpc|read_quality_workflow|quality_workflow_command/);
console.log('通過：澆注數量彙總、過期畫面防重分配、草稿及照片保留、檢驗完成與獨立核可、單次去向、既有出貨單整合、委外數量上限、回廠待檢、本機員工隔離、舊檢驗不明來源阻擋及同識別碼重試。');
