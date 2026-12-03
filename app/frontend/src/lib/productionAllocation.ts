import type { WorkOrder, MoldingBatch } from './types';
import { orderItems, resolveOrderItem } from './workOrderItems';

export interface ManufactureAllocation {
  work_order_id: string;
  work_order_item_id: string;
  quantity: number;
}

/** 以品項識別碼累計；退回委外仍占用原製造安排量，不把加工／熱處理重複扣量。 */
export function assertProductionAllocation(order: WorkOrder, batches: MoldingBatch[], outsourced: ManufactureAllocation[]) {
  const totals = new Map<string, number>();
  for (const row of [...batches.filter(b => b.work_order_id === order.id).map(b => ({
    work_order_item_id: b.work_order_item_id, quantity: b.quantity_planned,
  })), ...outsourced.filter(o => o.work_order_id === order.id)]) {
    const item = resolveOrderItem(order, row.work_order_item_id);
    if (!item) throw new Error('已有製造安排的品項不能刪除或更換識別碼，請先核對造模與委外單。');
    if (!Number.isSafeInteger(row.quantity) || row.quantity < 0) throw new Error('製造安排數量無效，請先核對。');
    totals.set(item.id, (totals.get(item.id) || 0) + row.quantity);
  }
  for (const item of orderItems(order)) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0 || (totals.get(item.id) || 0) > item.quantity) {
      throw new Error(`${item.product_name}：造模與委外製造合計不可超過工單品項數量。`);
    }
  }
}
