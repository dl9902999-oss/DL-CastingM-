import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import AppLayout from '@/components/layout/AppLayout';
import { useSyncTrigger } from '@/hooks/useSyncedData';
import { readVerifiedStock, type StockRow } from '@/lib/qualityWorkflow';

export default function WarehousePage() {
  const [entries, setEntries] = useState<StockRow[]>([]);
  const [error, setError] = useState('');
  const [loading,setLoading] = useState(true);
  const [refresh,setRefresh] = useState(0);
  const sync = useSyncTrigger();
  useEffect(() => {
    let current = true;
    setLoading(true);
    void readVerifiedStock().then(rows => {
      if(current){setEntries(rows);setError('');}
    }).catch((e:unknown) => {
      if(current){setEntries([]);setError(e instanceof Error ? e.message : '庫存讀取失敗');}
    }).finally(()=>{if(current)setLoading(false);});
    return () => { current = false; };
  }, [sync,refresh]);
  return <AppLayout><main className="space-y-5">
    <header className="space-y-2"><h1 className="text-2xl font-bold text-zinc-100">倉儲與入庫</h1>
      <p className="text-zinc-300">正式入庫由品質核可後建立。可用量已扣除預留及已出貨數量；未對帳舊單不列入。</p>
      <Link to="/quality" className="text-amber-400 underline">前往品質放行</Link>{' · '}
      <button onClick={()=>setRefresh(v=>v+1)} className="text-sky-300 underline">重新讀取</button>
    </header>
    {error ? <p role="alert" className="text-red-300">{error}</p> : loading ? <p role="status">讀取正式庫存中…</p> : entries.length===0 ? <p>尚無入庫資料</p> :
      <div className="grid gap-3 md:grid-cols-2">{entries.map(row=><article key={row.id} className="rounded border border-zinc-700 bg-zinc-800 p-4 text-zinc-200">
        <h2 className="font-semibold">{row.batch_no || '缺少批號'} · {row.product_name || '品名待核對'}</h2>
        <p>工單 {row.order_no || '待核對'} · 庫位 {row.location}</p>
        <p>入庫 {row.quantity} 件 · {row.remaining===null ? '舊單未對帳' : `可用 ${row.remaining} 件`}</p>
      </article>)}</div>}
  </main></AppLayout>;
}
