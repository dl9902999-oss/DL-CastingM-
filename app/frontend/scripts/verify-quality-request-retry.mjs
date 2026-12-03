import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const before = process.argv.includes('--before');
const evidence = process.env.QUALITY_TEST_OUTPUT || '../../work/local-fix-20261203/';
mkdirSync(evidence, { recursive: true });
const code = ts.transpileModule(readFileSync('src/hooks/useQualityWorkflow.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const command = { action: 'manufacture', work_order_id: 'w', work_order_item_id: 'i', quantity: 2, supplier: '廠商' };
const snapshot = { contract_version: 2, sources: [], jobs: [], outsourcing: [], orders: [] };
let assertions = 0;
const equal = (actual, expected, label) => { assert.equal(actual, expected, label); assertions++; };
function harness() {
  const storage = new Map(), committed = new Map(), calls = [], messages = [];
  let owner = 'user-a', uuid = 0, lost = true, readFails = false, storageFails = false, removeFails = false, deferred;
  const localStorage = {
    getItem: key => { if (storageFails) throw Error('storage blocked'); return storage.get(key) ?? null; },
    setItem: (key, value) => { if (storageFails) throw Error('storage blocked'); storage.set(key, value); },
    removeItem: key => { if (removeFails) throw Error('remove blocked'); storage.delete(key); },
  };
  function mount() {
    let slots = [], cursor = 0, effects = [], cleanup;
    const react = {
      useState: initial => { const i = cursor++; if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial; return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }]; },
      useRef: initial => { const i = cursor++; if (!(i in slots)) slots[i] = { current: initial }; return slots[i]; },
      useCallback: fn => fn, useEffect: fn => effects.push(fn),
    };
    const deps = {
      react,
      '@/contexts/AuthContext': { useAuth: () => ({ user: owner ? { id: owner } : null }) },
      '@/hooks/use-toast': { toast: message => messages.push(message) },
      '@/lib/qualityWorkflow': {
        readQualityWorkflow: async () => { if (readFails) throw Error('清單失敗'); return snapshot; },
        runQualityCommand: async (value, id) => {
          calls.push({ command: JSON.parse(JSON.stringify(value)), id });
          if (value.quantity > 10) {
            const rejection = new Error('超過可安排數量');
            rejection.name = 'QualityCommandRejected';
            throw rejection;
          }
          const key = JSON.stringify(value);
          if (committed.has(id)) assert.equal(committed.get(id), key);
          else committed.set(id, key);
          if (deferred) await deferred;
          if (lost) throw Error('回覆遺失');
          return { id: `order-${id}` };
        },
      },
    };
    const context = vm.createContext({ exports: {}, Error, console, localStorage, crypto: { randomUUID: () => `request-${++uuid}` }, require: name => { assert.ok(name in deps, name); return deps[name]; } });
    vm.runInContext(code, context);
    const render = () => { cursor = 0; effects = []; return context.exports.useQualityWorkflow(); };
    return { render, async init() { render(); cleanup = effects[0](); await new Promise(resolve => setImmediate(resolve)); return render(); }, unmount() { cleanup?.(); } };
  }
  return { mount, storage, committed, calls, messages, setOwner: value => { owner = value; }, setLost: value => { lost = value; }, setReadFails: value => { readFails = value; }, setStorageFails: value => { storageFails = value; }, setRemoveFails: value => { removeFails = value; }, setDeferred: value => { deferred = value; } };
}
const output = [];
for (const reopen of [false, true]) {
  const env = harness(); let page = env.mount(), h = await page.init();
  equal(await h.execute(command, '已建立'), false, '遺失回覆不可顯示成功');
  const id = env.calls[0].id;
  if (reopen) { page.unmount(); page = env.mount(); h = await page.init(); }
  else { await h.reload(); h = page.render(); }
  equal(env.messages.some(m => m.title === '已建立'), false, 'snapshot不等於請求成功');
  env.setLost(false); await h.execute(command, '已建立');
  equal(env.calls.at(-1).id === id, !before, '重試識別码');
  equal(env.committed.size, before ? 2 : 1, '伺服器建單數');
  output.push(`${reopen ? '卸載重開' : 'reload成功'}：${before ? '已重現重複建單' : '保留原ID，僅一張單'}，建單數=${env.committed.size}`);
}
if (!before) {
  const rejected = harness(); rejected.setLost(false);
  const rejectedPage = rejected.mount(); let rejectedHook = await rejectedPage.init();
  equal(await rejectedHook.execute({ ...command, quantity: 11 }, '已建立'), false, '明確拒絕不算成功');
  equal(rejected.committed.size, 0, '拒絕沒有建單');
  equal(rejected.storage.size, 0, '確認回滾後清除阻擋');
  rejectedHook = rejectedPage.render();
  equal(await rejectedHook.execute(command, '已建立'), true, '修正成合法數量可以送出');
  equal(rejected.committed.size, 1, '合法修正只建一單');
  equal(rejected.calls[0].id !== rejected.calls[1].id, true, '修正內容使用新ID');
  const blockedCleanup = harness(); blockedCleanup.setRemoveFails(true);
  const blockedPage = blockedCleanup.mount(); const blockedHook = await blockedPage.init();
  await blockedHook.execute({ ...command, quantity: 11 }, '已建立');
  await blockedHook.execute(command, '已建立');
  equal(blockedCleanup.calls.length, 1, '拒絕後紀錄清理失敗仍安全阻擋新內容');
  const env = harness(); let page = env.mount(), h = await page.init();
  await h.execute(command, '已建立'); const id = env.calls[0].id;
  await h.reload(); h = page.render();
  equal(await h.execute({ ...command, quantity: 3 }, '已建立'), false, '異命令必須拒絕');
  equal(env.calls.length, 1, '異命令不送RPC');
  page.unmount(); page = env.mount(); h = await page.init();
  equal(h.pendingRequest, true, '重開後顯示待確認');
  equal(await h.execute({ ...command, supplier: '另一家' }, '已建立'), false, '重開也拒絕異命令');
  env.setLost(false); equal(await h.retryPending(), true, '可直接重試已保存原內容');
  equal(env.calls.at(-1).id, id, '恢復重試沿用ID'); equal(env.committed.size, 1, '沒有重複產單');
  equal(env.storage.size, 0, '明確確認才清除持久請求');
  h = page.render(); equal(h.pendingRequest, false, '確認後清除待確認提示');
  env.setReadFails(true); let confirmed = false;
  equal(await h.execute(command, '已建立', () => { confirmed = true; }), true, '成功後刷新失敗仍是確認成功');
  equal(confirmed, true, '成功回呼'); equal(env.messages.at(-1).title, '已建立，但清單未更新', '不誤報提交失敗');
  h = page.render(); const calls = env.calls.length; await h.execute(command, '已建立'); equal(env.calls.length, calls, '刷新失敗阻擋新寫');
  env.setReadFails(false); await h.reload(); h = page.render();
  env.setStorageFails(true); await h.execute(command, '已建立'); equal(env.calls.length, calls, '無法持久保存則不送RPC');
  env.setStorageFails(false);
  env.storage.set('quality-workflow:pending:v1:user-a', '{broken');
  await h.execute(command, '已建立'); equal(env.calls.length, calls, '損壞記錄不可忽略而建立新ID');

  const isolated = harness(); let p = isolated.mount(), c = await p.init(); await c.execute(command, '已建立');
  const originalId = isolated.calls[0].id; p.unmount(); isolated.setOwner('user-b'); p = isolated.mount(); c = await p.init();
  equal(c.pendingRequest, false, '不同帳號不載入原請求');
  equal(await c.retryPending(), false, '不同帳號不能重試原請求'); equal(isolated.calls.length, 1, '沒有跨帳號RPC');
  isolated.setOwner('user-a'); p.unmount(); p = isolated.mount(); c = await p.init(); isolated.setLost(false);
  await c.retryPending(); equal(isolated.calls.at(-1).id, originalId, '回原帳號仍保留同ID');

  const cleanup = harness(); cleanup.setLost(false); cleanup.setRemoveFails(true);
  let q = cleanup.mount(), r = await q.init(); equal(await r.execute(command, '已建立'), true, '確認成功但清理失敗不可誤报提交失敗');
  q.unmount(); q = cleanup.mount(); r = await q.init();
  const cleanupCalls = cleanup.calls.length;
  await r.execute(command, '已建立'); equal(cleanup.calls.length, cleanupCalls, '已確認但未清理時不可產生新請求');
  cleanup.setRemoveFails(false); await r.retryPending(); equal(cleanup.calls.length, cleanupCalls, '清理已確認記錄不重送');

  const delayed = harness(); delayed.setLost(false); const d = delayed.mount(); const dh = await d.init();
  let release; delayed.setDeferred(new Promise(resolve => { release = resolve; }));
  const first = dh.execute(command, '已建立'); await dh.execute(command, '已建立'); equal(delayed.calls.length, 1, '連點互斥'); release(); await first;
  output.push('明確拒絕後更正、拒絕清理失敗、異命令、跨帳號、原內容恢復重試、成功後刷新失敗、儲存失敗／損壞、已確認清理失敗、連點保護皆通過。');
}
output.push(`斷言 ${assertions} 項通過；純隔離mock，未載入真Supabase、未使用fetch、未操作正式資料。`);
writeFileSync(`${evidence}${before ? 'reproduction' : 'regression'}.txt`, output.join('\n') + '\n');
console.log(output.join('\n'));
