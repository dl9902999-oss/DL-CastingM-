import type { QualityInspection, WorkOrder, MoldingBatch, MeltRecord } from './types';
import type { MeltPouring } from './supabaseStore';
import {
  dsCreateShipmentOrder,
  dsCreateWarehouseEntry,
  dsGetMeltPourings,
  dsGetMeltRecords,
  dsGetMoldingBatches,
  dsGetQualityInspections,
  dsGetWorkOrders,
} from './dataService';

export type OutsourceKind = 'MACHINING' | 'HEAT_TREATMENT' | 'MANUFACTURING';
export const outsourceLabels: Record<OutsourceKind, string> = {
  MACHINING: '委外加工', HEAT_TREATMENT: '委外熱處理', MANUFACTURING: '委外製造',
};
export type QualityStage = 'IN_PROGRESS' | 'COMPLETED' | 'APPROVED' | 'RELEASED';
export type QualityJobList = 'progress' | 'completed' | 'approved';
export type QualityDraft = Partial<Pick<QualityInspection,
  'heat_no' | 'inspector' | 'pass_quantity' | 'sampling_method' | 'remarks' | 'item_results' | 'attachments'>>;
export interface QualitySource {
  source_kind: 'CASTING' | 'OUTSOURCE';
  source_id: string;
  source_no: string;
  batch_id: string | null;
  work_order_id: string;
  work_order_item_id: string;
  order_no: string;
  customer: string;
  product_name: string;
  material: string;
  quantity: number;
  pouring_heats: PouringHeatTrace[];
}
export interface PouringHeatTrace {
  melt_id: string;
  melt_no: string;
  furnace_no: string;
  heat_sequence: number | null;
  quantity: number;
}
export interface QualityJob extends QualitySource {
  id: string;
  stage: QualityStage;
  draft: QualityDraft;
  draft_updated_at: string | null;
  approved_at: string | null;
  inspection_id: string | null;
  inspection?: QualityInspection;
  pass_quantity: number;
  result: 'PASS' | 'FAIL' | 'CONDITIONAL' | null;
  destination: 'WAREHOUSE' | 'SHIPMENT' | 'OUTSOURCE' | null;
  destination_id: string | null;
  created_at: string;
}
export interface OutsourceOrder extends Omit<QualitySource, 'source_kind' | 'source_id' | 'source_no' | 'pouring_heats'> {
  id: string;
  outsource_no: string;
  kind: OutsourceKind;
  supplier: string;
  status: 'SENT' | 'RETURNED';
  returned_at: string | null;
  source_job_id: string | null;
  created_at: string;
}
export interface QualityPendingSource extends QualitySource {
  total_quantity: number;
  allocated_quantity: number | null;
  blocked_reason: string | null;
}
export interface WorkflowSnapshot {
  contract_version: 3;
  sources: QualityPendingSource[];
  jobs: QualityJob[];
  outsourcing: OutsourceOrder[];
  orders: WorkOrder[];
}
export type WorkflowCommand =
  | { action: 'start'; source_kind: QualitySource['source_kind']; source_id: string; expected_allocated_quantity: number; expected_quantity: number }
  | { action: 'save_draft'; job_id: string; draft: QualityDraft }
  | { action: 'approve'; job_id: string }
  | { action: 'complete'; job_id: string; inspection: Partial<QualityInspection> }
  | { action: 'release'; job_id: string; destination: 'WAREHOUSE' | 'SHIPMENT' | 'OUTSOURCE'; location?: string; ship_date?: string; kind?: OutsourceKind; supplier?: string }
  | { action: 'manufacture'; work_order_id: string; work_order_item_id: string; quantity: number; supplier: string }
  | { action: 'return'; outsource_id: string };

const STORAGE_KEY = 'foundry_quality_workflow_local_v1';
const STORAGE_EVENT = 'foundry-quality-workflow-changed';
interface LocalWorkflowState {
  version: 1;
  jobs: QualityJob[];
  outsourcing: OutsourceOrder[];
  requests: Record<string, string>;
}
const emptyState = (): LocalWorkflowState => ({ version: 1, jobs: [], outsourcing: [], requests: {} });
let localWriteQueue: Promise<unknown> = Promise.resolve();

