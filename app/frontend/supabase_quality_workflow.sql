-- 待 Codex／資料庫管理員審核；本檔尚未套用，禁止直接在正式環境執行。
-- SECURITY INVOKER + RLS：不新增寬鬆存取政策，不沿用前端角色作為資料庫授權。
-- 安裝前須確認現有實際 schema、登入機制及角色政策；先在隔離資料庫驗證。
BEGIN;
-- 舊版結構僅允許 FAI/IPQC/FQC/OQC；擴充但不移除歷史類型。
ALTER TABLE public.quality_inspections DROP CONSTRAINT IF EXISTS quality_inspections_type_check;
ALTER TABLE public.quality_inspections ADD CONSTRAINT quality_inspections_type_check
 CHECK (type IN ('CASTING','OUTSOURCE','FAI','IPQC','FQC','OQC'));
-- 未關聯job的歷史檢驗，僅接受經審核的來源消耗量；NULL表示未知，禁止猜測抽檢或重檢涵蓋量。
ALTER TABLE public.quality_inspections ADD COLUMN quality_source_allocated_quantity integer
 CHECK (quality_source_allocated_quantity>=0);
CREATE TABLE public.quality_workflow_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 source_kind text NOT NULL CHECK (source_kind IN ('CASTING','OUTSOURCE')),
 source_id uuid NOT NULL,
 source_no text NOT NULL,
 batch_id uuid REFERENCES public.molding_batches(id),
 work_order_id uuid NOT NULL REFERENCES public.work_orders(id),
 work_order_item_id text NOT NULL,
 order_no text NOT NULL, customer text NOT NULL, product_name text NOT NULL, material text NOT NULL,
 quantity integer NOT NULL CHECK (quantity>0),
 stage text NOT NULL DEFAULT 'IN_PROGRESS' CHECK (stage IN ('IN_PROGRESS','COMPLETED','APPROVED','RELEASED')),
 draft jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(draft)='object'),
 draft_updated_at timestamptz,
 approved_at timestamptz,
 inspection_id uuid UNIQUE REFERENCES public.quality_inspections(id),
 pass_quantity integer NOT NULL DEFAULT 0 CHECK (pass_quantity>=0 AND pass_quantity<=quantity),
 result text CHECK (result IN ('PASS','FAIL','CONDITIONAL')),
 destination text CHECK (destination IN ('WAREHOUSE','SHIPMENT','OUTSOURCE')),
 destination_id uuid,
 created_at timestamptz NOT NULL DEFAULT now()
);
-- CASTING允許多次分配；OUTSOURCE仍是一張回廠單只開檢一次。
CREATE UNIQUE INDEX quality_workflow_outsource_once ON public.quality_workflow_jobs(source_kind,source_id)
 WHERE source_kind='OUTSOURCE';
