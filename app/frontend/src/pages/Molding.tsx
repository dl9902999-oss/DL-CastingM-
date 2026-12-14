import { readOutsourceAllocations } from '@/lib/qualityWorkflow';
import { batchPouringStatus } from '@/lib/pouringData';
import { readCloudPourings } from '@/lib/pouringService';
import type { MeltPouring } from '@/lib/supabaseStore';
import { useState, useEffect, useRef } from 'react';
import { useSyncTrigger } from '@/hooks/useSyncedData';
import AppLayout from '@/components/layout/AppLayout';
import { orderItems, resolveOrderItem, batchItem, itemMatches } from '@/lib/workOrderItems';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

import { MoldingBatch, WorkOrder } from '@/lib/types';
import { dsGetMoldingBatches, dsCreateMoldingBatch, dsUpdateMoldingBatch, dsDeleteMoldingBatch, dsGetWorkOrders } from '@/lib/dataService';
import { Plus, QrCode, Search, Image, X, Edit, Trash2 } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { useToast } from '@/hooks/use-toast';

function PhotoUploadSection({ label, icon, images, onChange }: { label: string; icon: React.ReactNode; images: string[]; onChange: (imgs: string[]) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;
    Array.from(files).forEach(file => {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const result = ev.target?.result as string;
        if (result) {
          onChange([...images, result]);
        }
      };
      reader.readAsDataURL(file);
    });
    e.target.value = '';
  };

  const removeImage = (index: number) => {
    onChange(images.filter((_, i) => i !== index));
  };

  return (
    <div className="p-3 bg-zinc-700/30 rounded-md border border-zinc-600">
      <Label className="text-zinc-300 flex items-center gap-1.5 mb-1.5">
        {icon}{label}
      </Label>
      <div className="flex flex-wrap gap-2 mb-2">
        {images.map((img, idx) => (
          <div key={idx} className="relative w-16 h-16 rounded-md overflow-hidden border border-zinc-600 group">
            <img src={img} alt="" className="w-full h-full object-cover" />
            <button
              onClick={() => removeImage(idx)}
              className="absolute top-0 right-0 bg-red-500 rounded-bl-md p-0.5 opacity-0 group-hover:opacity-100 transition-opacity"
            >
              <X className="w-3 h-3 text-white" />
            </button>
          </div>
        ))}
      </div>
      <input ref={inputRef} type="file" accept="image/*" multiple onChange={handleFileChange} className="hidden" />
      <Button type="button" variant="outline" size="sm" onClick={() => inputRef.current?.click()} className="border-zinc-600 text-zinc-300 hover:bg-zinc-700">
        <Plus className="w-3 h-3 mr-1" />上傳照片
      </Button>
    </div>
  );
}

function getMoldingCompletion(order: WorkOrder, batches: MoldingBatch[]) {
  const completed = batches
    .filter(batch => batch.work_order_id === order.id)
    .reduce((total, batch) => total + Math.max(0, Number(batch.quantity_completed) || 0), 0);
  return { completed, remaining: Math.max(0, (Number(order.quantity) || 0) - completed) };
}