async function withWorkflowLock<T>(operation: () => Promise<T>): Promise<T> {
  const lockName = `${scopedStorageKey()}:write`;
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return navigator.locks.request(lockName, { mode: 'exclusive' }, operation);
  }
  // Web Locks is available in current Chrome/Edge. This fallback serializes
  // writes within this tab on browsers without it; it never claims cross-tab locking.
  const current = localWriteQueue.then(operation, operation);
  localWriteQueue = current.then(() => undefined, () => undefined);
  return current as Promise<T>;
}

function scopedStorageKey(): string {
  try {
    const user = JSON.parse(localStorage.getItem('foundry_current_user') || 'null') as { id?: unknown; employee_id?: unknown } | null;
    const scope = typeof user?.employee_id === 'string' && user.employee_id.trim()
      ? user.employee_id.trim()
      : typeof user?.id === 'string' && user.id.trim() ? user.id.trim() : '';
    if (!scope) throw new Error('請先以員工帳號登入，再使用品質／委外流程。');
    return `${STORAGE_KEY}:${encodeURIComponent(scope)}`;
  } catch (error) {
    if (error instanceof Error && /請先以員工帳號/.test(error.message)) throw error;
    throw new Error('目前登入資料無法辨識，請重新登入後再使用品質／委外流程。');
  }
}

function readState(): LocalWorkflowState {
  const raw = localStorage.getItem(scopedStorageKey());
  if (!raw) return emptyState();
  try {
    const parsed = JSON.parse(raw) as LocalWorkflowState;
    if (parsed?.version !== 1 || !Array.isArray(parsed.jobs) || !Array.isArray(parsed.outsourcing)
      || !parsed.requests || typeof parsed.requests !== 'object' || Array.isArray(parsed.requests)) {
      throw new Error('本機品質／委外資料格式不符，已停止操作以免覆蓋資料。');
    }
    return parsed;
  } catch (error) {
    if (error instanceof Error && error.message.includes('格式不符')) throw error;
    throw new Error('本機品質／委外資料無法讀取，已停止操作；請保留瀏覽器資料並匯出備份。');
  }
}

function saveState(state: LocalWorkflowState): void {
  try {
    const serialized = JSON.stringify(state);
    const key = scopedStorageKey();
    localStorage.setItem(key, serialized);
    if (localStorage.getItem(key) !== serialized) throw new Error('寫入核對失敗');
    window.dispatchEvent(new Event(STORAGE_EVENT));
  } catch (error) {
    if (error instanceof Error && /本機品質/.test(error.message)) throw error;
    throw new Error('本機空間不足或無法儲存品質／委外資料；未確認儲存成功，請先匯出瀏覽器資料或移除照片後重試。');
  }
}

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function orderItem(order: WorkOrder | undefined, itemId?: string) {
  if (!order) return undefined;
  const items = Array.isArray(order.items) && order.items.length ? order.items : [{
    id: 'legacy', line_no: '1', product_name: order.product_name, material: order.material,
    quantity: order.quantity, estimated_weight: order.estimated_weight, mold_supply: order.mold_supply,
    mold_type: order.mold_type, pattern_id: order.pattern_id, heat_treatment: order.heat_treatment,
    group: '', remarks: '',
  }];
  return items.find(item => item.id === itemId) || (items.length === 1 ? items[0] : undefined);
}

function orderQuantities(order: WorkOrder, itemId: string): number {
  return Number(orderItem(order, itemId)?.quantity) || 0;
}

