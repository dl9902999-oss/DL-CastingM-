import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Factory, Plus, ArrowLeftRight, Search } from 'lucide-react';
import AppLayout from '@/components/layout/AppLayout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { WorkflowStatus } from '@/components/QualityWorkflowBoard';
import { useQualityWorkflow } from '@/hooks/useQualityWorkflow';
import { useSyncTrigger } from '@/hooks/useSyncedData';
import { orderItems } from '@/lib/workOrderItems';
import { outsourceLabels, type OutsourceKind, type OutsourceOrder } from '@/lib/qualityWorkflow';

export default function Outsourcing() {
  const workflow = useQualityWorkflow(useSyncTrigger());
  const [tab, setTab] = useState<OutsourceKind>('MACHINING');
  const [open, setOpen] = useState(false);
  const [returnQuantity,setReturnQuantity] = useState(0);
  const [returning, setReturning] = useState<OutsourceOrder | null>(null);
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'SENT' | 'RETURNED'>('ALL');
  const [query, setQuery] = useState('');
  const [form, setForm] = useState({ work_order_id: '', work_order_item_id: '', quantity: 1, supplier: '' });
  const orders = workflow.snapshot?.orders || [];
  const selected = orders.find(order => order.id === form.work_order_id);
  const items = selected ? orderItems(selected) : [];
  const allRows = workflow.snapshot?.outsourcing || [];
  const categoryRows = allRows.filter(row => row.kind === tab);
  const normalizedQuery = query.trim().toLocaleLowerCase('zh-Hant');
  const rows = categoryRows.filter(row => {
    const matchesStatus = statusFilter === 'ALL' || row.status === statusFilter;
    const searchable = [row.outsource_no, row.order_no, row.customer, row.product_name, row.material, row.supplier]
      .join(' ').toLocaleLowerCase('zh-Hant');
    return matchesStatus && (!normalizedQuery || searchable.includes(normalizedQuery));
  }).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const blocked = workflow.busy || workflow.loading || !!workflow.error || !workflow.snapshot;
  const submit = async () => {
    await workflow.execute({ action: 'manufacture', ...form, supplier: form.supplier.trim() }, '委外製造單已建立', () => {
      setOpen(false); setForm({ work_order_id: '', work_order_item_id: '', quantity: 1, supplier: '' }); setTab('MANUFACTURING');
    });
  };
  return <AppLayout><main className="space-y-6 text-zinc-100">
    <header className="flex flex-wrap items-center justify-between gap-4"><div><p className="mb-2 text-xs tracking-widest text-amber-400">生產流程 / 廠外作業</p><h1 className="flex items-center gap-2 text-2xl font-bold"><Factory className="h-6 w-6 text-amber-400" />委外製程</h1><p className="mt-2 text-sm text-zinc-400">加工、熱處理與委外製造統一追蹤，回廠後一律送品質檢驗。</p><p className="mt-1 text-xs text-amber-300">委外單與每批實到紀錄在雲端共用。</p></div>
      <Button disabled={blocked} onClick={() => setOpen(true)} className="bg-amber-500 text-zinc-950 hover:bg-amber-400"><Plus className="mr-2 h-4 w-4" />從工單建立委外製造</Button>
    </header>
    <WorkflowStatus workflow={workflow} />
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3" role="tablist" aria-label="委外類別">{(Object.keys(outsourceLabels) as OutsourceKind[]).map(kind => <button key={kind} role="tab" aria-selected={kind === tab} onClick={() => setTab(kind)} className={`rounded-xl border p-4 text-left ${kind === tab ? 'border-amber-500 bg-amber-500/10 text-amber-200' : 'border-zinc-700 bg-zinc-800 text-zinc-300'}`}><span className="font-semibold">{outsourceLabels[kind]}</span><p className="mt-1 text-xs text-zinc-400">{kind === 'MANUFACTURING' ? '直接關聯工單品項，不經廠內造模' : '由檢驗完成項目核可轉入'}</p><strong className="mt-3 block text-2xl">{workflow.snapshot ? categoryRows.length : '—'}</strong></button>)}</div>
    <div className="grid gap-3 sm:grid-cols-3" aria-label="委外狀態總覽">
      {([['ALL', '全部委外', categoryRows.length], ['SENT', '委外中', categoryRows.filter(row => row.status === 'SENT').length], ['RETURNED', '已全數回廠', categoryRows.filter(row => row.status === 'RETURNED').length]] as const).map(([key, label, count]) => <button key={key} type="button" aria-pressed={statusFilter === key} onClick={() => setStatusFilter(key)} className={`rounded-xl border p-4 text-left ${statusFilter === key ? 'border-blue-400 bg-blue-500/10' : 'border-zinc-700 bg-zinc-800'}`}><span className="text-sm text-zinc-300">{label}</span><strong className="mt-2 block text-2xl">{workflow.snapshot ? count : '—'}</strong></button>)}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold">{outsourceLabels[tab]}清單</h2><Link to="/quality" className="text-sm text-amber-300 underline underline-offset-4">前往品質檢驗核可加工／熱處理</Link></div>
    <label className="relative block"><span className="sr-only">搜尋委外單</span><Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" /><Input value={query} onChange={event => setQuery(event.target.value)} placeholder="搜尋單號、工單、客戶、品名或廠商" className="border-zinc-600 bg-zinc-800 pl-9" /></label>
    <div className="space-y-3">{rows.map(row => <article key={row.id} className="flex flex-wrap items-center gap-5 rounded-xl border border-zinc-700 bg-zinc-800 p-5"><div className="min-w-0 flex-1"><p className="break-all font-mono text-xs text-amber-300">{row.outsource_no}</p><h3 className="mt-2 font-semibold">{row.product_name} <span className="ml-2 text-sm font-normal text-zinc-400">{row.quantity} 件</span></h3><p className="mt-2 text-sm text-zinc-400">{row.order_no} · {row.customer} · {row.material}</p><p className="mt-1 text-sm text-zinc-300">委外廠商：{row.supplier}</p><p className="mt-1 text-xs text-zinc-500">建立：{new Date(row.created_at).toLocaleString('zh-TW')}</p></div>
      <div className="text-sm"><span className={`rounded-full px-3 py-1 ${row.status === 'SENT' ? 'bg-blue-500/15 text-blue-300' : 'bg-green-500/15 text-green-300'}`}>{row.status === 'SENT' ? '委外中' : '已全數回廠'}</span><p>實到 {row.returned_quantity} / {row.quantity} 件</p>{row.receipts.map(r=><p key={r.id} className="text-xs text-zinc-400">{r.receipt_no} · {r.quantity} 件</p>)}{row.returned_at && <p className="mt-2 text-xs text-zinc-400">{new Date(row.returned_at).toLocaleDateString('zh-TW')}</p>}</div>
      {row.status === 'SENT' ? <Button disabled={blocked} onClick={() => {setReturnQuantity(0);setReturning(row);}} className="bg-zinc-700 text-white hover:bg-zinc-600"><ArrowLeftRight className="mr-2 h-4 w-4" />登記回廠</Button> : <Link className="text-sm text-amber-300 underline" to="/quality">查看待檢驗流程</Link>}
    </article>)}{rows.length === 0 && <div className="rounded-xl border border-dashed border-zinc-700 p-12 text-center text-zinc-400">{workflow.snapshot ? normalizedQuery || statusFilter !== 'ALL' ? '沒有符合條件的委外單' : '目前沒有此類委外單' : '委外清單尚未載入，請確認員工登入資料並重新讀取'}</div>}</div>
    <Dialog open={open} onOpenChange={next => { if (!workflow.busy) setOpen(next); }}><DialogContent className="border-zinc-700 bg-zinc-800 text-zinc-100"><DialogHeader><DialogTitle>從工單建立委外製造</DialogTitle></DialogHeader><p className="text-sm text-zinc-400">可安排尚未進入廠內造模的工單數量，回廠後須先檢驗。</p>
      <label className="text-sm">工單<select value={form.work_order_id} onChange={e => setForm({ ...form, work_order_id: e.target.value, work_order_item_id: '' })} className="mt-2 block w-full rounded border border-zinc-600 bg-zinc-700 p-2"><option value="">選擇工單</option>{orders.map(order => <option key={order.id} value={order.id}>{order.order_no} · {order.customer}</option>)}</select></label>
      <label className="text-sm">品項<select value={form.work_order_item_id} onChange={e => setForm({ ...form, work_order_item_id: e.target.value })} className="mt-2 block w-full rounded border border-zinc-600 bg-zinc-700 p-2"><option value="">選擇品項</option>{items.map(item => <option key={item.id} value={item.id}>{item.line_no} · {item.product_name} · 訂單 {item.quantity} 件</option>)}</select></label>
      <label className="text-sm">委外數量<Input type="number" min={1} step={1} value={form.quantity} onChange={e => setForm({ ...form, quantity: Number(e.target.value) })} className="mt-2 border-zinc-600 bg-zinc-700" /></label>
      <label className="text-sm">委外廠商<Input value={form.supplier} onChange={e => setForm({ ...form, supplier: e.target.value })} className="mt-2 border-zinc-600 bg-zinc-700" /></label>
      <DialogFooter><Button disabled={workflow.busy} onClick={() => setOpen(false)} className="bg-zinc-700 text-white">取消</Button><Button disabled={blocked || !form.work_order_item_id || !form.supplier.trim() || !Number.isInteger(form.quantity) || form.quantity < 1} onClick={() => void submit()} className="bg-amber-500 text-zinc-950 hover:bg-amber-400">{workflow.busy ? '建立中…' : '建立委外製造單'}</Button></DialogFooter>
    </DialogContent></Dialog>
    <Dialog open={!!returning} onOpenChange={next => { if (!next && !workflow.busy) setReturning(null); }}><DialogContent className="border-zinc-700 bg-zinc-800 text-zinc-100"><DialogHeader><DialogTitle>確認委外回廠</DialogTitle></DialogHeader><p>{returning?.product_name} · 尚未回廠 {returning ? returning.quantity-returning.returned_quantity : 0} 件</p><label>本次實到件數 <Input type="number" min={1} step={1} value={returnQuantity} onChange={e=>setReturnQuantity(Number(e.target.value))}/></label><p className="text-sm text-zinc-400">每次實到建立獨立回廠批號，再送品檢。</p><DialogFooter><Button disabled={workflow.busy} onClick={() => setReturning(null)} className="bg-zinc-700 text-white">取消</Button><Button disabled={blocked || !returning || !Number.isInteger(returnQuantity) || returnQuantity<1 || returnQuantity>returning.quantity-returning.returned_quantity} onClick={() => returning && void workflow.execute({ action: 'return', outsource_id: returning.id, quantity:returnQuantity }, '回廠已登記，已列入委外待檢驗', () => setReturning(null))} className="bg-amber-500 text-zinc-950 hover:bg-amber-400">確認回廠並送檢</Button></DialogFooter></DialogContent></Dialog>
  </main></AppLayout>;
}
