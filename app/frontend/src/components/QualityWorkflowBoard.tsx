import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { ClipboardCheck, Flame, Factory, RefreshCw, ArrowRight } from 'lucide-react';
import type { QualityWorkflowController } from '@/hooks/useQualityWorkflow';
import { pendingQualitySources, qualityStartCommand, qualityJobsForList, type QualityJobList, type QualityJob, type QualitySource, type OutsourceKind } from '@/lib/qualityWorkflow';

export function WorkflowStatus({ workflow }: { workflow: QualityWorkflowController }) {
  return <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-700 bg-zinc-800 p-3">
    <div className="space-y-2"><p role={workflow.error ? 'alert' : 'status'} className={workflow.error ? 'text-sm text-amber-300' : 'text-sm text-zinc-400'}>
      {workflow.error || (workflow.loading ? '正在讀取最新流程…' : '品質與委外採雲端共用；核可後仍需選擇去向，不會自動建立單據。')}
    </p>{workflow.pendingNotice && <p role="alert" className="text-sm text-amber-300">{workflow.pendingNotice}</p>}</div>
    <div className="flex flex-wrap gap-2">
      {workflow.pendingRequest && !workflow.manualDispositionCheck && <Button disabled={workflow.busy || workflow.loading || !!workflow.error} onClick={() => void workflow.retryPending()} className="bg-amber-500 text-zinc-950 hover:bg-amber-400">核對待確認操作</Button>}
      {workflow.manualDispositionCheck && <span className="text-xs text-amber-200">去向單須先人工核對；系統已停用重送</span>}
      <Button disabled={workflow.busy || workflow.loading} onClick={() => void workflow.reload()} className="bg-zinc-700 text-white hover:bg-zinc-600"><RefreshCw className="mr-2 h-4 w-4" />重新讀取</Button>
    </div>
  </div>;
}

function SourceInfo({ row }: { row: QualitySource }) {
  return <div className="min-w-0 flex-1"><p className="font-mono text-sm text-amber-300 break-all">{row.source_no}</p>
    <p className="mt-2 font-medium text-zinc-100">{row.product_name || '未填品名'} <span className="ml-2 text-sm text-zinc-400">{row.quantity} 件</span></p>
    <p className="mt-1 text-xs text-zinc-400">{row.order_no} · {row.customer || '未填客戶'} · {row.material || '未填材質'}</p>
    {row.source_kind === 'CASTING' && <div className="mt-2 space-y-1 text-xs" aria-label="澆注爐次追蹤">
      <p className="text-orange-200">澆注爐次</p>
      {row.pouring_heats?.length ? row.pouring_heats.map(heat => <p key={heat.melt_id} className="break-words text-zinc-300">
        {heat.melt_no || `熔解資料未對應（${heat.melt_id}）`} · 爐號 {heat.furnace_no || '未登錄'} · 累計爐次 {heat.heat_sequence ?? '未登錄'} · 澆注 {heat.quantity} 件
      </p>) : <p className="text-amber-200">尚無可追蹤的澆注爐次來源</p>}
    </div>}
  </div>;
}