function castingSourceRows(
  pourings: MeltPouring[], melts: MeltRecord[], batches: MoldingBatch[], orders: WorkOrder[], inspections: QualityInspection[], state: LocalWorkflowState,
): QualityPendingSource[] {
  const meltsById = new Map(melts.map(melt => [melt.id, melt]));
  const poursByBatch = new Map<string, MeltPouring[]>();
  for (const pour of pourings) {
    if (!pour.batch_id || !validCount(pour.quantity) || pour.quantity <= 0) continue;
    poursByBatch.set(pour.batch_id, [...(poursByBatch.get(pour.batch_id) || []), pour]);
  }
  const jobs = state.jobs.filter(job => job.source_kind === 'CASTING');
  return [...poursByBatch.entries()].map(([batchId, pours]) => {
    const batch = batches.find(row => row.id === batchId);
    const workOrder = batch ? orders.find(row => row.id === batch.work_order_id) : undefined;
    const item = orderItem(workOrder, batch?.work_order_item_id);
    const relatedInspections = inspections.filter(row => row.batch_id === batchId && !row.inspection_no?.startsWith('QWF-'));
    const explicitAllocations = relatedInspections.map(row => (row as QualityInspection & { quality_source_allocated_quantity?: number | null }).quality_source_allocated_quantity);
    const hasUnknownLegacyAllocation = relatedInspections.some((_row, index) => !validCount(Number(explicitAllocations[index])));
    const legacyAllocated = explicitAllocations.reduce((sum, value) => sum + (validCount(Number(value)) ? Number(value) : 0), 0);
    const workflowAllocated = jobs.filter(job => job.source_id === batchId).reduce((sum, job) => sum + job.quantity, 0);
    const total = pours.reduce((sum, row) => sum + row.quantity, 0);
    const allocated = legacyAllocated + workflowAllocated;
    const remaining = Math.max(0, total - allocated);
    const blockedReason = hasUnknownLegacyAllocation
      ? '此批已有舊檢驗紀錄，但來源分配量不明；請先核對歷史，系統不會猜測或重複分配。'
      : '';
    const source = pours[0];
    const heatQuantities = new Map<string, number>();
    for (const pour of pours) {
      if (pour.melt_id) heatQuantities.set(pour.melt_id, (heatQuantities.get(pour.melt_id) || 0) + pour.quantity);
    }
    const pouringHeats: PouringHeatTrace[] = [...heatQuantities].map(([meltId, quantity]) => {
      const melt = meltsById.get(meltId);
      return {
        melt_id: meltId,
        melt_no: melt?.melt_no || '',
        furnace_no: melt?.furnace_no || '',
        heat_sequence: Number.isSafeInteger(melt?.heat_sequence) ? melt.heat_sequence! : null,
        quantity,
      };
    }).sort((a, b) => a.melt_no.localeCompare(b.melt_no, 'zh-Hant') || a.melt_id.localeCompare(b.melt_id));
    const resolvedOrder = workOrder || orders.find(row => row.order_no === batch?.order_no || row.order_no === source?.batch_no);
    return {
      source_kind: 'CASTING' as const,
      source_id: batchId,
      source_no: batch?.batch_no || source?.batch_no || batchId,
      batch_id: batchId,
      work_order_id: batch?.work_order_id || resolvedOrder?.id || '',
      work_order_item_id: batch?.work_order_item_id || 'legacy',
      order_no: resolvedOrder?.order_no || batch?.order_no || '',
      customer: batch?.customer || source?.customer || resolvedOrder?.customer || '',
      product_name: item?.product_name || batch?.product_name || source?.product_name || '',
      material: item?.material || batch?.material || source?.material || '',
      pouring_heats: pouringHeats,
      total_quantity: total,
      allocated_quantity: blockedReason ? null : allocated,
      quantity: blockedReason ? remaining : remaining,
      blocked_reason: blockedReason || null,
    };
  }).sort((a, b) => a.source_no.localeCompare(b.source_no, 'zh-Hant'));
}

