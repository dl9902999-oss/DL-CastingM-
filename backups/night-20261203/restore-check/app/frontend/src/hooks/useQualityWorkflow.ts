import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from '@/hooks/use-toast';
import { readQualityWorkflow, runQualityCommand, type WorkflowCommand, type WorkflowSnapshot } from '@/lib/qualityWorkflow';

export function useQualityWorkflow(trigger?: unknown) {
  const [snapshot, setSnapshot] = useState<WorkflowSnapshot | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const lock = useRef(false);
  const request = useRef<{ key: string; id: string } | null>(null);
  const generation = useRef(0);
  const reload = useCallback(async () => {
    const version = ++generation.current;
    setLoading(true);
    try {
      const data = await readQualityWorkflow();
      if (version !== generation.current) return false;
      setSnapshot(data);
      setError('');
      return true;
    } catch (err) {
      if (version === generation.current) setError(err instanceof Error ? err.message : '清單讀取失敗，請重新讀取。');
      return false;
    } finally {
      if (version === generation.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void reload();
    return () => { generation.current++; };
  }, [reload, trigger]);

  const execute = async (command: WorkflowCommand, message: string, onConfirmed?: () => void) => {
    if (lock.current || !snapshot || error || loading) return false;
    lock.current = true;
    setBusy(true);
    try {
      const key = JSON.stringify(command);
      if (request.current && request.current.key !== key) {
        throw new Error('上一筆操作尚未確認，請先以原內容重試或重新讀取核對，勿更換內容重送。');
      }
      request.current ??= { key, id: crypto.randomUUID() };
      await runQualityCommand(command, request.current.id);
      request.current = null;
      onConfirmed?.();
      const refreshed = await reload();
      toast({ title: refreshed ? message : `${message}，但清單未更新`, description: refreshed ? undefined : '操作已完成，請勿重複送出；請重新讀取清單確認。' });
      return true;
    } catch (err) {
      toast({ title: '操作未確認完成', description: err instanceof Error ? err.message : '請保留內容並重試。', variant: 'destructive' });
      return false;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const reconcile = async () => {
    if (lock.current) return;
    if (await reload()) request.current = null;
  };
  return { snapshot, error, busy, loading, reload: reconcile, execute };
}
export type QualityWorkflowController = ReturnType<typeof useQualityWorkflow>;
