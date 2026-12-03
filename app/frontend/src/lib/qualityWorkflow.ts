import { supabase } from './supabase';
import type { QualityInspection, WorkOrder } from './types';

export type OutsourceKind = 'MACHINING' | 'HEAT_TREATMENT' | 'MANUFACTURING';
export const outsourceLabels: Record<OutsourceKind, string> = {
  MACHINING: '委外加工', HEAT_TREATMENT: '委外熱處理', MANUFACTURING: '委外製造',
};
export type QualityStage = 'IN_PROGRESS' | 'COMPLETED' | 'APPROVED' | 'RELEASED';
export type QualityDraft = Partial<Pick<QualityInspection,
  'heat_no' | 'inspector' | 'pass_quantity' | 'sampling_method' | 'remarks' | 'item_results' | 'attachments'>>;
export type QualityJobList = 'progress' | 'completed' | 'approved';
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
}
export interface QualityJob extends QualitySource {
  id: string;
  stage: QualityStage;
  draft: QualityDraft;
  draft_updated_at: string | null;
  approved_at: string | null;
  inspection_id: string | null;
  pass_quantity: number;
  result: 'PASS' | 'FAIL' | 'CONDITIONAL' | null;
  destination: 'WAREHOUSE' | 'SHIPMENT' | 'OUTSOURCE' | null;
  destination_id: string | null;
  created_at: string;
}
export interface OutsourceOrder extends Omit<QualitySource, 'source_kind' | 'source_id' | 'source_no'> {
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

export function qualityJobsForList(jobs: QualityJob[], list: QualityJobList): QualityJob[] {
  return jobs.filter(job => list === 'approved'
    ? job.stage === 'APPROVED' || job.stage === 'RELEASED'
    : job.stage === (list === 'progress' ? 'IN_PROGRESS' : 'COMPLETED'));
}

export function pendingQualitySources(snapshot: WorkflowSnapshot): QualityPendingSource[] {
  const usedOutsources = new Set(snapshot.jobs.filter(job => job.source_kind === 'OUTSOURCE').map(job => job.source_id));
  // CASTING的quantity已由伺服器扣除所有歷次分配；不能再按來源ID去重或再次扣量。
  return snapshot.sources.filter(source => source.source_kind === 'CASTING'
    ? !!source.blocked_reason || source.quantity > 0
    : source.quantity > 0 && !usedOutsources.has(source.source_id));
}

export function qualityStartCommand(source: QualityPendingSource): WorkflowCommand {
  if (source.blocked_reason || source.allocated_quantity === null || !Number.isSafeInteger(source.allocated_quantity)
    || source.allocated_quantity < 0 || !Number.isSafeInteger(source.quantity) || source.quantity <= 0) {
    throw new Error(source.blocked_reason || '來源分配量無效，請重新讀取核對。');
  }
  return { action: 'start', source_kind: source.source_kind, source_id: source.source_id,
    expected_allocated_quantity: source.allocated_quantity, expected_quantity: source.quantity };
}

function workflowError(message: string): Error {
  if (/PGRST202|does not exist|schema cache|permission denied|row-level security|未啟用/.test(message)) {
    return new Error('品質／委外流程尚未啟用或尚未授權。請由管理員審核並套用資料庫支援；目前不會暫存或送入背景同步。');
  }
  return new Error(message);
}
export async function readQualityWorkflow(): Promise<WorkflowSnapshot> {
  const { data, error } = await supabase.rpc('read_quality_workflow');
  if (error) throw workflowError(`${error.code || ''} ${error.message}`);
  if (!data || !['sources', 'jobs', 'outsourcing', 'orders'].every(key => Array.isArray(data[key]))) {
    throw new Error('品質／委外清單回應不完整，請重新讀取。');
  }
  if (data.contract_version !== 3) {
    throw new Error('品質流程版本尚未更新，分次澆注剩餘量分配尚未啟用；請由管理員審核新版資料庫支援。');
  }
  return data as WorkflowSnapshot;
}
export async function runQualityCommand(command: WorkflowCommand, requestId: string): Promise<{ id: string }> {
  const { data, error } = await supabase.rpc('quality_workflow_command', { p_request_id: requestId, p_command: command });
  if (error) throw workflowError(`${error.code || ''} ${error.message}`);
  // 只有伺服器保存的拒絕收據可以解除重試保護；HTTP/網路錯誤仍屬未知結果。
  if (data?.outcome === 'rejected' && data.request_id === requestId && typeof data.message === 'string') {
    const rejection = new Error(data.message);
    rejection.name = 'QualityCommandRejected';
    throw rejection;
  }
  if (!data?.id) throw new Error('操作未確認成功，請保留內容並重新讀取核對；重試將沿用同一請求識別碼。');
  return data;
}