function outsourceSourceRows(state: LocalWorkflowState): QualityPendingSource[] {
  const allocatedIds = new Set(state.jobs.filter(job => job.source_kind === 'OUTSOURCE').map(job => job.source_id));
  return state.outsourcing.filter(row => row.status === 'RETURNED' && !allocatedIds.has(row.id)).map(row => ({
    source_kind: 'OUTSOURCE', source_id: row.id, source_no: row.outsource_no,
    batch_id: row.batch_id, work_order_id: row.work_order_id, work_order_item_id: row.work_order_item_id,
    order_no: row.order_no, customer: row.customer, product_name: row.product_name,
    material: row.material, quantity: row.quantity, total_quantity: row.quantity,
    pouring_heats: [],
    allocated_quantity: 0, blocked_reason: null,
  }));
}

function makeOutsourceNo(): string {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `OS-${day}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

async function loadOperationalData() {
  const [pourings, melts, batches, orders, inspections] = await Promise.all([
    dsGetMeltPourings(), dsGetMeltRecords(), dsGetMoldingBatches(), dsGetWorkOrders(), dsGetQualityInspections(),
  ]);
  return { pourings, melts, batches, orders, inspections };
}

export function qualityJobsForList(jobs: QualityJob[], list: QualityJobList): QualityJob[] {
  return jobs.filter(job => list === 'approved'
    ? job.stage === 'APPROVED' || job.stage === 'RELEASED'
    : job.stage === (list === 'progress' ? 'IN_PROGRESS' : 'COMPLETED'));
}

export function pendingQualitySources(snapshot: WorkflowSnapshot): QualityPendingSource[] {
  return snapshot.sources.filter(source => source.source_kind === 'CASTING'
    ? !!source.blocked_reason || source.quantity > 0
    : source.quantity > 0);
}

export function qualityStartCommand(source: QualityPendingSource): WorkflowCommand {
  if (source.blocked_reason || source.allocated_quantity === null || !validCount(source.allocated_quantity)
    || !Number.isSafeInteger(source.quantity) || source.quantity <= 0) {
    throw new Error(source.blocked_reason || '來源分配量無效，請重新讀取核對。');
  }
  return { action: 'start', source_kind: source.source_kind, source_id: source.source_id,
    expected_allocated_quantity: source.allocated_quantity, expected_quantity: source.quantity };
}

export async function readQualityWorkflow(): Promise<WorkflowSnapshot> {
  const [data, state] = await Promise.all([loadOperationalData(), Promise.resolve(readState())]);
  const castingSources = castingSourceRows(data.pourings, data.melts, data.batches, data.orders, data.inspections, state);
  return {
    contract_version: 3,
    sources: [...castingSources, ...outsourceSourceRows(state)],
    jobs: state.jobs,
    outsourcing: state.outsourcing,
    orders: data.orders,
  };
}

export function requiresManualDispositionCheck(requestId: string): boolean {
  try {
    return readState().requests[requestId] === 'PENDING:DISPOSITION';
  } catch {
    // Corrupt/unreadable state must not expose a retry action that might duplicate a disposition.
    return true;
  }
}

function findJob(state: LocalWorkflowState, jobId: string): QualityJob {
  const job = state.jobs.find(row => row.id === jobId);
  if (!job) throw new Error('找不到檢驗工作，請重新讀取清單。');
  return job;
}

async function applyCommand(state: LocalWorkflowState, command: WorkflowCommand): Promise<string> {
  if (command.action === 'start') {
    const current = await readQualityWorkflow();
    const source = current.sources.find(row => row.source_kind === command.source_kind && row.source_id === command.source_id);
    if (!source || source.blocked_reason || source.allocated_quantity === null || source.quantity <= 0) throw new Error(source?.blocked_reason || '來源已變更或已完成分配，請重新讀取。');
    if (source.allocated_quantity !== command.expected_allocated_quantity || source.quantity !== command.expected_quantity) throw new Error('來源數量已更新，請重新讀取後再開始檢驗。');
    const job: QualityJob = { ...source, id: crypto.randomUUID(), stage: 'IN_PROGRESS', draft: {}, draft_updated_at: null,
      approved_at: null, inspection_id: null, pass_quantity: 0, result: null, destination: null, destination_id: null, created_at: new Date().toISOString() };
    state.jobs.push(job);
    return job.id;
  }

  if (command.action === 'manufacture') {
    const order = (await dsGetWorkOrders()).find(row => row.id === command.work_order_id);
    const batches = await dsGetMoldingBatches();
    const current = state.outsourcing.filter(row => row.kind === 'MANUFACTURING' && row.work_order_item_id === command.work_order_item_id)
      .reduce((sum, row) => sum + row.quantity, 0);
    const molded = batches.filter(row => row.work_order_id === command.work_order_id && row.work_order_item_id === command.work_order_item_id)
      .reduce((sum, row) => sum + Math.max(0, Number(row.quantity_planned) || 0), 0);
    const ordered = order ? orderQuantities(order, command.work_order_item_id) : 0;
    if (!order || order.status === 'Cancelled' || order.status === 'Completed' || !order.customer
      || !Number.isSafeInteger(command.quantity) || command.quantity <= 0 || !command.supplier.trim()) throw new Error('請確認未結案工單、有效品項、整數數量及委外廠商。');
    if (molded + current + command.quantity > ordered) throw new Error(`委外數量超出可安排數量；工單 ${ordered} 件，既有造模 ${molded} 件，委外 ${current} 件。`);
    const item = orderItem(order, command.work_order_item_id);
    if (!item) throw new Error('找不到工單品項，請重新選擇。');
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    state.outsourcing.push({ id, outsource_no: makeOutsourceNo(), kind: 'MANUFACTURING', supplier: command.supplier.trim(),
      status: 'SENT', returned_at: null, source_job_id: null, work_order_id: order.id, work_order_item_id: item.id,
      order_no: order.order_no, customer: order.customer, product_name: item.product_name, material: item.material,
      batch_id: '', quantity: command.quantity, created_at: now });
    return id;
  }

  if (command.action === 'return') {
    const row = state.outsourcing.find(item => item.id === command.outsource_id);
    if (!row || row.status !== 'SENT') throw new Error('此委外單已回廠或不存在，請重新讀取。');
    row.status = 'RETURNED'; row.returned_at = new Date().toISOString();
    return row.id;
  }

  const job = findJob(state, command.job_id);
  if (command.action === 'save_draft') {
    if (job.stage !== 'IN_PROGRESS') throw new Error('此檢驗已離開檢驗中，無法覆寫草稿。');
    job.draft = command.draft; job.draft_updated_at = new Date().toISOString();
    return job.id;
  }
  if (command.action === 'complete') {
    if (job.stage !== 'IN_PROGRESS') throw new Error('此檢驗已完成或核可，請重新讀取。');
    const inspection = command.inspection as QualityInspection;
    if (!Number.isSafeInteger(inspection.inspected_quantity) || inspection.inspected_quantity <= 0 || inspection.inspected_quantity > job.quantity
      || !Number.isSafeInteger(inspection.pass_quantity) || inspection.pass_quantity < 0 || inspection.pass_quantity > inspection.inspected_quantity) {
      throw new Error('檢驗數量或合格數量無效，請重新確認。');
    }
    const savedInspection: QualityInspection = { ...inspection, id: crypto.randomUUID(), inspection_no: makeOutsourceNo().replace('OS-', 'QI-'),
      type: job.source_kind === 'CASTING' ? 'CASTING' : 'OUTSOURCE', batch_id: job.batch_id || '', batch_no: job.source_no,
      work_order_id: job.work_order_id, order_no: job.order_no, customer: job.customer, product_name: job.product_name, material: job.material,
      inspection_date: new Date().toISOString(), created_at: new Date().toISOString() };
    job.inspection = savedInspection; job.inspection_id = savedInspection.id; job.stage = 'COMPLETED';
    job.pass_quantity = savedInspection.pass_quantity; job.result = savedInspection.result;
    job.draft = { heat_no: savedInspection.heat_no, inspector: savedInspection.inspector, pass_quantity: savedInspection.pass_quantity,
      sampling_method: savedInspection.sampling_method, remarks: savedInspection.remarks, item_results: savedInspection.item_results,
      attachments: savedInspection.attachments };
    job.draft_updated_at = savedInspection.inspection_date;
    return job.id;
  }
  if (command.action === 'approve') {
    if (job.stage !== 'COMPLETED' || !['PASS', 'CONDITIONAL'].includes(job.result || '') || job.pass_quantity <= 0) throw new Error('只有合格或條件放行且有合格數量的檢驗可以核可。');
    job.stage = 'APPROVED'; job.approved_at = new Date().toISOString();
    return job.id;
  }
  if (command.action === 'release') {
    if (job.stage !== 'APPROVED' || job.destination) throw new Error('此檢驗尚未核可或已建立去向，不可重複處置。');
    let destinationId = '';
    if (command.destination === 'WAREHOUSE') {
      if (!job.batch_id || !command.location?.trim()) throw new Error('入庫須有造模批次及庫位；缺少批次的委外製造成品請先走可追溯的其他流程。');
      const row = await dsCreateWarehouseEntry({ batch_id: job.batch_id, batch_no: job.source_no, location: command.location.trim(), quantity: job.pass_quantity });
      destinationId = row.id;
    } else if (command.destination === 'SHIPMENT') {
      if (!job.work_order_id || !command.ship_date) throw new Error('直接出貨須有工單與出貨日期。');
      const row = await dsCreateShipmentOrder({ work_order_item_id: job.work_order_item_id, work_order_id: job.work_order_id,
        order_no: job.order_no, customer: job.customer, quantity: job.pass_quantity, ship_date: command.ship_date });
      destinationId = row.id;
    } else {
      if (!command.supplier?.trim() || !command.kind || command.kind === 'MANUFACTURING') throw new Error('請選擇加工或熱處理並填寫委外廠商。');
      const id = crypto.randomUUID();
      state.outsourcing.push({ id, outsource_no: makeOutsourceNo(), kind: command.kind, supplier: command.supplier.trim(),
        status: 'SENT', returned_at: null, source_job_id: job.id, work_order_id: job.work_order_id,
        work_order_item_id: job.work_order_item_id, order_no: job.order_no, customer: job.customer,
        product_name: job.product_name, material: job.material, batch_id: job.batch_id || '', quantity: job.pass_quantity, created_at: new Date().toISOString() });
      destinationId = id;
    }
    job.stage = 'RELEASED'; job.destination = command.destination; job.destination_id = destinationId;
    return job.id;
  }
  throw new Error('不支援的品質／委外操作。');
}

async function runQualityCommandLocked(command: WorkflowCommand, requestId: string): Promise<{ id: string }> {
  if (!requestId) throw new Error('缺少本機操作識別碼。');
  const state = readState();
  const previousResult = state.requests[requestId];
  if (previousResult?.startsWith('PENDING:')) throw new Error('上一筆去向單的結果尚未核對；為避免重複入庫或出貨，系統已停止自動重送。請先核對既有入庫／出貨清單，再由管理員處理本機待確認紀錄。');
  if (previousResult) return { id: previousResult };
  const hasExternalDisposition = command.action === 'release' && command.destination !== 'OUTSOURCE';
  if (hasExternalDisposition) {
    const job = findJob(state, command.job_id);
    if (job.stage !== 'APPROVED' || job.destination) throw new Error('此檢驗尚未核可或已建立去向，不可重複處置。');
    if (command.destination === 'WAREHOUSE' && (!job.batch_id || !command.location?.trim())) throw new Error('入庫須有造模批次及庫位；缺少批次的委外製造成品請先走可追溯的其他流程。');
    if (command.destination === 'SHIPMENT' && (!job.work_order_id || !command.ship_date)) throw new Error('直接出貨須有工單與出貨日期。');
    state.requests[requestId] = 'PENDING:DISPOSITION';
    saveState(state);
  }
  const resultId = await applyCommand(state, command);
  state.requests[requestId] = resultId;
  saveState(state);
  return { id: resultId };
}

export function runQualityCommand(command: WorkflowCommand, requestId: string): Promise<{ id: string }> {
  return withWorkflowLock(() => runQualityCommandLocked(command, requestId));
}
