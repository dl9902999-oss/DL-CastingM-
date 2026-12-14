import { readOrderWorkflowProgress } from '@/lib/qualityWorkflow';
import { readCloudPourings } from '@/lib/pouringService';
import type { MeltPouring } from '@/lib/supabaseStore';
import { useState, useEffect, useRef, useCallback } from 'react';
import { compareWorkOrders, type WorkOrderSort } from '@/lib/workOrderSorting';
import { useNavigate } from 'react-router-dom';
import AppLayout from '@/components/layout/AppLayout';
import CreateCustomerButton from '@/components/CreateCustomerButton';
import WorkOrderImportDialog from '@/components/WorkOrderImportDialog';
import { buildWorkOrderNumber, matchNumberingCustomer } from '@/lib/workOrderNumber';
import { orderItems, itemMatches } from '@/lib/workOrderItems';
import { useSyncTrigger } from '@/hooks/useSyncedData';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent } from '@/components/ui/card';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { WorkOrder, MoldingBatch, MoldSupply, MoldType, HeatTreatment, Pattern, Customer } from '@/lib/types';
import { dsGetCustomers, dsGetWorkOrders, dsCreateWorkOrder, dsUpdateWorkOrder, dsDeleteWorkOrder, dsGetMoldingBatches, dsGetPatterns } from '@/lib/dataService';
import { Plus, Search, Edit, Image, FileImage, X, Trash2 } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { onWorkOrderChange, WorkOrderChangeEvent } from '@/lib/realtimeSync';

const MOLD_SUPPLY_OPTIONS: MoldSupply[] = ['客戶提供', '公司自有', '代客製作'];
const MOLD_TYPE_OPTIONS: MoldType[] = ['上下模', '單面模', '現板模', '保模', '中板模', '砂心模', '其他'];
const HEAT_TREATMENT_OPTIONS: HeatTreatment[] = ['退火', '淬火', '回火', '正常化', '調質', '其他'];

