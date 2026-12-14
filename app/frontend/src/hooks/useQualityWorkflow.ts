import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from '@/hooks/use-toast';
import { readQualityWorkflow, QualityCommandRejected, runQualityCommand, type WorkflowCommand, type WorkflowSnapshot } from '@/lib/qualityWorkflow';

interface PendingRequest {
  id: string;
  key: string;
  confirmed: boolean;
}

// 僅保存重試識別與原內容，不代表業務已成功，也不做背景送出。
function readPending(storageKey: string): PendingRequest | null {
  const raw = localStorage.getItem(storageKey);
  if (raw === null) return null;
  const record = JSON.parse(raw) as PendingRequest;
  if (!record || typeof record.id !== 'string' || !record.id || typeof record.key !== 'string'
    || typeof record.confirmed !== 'boolean') throw new Error('待確認請求紀錄損壞，請保留瀏覽器資料並由管理員核對，不可直接重建請求。');
  const command = JSON.parse(record.key) as WorkflowCommand;
  if (!command || !['start', 'save_draft', 'complete', 'approve', 'release', 'manufacture', 'return'].includes(command.action)) {
    throw new Error('待確認請求內容無效，請保留資料並由管理員核對。');
  }
  return record;
}

function commandKey(command: WorkflowCommand): string {
  return JSON.stringify(command, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const object = value as Record<string, unknown>;
      return Object.keys(object).sort().reduce<Record<string, unknown>>((sorted, key) => {
        sorted[key] = object[key];
        return sorted;
      }, {});
    }
    return value;
  });
}

export function useQualityWorkflow(trigger?: unknown) {
  const { user } = useAuth();
  const storageKey = user?.id ? `quality-workflow:pending:v4:${user.id}` : null;
  const [snapshot, setSnapshot] = useState<WorkflowSnapshot | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pendingRequest, setPendingRequest] = useState(false);
  const [manualDispositionCheck, setManualDispositionCheck] = useState(false);
  const [pendingNotice, setPendingNotice] = useState('');
  const lock = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(true);
  const currentOwner = useRef(storageKey);
  currentOwner.current = storageKey;

  const syncPending = useCallback(() => {
    try {
      const pending = storageKey ? readPending(storageKey) : null;
      setPendingRequest(!!pending);
      setManualDispositionCheck(false);
      setPendingNotice(pending ? pending.confirmed
        ? '上一筆已確認完成，但本機重試紀錄尚未清理；請按下「核對待確認請求」，勿重新建單。'
        : '上一筆操作結果尚未確認。重新讀取清單不代表成功；請以保存的原請求核對，勿更換內容。' : '');
    } catch {
      setPendingRequest(true);
      setManualDispositionCheck(true);
      setPendingNotice('無法讀取待確認請求紀錄，已阻止新請求；請保留瀏覽器資料並由管理員核對。');
    }
  }, [storageKey]);

  const reload = useCallback(async () => {
    const version = ++generation.current;
    setLoading(true);
    syncPending();
    try {
      const data = await readQualityWorkflow();
      if (data.actor_id !== user?.id) throw new Error('雲端員工身分不一致，請重新登入。');
      if (version !== generation.current) return false;
      setSnapshot(data);
      setError('');
      return true;
    } catch (err) {
      if (version !== generation.current) return false;
      setSnapshot(null);
      setError(err instanceof Error ? err.message : '清單讀取失敗，請重新讀取。');
      return false;
    } finally {
      if (version === generation.current) setLoading(false);
    }
  }, [syncPending, user?.id]);
  useEffect(() => {
    mounted.current = true;
    setSnapshot(null);
    void reload();
    const handleLocalChange = () => { void reload(); };
    window.addEventListener('storage', handleLocalChange);
    window.addEventListener('foundry-quality-workflow-changed', handleLocalChange);
    return () => {
      mounted.current = false;
      generation.current++;
      window.removeEventListener('storage', handleLocalChange);
      window.removeEventListener('foundry-quality-workflow-changed', handleLocalChange);
    };
  }, [reload, trigger]);

  const execute = async (command: WorkflowCommand, message: string, onConfirmed?: () => void) => {
    if (lock.current || !snapshot || error || loading || !storageKey) return false;
    lock.current = true;
    setBusy(true);
    const isCurrent = () => mounted.current && currentOwner.current === storageKey;
    try {
      const key = commandKey(command);
      let request = readPending(storageKey);
      if (request?.confirmed) {
        throw new Error('上一筆已確認完成，請先核對並清理待確認紀錄，勿重複建單。');
      }
      if (request && request.key !== key) {
        throw new Error('上一筆操作尚未確認，只能以原內容及原請求識別碼重試；重新讀取清單不會解除此保護。');
      }
      request ??= { key, id: crypto.randomUUID(), confirmed: false };
      localStorage.setItem(storageKey, JSON.stringify(request));
      if (readPending(storageKey)?.id !== request.id) throw new Error('無法保存重試識別碼，未送出操作。');
      syncPending();
      await runQualityCommand(JSON.parse(request.key) as WorkflowCommand, request.id);
      // 只在本機明確確認操作結果後清理識別碼，避免清理失敗時再次建立單據。
      let cleanupFailed = false;
      try {
        if (readPending(storageKey)?.id !== request.id) throw new Error('待確認紀錄已變更');
        localStorage.setItem(storageKey, JSON.stringify({ ...request, confirmed: true }));
        localStorage.removeItem(storageKey);
      } catch {
        cleanupFailed = true;
      }
      if (!isCurrent()) return true;
      syncPending();
      onConfirmed?.();
      const refreshed = await reload();
      if (isCurrent()) toast({
        title: refreshed ? message : `${message}，但清單未更新`,
        description: cleanupFailed ? '操作已確認完成，但重試紀錄清理失敗；請核對待確認請求，勿重新建單。'
          : refreshed ? undefined : '操作已完成，請勿重複送出；請重新讀取清單確認。',
      });
      return true;
    } catch (err) {
      if (isCurrent()) {
        if (err instanceof QualityCommandRejected) {
          try { localStorage.removeItem(storageKey); } catch { /* 保留重試保護 */ }
          await reload();
        }
        syncPending();
        toast({ title: '操作未確認完成', description: err instanceof Error ? err.message : '請保留內容並以原請求重試。', variant: 'destructive' });
      }
      return false;
    } finally {
      lock.current = false;
      if (isCurrent()) setBusy(false);
    }
  };

  const retryPending = async () => {
    if (lock.current || !storageKey || !snapshot || error || loading) return false;
    try {
      const request = readPending(storageKey);
      if (!request) return false;
      if (!request.confirmed) return await execute(JSON.parse(request.key) as WorkflowCommand, '原請求已確認完成');
      localStorage.removeItem(storageKey);
      syncPending();
      await reload();
      return true;
    } catch (err) {
      toast({ title: '待確認請求仍需核對', description: err instanceof Error ? err.message : '請保留瀏覽器資料。', variant: 'destructive' });
      return false;
    }
  };
  const reconcile = async () => {
    if (lock.current) return;
    await reload();
  };
  return { snapshot, error, busy, loading, pendingRequest, manualDispositionCheck, pendingNotice, retryPending, reload: reconcile, execute };
}
export type QualityWorkflowController = ReturnType<typeof useQualityWorkflow>;
