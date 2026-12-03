import type { WarehouseEntry, MoldingBatch, WorkOrder } from './types';
import { batchItem, resolveOrderItem } from './workOrderItems';

export function warehouseProduct(entry: WarehouseEntry, batches: MoldingBatch[], orders: WorkOrder[]) {
  const batch = batches.find(row => row.id === entry.batch_id);
  const item = entry.work_order_id
    ? resolveOrderItem(orders.find(row => row.id === entry.work_order_id), entry.work_order_item_id)
    : batch ? batchItem(orders.find(row => row.id === batch.work_order_id), batch) : undefined;
  const weight = entry.estimated_weight ?? item?.estimated_weight;
  return {
    name: entry.product_name || item?.product_name || batch?.product_name || '未關聯品項',
    weight: weight !== undefined && Number.isFinite(weight) && weight >= 0 ? entry.quantity * weight : null,
  };
}

export function warehouseEdit(entry: WarehouseEntry, form: { batch_id: string; location: string; quantity: number }, batches: MoldingBatch[]): Partial<WarehouseEntry> {
  if (!form.location.trim() || !Number.isSafeInteger(form.quantity) || form.quantity <= 0) throw new Error('請填寫庫位與正整數數量');
  // 流程產生的入庫維持原來源；無批次委外不可被改綁成任意廠內批次。
  if (!entry.batch_id || entry.quality_job_id) return { location: form.location.trim(), quantity: form.quantity };
  const batch = batches.find(row => row.id === form.batch_id);
  if (!batch) throw new Error('請選擇有效批次');
  return { batch_id: batch.id, batch_no: batch.batch_no, location: form.location.trim(), quantity: form.quantity };
}