function ImageUpload({ label, images, onChange, icon }: { label: string; images: string[]; onChange: (imgs: string[]) => void; icon: React.ReactNode }) {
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
    <div>
      <Label className="text-zinc-300 flex items-center gap-1.5 mb-1.5">{icon}{label}</Label>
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

function PatternAutocomplete({ value, onChange, patterns, onAddPattern }: {
  value: string;
  onChange: (patternId: string, patternType?: string) => void;
  patterns: Pattern[];
  onAddPattern: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [inputValue, setInputValue] = useState('');
  const wrapperRef = useRef<HTMLDivElement>(null);

  // Display selected pattern info
  const selectedPattern = patterns.find(p => p.id === value);

  useEffect(() => {
    if (selectedPattern) {
      setInputValue(`${selectedPattern.pattern_no} - ${selectedPattern.name}`);
    } else if (!value || value === '__none__') {
      setInputValue('');
    }
  }, [value, selectedPattern]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const availablePatterns = patterns.filter(p => p.status === '可生產');
  const filtered = availablePatterns.filter(p => {
    if (!inputValue.trim()) return true;
    const term = inputValue.toLowerCase();
    return p.pattern_no.toLowerCase().includes(term) ||
      p.name.toLowerCase().includes(term) ||
      p.pattern_type.toLowerCase().includes(term) ||
      (p.customer && p.customer.toLowerCase().includes(term));
  });

  return (
    <div ref={wrapperRef} className="relative">
      <div className="flex gap-2">
        <Input
          value={inputValue}
          onChange={e => {
            setInputValue(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          placeholder="輸入模具編號、名稱或客戶搜尋..."
          className="bg-zinc-700 border-zinc-600 text-zinc-100 flex-1"
        />
        {value && value !== '__none__' && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => {
              onChange('__none__');
              setInputValue('');
            }}
            className="text-zinc-400 hover:text-zinc-100 shrink-0"
          >
            <X className="w-4 h-4" />
          </Button>
        )}
      </div>
      {open && (
        <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-zinc-800 border border-zinc-600 rounded-md shadow-lg max-h-56 overflow-y-auto">
          <button
            type="button"
            className="w-full text-left px-3 py-2 text-sm text-zinc-400 hover:bg-zinc-700"
            onClick={() => {
              onChange('__none__');
              setInputValue('');
              setOpen(false);
            }}
          >
            不帶入
          </button>
          {filtered.length > 0 ? (
            filtered.map(p => (
              <button
                key={p.id}
                type="button"
                className="w-full text-left px-3 py-2 text-sm text-zinc-200 hover:bg-zinc-700 flex justify-between items-center"
                onClick={() => {
                  onChange(p.id, p.pattern_type);
                  setInputValue(`${p.pattern_no} - ${p.name}`);
                  setOpen(false);
                }}
              >
                <span className="flex flex-col">
                  <span>{p.pattern_no} - {p.name}</span>
                  <span className="text-xs text-zinc-500">{p.pattern_type}{p.customer ? ` | ${p.customer}` : ''}</span>
                </span>
                <span className="text-zinc-500 text-xs">{p.pattern_type}</span>
              </button>
            ))
          ) : (
            <div className="px-3 py-2 text-sm text-zinc-400">找不到符合的模具</div>
          )}
          <button
            type="button"
            className="w-full text-left px-3 py-2 text-sm text-amber-400 hover:bg-zinc-700 flex items-center gap-1.5 border-t border-zinc-700"
            onClick={() => {
              setOpen(false);
              onAddPattern();
            }}
          >
            <Plus className="w-3.5 h-3.5" />新增模具
          </button>
        </div>
      )}
    </div>
  );
}

function CustomerAutocomplete({ value, onChange, customers, onCustomerCreated }: {
  value: string;
  onChange: (val: string) => void;
  customers: Customer[];
  onCustomerCreated: (customer: Customer) => void;
}) {
  const [open, setOpen] = useState(false);
  const [inputValue, setInputValue] = useState(value);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setInputValue(value);
  }, [value]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const filtered = customers.filter(c => {
    if (!inputValue.trim()) return true;
    const term = inputValue.toLowerCase();
    return c.name.toLowerCase().includes(term) || c.short_name.toLowerCase().includes(term) || c.customer_no.toLowerCase().includes(term);
  });

  return (
    <div ref={wrapperRef} className="relative">
      <Input
        value={inputValue}
        onChange={e => {
          setInputValue(e.target.value);
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        placeholder="輸入客戶名稱搜尋..."
        className="bg-zinc-700 border-zinc-600 text-zinc-100"
      />
      {open && (
        <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-zinc-800 border border-zinc-600 rounded-md shadow-lg max-h-48 overflow-y-auto">
          {filtered.length > 0 ? (
            filtered.map(c => (
              <button
                key={c.id}
                type="button"
                className="w-full text-left px-3 py-2 text-sm text-zinc-200 hover:bg-zinc-700 flex justify-between items-center"
                onClick={() => {
                  onChange(c.name);
                  setInputValue(c.name);
                  setOpen(false);
                }}
              >
                <span>{c.name}</span>
                <span className="text-zinc-500 text-xs">{c.customer_no}</span>
              </button>
            ))
          ) : (
            <div className="px-3 py-2 text-sm text-zinc-400">找不到符合的客戶</div>
          )}
        </div>
      )}
      <div className="mt-2"><CreateCustomerButton initialName={inputValue} onCreated={customer => { onCustomerCreated(customer); onChange(customer.name); setInputValue(customer.name); setOpen(false); }} /></div>
    </div>
  );
}

export default function WorkOrders() {
  const navigate = useNavigate();
  const [itemDialog, setItemDialog] = useState<{ mode: 'pdf' | 'manual' | 'edit'; order?: WorkOrder } | null>(null);
  const [internalOrderNo, setInternalOrderNo] = useState('');
  const [manualOrderNo, setManualOrderNo] = useState<string | undefined>(undefined);
  const [selectedItems, setSelectedItems] = useState<Record<string, string>>({});
  const [collapsedOrders, setCollapsedOrders] = useState<Set<string>>(new Set());
  const [orders, setOrders] = useState<WorkOrder[]>([]);
  const [batches, setBatches] = useState<MoldingBatch[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [orderNoSort, setOrderNoSort] = useState<WorkOrderSort>('serialDesc');
  const [filterCustomer, setFilterCustomer] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [filterDateFrom, setFilterDateFrom] = useState('');
  const [filterDateTo, setFilterDateTo] = useState('');
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [editOrder, setEditOrder] = useState<WorkOrder | null>(null);
  const [viewImages, setViewImages] = useState<{ title: string; images: string[] } | null>(null);
  const { toast } = useToast();

  const [form, setForm] = useState({
    customer: '',
    product_name: '',
    material: '',
    quantity: 0,
    estimated_weight: 0,
    mold_supply: '' as MoldSupply | '',
    mold_type: '' as MoldType | '',
    pattern_id: '',
    heat_treatment: '' as HeatTreatment | '',
    due_date: '',
    remarks: '',
    mold_photos: [] as string[],
    drawing_photos: [] as string[],
  });
  const [patternList, setPatternList] = useState<Pattern[]>([]);

  const syncTrigger = useSyncTrigger();

  const [loading, setLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // Stable reload function - mirrors the pattern used in Customers.tsx
  const loadWorkOrders = useCallback(async () => {
    try {
      const [wo, mb, pl, cl] = await Promise.all([
        dsGetWorkOrders(),
        dsGetMoldingBatches(),
        dsGetPatterns(),
        dsGetCustomers(),
      ]);
      setOrders(wo);
      setBatches(mb);
      setPatternList(pl);
      setCustomers(cl);
    } catch {
      // fallback already handled inside dataService
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadData = async () => {
      setLoading(true);
      try {
        await loadWorkOrders();
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    loadData();
    return () => { cancelled = true; };
  }, [syncTrigger, loadWorkOrders]);

  // Cross-device work order change notification
  useEffect(() => {
    const unsubscribe = onWorkOrderChange((event: WorkOrderChangeEvent) => {
      const orderNo = (event.newRecord?.order_no || event.oldRecord?.order_no || '') as string;
      const label = orderNo ? ` (${orderNo})` : '';
      if (event.eventType === 'INSERT') {
        toast({ title: `📥 其他裝置新增了工單${label}`, description: '列表已自動更新' });
      } else if (event.eventType === 'UPDATE') {
        toast({ title: `📝 其他裝置更新了工單${label}`, description: '列表已自動更新' });
      } else if (event.eventType === 'DELETE') {
        toast({ title: `🗑️ 其他裝置刪除了工單${label}`, description: '列表已自動更新' });
      }
      // Simple reload - mirrors Customers.tsx pattern
      loadWorkOrders();
    });
    return unsubscribe;
  }, [toast, loadWorkOrders]);

  const [workflowProgress,setWorkflowProgress]=useState<Awaited<ReturnType<typeof readOrderWorkflowProgress>>|null>(null);
  useEffect(()=>{
    let active=true;
    setWorkflowProgress(null);
    void readOrderWorkflowProgress().then(rows=>{if(active)setWorkflowProgress(rows);}).catch(()=>{if(active)setWorkflowProgress(null);});
    return ()=>{active=false;};
  },[syncTrigger]);

  const getStartedQty = (orderId: string) => {
    return batches.filter(b => b.work_order_id === orderId).reduce((sum, b) => sum + b.quantity_planned, 0);
  };

  const [pourings, setPourings] = useState<MeltPouring[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    setPourings(null);
    readCloudPourings().then(rows => { if (!cancelled) setPourings(rows); }).catch(() => {
      if (!cancelled) toast({ title: '澆注狀態讀取失敗，請恢復連線後重新整理', variant: 'destructive' });
    });
    return () => { cancelled = true; };
  }, [syncTrigger, toast]);

  // Derive display status based on batch quantities and pouring status
  const getDisplayStatus = (order: WorkOrder) => {
    const startedQty = getStartedQty(order.id);
    const progress=workflowProgress?.find(r=>r.work_order_id===order.id);
    if (order.status !== 'Cancelled' && progress && order.quantity>0 && progress.shipped>=order.quantity)
      return {label:'已出貨完成',cls:'bg-green-500/20 text-green-400'};
    if (pourings === null && order.status !== 'Cancelled') return { label: '澆注狀態待確認', cls: 'bg-zinc-600 text-zinc-300' };
    if (order.status === 'Cancelled') return { label: '已取消', cls: 'bg-zinc-600 text-zinc-300' };

    const orderBatches = batches.filter(b => b.work_order_id === order.id);
    const pouredByBatch = (batch: MoldingBatch) => Math.min(batch.quantity_planned,
      (pourings || []).filter(row => row.batch_id === batch.id)
        .reduce((sum, row) => sum + (Number.isSafeInteger(row.quantity) && row.quantity > 0 ? row.quantity : 0), 0));
    const items = orderItems(order);
    const allPoured = items.length > 0 && items.every(item => item.quantity > 0 && orderBatches
      .filter(batch => itemMatches(order, item, batch.work_order_item_id))
      .reduce((sum, batch) => sum + pouredByBatch(batch), 0) >= item.quantity);
    if (allPoured) return { label: '已澆注完成', cls: 'bg-emerald-500/20 text-emerald-400' };
    if (orderBatches.some(batch => pouredByBatch(batch) > 0)) return { label: '部分澆注', cls: 'bg-purple-500/20 text-purple-400' };

    // 未選入已保存爐次的造模批次仍保留原造模進度。
    const molded=orderBatches.reduce((n,b)=>n+(b.quantity_completed||0),0);
    const allMoldClosed=orderBatches.length>0 && orderBatches.every(b=>b.quantity_completed>=b.quantity_planned && b.closing_photos?.length>0);
    const planned=startedQty+(progress?.outsourced??0);
    if (allMoldClosed && molded>=order.quantity) return {label:'合模完成',cls:'bg-teal-500/20 text-teal-400'};
    if (molded>0) return {label:'部分造模',cls:'bg-cyan-500/20 text-cyan-400'};
    if (planned>=order.quantity && order.quantity>0) return {label:'已排程',cls:'bg-blue-500/20 text-blue-400'};

    if (startedQty > 0) return { label: '部分造模', cls: 'bg-cyan-500/20 text-cyan-400' };
    if (order.status === 'Partial') return { label: '部分造模', cls: 'bg-cyan-500/20 text-cyan-400' };
    if (order.status === 'In Progress') return { label: '造模中', cls: 'bg-amber-500/20 text-amber-400' };
    return { label: '待造模', cls: 'bg-blue-500/20 text-blue-400' };
  };

  const resetForm = () => setForm({
    customer: '', product_name: '', material: '', quantity: 0,
    estimated_weight: 0, mold_supply: '', mold_type: '', pattern_id: '', heat_treatment: '',
    due_date: '', remarks: '', mold_photos: [], drawing_photos: []
  });

  const validateWorkOrderForm = (): string | null => {
    if (manualOrderNo !== undefined && !manualOrderNo.trim()) return '請填寫工單編號';
    if (manualOrderNo === undefined && !internalOrderNo.trim()) return '請填寫廠內訂單編號';
    // 必填欄位檢查
    if (!form.customer.trim()) return '請選擇或輸入客戶名稱';
    if (!form.product_name.trim()) return '請輸入產品名稱';
    if (!form.material.trim()) return '請輸入材質';
    if (!form.quantity || form.quantity <= 0) return '數量必須大於 0';
    if (form.quantity > 99999) return '數量不可超過 99,999';
    if (!Number.isInteger(form.quantity)) return '數量必須為整數';

    // 客戶名稱長度檢查
    if (form.customer.trim().length > 50) return '客戶名稱不可超過 50 字';

    // 產品名稱長度檢查
    if (form.product_name.trim().length > 100) return '產品名稱不可超過 100 字';

    // 材質長度檢查
    if (form.material.trim().length > 50) return '材質名稱不可超過 50 字';

    // 預估重量驗證（若有填寫）
    if (form.estimated_weight && form.estimated_weight < 0) return '預估重量不可為負數';
    if (form.estimated_weight && form.estimated_weight > 999999) return '預估重量數值過大';

    // 交期驗證（若有填寫）
    if (form.due_date) {
      const dueDate = new Date(form.due_date);
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (isNaN(dueDate.getTime())) return '交期日期格式不正確';
      if (dueDate < today) return '交期不可早於今天';
    }

    // 備註長度檢查
    if (form.remarks && form.remarks.length > 500) return '備註不可超過 500 字';

    // 客戶存在性檢查（警告但不阻擋）
    const customerExists = customers.some(
      c => c.name === form.customer.trim() || c.short_name === form.customer.trim()
    );
    if (!customerExists && customers.length > 0) {
      // 不阻擋建立，但在後續流程中會使用預設客戶代碼
      console.warn('[WorkOrders] 客戶不在系統中，將使用預設代碼');
    }

    return null; // 驗證通過
  };

  const handleCreate = async () => {
    const validationError = validateWorkOrderForm();
    if (validationError) {
      toast({ title: validationError, variant: 'destructive' });
      return;
    }
    if (isSaving) return;
    setIsSaving(true);

    try {
      // 清理表單資料
      const cleanedData = {
        ...form,
        customer: form.customer.trim(),
        product_name: form.product_name.trim(),
        material: form.material.trim(),
        remarks: form.remarks?.trim() || '',
        quantity: Math.floor(form.quantity),
        estimated_weight: form.estimated_weight || 0,
      };

      const result = await dsCreateWorkOrder({ ...cleanedData, internal_order_no: internalOrderNo, order_no: manualOrderNo });
      if (result) {
        await loadWorkOrders();
        setIsCreateOpen(false);
        resetForm();
        setInternalOrderNo('');
        setManualOrderNo(undefined);
        toast({ title: '✅ 工單已新增' });
      } else {
        toast({ title: '新增失敗，請重試', variant: 'destructive' });
      }
    } catch (err: unknown) {
      console.error('[WorkOrders] 建立工單失敗:', err);
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('policy') || msg.includes('permission') || msg.includes('row-level security')) {
        toast({ title: '資料庫權限不足，請聯繫管理員執行 RLS 修正腳本', variant: 'destructive' });
      } else if (msg.includes('duplicate') || msg.includes('unique')) {
        toast({ title: '工單編號重複，請修正後再保存', variant: 'destructive' });
      } else if (msg.includes('timeout')) {
        toast({ title: '連線逾時，已儲存至本地', variant: 'destructive' });
      } else {
        toast({ title: '建立失敗，請稍後再試', variant: 'destructive', description: msg || undefined });
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleUpdate = async () => {
    if (!editOrder) return;
    if (isSaving) return;
    setIsSaving(true);
    try {
      const result = await dsUpdateWorkOrder(editOrder.id, editOrder);
      if (result) {
        await loadWorkOrders();
        setEditOrder(null);
        toast({ title: '✅ 工單資料已更新' });
      } else {
        toast({ title: '更新失敗，請重試', variant: 'destructive' });
      }
    } catch (err: unknown) {
      console.error('[WorkOrders] Update failed:', err);
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('policy') || msg.includes('permission') || msg.includes('row-level security')) {
        toast({ title: '資料庫權限不足，請聯繫管理員執行 RLS 修正腳本', variant: 'destructive' });
      } else if (msg.includes('timeout')) {
        toast({ title: '連線逾時，已儲存至本地', description: '連線恢復後將自動同步', variant: 'destructive' });
      } else {
        toast({ title: '更新失敗，請稍後再試', variant: 'destructive', description: msg || undefined });
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async (order: WorkOrder) => {
    if (!window.confirm(`確定要刪除工單 ${order.order_no} 嗎？此操作無法復原。`)) return;
    try {
      await dsDeleteWorkOrder(order.id);
      await loadWorkOrders();
      toast({ title: '✅ 工單已刪除' });
    } catch (err: unknown) {
      console.error('[WorkOrders] Delete failed:', err);
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('policy') || msg.includes('permission') || msg.includes('row-level security')) {
        toast({ title: '權限不足，無法刪除此工單', variant: 'destructive' });
      } else if (msg.includes('timeout')) {
        toast({ title: '連線逾時，請重試', variant: 'destructive' });
      } else if (msg.includes('foreign') || msg.includes('constraint') || msg.includes('referenced')) {
        toast({ title: '此工單有關聯的造模批次或其他資料，無法刪除', description: '請先刪除相關批次後再試', variant: 'destructive' });
      } else {
        toast({ title: '刪除失敗，請重試', description: msg, variant: 'destructive' });
      }
    }
  };

  let creationNumberPreview = '';
  try { creationNumberPreview = buildWorkOrderNumber(matchNumberingCustomer(customers, form.customer).customer_no, internalOrderNo); } catch { /* 表單尚未填齊時顯示提示。 */ }
  const filtered = orders.filter(o => {
    // Text search
    if (searchTerm.trim()) {
      const term = searchTerm.toLowerCase();
      const matchText = o.order_no.toLowerCase().includes(term) ||
        o.customer.toLowerCase().includes(term) ||
        o.product_name.toLowerCase().includes(term);
      if (!matchText) return false;
    }
    // Customer filter
    if (filterCustomer && filterCustomer !== '__all__' && o.customer !== filterCustomer) return false;
    // Status filter
    if (filterStatus && filterStatus !== '__all__') {
      const status = getDisplayStatus(o);
      if (status.label !== filterStatus) return false;
    }
    // Date range filter
    if (filterDateFrom) {
      const orderDate = o.created_at.slice(0, 10);
      if (orderDate < filterDateFrom) return false;
    }
    if (filterDateTo) {
      const orderDate = o.created_at.slice(0, 10);
      if (orderDate > filterDateTo) return false;
    }
    return true;
  }).sort((a, b) => compareWorkOrders(a, b, orderNoSort));

  return (
    <AppLayout>
      {itemDialog && <WorkOrderImportDialog {...itemDialog} customers={customers} onCustomerCreated={customer => setCustomers(previous => [...previous.filter(row => row.id !== customer.id), customer])} onClose={() => setItemDialog(null)} onSaved={loadWorkOrders} />}
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <h1 className="text-2xl font-bold text-zinc-100">工單管理</h1>
          <div className="flex flex-wrap gap-2"><Button className="bg-zinc-700 text-zinc-100" onClick={() => setItemDialog({ mode: 'pdf' })}>批量匯入 PDF</Button><Button className="bg-amber-500 text-zinc-900" onClick={() => setItemDialog({ mode: 'manual' })}>新增多品項工單</Button></div>
          <Dialog open={isCreateOpen} onOpenChange={setIsCreateOpen}>
            <DialogTrigger asChild>
              <Button className="bg-amber-500 hover:bg-amber-600 text-zinc-900">
                <Plus className="w-4 h-4 mr-2" />新增工單
              </Button>
            </DialogTrigger>
            <DialogContent className="bg-zinc-800 border-zinc-700 max-w-lg max-h-[90vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle className="text-zinc-100">新增工單</DialogTitle>
              </DialogHeader>
              <div className="space-y-3">
                <label className="text-sm text-zinc-300 block">廠內訂單編號<Input aria-label="廠內訂單編號" value={internalOrderNo} onChange={event => setInternalOrderNo(event.target.value)} className="bg-zinc-700 border-zinc-600 text-zinc-100" /></label>
                <label className="text-sm text-zinc-300 block">工單編號（可手動修正）<Input aria-label="工單編號" value={manualOrderNo ?? creationNumberPreview} placeholder="請選擇客戶並填寫廠內訂單編號，或手動輸入" onChange={event => setManualOrderNo(event.target.value)} className="bg-zinc-700 border-zinc-600 text-zinc-100" /></label>
                <Button type="button" className="bg-zinc-700 text-zinc-100" onClick={() => setManualOrderNo(undefined)}>恢復自動編號</Button>
                <p className="text-xs text-zinc-400">預設 WO-建立日期（台灣 YYYYMMDD）-客戶編號-廠內訂單編號；手動修正後以輸入內容保存，不再自動覆蓋。</p>
                <div>
                  <Label className="text-zinc-300">客戶</Label>
                  <CustomerAutocomplete
                    value={form.customer}
                    onChange={(val) => setForm({ ...form, customer: val })}
                    customers={customers}
                    onCustomerCreated={customer => setCustomers(previous => [...previous.filter(row => row.id !== customer.id), customer])}
                  />
                </div>
                <div>
                  <Label className="text-zinc-300">品名</Label>
                  <Input value={form.product_name} onChange={e => setForm({ ...form, product_name: e.target.value })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <div>
                  <Label className="text-zinc-300">材質</Label>
                  <Input value={form.material} onChange={e => setForm({ ...form, material: e.target.value })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label className="text-zinc-300">數量</Label>
                    <Input type="number" value={form.quantity} onChange={e => setForm({ ...form, quantity: Number(e.target.value) })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                  </div>
                  <div>
                    <Label className="text-zinc-300">預估重量 (kg)</Label>
                    <Input type="number" value={form.estimated_weight} onChange={e => setForm({ ...form, estimated_weight: Number(e.target.value) })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                  </div>
                </div>
                <div>
                  <Label className="text-zinc-300">模具供給</Label>
                  <Select value={form.mold_supply} onValueChange={val => setForm({ ...form, mold_supply: val as MoldSupply })}>
                    <SelectTrigger className="bg-zinc-700 border-zinc-600 text-zinc-100">
                      <SelectValue placeholder="選擇模具供給方式" />
                    </SelectTrigger>
                    <SelectContent className="bg-zinc-700 border-zinc-600">
                      {MOLD_SUPPLY_OPTIONS.map(opt => (
                        <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-zinc-300">模具型式</Label>
                  <Select value={form.mold_type} onValueChange={val => setForm({ ...form, mold_type: val as MoldType })}>
                    <SelectTrigger className="bg-zinc-700 border-zinc-600 text-zinc-100">
                      <SelectValue placeholder="選擇模具型式" />
                    </SelectTrigger>
                    <SelectContent className="bg-zinc-700 border-zinc-600">
                      {MOLD_TYPE_OPTIONS.map(opt => (
                        <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-zinc-300">帶入模具</Label>
                  <PatternAutocomplete
                    value={form.pattern_id}
                    onChange={(patternId, patternType) => {
                      if (patternType) {
                        setForm({ ...form, pattern_id: patternId, mold_type: patternType as MoldType });
                      } else {
                        setForm({ ...form, pattern_id: patternId === '__none__' ? '' : patternId });
                      }
                    }}
                    patterns={patternList}
                    onAddPattern={() => navigate('/mold-management')}
                  />
                </div>
                <div>
                  <Label className="text-zinc-300">熱處理</Label>
                  <Select value={form.heat_treatment} onValueChange={val => setForm({ ...form, heat_treatment: val as HeatTreatment })}>
                    <SelectTrigger className="bg-zinc-700 border-zinc-600 text-zinc-100">
                      <SelectValue placeholder="選擇熱處理方式" />
                    </SelectTrigger>
                    <SelectContent className="bg-zinc-700 border-zinc-600">
                      {HEAT_TREATMENT_OPTIONS.map(opt => (
                        <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-zinc-300">交期</Label>
                  <Input type="date" value={form.due_date} onChange={e => setForm({ ...form, due_date: e.target.value })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <div>
                  <Label className="text-zinc-300">備註</Label>
                  <Textarea value={form.remarks} onChange={e => setForm({ ...form, remarks: e.target.value })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <ImageUpload
                  label="模具照片"
                  images={form.mold_photos}
                  onChange={(imgs) => setForm({ ...form, mold_photos: imgs })}
                  icon={<Image className="w-4 h-4 text-blue-400" />}
                />
                <ImageUpload
                  label="圖面照片"
                  images={form.drawing_photos}
                  onChange={(imgs) => setForm({ ...form, drawing_photos: imgs })}
                  icon={<FileImage className="w-4 h-4 text-green-400" />}
                />
                <Button onClick={handleCreate} disabled={isSaving} className="w-full bg-amber-500 hover:bg-amber-600 text-zinc-900">{isSaving ? '儲存中...' : '建立'}</Button>
              </div>
            </DialogContent>
          </Dialog>
        </div>

        {/* Search & Filters */}
        <div className="space-y-3">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400" />
            <Input
              placeholder="搜尋工單號、客戶、品名..."
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              className="pl-10 bg-zinc-800 border-zinc-700 text-zinc-100 placeholder:text-zinc-500"
            />
          </div>
          <div className="flex flex-wrap gap-2 items-end">
            <div className="min-w-[170px]">
              <Label className="text-zinc-400 text-xs mb-1 block">工單編號排序</Label>
              <Select value={orderNoSort} onValueChange={value => setOrderNoSort(value as WorkOrderSort)}>
                <SelectTrigger aria-label="工單編號排序" className="bg-zinc-800 border-zinc-700 text-zinc-100 h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-zinc-800 border-zinc-700">
                  <SelectItem value="serialAsc" className="text-zinc-200">流水號升冪（小到大）</SelectItem>
                  <SelectItem value="serialDesc" className="text-zinc-200">流水號降冪（大到小）</SelectItem>
                  <SelectItem value="categoryAsc" className="text-zinc-200">客戶類別升冪（A → H）</SelectItem>
                  <SelectItem value="categoryDesc" className="text-zinc-200">客戶類別降冪（H → A）</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex-1 min-w-[140px]">
              <Label className="text-zinc-400 text-xs mb-1 block">客戶篩選</Label>
              <Select value={filterCustomer} onValueChange={setFilterCustomer}>
                <SelectTrigger className="bg-zinc-800 border-zinc-700 text-zinc-100 h-9">
                  <SelectValue placeholder="全部客戶" />
                </SelectTrigger>
                <SelectContent className="bg-zinc-800 border-zinc-700">
                  <SelectItem value="__all__" className="text-zinc-200">全部客戶</SelectItem>
                  {[...new Set(orders.map(o => o.customer))].filter(Boolean).sort().map(c => (
                    <SelectItem key={c} value={c} className="text-zinc-200">{c}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex-1 min-w-[120px]">
              <Label className="text-zinc-400 text-xs mb-1 block">狀態篩選</Label>
              <Select value={filterStatus} onValueChange={setFilterStatus}>
                <SelectTrigger className="bg-zinc-800 border-zinc-700 text-zinc-100 h-9">
                  <SelectValue placeholder="全部狀態" />
                </SelectTrigger>
                <SelectContent className="bg-zinc-800 border-zinc-700">
                  <SelectItem value="__all__" className="text-zinc-200">全部狀態</SelectItem>
                  <SelectItem value="待造模" className="text-zinc-200">待造模</SelectItem>
                  <SelectItem value="部分造模" className="text-zinc-200">部分造模</SelectItem>
                  <SelectItem value="造模中" className="text-zinc-200">造模中</SelectItem>
                  <SelectItem value="合模完成" className="text-zinc-200">合模完成</SelectItem>
                  <SelectItem value="部分澆注" className="text-zinc-200">部分澆注</SelectItem>
                  <SelectItem value="已澆注完成" className="text-zinc-200">已澆注完成</SelectItem>
                  <SelectItem value="已排程" className="text-zinc-200">已排程</SelectItem>
                  <SelectItem value="已出貨完成" className="text-zinc-200">已出貨完成</SelectItem>
                  <SelectItem value="已取消" className="text-zinc-200">已取消</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex-1 min-w-[130px]">
              <Label className="text-zinc-400 text-xs mb-1 block">起始日期</Label>
              <Input
                type="date"
                value={filterDateFrom}
                onChange={e => setFilterDateFrom(e.target.value)}
                className="bg-zinc-800 border-zinc-700 text-zinc-100 h-9"
              />
            </div>
            <div className="flex-1 min-w-[130px]">
              <Label className="text-zinc-400 text-xs mb-1 block">結束日期</Label>
              <Input
                type="date"
                value={filterDateTo}
                onChange={e => setFilterDateTo(e.target.value)}
                className="bg-zinc-800 border-zinc-700 text-zinc-100 h-9"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              className="border-zinc-600 text-zinc-300 hover:bg-zinc-700 h-9"
              onClick={() => { setFilterCustomer(''); setFilterStatus(''); setFilterDateFrom(''); setFilterDateTo(''); }}
            >
              清除篩選
            </Button>
          </div>
        </div>

        <p className="text-xs text-zinc-500">依工單編號中的流水號或客戶類別字母排序；同類別依流水號降冪，無法辨識排序欄位的編號列在最後。</p>
        {/* Orders List */}
        <div className="space-y-2">
          {filtered.length === 0 ? (
            <Card className="bg-zinc-800 border-zinc-700">
              <CardContent className="p-8 text-center text-zinc-400">尚無工單資料</CardContent>
            </Card>
          ) : (
            filtered.map(order => {
              const items = orderItems(order);
              const selectedItem = items.find(item => item.id === selectedItems[order.id]) || items[0];
              return (
              <Card key={order.id} className="bg-zinc-800 border-zinc-700">
                <CardContent className="p-3">
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 mb-1">
                        <Button type="button" size="sm" className="bg-zinc-700 text-zinc-100 hover:bg-zinc-600" aria-expanded={!collapsedOrders.has(order.id)} aria-controls={`order-details-${order.id}`} aria-label={`${collapsedOrders.has(order.id) ? '展開' : '收折'}工單 ${order.order_no}`} onClick={() => setCollapsedOrders(previous => { const next = new Set(previous); if (next.has(order.id)) next.delete(order.id); else next.add(order.id); return next; })}>{collapsedOrders.has(order.id) ? '展開' : '收折'}</Button>
                        <span className="font-mono text-sm font-semibold text-amber-400 break-all">{order.order_no}</span>
                        <span className={`text-xs px-2 py-0.5 rounded-full ${getDisplayStatus(order).cls}`}>{getDisplayStatus(order).label}</span>
                      </div>
                      <div className="grid grid-cols-2 md:grid-cols-5 items-center gap-x-3 gap-y-1 text-xs text-zinc-400">
                        <span className="min-w-0 break-words">客戶: <span className="text-zinc-200">{order.customer}</span></span>
                        <label className="min-w-0 flex items-center gap-1 col-span-2 md:col-span-1"><span className="shrink-0">品名（{items.length}）</span>
                          <select aria-label={`工單 ${order.order_no} 品名`} value={selectedItem.id} onChange={event => setSelectedItems(previous => ({ ...previous, [order.id]: event.target.value }))} className="w-full min-w-0 rounded border border-zinc-600 bg-zinc-700 px-1 py-1 text-zinc-100" title={selectedItem.product_name}>
                            {items.map((item, index) => <option key={item.id} value={item.id}>{item.line_no || index + 1} · {item.product_name}</option>)}
                          </select>
                        </label>
                        <span>所選材質: <span className="text-zinc-200">{selectedItem.material || '—'}</span></span>
                        <span>訂單總數量: <span className="text-zinc-200">{order.quantity}</span></span>
                        <span>交期: <span className="text-amber-300 font-medium">{order.due_date || '未設定'}</span></span>
                      </div>
                      <div id={`order-details-${order.id}`} hidden={collapsedOrders.has(order.id)}>
                      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-zinc-400 mt-1">
                        <span>廠內已排程: <span className="text-zinc-200">{getStartedQty(order.id)}</span></span>
                        <span>實際造模：{batches.filter(b=>b.work_order_id===order.id).reduce((n,b)=>n+(b.quantity_completed||0),0)} 件</span>
                        {(() => {
                          const p=workflowProgress?.find(r=>r.work_order_id===order.id);
                          return <span>{workflowProgress ? `未排程 ${Math.max(0,order.quantity-getStartedQty(order.id)-(p?.outsourced??0))} 件 · 已委外 ${p?.outsourced??0} 件 · 品檢已放行 ${p?.released??0} 件 · 已出貨 ${p?.shipped??0} 件` : '委外、放行與出貨待確認'}</span>;
                        })()}
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-3 gap-y-1 text-xs text-zinc-400 empty:hidden mt-1">
                        {!order.items?.length && order.estimated_weight > 0 && <span>預估重量: <span className="text-zinc-200">{order.estimated_weight}kg</span></span>}
                        {!order.items?.length && order.mold_supply && <span>模具供給: <span className="text-zinc-200">{order.mold_supply}</span></span>}
                        {!order.items?.length && order.mold_type && <span>模具型式: <span className="text-zinc-200">{order.mold_type}</span></span>}
                        {!order.items?.length && order.heat_treatment && <span>熱處理: <span className="text-zinc-200">{order.heat_treatment}</span></span>}
                      </div>
                      {!!order.items?.length && <div className="mt-1 space-y-1">{[selectedItem].map(item => {
                        const related = batches.filter(batch => batch.work_order_id === order.id && itemMatches(order, item, batch.work_order_item_id));
                        const started = related.reduce((sum,batch) => sum + batch.quantity_planned, 0);
                        const completed = related.reduce((sum,batch) => sum + batch.quantity_completed, 0);
                        return <div key={item.id} className="rounded border border-zinc-600 px-2 py-1.5 text-xs text-zinc-300">
                          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-x-3 gap-y-1 [&>span]:min-w-0 [&>span]:break-words">
                            <span className="text-amber-300">項次：{item.line_no || '—'}</span>
                            <span>品項數量：{item.quantity} 件</span>
                            <span>單重：{item.estimated_weight} kg／件</span>
                            <span>總重：{(item.quantity * item.estimated_weight).toLocaleString('zh-TW')} kg</span>
                            <span>可開工：{Math.max(0,item.quantity-started)} 件</span>
                            <span>未完成：{Math.max(0,item.quantity-completed)} 件</span>
                            <span>模具供給：{item.mold_supply || '—'}</span>
                            <span>模具型式：{item.mold_type || '—'}</span>
                            <span>熱處理：{item.heat_treatment || '—'}</span>
                            <span>組別：{item.group || '—'}</span>
                          </div>
                          {item.remarks && <p className="mt-1 whitespace-pre-wrap break-words">鑄件備註：{item.remarks}</p>}
                        </div>;
                      })}<div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-zinc-400"><span>訂貨日期：{order.order_date || '—'}</span><span className="min-w-0 break-words">送貨地址：{order.delivery_address || '—'}</span></div>{order.remarks && <p className="text-xs text-zinc-400 whitespace-pre-wrap">交貨備註：{order.remarks}</p>}</div>}
                      {/* Photo indicators */}
                      <div className="flex items-center gap-3 mt-1 empty:hidden">
                        {order.mold_photos && order.mold_photos.length > 0 && (
                          <button
                            onClick={() => setViewImages({ title: '模具照片', images: order.mold_photos })}
                            className="flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300"
                          >
                            <Image className="w-3 h-3" />模具 ({order.mold_photos.length})
                          </button>
                        )}
                        {order.drawing_photos && order.drawing_photos.length > 0 && (
                          <button
                            onClick={() => setViewImages({ title: '圖面照片', images: order.drawing_photos })}
                            className="flex items-center gap-1 text-xs text-green-400 hover:text-green-300"
                          >
                            <FileImage className="w-3 h-3" />圖面 ({order.drawing_photos.length})
                          </button>
                        )}
                      </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button variant="ghost" size="icon" onClick={() => order.items?.length ? setItemDialog({ mode: 'edit', order }) : setEditOrder({ ...order, mold_photos: order.mold_photos || [], drawing_photos: order.drawing_photos || [] })} className="text-zinc-400 hover:text-zinc-100">
                        <Edit className="w-4 h-4" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => handleDelete(order)} className="text-zinc-400 hover:text-red-400">
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
              );
            })
          )}
        </div>

        {/* Edit Dialog */}
        <Dialog open={!!editOrder} onOpenChange={(open) => !open && setEditOrder(null)}>
          <DialogContent className="bg-zinc-800 border-zinc-700 max-w-lg max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="text-zinc-100">編輯工單</DialogTitle>
            </DialogHeader>
            {editOrder && (
              <div className="space-y-3">
                <label className="text-sm text-zinc-300 block">工單編號（可手動修正）<Input aria-label="工單編號" value={editOrder.order_no} onChange={event => setEditOrder({ ...editOrder, order_no: event.target.value })} className="bg-zinc-700 border-zinc-600 text-zinc-100" /></label>
                <div>
                  <Label className="text-zinc-300">客戶</Label>
                  <CustomerAutocomplete
                    value={editOrder.customer}
                    onChange={(val) => setEditOrder({ ...editOrder, customer: val })}
                    customers={customers}
                    onCustomerCreated={customer => setCustomers(previous => [...previous.filter(row => row.id !== customer.id), customer])}
                  />
                </div>
                <div>
                  <Label className="text-zinc-300">品名</Label>
                  <Input value={editOrder.product_name} onChange={e => setEditOrder({ ...editOrder, product_name: e.target.value })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <div>
                  <Label className="text-zinc-300">材質</Label>
                  <Input value={editOrder.material} onChange={e => setEditOrder({ ...editOrder, material: e.target.value })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label className="text-zinc-300">數量</Label>
                    <Input type="number" value={editOrder.quantity} onChange={e => setEditOrder({ ...editOrder, quantity: Number(e.target.value) })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                  </div>
                  <div>
                    <Label className="text-zinc-300">預估重量 (kg)</Label>
                    <Input type="number" value={editOrder.estimated_weight || 0} onChange={e => setEditOrder({ ...editOrder, estimated_weight: Number(e.target.value) })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                  </div>
                </div>
                <div>
                  <Label className="text-zinc-300">模具供給</Label>
                  <Select value={editOrder.mold_supply || ''} onValueChange={val => setEditOrder({ ...editOrder, mold_supply: val as MoldSupply })}>
                    <SelectTrigger className="bg-zinc-700 border-zinc-600 text-zinc-100">
                      <SelectValue placeholder="選擇模具供給方式" />
                    </SelectTrigger>
                    <SelectContent className="bg-zinc-700 border-zinc-600">
                      {MOLD_SUPPLY_OPTIONS.map(opt => (
                        <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-zinc-300">模具型式</Label>
                  <Select value={editOrder.mold_type || ''} onValueChange={val => setEditOrder({ ...editOrder, mold_type: val as MoldType })}>
                    <SelectTrigger className="bg-zinc-700 border-zinc-600 text-zinc-100">
                      <SelectValue placeholder="選擇模具型式" />
                    </SelectTrigger>
                    <SelectContent className="bg-zinc-700 border-zinc-600">
                      {MOLD_TYPE_OPTIONS.map(opt => (
                        <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-zinc-300">帶入模具</Label>
                  <PatternAutocomplete
                    value={editOrder.pattern_id || ''}
                    onChange={(patternId, patternType) => {
                      if (patternType) {
                        setEditOrder({ ...editOrder, pattern_id: patternId, mold_type: patternType as MoldType });
                      } else {
                        setEditOrder({ ...editOrder, pattern_id: patternId === '__none__' ? '' : patternId });
                      }
                    }}
                    patterns={patternList}
                    onAddPattern={() => navigate('/mold-management')}
                  />
                </div>
                <div>
                  <Label className="text-zinc-300">熱處理</Label>
                  <Select value={editOrder.heat_treatment || ''} onValueChange={val => setEditOrder({ ...editOrder, heat_treatment: val as HeatTreatment })}>
                    <SelectTrigger className="bg-zinc-700 border-zinc-600 text-zinc-100">
                      <SelectValue placeholder="選擇熱處理方式" />
                    </SelectTrigger>
                    <SelectContent className="bg-zinc-700 border-zinc-600">
                      {HEAT_TREATMENT_OPTIONS.map(opt => (
                        <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-zinc-300">交期</Label>
                  <Input type="date" value={editOrder.due_date} onChange={e => setEditOrder({ ...editOrder, due_date: e.target.value })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <div>
                  <Label className="text-zinc-300">狀態</Label>
                  <Select value={editOrder.status} onValueChange={(val) => setEditOrder({ ...editOrder, status: val as WorkOrder['status'] })}>
                    <SelectTrigger className="bg-zinc-700 border-zinc-600 text-zinc-100">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-zinc-700 border-zinc-600">
                      <SelectItem value="Open">待造模</SelectItem>
                      <SelectItem value="Partial">部分造模</SelectItem>
                      <SelectItem value="In Progress">造模中</SelectItem>
                      <SelectItem value="Completed">已完成</SelectItem>
                      <SelectItem value="Cancelled">已取消</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-zinc-300">備註</Label>
                  <Textarea value={editOrder.remarks} onChange={e => setEditOrder({ ...editOrder, remarks: e.target.value })} className="bg-zinc-700 border-zinc-600 text-zinc-100" />
                </div>
                <ImageUpload
                  label="模具照片"
                  images={editOrder.mold_photos || []}
                  onChange={(imgs) => setEditOrder({ ...editOrder, mold_photos: imgs })}
                  icon={<Image className="w-4 h-4 text-blue-400" />}
                />
                <ImageUpload
                  label="圖面照片"
                  images={editOrder.drawing_photos || []}
                  onChange={(imgs) => setEditOrder({ ...editOrder, drawing_photos: imgs })}
                  icon={<FileImage className="w-4 h-4 text-green-400" />}
                />
                <Button onClick={handleUpdate} disabled={isSaving} className="w-full bg-amber-500 hover:bg-amber-600 text-zinc-900">{isSaving ? '儲存中...' : '更新'}</Button>
              </div>
            )}
          </DialogContent>
        </Dialog>

        {/* View Images Dialog */}
        <Dialog open={!!viewImages} onOpenChange={(open) => !open && setViewImages(null)}>
          <DialogContent className="bg-zinc-800 border-zinc-700 max-w-2xl">
            <DialogHeader>
              <DialogTitle className="text-zinc-100">{viewImages?.title}</DialogTitle>
            </DialogHeader>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 p-2">
              {viewImages?.images.map((img, idx) => (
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
