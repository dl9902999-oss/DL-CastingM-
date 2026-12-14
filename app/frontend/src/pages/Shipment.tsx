import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import AppLayout from '@/components/layout/AppLayout';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/AuthContext';
import { useSyncTrigger } from '@/hooks/useSyncedData';
import { QualityCommandRejected, confirmCloudShipment, createStockShipment, readVerifiedShipments, readVerifiedStock,
  type StockRow, type StockShipmentInput, type VerifiedShipment } from '@/lib/qualityWorkflow';

type Pending = {id:string; form:StockShipmentInput};
const empty = {entryId:'',quantity:0,date:''};
export default function Shipment() {
  const {user}=useAuth();
  const key=user?.id ? `mes-stock-shipping:v4:${user.id}` : null;
  const [shipments,setShipments]=useState<VerifiedShipment[]>([]);
  const [stock,setStock]=useState<StockRow[]>([]);
  const [form,setForm]=useState<StockShipmentInput>(empty);
  const [pending,setPending]=useState<Pending|null>(null);
  const [storageError,setStorageError]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  const lock=useRef(false), generation=useRef(0);
  const sync=useSyncTrigger();
  const reload=useCallback(async()=>{
    const version=++generation.current;
    try {
      const [rows,entries]=await Promise.all([readVerifiedShipments(),readVerifiedStock()]);
      if(version===generation.current){setShipments(rows);setStock(entries);setError('');}
    } catch(e) {
      if(version===generation.current){setShipments([]);setStock([]);setError(e instanceof Error ? e.message : '雲端查詢失敗');}
    }
  },[]);
  useEffect(()=>{void reload();return()=>{generation.current++;};},[reload,sync,key]);
  useEffect(()=>{
    setPending(null);setForm(empty);setStorageError(false);
    if(!key)return;
    try {
      const raw=localStorage.getItem(key);
      if(!raw)return;
      const p=JSON.parse(raw) as Pending;
      if(!p.id || !p.form?.entryId || !Number.isInteger(p.form.quantity) || !p.form.date)throw new Error();
      setPending(p);setForm(p.form);
    }catch{setStorageError(true);}
  },[key]);
  const selected=stock.find(row=>row.id===form.entryId);
  const submit=async()=>{
    if(lock.current || !key || storageError || error)return;
    if(!pending&&(!selected || !Number.isInteger(form.quantity) || form.quantity<1 || form.quantity>(selected.remaining??0) || !form.date))return;
    const request=pending??{id:crypto.randomUUID(),form};
    lock.current=true;setBusy(true);setNotice('');
    try {
      localStorage.setItem(key,JSON.stringify(request));
      setPending(request);
      await createStockShipment(request.form,request.id);
      localStorage.removeItem(key);setPending(null);setForm(empty);setNotice('雲端已確認出貨單');
      await reload();
    } catch(e) {
      if(e instanceof QualityCommandRejected){
        try{localStorage.removeItem(key);setPending(null);}catch{setStorageError(true);}
        await reload();
      }
      setNotice(e instanceof Error ? e.message : '尚未確認，請使用原請求核對');
    } finally {lock.current=false;setBusy(false);}
  };
  const ship=async(id:string)=>{
    if(lock.current)return;
    lock.current=true;setBusy(true);setNotice('');
    try{await confirmCloudShipment(id);setNotice('雲端已確認出貨');await reload();}
    catch(e){setNotice(e instanceof Error ? e.message : '確認結果不明，請重新讀取');}
    finally{lock.current=false;setBusy(false);}
  };
  return <AppLayout><main className="space-y-5 text-zinc-200">
    <header className="space-y-2"><h1 className="text-2xl font-bold">出貨管理</h1>
      <p>直接出貨請從品檢核可建立；庫存出貨只可使用已核可且有餘量的入庫批次。</p>
      <Link to="/quality" className="text-amber-400 underline">前往品質放行</Link>{' · '}
      <button className="text-sky-300 underline" onClick={()=>void reload()}>重新讀取</button>
    </header>
    {error&&<p role="alert" className="text-red-300">{error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {storageError&&<p role="alert">待確認紀錄無法讀取，請保留資料並由管理員核對。</p>}
    <section className="space-y-3 rounded border border-zinc-700 bg-zinc-800 p-4">
      <h2 className="font-semibold">從已核可庫存建立出貨單</h2>
      <fieldset disabled={busy||!!pending||!key} className="flex flex-wrap gap-3">
        <label>入庫批次 <select value={form.entryId} onChange={e=>setForm({...form,entryId:e.target.value,quantity:0})} className="bg-zinc-700">
          <option value="">選擇庫存</option>{stock.filter(r=>(r.remaining??0)>0 || r.id===form.entryId).map(r=><option key={r.id} value={r.id}>{r.batch_no} · {r.location} · 可用 {r.remaining} 件</option>)}</select></label>
        <label>出貨件數 <input type="number" min={1} step={1} max={selected?.remaining??undefined} value={form.quantity} onChange={e=>setForm({...form,quantity:Number(e.target.value)})} className="w-24 bg-zinc-700" /></label>
        <label>出貨日期 <input type="date" value={form.date} onChange={e=>setForm({...form,date:e.target.value})} className="bg-zinc-700" /></label>
      </fieldset>
      <Button disabled={busy||!!error||storageError||!key||(!pending&&(!selected||form.quantity<1||!form.date))} onClick={()=>void submit()}>{pending?'核對原出貨請求':'建立出貨單'}</Button>
    </section>
    {!error&&shipments.length===0&&<p>目前沒有出貨單</p>}
    {shipments.map(s=><article key={s.id} className="space-y-2 rounded border border-zinc-700 bg-zinc-800 p-4">
      <h2 className="font-semibold">{s.shipment_no} · {s.status==='Shipped'?'已出貨':'待出貨'}</h2>
      <p>{s.order_no} · {s.customer} · {s.batch_no||'批次待核對'} · {s.quantity} 件 · {s.ship_date}</p>
      {s.status==='Pending'&&((s.quality_job_id||s.warehouse_entry_id)?<Button disabled={busy||!!error} onClick={()=>void ship(s.id)}>確認已出貨</Button>:<p className="text-amber-300">舊單需先核對品檢與批次來源。</p>)}
    </article>)}
  </main></AppLayout>;
}