export default function Molding() {
  const [outsource,setOutsource]=useState<Awaited<ReturnType<typeof readOutsourceAllocations>>|null>(null);
  const allocationSync=useSyncTrigger();
  useEffect(()=>{
    let active=true;
    setOutsource(null);
    void readOutsourceAllocations().then(rows=>{if(active)setOutsource(rows);}).catch(()=>{if(active)setOutsource(null);});
    return ()=>{active=false;};
  },[allocationSync]);
  const outsourced=(orderId:string,itemId:string)=>outsource?.find(r=>r.work_order_id===orderId&&r.work_order_item_id===itemId)?.quantity??0;
  const [batches, setBatches] = useState<MoldingBatch[]>([]);
  const [workOrders, setWorkOrders] = useState<WorkOrder[]>([]);
  const [allWorkOrders, setAllWorkOrders] = useState<WorkOrder[]>([]);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [qrBatch, setQrBatch] = useState<MoldingBatch | null>(null);
  const [viewPhotos, setViewPhotos] = useState<string[] | null>(null);
  const [editBatch, setEditBatch] = useState<MoldingBatch | null>(null);
  const { toast } = useToast();

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [pouringFilter, setPouringFilter] = useState('all');
  const [pourings, setPourings] = useState<MeltPouring[] | null>(null);
  const [pouringError, setPouringError] = useState(false);
  const [woSearch, setWoSearch] = useState('');
  const [selectedWo, setSelectedWo] = useState<WorkOrder | null>(null);
  const [selectedItemId, setSelectedItemId] = useState('');
  const [form, setForm] = useState({
    quantity_planned: 0,
    estimated_pouring_weight: 0,
    remarks: '',
    molding_photos: [] as string[],
    closing_photos: [] as string[],
  });

  const syncTrigger = useSyncTrigger();
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const loadData = async () => {
      setLoading(true);
      try {
        const [allWo, mb] = await Promise.all([dsGetWorkOrders(), dsGetMoldingBatches()]);
        if (!cancelled) {
          setAllWorkOrders(allWo);
          setWorkOrders(allWo.filter(o => o.status !== 'Cancelled'));
          setBatches(mb);
        }
      } catch { /* handled */ }
      finally { if (!cancelled) setLoading(false); }
    };
    loadData();
    return () => { cancelled = true; };
  }, [syncTrigger]);

  useEffect(() => {
    let cancelled = false;
    setPourings(null);
    setPouringError(false);
    readCloudPourings().then(rows => {
      if (!cancelled) setPourings(rows);
    }).catch(() => {
      if (!cancelled) setPouringError(true);
    });
    return () => { cancelled = true; };
  }, [syncTrigger]);

  const pouringStatus = (batch: MoldingBatch) => pourings === null
    ? 'unknown' : batchPouringStatus(pourings, batch.id, batch.quantity_planned);

  // Helper: get work order info for a batch (fallback when batch fields are empty)
  const getWoInfo = (batch: MoldingBatch) => {
    const wo = allWorkOrders.find(w => w.id === batch.work_order_id);
    return {
      customer: batch.customer || wo?.customer || '-',
      product_name: batch.product_name || wo?.product_name || '-',
      material: batch.material || wo?.material || '-',
      estimated_weight: batchItem(wo, batch)?.estimated_weight || 0,
    };
  };

  const filteredBatches = batches.filter(batch => {
    if (statusFilter !== 'all' && batch.status !== statusFilter) return false;
    const pouring = pouringStatus(batch);
    if (pouringFilter === 'poured' && pouring !== 'full' && pouring !== 'partial') return false;
    if (pouringFilter === 'none' && pouring !== 'none') return false;
    const term = searchTerm.trim().toLowerCase();
    const info = getWoInfo(batch);
    return !term || [batch.batch_no, batch.order_no, info.customer, info.product_name, info.material]
      .some(value => (value || '').toLowerCase().includes(term));
  });

  // Filter work orders by customer or product_name
  const filteredWo = woSearch.trim()
    ? workOrders.filter(wo =>
        wo.customer.toLowerCase().includes(woSearch.toLowerCase()) ||
        wo.product_name.toLowerCase().includes(woSearch.toLowerCase())
      )
    : workOrders;

  const currentWo = selectedWo ? allWorkOrders.find(order => order.id === selectedWo.id) || selectedWo : null;
  const selectedItem = resolveOrderItem(currentWo || undefined, selectedItemId);
  const itemBatches = currentWo && selectedItem ? batches.filter(batch => batch.work_order_id === currentWo.id && itemMatches(currentWo, selectedItem, batch.work_order_item_id)) : [];
  const selectedCompletion = currentWo && selectedItem ? getMoldingCompletion({ ...currentWo, quantity: selectedItem.quantity }, itemBatches) : null;
  const availableQuantity = selectedItem ? Math.max(0, selectedItem.quantity - outsourced(currentWo!.id,selectedItem.id) - itemBatches.reduce((sum,batch) => sum + batch.quantity_planned, 0)) : 0;

  const handleSelectWo = (wo: WorkOrder) => {
    setSelectedWo(wo);
    setSelectedItemId(orderItems(wo).length === 1 ? orderItems(wo)[0].id : '');
    setForm(previous => ({ ...previous, quantity_planned: 0 }));
    setWoSearch('');
  };

  const handleCreate = async () => {
    if(!outsource){toast({title:"尚未核對委外量，請登入雲端並重新整理",variant:"destructive"});return;}
    if (!currentWo || !selectedItem || !Number.isInteger(form.quantity_planned) || form.quantity_planned <= 0) {
      toast({ title: '請選擇工單及品項，並填寫正整數數量', variant: 'destructive' });
      return;
    }
    if (form.quantity_planned > availableQuantity) {
      toast({ title: `計劃數量超過此品項可開工餘量（${availableQuantity} 件）`, variant: 'destructive' });
      return;
    }
    try {
      await dsCreateMoldingBatch({
        work_order_id: currentWo.id,
        work_order_item_id: selectedItem.id,
        order_no: selectedWo.order_no,
        customer: selectedWo.customer,
        product_name: selectedItem.product_name,
        material: selectedItem.material,
        quantity_planned: form.quantity_planned,
        estimated_pouring_weight: form.estimated_pouring_weight,
        remarks: form.remarks,
        molding_photos: form.molding_photos,
        closing_photos: form.closing_photos,
      });
      const data = await dsGetMoldingBatches();
      setBatches(data);
      setIsCreateOpen(false);
      setSelectedWo(null);
      setForm({ quantity_planned: 0, estimated_pouring_weight: 0, remarks: '', molding_photos: [], closing_photos: [] });
      toast({ title: '造模批次已建立' });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Molding] Create failed:', err);
      if (msg.includes('policy') || msg.includes('permission') || msg.includes('row-level security')) {
        toast({ title: '權限不足，建立失敗', description: '資料已暫存本地，連線恢復後將自動同步', variant: 'destructive' });
      } else if (msg.includes('timeout') || msg.includes('network') || msg.includes('fetch')) {
        toast({ title: '連線異常，資料已儲存至本地', description: '連線恢復後將自動同步', variant: 'destructive' });
      } else {
        toast({ title: '建立失敗，請稍後再試', variant: 'destructive' });
      }
    }
  };



  const handleEditSave = async () => {
    if (!editBatch) return;
    if(!outsource){toast({title:"尚未核對委外量，無法確認可安排數量",variant:"destructive"});return;}
    const order = allWorkOrders.find(row => row.id === editBatch.work_order_id);
    const item = batchItem(order, editBatch);
    const otherPlanned = batches.filter(row => row.id !== editBatch.id && row.work_order_id === order?.id && item && order && itemMatches(order, item, row.work_order_item_id)).reduce((sum,row) => sum+row.quantity_planned,0);
    if (!item || !Number.isInteger(editBatch.quantity_planned) || editBatch.quantity_planned <= 0 || otherPlanned + outsourced(editBatch.work_order_id,item.id) + editBatch.quantity_planned > item.quantity || !Number.isInteger(editBatch.quantity_completed) || editBatch.quantity_completed < 0 || editBatch.quantity_completed > editBatch.quantity_planned) {
      toast({ title: '請確認品項餘量與完成數量，完成數量不可超過本批計劃數量', variant: 'destructive' });
      return;
    }
    // Determine status based on photos
    const closingPhotos = editBatch.closing_photos || [];
    const moldingPhotos = editBatch.molding_photos || [];
    let status: MoldingBatch['status'];
    if (closingPhotos.length > 0) {
      status = 'Completed';
    } else if (moldingPhotos.length > 0) {
      status = 'In Progress';
    } else {
      status = 'Pending';
    }
    try {
      await dsUpdateMoldingBatch(editBatch.id, {
        quantity_planned: editBatch.quantity_planned,
        quantity_completed: editBatch.quantity_completed,
        estimated_pouring_weight: editBatch.estimated_pouring_weight,
        remarks: editBatch.remarks || '',
        molding_photos: moldingPhotos,
        closing_photos: closingPhotos,
        status,
      });
      const data = await dsGetMoldingBatches();
      setBatches(data);
      setEditBatch(null);
      toast({ title: '批次已更新' });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Molding] Update failed:', err);
      if (msg.includes('policy') || msg.includes('permission') || msg.includes('row-level security')) {
        toast({ title: '權限不足，更新失敗', description: '資料已暫存本地，連線恢復後將自動同步', variant: 'destructive' });
      } else if (msg.includes('timeout') || msg.includes('network') || msg.includes('fetch')) {
        toast({ title: '連線異常，資料已儲存至本地', description: '連線恢復後將自動同步', variant: 'destructive' });
      } else {
        toast({ title: '更新失敗，請稍後再試', variant: 'destructive' });
      }
    }
  };

  const handleDeleteBatch = async (batch: MoldingBatch) => {
    if (!window.confirm(`確定要刪除批次 ${batch.batch_no} 嗎？`)) return;
    try {
      await dsDeleteMoldingBatch(batch.id);
      const data = await dsGetMoldingBatches();
      setBatches(data);
      toast({ title: '批次已刪除' });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Molding] Delete failed:', err);
      if (msg.includes('policy') || msg.includes('permission') || msg.includes('row-level security')) {
        toast({ title: '權限不足，刪除失敗', description: '資料已暫存本地，連線恢復後將自動同步', variant: 'destructive' });
      } else if (msg.includes('foreign') || msg.includes('constraint')) {
        toast({ title: '此批次有關聯資料，無法刪除', variant: 'destructive' });
      } else {
        toast({ title: '刪除失敗，請稍後再試', variant: 'destructive' });
      }
    }
  };

  return (
    <AppLayout>
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <h1 className="text-2xl font-bold text-zinc-100">開工造模</h1>
          <Dialog open={isCreateOpen} onOpenChange={(open) => { setIsCreateOpen(open); if (!open) { setSelectedWo(null); setWoSearch(''); } }}>
            <DialogTrigger asChild>
              <Button className="bg-amber-500 hover:bg-amber-600 text-zinc-900">
                <Plus className="w-4 h-4 mr-2" />新增造模批次
              </Button>
            </DialogTrigger>
            <DialogContent className="bg-zinc-800 border-zinc-700 max-w-md max-h-[90vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle className="text-zinc-100">新增造模批次</DialogTitle>
              </DialogHeader>
              <div className="space-y-3">
                {/* Work Order Search */}
                <div>
                  <Label className="text-zinc-300">工單（以客戶或品名搜尋）</Label>
                  {selectedWo ? (
                    <div className="p-3 bg-zinc-700/50 rounded-md mt-1">
                      <div className="flex items-center justify-between">
                        <div>
                          <p className="text-sm font-medium text-amber-400">{selectedWo.order_no}</p>
                          <p className="text-xs text-zinc-400">客戶: {selectedWo.customer} | 品名: {selectedWo.product_name} | 材質: {selectedWo.material}</p>
                        </div>
                        <Button variant="ghost" size="sm" onClick={() => setSelectedWo(null)} className="text-zinc-400 hover:text-zinc-100 h-6 px-2">
                          <X className="w-3 h-3" />
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="relative mt-1">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400" />
                      <Input
                        value={woSearch}
                        onChange={e => setWoSearch(e.target.value)}
                        placeholder="輸入客戶名稱或品名搜尋..."
                        className="pl-10 bg-zinc-700 border-zinc-600 text-zinc-100"
                      />
                      {woSearch.trim() && filteredWo.length > 0 && (
                        <div className="absolute z-10 w-full mt-1 bg-zinc-700 border border-zinc-600 rounded-md max-h-40 overflow-y-auto">
                          {filteredWo.map(wo => (
                            <button
                              key={wo.id}
                              onClick={() => handleSelectWo(wo)}
                              className="w-full text-left px-3 py-2 hover:bg-zinc-600 transition-colors"
                            >
                              <p className="text-sm text-amber-400">{wo.order_no}</p>
                              <p className="text-xs text-zinc-400">{wo.customer} - {wo.product_name} ({wo.material})</p>
                            </button>
                          ))}
                        </div>
                      )}
                      {woSearch.trim() && filteredWo.length === 0 && (
                        <div className="absolute z-10 w-full mt-1 bg-zinc-700 border border-zinc-600 rounded-md p-3">
                          <p className="text-xs text-zinc-400 text-center">無符合的工單</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
                {currentWo && <label className="block text-sm text-zinc-300">工單品項
                  <select aria-label="選擇工單品項" value={selectedItemId} onChange={event => { setSelectedItemId(event.target.value); setForm(previous => ({ ...previous, quantity_planned: 0 })); }} className="mt-1 w-full h-10 rounded border border-zinc-600 bg-zinc-700 px-2">
                    <option value="">請選擇品項</option>{orderItems(currentWo).map(item => <option key={item.id} value={item.id}>項次 {item.line_no} · {item.product_name} · {item.material} · {item.quantity} 件</option>)}
                  </select>
                </label>}
                {selectedWo && selectedItem && (
                  <div className="p-3 bg-zinc-700/30 rounded-md border border-zinc-600 grid grid-cols-2 gap-3">
                    <div>
                      <Label className="text-zinc-400 text-xs">品項數量</Label>
                      <p className="text-sm font-medium text-zinc-100">{selectedItem.quantity} 件</p>
                    </div>
                    <div>
                      <Label className="text-zinc-400 text-xs">品項預估單重</Label>
                      <p className="text-sm font-medium text-zinc-100">{selectedItem.estimated_weight} kg／件</p>
                    </div>
                    <div>
                      <Label className="text-zinc-400 text-xs">已完成數量</Label>
                      <p className="text-sm font-medium text-zinc-100">{selectedCompletion?.completed.toLocaleString('zh-TW')} 件</p>
                    </div>
                    <div aria-live="polite">
                      <Label className="text-amber-300 text-xs">未完成數量</Label>
                      <p className="text-lg font-semibold text-amber-400">{outsource ? `${availableQuantity.toLocaleString('zh-TW')} 件` : '委外餘量待確認'}</p>
                    </div>
                    <p className="col-span-2 text-xs text-zinc-400 leading-5">未完成數量＝品項數量－該品項各批次已完成數量。可新增開工餘量：{availableQuantity} 件（扣除已排定批次）。</p>
                  </div>
                )}
                <div>
                  <Label className="text-zinc-300">計劃數量</Label>
                  <Input type="number" value={form.quantity_planned} onChange={e => setForm({ ...form, quantity_planned: Number(e.target.value) })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <div>
                  <Label className="text-zinc-300">預估澆注重量 (kg)</Label>
                  <Input type="number" value={form.estimated_pouring_weight} onChange={e => setForm({ ...form, estimated_pouring_weight: Number(e.target.value) })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <div>
                  <Label className="text-zinc-300">備註</Label>
                  <textarea
                    value={form.remarks}
                    onChange={e => setForm({ ...form, remarks: e.target.value })}
                    placeholder="輸入備註內容..."
                    className="w-full min-h-[80px] px-3 py-2 bg-zinc-700 border border-zinc-600 rounded-md text-zinc-100 placeholder:text-zinc-500 text-sm resize-y focus:outline-none focus:ring-2 focus:ring-amber-500/50"
                  />
                </div>
                <PhotoUploadSection
                  label="造模方案照片"
                  icon={<Image className="w-4 h-4 text-blue-400" />}
                  images={form.molding_photos}
                  onChange={(imgs) => setForm({ ...form, molding_photos: imgs })}
                />
                <PhotoUploadSection
                  label="合模標示照片"
                  icon={<Image className="w-4 h-4 text-green-400" />}
                  images={form.closing_photos}
                  onChange={(imgs) => setForm({ ...form, closing_photos: imgs })}
                />
                <Button disabled={!outsource} onClick={handleCreate} className="w-full bg-amber-500 hover:bg-amber-600 text-zinc-900">建立</Button>
              </div>
            </DialogContent>
          </Dialog>
        </div>

        {/* Search */}
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400" />
          <Input
            placeholder="搜尋批次號、工單號、客戶、品名..."
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
            className="pl-10 bg-zinc-800 border-zinc-700 text-zinc-100 placeholder:text-zinc-500"
          />
        </div>

        <div className="space-y-2">
          <div role="group" aria-label="造模狀態篩選" className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-zinc-400">造模狀態</span>
            {[['all', '全部'], ['Pending', '待處理'], ['In Progress', '進行中'], ['Completed', '已完成']].map(([value, label]) => (
              <Button key={value} size="sm" variant={statusFilter === value ? 'default' : 'outline'} aria-pressed={statusFilter === value} onClick={() => setStatusFilter(value)}>{label}</Button>
            ))}
          </div>
          <div role="group" aria-label="澆注狀態篩選" className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-zinc-400">澆注狀態</span>
            {[['all', '全部'], ['poured', '已澆注'], ['none', '未澆注']].map(([value, label]) => (
              <Button key={value} size="sm" variant={pouringFilter === value ? 'default' : 'outline'} aria-pressed={pouringFilter === value} disabled={value !== 'all' && pourings === null} onClick={() => setPouringFilter(value)}>{label}</Button>
            ))}
          </div>
          {pourings === null && <p role="status" className="text-sm text-zinc-400">{pouringError ? '澆注狀態讀取失敗，請使用頁面刷新重試；尚未確認的批次不會列為未澆注。' : '正在確認澆注狀態…'}</p>}
        </div>

        {/* Batches List */}
        <div className="space-y-3">
          {filteredBatches.length === 0 ? (
            <Card className="bg-zinc-800 border-zinc-700">
              <CardContent className="p-8 text-center text-zinc-400">{loading ? '載入中…' : '沒有符合條件的造模批次'}</CardContent>
            </Card>
          ) : (
            filteredBatches.map(batch => (
              <Card key={batch.id} className="bg-zinc-800 border-zinc-700">
                <CardContent className="p-4">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div className="flex-1">
                      <div className="flex flex-wrap items-center gap-2 mb-1">
                        <span className="font-mono text-sm font-semibold text-amber-400">{batch.batch_no}</span>
                        <span className={`text-xs px-2 py-0.5 rounded-full ${
                          batch.status === 'Pending' ? 'bg-zinc-600 text-zinc-300' :
                          batch.status === 'In Progress' ? 'bg-amber-500/20 text-amber-400' :
                          'bg-green-500/20 text-green-400'
                        }`}>{batch.status === 'Pending' ? '待處理' : batch.status === 'In Progress' ? '進行中' : '已完成'}</span>
                        {pouringStatus(batch) === 'unknown' ? (
                          <span className="text-xs px-2 py-0.5 rounded-full bg-zinc-700 text-zinc-300">澆注待確認</span>
                        ) : pouringStatus(batch) !== 'none' && (
                          <span className="text-xs px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300">{pouringStatus(batch) === 'partial' ? '已澆注（部分）' : '已澆注'}</span>
                        )}
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs text-zinc-400">
                        <span>工單: <span className="text-zinc-200">{batch.order_no}</span></span>
                        <span>客戶: <span className="text-zinc-200">{getWoInfo(batch).customer}</span></span>
                        <span>品名: <span className="text-zinc-200">{getWoInfo(batch).product_name}</span></span>
                        <span>材質: <span className="text-zinc-200">{getWoInfo(batch).material}</span></span>
                        <span>數量: <span className="text-zinc-200">{batch.quantity_completed}/{batch.quantity_planned}</span></span>
                        <span>預估重量: <span className="text-zinc-200">{getWoInfo(batch).estimated_weight > 0 ? `${getWoInfo(batch).estimated_weight}kg` : '-'}</span></span>
                        {batch.estimated_pouring_weight > 0 && (
                          <span>預估澆注: <span className="text-zinc-200">{batch.estimated_pouring_weight}kg</span></span>
                        )}
                      </div>
                      {/* Remarks */}
                      {batch.remarks && (
                        <p className="text-xs text-zinc-400 mt-1.5">備註: <span className="text-zinc-300">{batch.remarks}</span></p>
                      )}
                      {/* Photo indicators */}
                      <div className="flex flex-wrap gap-3 mt-1.5">
                        {batch.molding_photos && batch.molding_photos.length > 0 && (
                          <button
                            onClick={() => setViewPhotos(batch.molding_photos)}
                            className="flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300"
                          >
                            <Image className="w-3 h-3" />造模方案照片 ({batch.molding_photos.length})
                          </button>
                        )}
                        {batch.closing_photos && batch.closing_photos.length > 0 && (
                          <button
                            onClick={() => setViewPhotos(batch.closing_photos)}
                            className="flex items-center gap-1 text-xs text-green-400 hover:text-green-300"
                          >
                            <Image className="w-3 h-3" />合模標示照片 ({batch.closing_photos.length})
                          </button>
                        )}
                      </div>
                      {/* Progress bar */}
                      <div className="mt-2 h-1.5 bg-zinc-700 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-amber-500 rounded-full transition-all"
                          style={{ width: `${Math.min((batch.quantity_completed / batch.quantity_planned) * 100, 100)}%` }}
                        />
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button variant="ghost" size="icon" onClick={() => setEditBatch({ ...batch, molding_photos: batch.molding_photos || [], closing_photos: batch.closing_photos || [] })} className="text-zinc-400 hover:text-zinc-100">
                        <Edit className="w-4 h-4" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => handleDeleteBatch(batch)} className="text-zinc-400 hover:text-red-400">
                        <Trash2 className="w-4 h-4" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => setQrBatch(batch)} className="text-zinc-400 hover:text-zinc-100">
                        <QrCode className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))
          )}
        </div>

        {/* Edit Batch Dialog */}
        <Dialog open={!!editBatch} onOpenChange={(open) => !open && setEditBatch(null)}>
          <DialogContent className="bg-zinc-800 border-zinc-700 max-w-md max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="text-zinc-100">編輯造模批次</DialogTitle>
            </DialogHeader>
            {editBatch && (
              <div className="space-y-3">
                <div className="p-3 bg-zinc-700/50 rounded-md">
                  <p className="text-sm font-medium text-amber-400">{editBatch.batch_no}</p>
                  <p className="text-xs text-zinc-400">工單: {editBatch.order_no} | 客戶: {getWoInfo(editBatch).customer} | 品名: {getWoInfo(editBatch).product_name} | 材質: {getWoInfo(editBatch).material}</p>
                </div>
                {(() => {
                  const parent = allWorkOrders.find(w => w.id === editBatch.work_order_id);
                  const wo = batchItem(parent, editBatch);
                  return wo ? (
                    <div className="p-3 bg-zinc-700/30 rounded-md border border-zinc-600 grid grid-cols-2 gap-3">
                      <div>
                        <Label className="text-zinc-400 text-xs">工單數量</Label>
                        <p className="text-sm font-medium text-zinc-100">{wo.quantity > 0 ? `${wo.quantity} 件` : '未填寫'}</p>
                      </div>
                      <div>
                        <Label className="text-zinc-400 text-xs">工單預估重量</Label>
                        <p className="text-sm font-medium text-zinc-100">{wo.estimated_weight > 0 ? `${wo.estimated_weight} kg` : '未填寫'}</p>
                      </div>
                    </div>
                  ) : null;
                })()}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label className="text-zinc-300">計劃數量</Label>
                    <Input type="number" value={editBatch.quantity_planned} onChange={e => setEditBatch({ ...editBatch, quantity_planned: Number(e.target.value) })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                  </div>
                  <div>
                    <Label className="text-zinc-300">完成數量</Label>
                    <Input type="number" value={editBatch.quantity_completed} onChange={e => setEditBatch({ ...editBatch, quantity_completed: Number(e.target.value) })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                  </div>
                </div>
                <div>
                  <Label className="text-zinc-300">預估澆注重量 (kg)</Label>
                  <Input type="number" value={editBatch.estimated_pouring_weight || 0} onChange={e => setEditBatch({ ...editBatch, estimated_pouring_weight: Number(e.target.value) })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <div>
                  <Label className="text-zinc-300">備註</Label>
                  <textarea
                    value={editBatch.remarks || ''}
                    onChange={e => setEditBatch({ ...editBatch, remarks: e.target.value })}
                    placeholder="輸入備註內容..."
                    className="w-full min-h-[80px] px-3 py-2 bg-zinc-700 border border-zinc-600 rounded-md text-zinc-100 placeholder:text-zinc-500 text-sm resize-y focus:outline-none focus:ring-2 focus:ring-amber-500/50"
                  />
                </div>
                <div className="p-3 bg-zinc-700/30 rounded-md border border-zinc-600">
                  <Label className="text-zinc-400 text-xs">狀態說明</Label>
                  <p className="text-xs text-zinc-300 mt-1">• 上傳「造模方案照片」→ 狀態變更為「進行中」</p>
                  <p className="text-xs text-zinc-300">• 上傳「合模標示照片」→ 狀態變更為「已完成」</p>
                </div>
                <PhotoUploadSection
                  label="造模方案照片"
                  icon={<Image className="w-4 h-4 text-blue-400" />}
                  images={editBatch.molding_photos || []}
                  onChange={(imgs) => setEditBatch({ ...editBatch, molding_photos: imgs })}
                />
                <PhotoUploadSection
                  label="合模標示照片"
                  icon={<Image className="w-4 h-4 text-green-400" />}
                  images={editBatch.closing_photos || []}
                  onChange={(imgs) => setEditBatch({ ...editBatch, closing_photos: imgs })}
                />
                <Button disabled={!outsource} onClick={handleEditSave} className="w-full bg-amber-500 hover:bg-amber-600 text-zinc-900">更新</Button>
              </div>
            )}
          </DialogContent>
        </Dialog>

        {/* QR Code Dialog */}
        <Dialog open={!!qrBatch} onOpenChange={(open) => !open && setQrBatch(null)}>
          <DialogContent className="bg-zinc-800 border-zinc-700 max-w-sm">
            <DialogHeader>
              <DialogTitle className="text-zinc-100">批次 QR Code</DialogTitle>
            </DialogHeader>
            {qrBatch && (
              <div className="flex flex-col items-center gap-4 p-4">
                <div className="bg-white p-4 rounded-lg">
                  <QRCodeSVG value={JSON.stringify({ batch_no: qrBatch.batch_no, order_no: qrBatch.order_no, quantity: qrBatch.quantity_planned })} size={200} />
                </div>
                <p className="text-sm text-zinc-300 font-mono">{qrBatch.batch_no}</p>
              </div>
            )}
          </DialogContent>
        </Dialog>

        {/* View Photos Dialog */}
        <Dialog open={!!viewPhotos} onOpenChange={(open) => !open && setViewPhotos(null)}>
          <DialogContent className="bg-zinc-800 border-zinc-700 max-w-2xl">
            <DialogHeader>
              <DialogTitle className="text-zinc-100">照片檢視</DialogTitle>
            </DialogHeader>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 p-2">
              {viewPhotos?.map((img, idx) => (
                <div key={idx} className="aspect-square rounded-lg overflow-hidden border border-zinc-600">
                  <img src={img} alt="" className="w-full h-full object-cover" />
                </div>
              ))}
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </AppLayout>
  );
}