CREATE INDEX quality_workflow_source_allocation ON public.quality_workflow_jobs(source_kind,source_id);
CREATE TABLE public.outsource_orders (
 id uuid PRIMARY KEY,
 outsource_no text NOT NULL UNIQUE,
 kind text NOT NULL CHECK (kind IN ('MACHINING','HEAT_TREATMENT','MANUFACTURING')),
 source_job_id uuid UNIQUE REFERENCES public.quality_workflow_jobs(id),
 batch_id uuid REFERENCES public.molding_batches(id),
 work_order_id uuid NOT NULL REFERENCES public.work_orders(id),
 work_order_item_id text NOT NULL,
 order_no text NOT NULL, customer text NOT NULL, product_name text NOT NULL, material text NOT NULL,
 quantity integer NOT NULL CHECK (quantity>0),
 supplier text NOT NULL CHECK (length(trim(supplier))>0),
 status text NOT NULL DEFAULT 'SENT' CHECK (status IN ('SENT','RETURNED')),
 returned_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.quality_workflow_requests (
 id uuid PRIMARY KEY,
 command jsonb NOT NULL,
 response jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.warehouse_entries
 ADD COLUMN work_order_id uuid REFERENCES public.work_orders(id),
 ADD COLUMN work_order_item_id text,
 ADD COLUMN quality_job_id uuid UNIQUE REFERENCES public.quality_workflow_jobs(id),
 ADD COLUMN product_name text,
 ADD COLUMN material text,
 ADD COLUMN estimated_weight numeric CHECK (estimated_weight>=0);
ALTER TABLE public.quality_workflow_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outsource_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quality_workflow_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.quality_workflow_jobs, public.outsource_orders, public.quality_workflow_requests FROM PUBLIC, anon, authenticated;
-- 不在此授權任何業務寫入。審核者必須另行配置對應身分的 GRANT 與 RLS 政策。

CREATE FUNCTION public.quality_order_item(p_order public.work_orders, p_item_id text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE item jsonb;
BEGIN
 IF coalesce(jsonb_array_length(p_order.items),0)=0 THEN
  IF p_item_id<>'legacy' THEN RAISE EXCEPTION '找不到工單品項'; END IF;
  RETURN jsonb_build_object('id','legacy','quantity',p_order.quantity,'product_name',p_order.product_name,'material',p_order.material,'estimated_weight',p_order.estimated_weight);
 END IF;
 SELECT value INTO item FROM jsonb_array_elements(p_order.items) WHERE value->>'id'=p_item_id;
 IF item IS NULL THEN RAISE EXCEPTION '找不到工單品項'; END IF;
 RETURN item;
END; $$;

-- 舊造模寫入及工單縮量也必須參與同一品項上限，不能只檢查委外新增方向。
-- 部署前須確保執行角色可讀完整工單範圍的兩種安排；不得用RLS隱藏列當零數量。
CREATE FUNCTION public.quality_guard_production() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE parent public.work_orders%ROWTYPE; allocation record; item jsonb; item_key text;
 totals jsonb:='{}'::jsonb; used numeric;
BEGIN
 IF TG_TABLE_NAME='work_orders' THEN parent:=NEW;
 ELSE
  SELECT * INTO parent FROM public.work_orders WHERE id=NEW.work_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '找不到工單'; END IF;
  IF TG_WHEN='BEFORE' THEN RETURN NEW; END IF;
 END IF;
 FOR allocation IN
  SELECT work_order_item_id,quantity_planned AS quantity FROM public.molding_batches WHERE work_order_id=parent.id
  UNION ALL
  SELECT work_order_item_id,quantity FROM public.outsource_orders WHERE work_order_id=parent.id AND kind='MANUFACTURING'
 LOOP
  item_key:=allocation.work_order_item_id;
  IF item_key IS NULL OR item_key='' THEN
   item_key:=CASE WHEN coalesce(jsonb_array_length(parent.items),0)=1 THEN parent.items->0->>'id' ELSE 'legacy' END;
  END IF;
  item:=public.quality_order_item(parent,item_key);
  used:=coalesce((totals->>item_key)::numeric,0)+allocation.quantity;
  IF allocation.quantity IS NULL OR allocation.quantity<0 OR (item->>'quantity')::numeric IS NULL
    OR used>(item->>'quantity')::numeric THEN
   RAISE EXCEPTION '造模與委外製造合計不可超過工單品項數量';
  END IF;
  totals:=jsonb_set(totals,ARRAY[item_key],to_jsonb(used));
 END LOOP;
 RETURN NEW;
END; $$;
CREATE TRIGGER quality_lock_molding_allocation BEFORE INSERT OR UPDATE ON public.molding_batches
 FOR EACH ROW EXECUTE FUNCTION public.quality_guard_production();
CREATE TRIGGER quality_check_molding_allocation AFTER INSERT OR UPDATE ON public.molding_batches
 FOR EACH ROW EXECUTE FUNCTION public.quality_guard_production();
CREATE TRIGGER quality_lock_outsource_allocation BEFORE INSERT OR UPDATE ON public.outsource_orders
 FOR EACH ROW EXECUTE FUNCTION public.quality_guard_production();
CREATE TRIGGER quality_check_outsource_allocation AFTER INSERT OR UPDATE ON public.outsource_orders
 FOR EACH ROW EXECUTE FUNCTION public.quality_guard_production();
CREATE TRIGGER quality_check_order_allocation AFTER UPDATE ON public.work_orders
 FOR EACH ROW EXECUTE FUNCTION public.quality_guard_production();
REVOKE ALL ON FUNCTION public.quality_guard_production() FROM PUBLIC,anon,authenticated;

CREATE FUNCTION public.quality_workflow_sources() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
 WITH selected AS (
  SELECT p.batch_id::uuid AS batch_id,sum(p.quantity) AS total_quantity,
   sum(CASE WHEN p.quantity IS NULL OR p.quantity<0 OR p.quantity<>trunc(p.quantity) THEN 1 ELSE 0 END) AS invalid_count
  FROM public.melt_pourings p GROUP BY p.batch_id
 ), assigned AS (
  -- 所有階段均已占用來源數量，不能以合格數或是否已完成來釋放。
  SELECT source_id,sum(quantity) AS allocated_quantity FROM public.quality_workflow_jobs
  WHERE source_kind='CASTING' GROUP BY source_id
 ), legacy AS (
  SELECT i.batch_id,sum(i.quality_source_allocated_quantity) AS allocated_quantity,
   sum(CASE WHEN i.quality_source_allocated_quantity IS NULL THEN 1 ELSE 0 END) AS unknown_count
  FROM public.quality_inspections i
  WHERE i.type<>'OUTSOURCE'
   AND NOT EXISTS (SELECT 1 FROM public.quality_workflow_jobs j WHERE j.inspection_id=i.id)
  GROUP BY i.batch_id
 ), balances AS (
  SELECT b.id AS source_id,b.batch_no AS source_no,b.id AS batch_id,
   w.id AS work_order_id,coalesce(b.work_order_item_id,'legacy') AS work_order_item_id,
   w.order_no,w.customer,b.product_name,b.material,s.total_quantity,
   coalesce(a.allocated_quantity,0)+coalesce(l.allocated_quantity,0) AS known_allocated,
   CASE WHEN s.invalid_count>0 THEN '澆注數量無效，請先核對'
    WHEN coalesce(l.unknown_count,0)>0 THEN '歷史檢驗分配量不明，需審核來源消耗量後才能再次開檢'
    WHEN coalesce(a.allocated_quantity,0)+coalesce(l.allocated_quantity,0)>s.total_quantity THEN '已分配超過累計澆注量，請先核對'
    ELSE NULL END AS blocked_reason
  FROM selected s JOIN public.molding_batches b ON b.id=s.batch_id JOIN public.work_orders w ON w.id=b.work_order_id
  LEFT JOIN assigned a ON a.source_id=b.id LEFT JOIN legacy l ON l.batch_id=b.id
 ), casting AS (
  SELECT 'CASTING'::text AS source_kind,source_id,source_no,batch_id,work_order_id,work_order_item_id,
   order_no,customer,product_name,material,
   CASE WHEN blocked_reason IS NULL THEN total_quantity-known_allocated ELSE 0 END AS quantity,
   total_quantity,CASE WHEN blocked_reason IS NULL THEN known_allocated ELSE NULL END AS allocated_quantity,blocked_reason
  FROM balances WHERE total_quantity>known_allocated OR blocked_reason IS NOT NULL
 ), returned AS (
  SELECT 'OUTSOURCE'::text AS source_kind,o.id AS source_id,o.outsource_no AS source_no,o.batch_id,
   o.work_order_id,o.work_order_item_id,o.order_no,o.customer,o.product_name,o.material,o.quantity,
   o.quantity AS total_quantity,0 AS allocated_quantity,NULL::text AS blocked_reason
  FROM public.outsource_orders o WHERE o.status='RETURNED'
   AND NOT EXISTS (SELECT 1 FROM public.quality_workflow_jobs j WHERE j.source_kind='OUTSOURCE' AND j.source_id=o.id)
 ), all_sources AS (SELECT * FROM casting UNION ALL SELECT * FROM returned)
 SELECT coalesce(jsonb_agg(to_jsonb(s)),'[]'::jsonb) FROM all_sources s;
$$;

CREATE FUNCTION public.read_quality_workflow() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=public,pg_temp AS $$
BEGIN
 IF NOT has_table_privilege(current_user,'public.quality_workflow_jobs','SELECT')
 OR NOT has_table_privilege(current_user,'public.outsource_orders','SELECT') THEN
  RAISE EXCEPTION '品質／委外流程未啟用：尚未完成存取授權';
 END IF;
 RETURN jsonb_build_object(
  'contract_version',3,
  'sources',public.quality_workflow_sources(),
  'jobs',coalesce((SELECT jsonb_agg(to_jsonb(j) ORDER BY j.created_at DESC) FROM public.quality_workflow_jobs j),'[]'::jsonb),
  'outsourcing',coalesce((SELECT jsonb_agg(to_jsonb(o) ORDER BY o.created_at DESC) FROM public.outsource_orders o),'[]'::jsonb),
  'orders',coalesce((SELECT jsonb_agg(to_jsonb(w) ORDER BY w.created_at DESC) FROM public.work_orders w),'[]'::jsonb)
 );
END; $$;

CREATE FUNCTION public.quality_workflow_command(p_request_id uuid,p_command jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
DECLARE
 previous public.quality_workflow_requests%ROWTYPE;
 job public.quality_workflow_jobs%ROWTYPE;
 source jsonb; payload jsonb; item jsonb; parent public.work_orders%ROWTYPE;
 dest_id uuid; response jsonb; action text:=p_command->>'action'; selected_destination text;
 qty integer; passed integer; defects integer; result text; used numeric; required_stage text;
BEGIN
 IF p_request_id IS NULL OR jsonb_typeof(p_command)<>'object' THEN RAISE EXCEPTION '請求無效'; END IF;
 -- 統一序列化工作流交易，避免同一檢驗或委外單被不同裝置重複處理。
 PERFORM pg_advisory_xact_lock(72928403);
 SELECT * INTO previous FROM public.quality_workflow_requests WHERE id=p_request_id;
 IF FOUND THEN
  IF previous.command IS DISTINCT FROM p_command THEN RAISE EXCEPTION '同一請求識別碼不可更換內容，請重新讀取核對'; END IF;
  RETURN previous.response;
 END IF;
 BEGIN
 IF action='start' THEN
  SELECT value INTO source FROM jsonb_array_elements(public.quality_workflow_sources())
   WHERE value->>'source_kind'=p_command->>'source_kind' AND value->>'source_id'=p_command->>'source_id';
  IF source IS NULL THEN RAISE EXCEPTION '來源不在待檢驗清單，請重新讀取'; END IF;
  IF source->>'blocked_reason' IS NOT NULL THEN RAISE EXCEPTION '%',source->>'blocked_reason'; END IF;
  IF (source->>'quantity')::numeric<=0 THEN RAISE EXCEPTION '此來源沒有剩餘待檢數量'; END IF;
  -- 鎖內重算，且比對使用者看到的分配游標與剩餘量；舊畫面不能消耗後來新增的澆注。
  IF (p_command->>'expected_allocated_quantity')::numeric IS DISTINCT FROM (source->>'allocated_quantity')::numeric
   OR (p_command->>'expected_quantity')::numeric IS DISTINCT FROM (source->>'quantity')::numeric THEN
   RAISE EXCEPTION '待檢分配量已變更，請重新讀取核對；不可用舊內容開始另一批檢驗';
  END IF;
  INSERT INTO public.quality_workflow_jobs(source_kind,source_id,source_no,batch_id,work_order_id,work_order_item_id,order_no,customer,product_name,material,quantity)
  VALUES(source->>'source_kind',(source->>'source_id')::uuid,source->>'source_no',(source->>'batch_id')::uuid,(source->>'work_order_id')::uuid,
   source->>'work_order_item_id',coalesce(source->>'order_no',''),coalesce(source->>'customer',''),coalesce(source->>'product_name',''),coalesce(source->>'material',''),(source->>'quantity')::integer)
  RETURNING id INTO dest_id;
 ELSIF action IN ('save_draft','complete','approve','release') THEN
  SELECT * INTO job FROM public.quality_workflow_jobs WHERE id=(p_command->>'job_id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '找不到檢驗工作'; END IF;
  required_stage:=CASE WHEN action IN ('save_draft','complete') THEN 'IN_PROGRESS' WHEN action='approve' THEN 'COMPLETED' ELSE 'APPROVED' END;
  IF job.stage<>required_stage THEN RAISE EXCEPTION '檢驗狀態已變更，請重新讀取，勿重複產單'; END IF;
  IF action='save_draft' THEN
   payload:=p_command->'draft';
   IF jsonb_typeof(payload) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION '檢驗草稿格式無效'; END IF;
   IF jsonb_typeof(payload->'item_results') IS DISTINCT FROM 'array'
    OR jsonb_typeof(payload->'attachments') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION '檢驗項目或照片格式無效'; END IF;
   IF (payload->>'pass_quantity')::numeric IS NULL OR (payload->>'pass_quantity')::numeric<>trunc((payload->>'pass_quantity')::numeric)
    OR (payload->>'pass_quantity')::numeric<0 OR (payload->>'pass_quantity')::numeric>job.quantity THEN RAISE EXCEPTION '合格數量無效'; END IF;
   UPDATE public.quality_workflow_jobs SET draft=payload,draft_updated_at=now() WHERE id=job.id;
   dest_id:=job.id;
  ELSIF action='approve' THEN
   IF job.result IS NULL OR job.result NOT IN ('PASS','CONDITIONAL') OR job.pass_quantity<=0 THEN RAISE EXCEPTION '僅合格或條件放行且有合格數量可核可'; END IF;
   -- 核可僅移轉狀態，不建立任何入庫、出貨或委外單。
   UPDATE public.quality_workflow_jobs SET stage='APPROVED',approved_at=now() WHERE id=job.id;
   dest_id:=job.id;
  ELSIF action='complete' THEN
   payload:=p_command->'inspection';
   IF jsonb_typeof(payload)<>'object' OR coalesce(trim(payload->>'inspector'),'')='' THEN RAISE EXCEPTION '請填寫檢驗員'; END IF;
   IF (payload->>'inspected_quantity')::numeric IS DISTINCT FROM job.quantity::numeric THEN RAISE EXCEPTION '檢驗數量須與來源一致'; END IF;
   IF (payload->>'pass_quantity')::numeric IS NULL OR (payload->>'pass_quantity')::numeric<>trunc((payload->>'pass_quantity')::numeric)
    OR (payload->>'pass_quantity')::numeric<0 OR (payload->>'pass_quantity')::numeric>job.quantity THEN RAISE EXCEPTION '合格數量無效'; END IF;
   IF jsonb_typeof(payload->'item_results') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION '檢驗項目無效'; END IF;
   passed:=(payload->>'pass_quantity')::integer; defects:=job.quantity-passed;
   IF EXISTS(SELECT 1 FROM jsonb_array_elements(payload->'item_results') r WHERE r->>'result'='ANG') THEN result:='FAIL';
   ELSIF defects>0 OR EXISTS(SELECT 1 FROM jsonb_array_elements(payload->'item_results') r WHERE r->>'result' IN ('PNG','NG')) THEN
    result:=CASE WHEN defects>job.quantity*0.1 THEN 'FAIL' ELSE 'CONDITIONAL' END;
   ELSE result:='PASS'; END IF;
   dest_id:=gen_random_uuid();
   INSERT INTO public.quality_inspections(id,inspection_no,type,batch_id,batch_no,work_order_id,order_no,customer,product_name,material,
    heat_no,inspection_date,inspector,result,inspected_quantity,pass_quantity,defect_count,yield_rate,sampling_method,item_results,defects,attachments,remarks)
   VALUES(dest_id,'QWF-'||dest_id::text,CASE WHEN job.source_kind='CASTING' THEN 'CASTING' ELSE 'OUTSOURCE' END,job.batch_id,job.source_no,
    job.work_order_id,job.order_no,job.customer,job.product_name,job.material,coalesce(payload->>'heat_no',''),current_date,payload->>'inspector',result,
    job.quantity,passed,defects,round(passed::numeric/job.quantity*100,2),coalesce(payload->>'sampling_method','全檢'),payload->'item_results','[]',
    ARRAY(SELECT jsonb_array_elements_text(coalesce(payload->'attachments','[]'::jsonb))),coalesce(payload->>'remarks',''));
   UPDATE public.quality_workflow_jobs SET stage='COMPLETED',inspection_id=dest_id,pass_quantity=passed,draft='{}'::jsonb WHERE id=job.id;
   -- 避免欄位／變數同名歧義：以新增檢驗紀錄的結果為準。
   UPDATE public.quality_workflow_jobs j SET result=i.result FROM public.quality_inspections i WHERE j.id=job.id AND i.id=dest_id;
  ELSE
   IF job.result NOT IN ('PASS','CONDITIONAL') OR job.pass_quantity<=0 THEN RAISE EXCEPTION '僅合格或條件放行且有合格數量可核可'; END IF;
   selected_destination:=p_command->>'destination';dest_id:=gen_random_uuid();
   IF selected_destination='WAREHOUSE' THEN
    IF coalesce(trim(p_command->>'location'),'')='' THEN RAISE EXCEPTION '請填寫庫位'; END IF;
    SELECT * INTO parent FROM public.work_orders WHERE id=job.work_order_id;
    item:=public.quality_order_item(parent,job.work_order_item_id);
    INSERT INTO public.warehouse_entries(id,batch_id,batch_no,location,quantity,work_order_id,work_order_item_id,quality_job_id,product_name,material,estimated_weight)
     VALUES(dest_id,job.batch_id,job.source_no,p_command->>'location',job.pass_quantity,job.work_order_id,job.work_order_item_id,job.id,
      job.product_name,job.material,(item->>'estimated_weight')::numeric);
   ELSIF selected_destination='SHIPMENT' THEN
    IF coalesce(p_command->>'ship_date','')='' THEN RAISE EXCEPTION '請填寫出貨日期'; END IF;
    INSERT INTO public.shipment_orders(id,shipment_no,work_order_id,work_order_item_id,order_no,customer,quantity,ship_date,status)
     VALUES(dest_id,'SH-'||dest_id::text,job.work_order_id,job.work_order_item_id,job.order_no,job.customer,job.pass_quantity,(p_command->>'ship_date')::date,'Pending');
   ELSIF selected_destination='OUTSOURCE' THEN
    IF coalesce(p_command->>'kind','') NOT IN ('MACHINING','HEAT_TREATMENT') THEN RAISE EXCEPTION '請選擇委外加工或委外熱處理'; END IF;
    INSERT INTO public.outsource_orders(id,outsource_no,kind,source_job_id,batch_id,work_order_id,work_order_item_id,order_no,customer,product_name,material,quantity,supplier)
     VALUES(dest_id,'OS-'||dest_id::text,p_command->>'kind',job.id,job.batch_id,job.work_order_id,job.work_order_item_id,job.order_no,job.customer,job.product_name,job.material,job.pass_quantity,trim(p_command->>'supplier'));
   ELSE RAISE EXCEPTION '核可去向無效'; END IF;
   UPDATE public.quality_workflow_jobs SET stage='RELEASED',destination=selected_destination,destination_id=dest_id WHERE id=job.id;
  END IF;
 ELSIF action='manufacture' THEN
  SELECT * INTO parent FROM public.work_orders WHERE id=(p_command->>'work_order_id')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '找不到工單'; END IF;
  item:=public.quality_order_item(parent,p_command->>'work_order_item_id');
  IF (p_command->>'quantity')::numeric IS NULL OR (p_command->>'quantity')::numeric<>trunc((p_command->>'quantity')::numeric) THEN RAISE EXCEPTION '委外數量須為正整數'; END IF;
  qty:=(p_command->>'quantity')::integer;
  SELECT coalesce(sum(quantity),0) INTO used FROM public.outsource_orders WHERE kind='MANUFACTURING' AND work_order_id=parent.id AND work_order_item_id=item->>'id';
  used:=used+coalesce((SELECT sum(quantity_planned) FROM public.molding_batches WHERE work_order_id=parent.id AND coalesce(work_order_item_id,'legacy')=item->>'id'),0);
  IF qty<=0 OR used+qty>(item->>'quantity')::numeric THEN RAISE EXCEPTION '超過工單品項尚未安排廠內或委外製造的數量'; END IF;
  dest_id:=gen_random_uuid();
  INSERT INTO public.outsource_orders(id,outsource_no,kind,work_order_id,work_order_item_id,order_no,customer,product_name,material,quantity,supplier)
   VALUES(dest_id,'OS-'||dest_id::text,'MANUFACTURING',parent.id,item->>'id',parent.order_no,parent.customer,item->>'product_name',item->>'material',qty,trim(p_command->>'supplier'));
 ELSIF action='return' THEN
  UPDATE public.outsource_orders SET status='RETURNED',returned_at=now() WHERE id=(p_command->>'outsource_id')::uuid AND status='SENT' RETURNING id INTO dest_id;
  IF dest_id IS NULL THEN RAISE EXCEPTION '委外單已回廠或不存在，請重新讀取'; END IF;
 ELSE RAISE EXCEPTION '不支援的操作'; END IF;
 response:=jsonb_build_object('id',dest_id);
 EXCEPTION WHEN raise_exception OR integrity_constraint_violation OR data_exception THEN
  -- 此子交易內所有業務寫入已回滾；保存拒絕收據，遺失回覆後重試仍得相同結果。
  response:=jsonb_build_object('outcome','rejected','request_id',p_request_id,'message',SQLERRM);
 END;
 INSERT INTO public.quality_workflow_requests(id,command,response) VALUES(p_request_id,p_command,response);
 RETURN response;
END; $$;
REVOKE ALL ON FUNCTION public.quality_order_item(public.work_orders,text), public.quality_workflow_sources(), public.read_quality_workflow(), public.quality_workflow_command(uuid,jsonb) FROM PUBLIC,anon,authenticated;
-- 由審核者另外配置執行權限及RLS；此檔不建立預設允許政策。
COMMIT;
