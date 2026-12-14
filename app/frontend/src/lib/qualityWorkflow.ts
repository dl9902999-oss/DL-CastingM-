import type { QualityInspection, WorkOrder } from './types';
import { supabase } from './supabase';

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
  submitted_by?: string | null;
  submitted_at?: string | null;
  approved_by?: string | null;
}
export interface OutsourceOrder extends Omit<QualitySource, 'source_kind' | 'source_id' | 'source_no' | 'pouring_heats'> {
  id: string;
  outsource_no: string;
  kind: OutsourceKind;
  supplier: string;
  status: 'SENT' | 'RETURNED';
  returned_quantity: number;
  receipts: { id: string; receipt_no: string; quantity: number }[];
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
  contract_version: 4;
  can_approve: boolean;
  actor_id: string;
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
  | { action: 'return'; outsource_id: string; quantity: number };


export function qualityJobsForList(jobs: QualityJob[], list: QualityJobList): QualityJob[] {
  return jobs.filter(job => list === 'approved' ? ['APPROVED','RELEASED'].includes(job.stage)
    : job.stage === (list === 'completed' ? 'COMPLETED' : 'IN_PROGRESS'));
}
export function pendingQualitySources(snapshot: WorkflowSnapshot): QualityPendingSource[] {
  return snapshot.sources.filter(row => !!row.blocked_reason || row.quantity > 0);
}
export function qualityStartCommand(source: QualityPendingSource): WorkflowCommand {
  return {action:'start',source_kind:source.source_kind,source_id:source.source_id,
    expected_allocated_quantity:source.allocated_quantity ?? -1,expected_quantity:source.quantity};
}
export class QualityCommandRejected extends Error {}
export async function readQualityWorkflow(): Promise<WorkflowSnapshot> {
  const {data,error}=await supabase.rpc('read_quality_workflow_v4');
  if (error) throw new Error(error.code === '42501' ? '請以具品質或委外權限的雲端員工帳號重新登入。' : `無法讀取共享流程：${error.message}`);
  const snapshot = data as WorkflowSnapshot;
  if (snapshot?.contract_version !== 4 || !Array.isArray(snapshot.sources) || !Array.isArray(snapshot.jobs)
    || !Array.isArray(snapshot.outsourcing) || !Array.isArray(snapshot.orders)) throw new Error('共享流程版本不符，請聯絡管理員。');
  return snapshot;
}
export async function runQualityCommand(command: WorkflowCommand, requestId: string): Promise<{ id: string }> {
  const {data,error}=await supabase.rpc('quality_workflow_command_v4',{p_request_id:requestId,p_command:command});
  if (error) {
    // Only explicit database rejections prove that the transaction did not commit.
    if (['P0001','23503','23514','22P02','22003','22007'].includes(error.code)) throw new QualityCommandRejected(error.message);
    throw new Error('雲端結果尚未確認，請使用原請求核對，不要重複建單。');
  }
  if (typeof data?.id !== 'string') throw new Error('雲端回應不完整，請以原請求核對。');
  return data;
}
export async function readOutsourceAllocations(): Promise<{work_order_id:string;work_order_item_id:string;quantity:number}[]> {
  const {data,error}=await supabase.rpc('mes_outsource_allocations_v4');
  if(error || !Array.isArray(data)) throw new Error('無法確認委外占用量，請檢查連線及員工權限。');
  return data;
}
export async function confirmCloudShipment(id:string) {
  const {data,error}=await supabase.rpc('mes_confirm_shipment_v4',{p_id:id});
  if(error) throw new Error(error.message);
  if(data!==id) throw new Error('出貨確認結果不明，請重新載入後核對。');
}

export type StockRow = {
  id:string; batch_no:string; order_no:string|null; product_name:string|null; location:string;
  quantity:number; remaining:number|null; quality_job_id:string|null; created_at:string;
};
export type VerifiedShipment = {
  id:string; shipment_no:string; batch_no:string|null; order_no:string; customer:string; quantity:number;
  ship_date:string; status:'Pending'|'Shipped'; quality_job_id:string|null; warehouse_entry_id:string|null;
};
export async function readVerifiedStock(): Promise<StockRow[]> {
  const {data,error}=await supabase.rpc('mes_stock_v4');
  if(error || !Array.isArray(data)) throw new Error(error?.message || '無法讀取正式庫存');
  return data;
}
export async function readVerifiedShipments(): Promise<VerifiedShipment[]> {
  const {data,error}=await supabase.rpc('mes_shipments_v4');
  if(error || !Array.isArray(data)) throw new Error(error?.message || '無法讀取正式出貨單');
  return data;
}
export type StockShipmentInput = {entryId:string;quantity:number;date:string};
export async function createStockShipment({entryId,quantity,date}:StockShipmentInput,requestId:string) {
  const {data,error}=await supabase.rpc('mes_ship_stock_v4',{p_request_id:requestId,p_entry_id:entryId,p_quantity:quantity,p_ship_date:date});
  if(error) {
    if(['P0001','23503','23514','22P02','22003','22007'].includes(error.code)) throw new QualityCommandRejected(error.message);
    throw new Error('出貨單尚未確認，請使用原請求核對。');
  }
  if(typeof data!=='string') throw new Error('出貨單回應不完整，請使用原請求核對。');
  return data;
}
export async function readOrderWorkflowProgress(): Promise<{work_order_id:string;outsourced:number;released:number;shipped:number}[]> {
  const {data,error}=await supabase.rpc('mes_order_progress_v4');
  if(error || !Array.isArray(data)) throw new Error(error?.message || '無法確認工單跨站進度');
  return data;
}