export default function QualityWorkflowBoard({ workflow, onInspect, onCompleted }: {
  workflow: QualityWorkflowController; onInspect: (job: QualityJob) => void; onCompleted: (job: QualityJob) => void;
}) {
  const [tab, setTab] = useState<'pending' | QualityJobList>('pending');
  const [approval, setApproval] = useState<QualityJob | null>(null);
  const [routingJob, setRoutingJob] = useState<QualityJob | null>(null);
  const [destination, setDestination] = useState<'WAREHOUSE' | 'SHIPMENT' | 'OUTSOURCE'>('WAREHOUSE');
  const [location, setLocation] = useState('');
  const [shipDate, setShipDate] = useState('');
  const [supplier, setSupplier] = useState('');
  const [kind, setKind] = useState<OutsourceKind>('MACHINING');
  const snapshot = workflow.snapshot;
  const pending = snapshot ? pendingQualitySources(snapshot) : [];
  const jobs = snapshot?.jobs || [];
  const blocked = workflow.busy || workflow.loading || !!workflow.error || !snapshot;
  const visibleJobs = tab === 'pending' ? [] : qualityJobsForList(jobs, tab);
  const openRouting = (job: QualityJob) => {
    setRoutingJob(job); setDestination('WAREHOUSE'); setLocation(''); setShipDate(''); setSupplier(''); setKind('MACHINING');
  };
  const approve = async () => {
    if (!approval || approval.stage !== 'COMPLETED') return;
    await workflow.execute({ action: 'approve', job_id: approval.id }, '已核可，稍後可在已核可清單選擇去向', () => {
      setApproval(null); setTab('approved');
    });
  };
  const routeApprovedJob = async () => {
    if (!routingJob || routingJob.stage !== 'APPROVED') return;
    await workflow.execute({ action: 'release', job_id: routingJob.id, destination,
      ...(destination === 'WAREHOUSE' ? { location: location.trim() } : destination === 'SHIPMENT' ? { ship_date: shipDate } : { kind, supplier: supplier.trim() }),
    }, '已建立對應單據', () => setRoutingJob(null));
  };
  const routingValid = destination === 'WAREHOUSE' ? !!location.trim() : destination === 'SHIPMENT' ? !!shipDate : !!supplier.trim();
  const tabs = [
    { key: 'pending', label: '待檢驗', hint: '已澆注／委外回廠', count: pending.length },
    { key: 'progress', label: '檢驗中', hint: '保存照片與數據，可續編', count: qualityJobsForList(jobs, 'progress').length },
    { key: 'completed', label: '檢驗完成', hint: '待核可', count: qualityJobsForList(jobs, 'completed').length },
    { key: 'approved', label: '已核可', hint: '核可後再選擇去向', count: qualityJobsForList(jobs, 'approved').length },
  ] as const;

  return <section className="space-y-4" aria-label="品質作業流程">
    <WorkflowStatus workflow={workflow} />
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4" role="tablist" aria-label="檢驗階段">
      {tabs.map(({ key, label, hint, count }) => <button key={key} role="tab" aria-selected={tab === key} onClick={() => setTab(key)} className={`rounded-lg border p-4 text-left ${tab === key ? 'border-amber-500 bg-amber-500/10 text-amber-200' : 'border-zinc-700 bg-zinc-800 text-zinc-300'}`}>
        <span className="text-sm">{label}</span><strong className="mt-2 block text-2xl">{snapshot ? count : '—'}</strong><span className="mt-2 block text-xs">{hint}</span>
      </button>)}
    </div>
    {tab === 'pending' ? <div className="grid gap-4 xl:grid-cols-2">
      {(['CASTING', 'OUTSOURCE'] as const).map(source => <section key={source} className="rounded-xl border border-zinc-700 bg-zinc-800/50">
        <header className="flex items-center gap-2 border-b border-zinc-700 p-4">{source === 'CASTING' ? <Flame className="h-5 w-5 text-orange-400" /> : <Factory className="h-5 w-5 text-blue-400" />}<h2 className="font-semibold text-zinc-100">{source === 'CASTING' ? '已澆注' : '委外回廠'}</h2><span className="ml-auto text-sm text-zinc-400">待檢驗</span></header>
        <div className="divide-y divide-zinc-700">{pending.filter(row => row.source_kind === source).map(row => <article key={row.source_id} className="flex flex-wrap items-center gap-4 p-4"><div className="min-w-0 flex-1"><SourceInfo row={row} />{row.blocked_reason ? <p role="alert" className="mt-2 text-sm text-amber-300">{row.blocked_reason}</p> : <p className="mt-2 text-xs text-zinc-400">累計來源 {row.total_quantity} 件 · 已分配 {row.allocated_quantity} 件 · 本次待檢 {row.quantity} 件</p>}</div><Button disabled={blocked || !!row.blocked_reason || row.allocated_quantity === null || row.quantity <= 0} onClick={() => void workflow.execute(qualityStartCommand(row), '已移入檢驗中', () => setTab('progress'))} className="bg-amber-500 text-zinc-950 hover:bg-amber-400">開始檢驗<ArrowRight className="ml-2 h-4 w-4" /></Button></article>)}
          {!pending.some(row => row.source_kind === source) && <p className="p-8 text-center text-sm text-zinc-400">{snapshot ? '目前沒有待檢驗項目' : '資料尚未載入'}</p>}
        </div>
      </section>)}
    </div> : <div className="space-y-3">{visibleJobs.map(job => <article key={job.id} className="flex flex-wrap items-center gap-4 rounded-lg border border-zinc-700 bg-zinc-800 p-4">
      <SourceInfo row={job} /><span className="text-xs text-zinc-400">{job.source_kind === 'CASTING' ? '已澆注' : '委外回廠'}</span>
      {job.stage === 'IN_PROGRESS' ? <>
        <div className="text-xs text-zinc-300">{job.draft_updated_at ? <><p>進度已保存 · {job.draft.attachments?.length || 0} 張照片</p><p className="mt-1">{new Date(job.draft_updated_at).toLocaleString('zh-TW')}</p></> : '尚未保存檢驗內容'}</div>
        <Button disabled={blocked} onClick={() => onInspect(job)} className="bg-blue-600 text-white hover:bg-blue-500"><ClipboardCheck className="mr-2 h-4 w-4" />{job.draft_updated_at ? '繼續檢驗' : '填寫檢驗'}</Button>
      </> : <>
        <span className={job.result === 'FAIL' ? 'text-red-300' : 'text-green-300'}>{job.result === 'PASS' ? '合格' : job.result === 'CONDITIONAL' ? '條件放行' : '不合格'} · {job.pass_quantity} 件</span>
        <Button disabled={blocked} onClick={() => onCompleted(job)} className="bg-zinc-700 text-white hover:bg-zinc-600">檢驗詳情</Button>
        {job.stage === 'COMPLETED' && snapshot?.can_approve && job.submitted_by && job.submitted_by !== snapshot.actor_id && <Button disabled={blocked || !['PASS', 'CONDITIONAL'].includes(job.result || '') || job.pass_quantity <= 0} onClick={() => setApproval(job)} className="bg-amber-500 text-zinc-950 hover:bg-amber-400">核可</Button>}
        {job.stage === 'APPROVED' && <><span className="text-sm text-amber-200">已核可・待選去向</span><Button disabled={blocked} onClick={() => openRouting(job)} className="bg-amber-500 text-zinc-950 hover:bg-amber-400">選擇去向</Button></>}
        {job.stage === 'RELEASED' && <span className="text-sm text-amber-200">已轉{job.destination === 'WAREHOUSE' ? '入庫' : job.destination === 'SHIPMENT' ? '出貨' : '委外'}</span>}
      </>}
    </article>)}{visibleJobs.length === 0 && <p className="rounded-lg border border-dashed border-zinc-700 p-10 text-center text-zinc-400">{snapshot ? '目前沒有此階段項目' : '資料尚未載入'}</p>}</div>}

    <Dialog open={!!approval} onOpenChange={open => { if (!open && !workflow.busy) setApproval(null); }}>
      <DialogContent className="border-zinc-700 bg-zinc-800 text-zinc-100"><DialogHeader><DialogTitle>確認核可檢驗</DialogTitle></DialogHeader>
        <p className="text-sm text-zinc-300">{approval?.product_name} · 合格 {approval?.pass_quantity} 件。核可後移入「已核可」清單，不會建立入庫、出貨或委外單，之後可另行選擇去向。</p>
        <DialogFooter><Button disabled={workflow.busy} onClick={() => setApproval(null)} className="bg-zinc-700 text-white">取消</Button><Button disabled={blocked} onClick={() => void approve()} className="bg-amber-500 text-zinc-950 hover:bg-amber-400">{workflow.busy ? '處理中…' : '確認核可'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={!!routingJob} onOpenChange={open => { if (!open && !workflow.busy) setRoutingJob(null); }}>
      <DialogContent className="border-zinc-700 bg-zinc-800 text-zinc-100"><DialogHeader><DialogTitle>已核可・選擇去向</DialogTitle></DialogHeader>
        <p className="text-sm text-zinc-300">{routingJob?.product_name} · 合格 {routingJob?.pass_quantity} 件。整筆合格數量只建立一個去向單據；取消不影響核可狀態。</p>
        <fieldset disabled={workflow.busy} className="space-y-4">
          <label className="block space-y-2 text-sm">去向<select className="block w-full rounded border border-zinc-600 bg-zinc-700 p-2" value={destination} onChange={e => setDestination(e.target.value as typeof destination)}><option value="WAREHOUSE">入庫</option><option value="OUTSOURCE">委外製程</option><option value="SHIPMENT">直接出貨（不強制入庫）</option></select></label>
          {destination === 'WAREHOUSE' && <label className="block text-sm">庫位<Input value={location} onChange={e => setLocation(e.target.value)} className="mt-2 border-zinc-600 bg-zinc-700" /></label>}
          {destination === 'SHIPMENT' && <label className="block text-sm">出貨日期<Input type="date" value={shipDate} onChange={e => setShipDate(e.target.value)} className="mt-2 border-zinc-600 bg-zinc-700" /></label>}
          {destination === 'OUTSOURCE' && <><label className="block text-sm">製程<select value={kind} onChange={e => setKind(e.target.value as OutsourceKind)} className="mt-2 block w-full rounded border border-zinc-600 bg-zinc-700 p-2"><option value="MACHINING">委外加工</option><option value="HEAT_TREATMENT">委外熱處理</option></select></label><label className="block text-sm">委外廠商<Input value={supplier} onChange={e => setSupplier(e.target.value)} className="mt-2 border-zinc-600 bg-zinc-700" /></label><p className="text-xs text-zinc-400">回廠後會再次進入品質檢驗，不直接放行。</p></>}
        </fieldset>
        <DialogFooter><Button disabled={workflow.busy} onClick={() => setRoutingJob(null)} className="bg-zinc-700 text-white">稍後選擇</Button><Button disabled={blocked || !routingValid} onClick={() => void routeApprovedJob()} className="bg-amber-500 text-zinc-950 hover:bg-amber-400">{workflow.busy ? '處理中…' : '確認去向並建立單據'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </section>;
}
