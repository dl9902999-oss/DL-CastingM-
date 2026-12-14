-- Staged migration only. Apply with matching frontend after backup/reconciliation.
BEGIN;
-- 舊版結構僅允許 FAI/IPQC/FQC/OQC；擴充但不移除歷史類型。
ALTER TABLE public.quality_inspections DROP CONSTRAINT IF EXISTS quality_inspections_type_check;
ALTER TABLE public.quality_inspections ADD CONSTRAINT quality_inspections_type_check
 CHECK (type IN ('CASTING','OUTSOURCE','FAI','IPQC','FQC','OQC'));
-- 未關聯job的歷史檢驗，僅接受經審核的來源消耗量；NULL表示未知，禁止猜測抽檢或重檢涵蓋量。
ALTER TABLE public.quality_inspections ADD COLUMN IF NOT EXISTS quality_source_allocated_quantity integer
 CHECK (quality_source_allocated_quantity>=0);
CREATE TABLE IF NOT EXISTS public.quality_workflow_jobs (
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
CREATE UNIQUE INDEX IF NOT EXISTS quality_workflow_outsource_once ON public.quality_workflow_jobs(source_kind,source_id)
 WHERE source_kind='OUTSOURCE';
CREATE INDEX IF NOT EXISTS quality_workflow_source_allocation ON public.quality_workflow_jobs(source_kind,source_id);
CREATE TABLE IF NOT EXISTS public.outsource_orders (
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
CREATE TABLE IF NOT EXISTS public.quality_workflow_requests (
 id uuid PRIMARY KEY,
 command jsonb NOT NULL,
 response jsonb NOT NULL,
 actor_id uuid NOT NULL REFERENCES auth.users(id),
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.quality_workflow_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outsource_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quality_workflow_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.quality_workflow_jobs, public.outsource_orders, public.quality_workflow_requests FROM PUBLIC, anon, authenticated;
ALTER TABLE public.quality_workflow_jobs
 ADD COLUMN IF NOT EXISTS pouring_heats jsonb NOT NULL DEFAULT '[]',
 ADD COLUMN IF NOT EXISTS created_by uuid,
 ADD COLUMN IF NOT EXISTS submitted_by uuid,
 ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
 ADD COLUMN IF NOT EXISTS approved_by uuid;
ALTER TABLE public.warehouse_entries ADD COLUMN IF NOT EXISTS quality_job_id uuid REFERENCES public.quality_workflow_jobs(id);
ALTER TABLE public.shipment_orders ADD COLUMN IF NOT EXISTS quality_job_id uuid REFERENCES public.quality_workflow_jobs(id);
CREATE UNIQUE INDEX IF NOT EXISTS mes_warehouse_quality_once ON public.warehouse_entries(quality_job_id);
CREATE UNIQUE INDEX IF NOT EXISTS mes_shipment_quality_once ON public.shipment_orders(quality_job_id);
CREATE TABLE IF NOT EXISTS public.mes_outsource_receipts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 outsource_id uuid NOT NULL REFERENCES public.outsource_orders(id),
 receipt_no text NOT NULL UNIQUE,
 quantity integer NOT NULL CHECK(quantity > 0),
 received_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.mes_outsource_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mes_outsource_receipts FROM PUBLIC,anon,authenticated;

-- Compatible with both the five-column membership table and the optional enabled flag.
CREATE FUNCTION public.mes_member_v4(p_path text) RETURNS text
 LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT m.role FROM public.employee_memberships m
 WHERE m.auth_user_id=auth.uid() AND m.role IN ('Admin','Production','QC','Warehouse')
 AND coalesce((to_jsonb(m)->>'enabled')::boolean,true) AND p_path=ANY(m.permissions);
$$;
REVOKE ALL ON FUNCTION public.mes_member_v4(text) FROM PUBLIC,anon,authenticated;

-- Workflow writes are exposed only through the membership-checked RPC below.

CREATE FUNCTION public.quality_order_item_v4(p_order public.work_orders, p_item_id text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE item jsonb;
BEGIN
 IF coalesce(jsonb_array_length(p_order.items),0)=0 THEN
  IF p_item_id<>'legacy' THEN RAISE EXCEPTION '找不到工單品項'; END IF;
  RETURN jsonb_build_object('id','legacy','quantity',p_order.quantity,'product_name',p_order.product_name,'material',p_order.material);
 END IF;
 SELECT value INTO item FROM jsonb_array_elements(p_order.items) WHERE value->>'id'=p_item_id;
 IF item IS NULL THEN RAISE EXCEPTION '找不到工單品項'; END IF;
 RETURN item;
END; $$;

CREATE FUNCTION public.quality_workflow_sources_v4() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $$
 WITH selected AS (
  SELECT p.batch_id AS batch_id,sum(p.quantity) AS total_quantity,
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
  FROM selected s JOIN public.molding_batches b ON b.id::text=s.batch_id JOIN public.work_orders w ON w.id=b.work_order_id
  LEFT JOIN assigned a ON a.source_id=b.id LEFT JOIN legacy l ON l.batch_id=b.id
 ), heat_pours AS (
  SELECT p.batch_id,p.melt_id::text AS melt_id,sum(p.quantity)::integer AS quantity
  FROM public.melt_pourings p WHERE p.quantity>0 GROUP BY p.batch_id,p.melt_id
 ), heat_used AS (
  SELECT j.source_id::text AS batch_id,h->>'melt_id' AS melt_id,sum((h->>'quantity')::integer) AS quantity
  FROM public.quality_workflow_jobs j CROSS JOIN LATERAL jsonb_array_elements(j.pouring_heats) h
  WHERE j.source_kind='CASTING' GROUP BY 1,2
 ), heat_balances AS (
  SELECT coalesce(p.batch_id,u.batch_id) AS batch_id,
   coalesce(p.melt_id,u.melt_id) AS melt_id, coalesce(p.quantity,0)-coalesce(u.quantity,0) AS remaining
  FROM heat_pours p FULL JOIN heat_used u ON u.batch_id=p.batch_id AND u.melt_id=p.melt_id
 ), traces AS (
  SELECT h.batch_id,sum(h.remaining) AS remaining,min(h.remaining) AS minimum,
   coalesce(jsonb_agg(jsonb_build_object('melt_id',h.melt_id,'melt_no',coalesce(m.melt_no,''),
    'furnace_no',coalesce(m.furnace_no,''),'heat_sequence',nullif(to_jsonb(m)->>'heat_sequence','')::integer,
    'quantity',h.remaining) ORDER BY m.melt_no,h.melt_id) FILTER (WHERE h.remaining>0),'[]') AS pouring_heats
  FROM heat_balances h LEFT JOIN public.melt_records m ON m.id::text=h.melt_id GROUP BY h.batch_id
 ), casting AS (
  SELECT 'CASTING'::text AS source_kind,b.source_id,b.source_no,b.batch_id,b.work_order_id,b.work_order_item_id,
   b.order_no,b.customer,b.product_name,b.material,
   CASE WHEN b.blocked_reason IS NULL AND t.minimum>=0 AND t.remaining=b.total_quantity-b.known_allocated
    THEN b.total_quantity-b.known_allocated ELSE 0 END AS quantity,
   b.total_quantity,
   CASE WHEN b.blocked_reason IS NULL AND t.minimum>=0 AND t.remaining=b.total_quantity-b.known_allocated
    THEN b.known_allocated ELSE NULL END AS allocated_quantity,
   coalesce(b.blocked_reason,CASE WHEN t.minimum<0 OR t.remaining IS DISTINCT FROM b.total_quantity-b.known_allocated
    THEN '歷史分配或爐次變更尚未對帳，請先核對批次與爐次' END) AS blocked_reason,
   coalesce(t.pouring_heats,'[]') AS pouring_heats
  FROM balances b LEFT JOIN traces t ON t.batch_id=b.batch_id::text
  WHERE b.total_quantity>b.known_allocated OR b.blocked_reason IS NOT NULL OR t.minimum<0
 ), returned AS (
  SELECT 'OUTSOURCE'::text AS source_kind,r.id AS source_id,r.receipt_no AS source_no,o.batch_id,
   o.work_order_id,o.work_order_item_id,o.order_no,o.customer,o.product_name,o.material,r.quantity,
   r.quantity AS total_quantity,0 AS allocated_quantity,NULL::text AS blocked_reason,coalesce(j.pouring_heats,'[]') AS pouring_heats
  FROM public.mes_outsource_receipts r JOIN public.outsource_orders o ON o.id=r.outsource_id
  LEFT JOIN public.quality_workflow_jobs j ON j.id=o.source_job_id
  WHERE NOT EXISTS (SELECT 1 FROM public.quality_workflow_jobs q WHERE q.source_kind='OUTSOURCE' AND q.source_id=r.id)
  UNION ALL
  SELECT 'OUTSOURCE',o.id,o.outsource_no,o.batch_id,o.work_order_id,o.work_order_item_id,o.order_no,o.customer,o.product_name,o.material,
   o.quantity,o.quantity,0,NULL::text,coalesce(j.pouring_heats,'[]')
  FROM public.outsource_orders o LEFT JOIN public.quality_workflow_jobs j ON j.id=o.source_job_id
  WHERE o.status='RETURNED' AND NOT EXISTS(SELECT 1 FROM public.mes_outsource_receipts r WHERE r.outsource_id=o.id)
   AND NOT EXISTS(SELECT 1 FROM public.quality_workflow_jobs q WHERE q.source_kind='OUTSOURCE' AND q.source_id=o.id)
 ), all_sources AS (SELECT * FROM casting UNION ALL SELECT * FROM returned)
 SELECT coalesce(jsonb_agg(to_jsonb(s)),'[]'::jsonb) FROM all_sources s;
$$;

CREATE FUNCTION public.read_quality_workflow_v4() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF public.mes_member_v4('/quality') IS NULL AND public.mes_member_v4('/outsourcing') IS NULL THEN
  RAISE EXCEPTION '請以已授權的雲端員工帳號登入' USING ERRCODE='42501';
 END IF;
 IF NOT has_table_privilege(current_user,'public.quality_workflow_jobs','SELECT')
 OR NOT has_table_privilege(current_user,'public.outsource_orders','SELECT') THEN
  RAISE EXCEPTION '品質／委外流程未啟用：尚未完成存取授權';
 END IF;
 RETURN jsonb_build_object(
  'contract_version',4,
  'can_approve',coalesce(public.mes_member_v4('/quality')='Admin',false),
  'actor_id',auth.uid(),
  'sources',CASE WHEN public.mes_member_v4('/quality') IS NOT NULL THEN public.quality_workflow_sources_v4() ELSE '[]'::jsonb END,
  'jobs',coalesce((SELECT jsonb_agg(to_jsonb(j)||jsonb_build_object('inspection',to_jsonb(i)) ORDER BY j.created_at DESC) FROM public.quality_workflow_jobs j LEFT JOIN public.quality_inspections i ON i.id=j.inspection_id WHERE public.mes_member_v4('/quality') IS NOT NULL),'[]'::jsonb),
  'outsourcing',coalesce((SELECT jsonb_agg(to_jsonb(o)||jsonb_build_object('returned_quantity',CASE WHEN o.status='RETURNED' THEN o.quantity ELSE coalesce(r.qty,0) END,'receipts',coalesce(r.rows,'[]'::jsonb)) ORDER BY o.created_at DESC) FROM public.outsource_orders o LEFT JOIN LATERAL (SELECT sum(quantity) qty,jsonb_agg(to_jsonb(m) ORDER BY m.created_at) rows FROM public.mes_outsource_receipts m WHERE m.outsource_id=o.id) r ON true WHERE public.mes_member_v4('/outsourcing') IS NOT NULL),'[]'::jsonb),
  'orders',coalesce((SELECT jsonb_agg(to_jsonb(w) ORDER BY w.created_at DESC) FROM public.work_orders w),'[]'::jsonb)
 );
END; $$;

CREATE FUNCTION public.quality_workflow_command_v4(p_request_id uuid,p_command jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 previous public.quality_workflow_requests%ROWTYPE;
 job public.quality_workflow_jobs%ROWTYPE;
 source jsonb; payload jsonb; item jsonb; parent public.work_orders%ROWTYPE;
 dest_id uuid; response jsonb; action text:=p_command->>'action'; target_destination text;
 outsource public.outsource_orders%ROWTYPE; qty integer; passed integer; defects integer; result text; used numeric; required_stage text;
BEGIN
 IF public.mes_member_v4(CASE WHEN action IN ('manufacture','return') THEN '/outsourcing' ELSE '/quality' END) IS NULL THEN
  RAISE EXCEPTION '請以已授權的雲端員工帳號登入' USING ERRCODE='42501';
 END IF;
 IF p_request_id IS NULL OR jsonb_typeof(p_command) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION '請求無效'; END IF;
 -- 統一序列化工作流交易，避免同一檢驗或委外單被不同裝置重複處理。
 PERFORM pg_advisory_xact_lock(72928403);
 SELECT * INTO previous FROM public.quality_workflow_requests WHERE id=p_request_id;
 IF FOUND THEN
  IF previous.actor_id IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION '請求不屬於目前帳號' USING ERRCODE='42501'; END IF;
  IF previous.command IS DISTINCT FROM p_command THEN RAISE EXCEPTION '同一請求識別碼不可更換內容，請重新讀取核對'; END IF;
  RETURN previous.response;
 END IF;
 IF action='start' THEN
  SELECT value INTO source FROM jsonb_array_elements(public.quality_workflow_sources_v4())
   WHERE value->>'source_kind'=p_command->>'source_kind' AND value->>'source_id'=p_command->>'source_id';
  IF source IS NULL THEN RAISE EXCEPTION '來源不在待檢驗清單，請重新讀取'; END IF;
  IF source->>'blocked_reason' IS NOT NULL THEN RAISE EXCEPTION '%',source->>'blocked_reason'; END IF;
  IF (source->>'quantity')::numeric<=0 THEN RAISE EXCEPTION '此來源沒有剩餘待檢數量'; END IF;
  -- 鎖內重算，且比對使用者看到的分配游標與剩餘量；舊畫面不能消耗後來新增的澆注。
  IF (p_command->>'expected_allocated_quantity')::numeric IS DISTINCT FROM (source->>'allocated_quantity')::numeric
   OR (p_command->>'expected_quantity')::numeric IS DISTINCT FROM (source->>'quantity')::numeric THEN
   RAISE EXCEPTION '待檢分配量已變更，請重新讀取核對；不可用舊內容開始另一批檢驗';
  END IF;
  INSERT INTO public.quality_workflow_jobs(source_kind,source_id,source_no,batch_id,work_order_id,work_order_item_id,order_no,customer,product_name,material,quantity,pouring_heats,created_by)
  VALUES(source->>'source_kind',(source->>'source_id')::uuid,source->>'source_no',(source->>'batch_id')::uuid,(source->>'work_order_id')::uuid,
   source->>'work_order_item_id',coalesce(source->>'order_no',''),coalesce(source->>'customer',''),coalesce(source->>'product_name',''),coalesce(source->>'material',''),(source->>'quantity')::integer,source->'pouring_heats',auth.uid())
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
   IF public.mes_member_v4('/quality') IS DISTINCT FROM 'Admin' OR job.submitted_by IS NULL OR job.submitted_by=auth.uid() THEN
    RAISE EXCEPTION '須由另一位有品質權限的主管核可；歷史待核可資料須先核對送檢人' USING ERRCODE='42501';
   END IF;
   -- 核可僅移轉狀態，不建立任何入庫、出貨或委外單。
   UPDATE public.quality_workflow_jobs SET stage='APPROVED',approved_at=now(),approved_by=auth.uid() WHERE id=job.id;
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
   UPDATE public.quality_workflow_jobs SET stage='COMPLETED',inspection_id=dest_id,pass_quantity=passed,draft='{}'::jsonb,submitted_by=auth.uid(),submitted_at=now() WHERE id=job.id;
   -- 避免欄位／變數同名歧義：以新增檢驗紀錄的結果為準。
   UPDATE public.quality_workflow_jobs j SET result=i.result FROM public.quality_inspections i WHERE j.id=job.id AND i.id=dest_id;
  ELSE
   IF job.approved_by IS NULL THEN RAISE EXCEPTION '舊核可紀錄須先對帳方可放行'; END IF;
   IF job.result NOT IN ('PASS','CONDITIONAL') OR job.pass_quantity<=0 THEN RAISE EXCEPTION '僅合格或條件放行且有合格數量可核可'; END IF;
   target_destination:=p_command->>'destination';dest_id:=gen_random_uuid();
   IF target_destination='WAREHOUSE' THEN
    IF coalesce(trim(p_command->>'location'),'')='' THEN RAISE EXCEPTION '請填寫庫位'; END IF;
    INSERT INTO public.warehouse_entries(id,batch_id,batch_no,location,quantity,quality_job_id)
     VALUES(dest_id,job.batch_id,job.source_no,p_command->>'location',job.pass_quantity,job.id);
   ELSIF target_destination='SHIPMENT' THEN
    IF coalesce(p_command->>'ship_date','')='' THEN RAISE EXCEPTION '請填寫出貨日期'; END IF;
    INSERT INTO public.shipment_orders(id,shipment_no,work_order_id,work_order_item_id,order_no,customer,quantity,ship_date,status,quality_job_id)
     VALUES(dest_id,'SH-'||dest_id::text,job.work_order_id,job.work_order_item_id,job.order_no,job.customer,job.pass_quantity,(p_command->>'ship_date')::date,'Pending',job.id);
   ELSIF target_destination='OUTSOURCE' THEN
    IF coalesce(p_command->>'kind','') NOT IN ('MACHINING','HEAT_TREATMENT') THEN RAISE EXCEPTION '請選擇委外加工或委外熱處理'; END IF;
    INSERT INTO public.outsource_orders(id,outsource_no,kind,source_job_id,batch_id,work_order_id,work_order_item_id,order_no,customer,product_name,material,quantity,supplier)
     VALUES(dest_id,'OS-'||dest_id::text,p_command->>'kind',job.id,job.batch_id,job.work_order_id,job.work_order_item_id,job.order_no,job.customer,job.product_name,job.material,job.pass_quantity,trim(p_command->>'supplier'));
   ELSE RAISE EXCEPTION '核可去向無效'; END IF;
   UPDATE public.quality_workflow_jobs SET stage='RELEASED',destination=target_destination,destination_id=dest_id WHERE id=job.id;
  END IF;
 ELSIF action='manufacture' THEN
  SELECT * INTO parent FROM public.work_orders WHERE id=(p_command->>'work_order_id')::uuid FOR UPDATE;
  IF NOT FOUND OR parent.status IN ('Cancelled','Completed') THEN RAISE EXCEPTION '找不到可安排委外的工單'; END IF;
  item:=public.quality_order_item_v4(parent,p_command->>'work_order_item_id');
  IF (p_command->>'quantity')::numeric IS NULL OR (p_command->>'quantity')::numeric<>trunc((p_command->>'quantity')::numeric) THEN RAISE EXCEPTION '委外數量須為正整數'; END IF;
  qty:=(p_command->>'quantity')::integer;
  SELECT coalesce(sum(quantity),0) INTO used FROM public.outsource_orders WHERE kind='MANUFACTURING' AND work_order_id=parent.id AND work_order_item_id=item->>'id';
  used:=used+coalesce((SELECT sum(quantity_planned) FROM public.molding_batches WHERE work_order_id=parent.id AND coalesce(work_order_item_id,'legacy')=item->>'id'),0);
  IF qty<=0 OR used+qty>(item->>'quantity')::numeric THEN RAISE EXCEPTION '超過工單品項尚未安排廠內或委外製造的數量'; END IF;
  dest_id:=gen_random_uuid();
  INSERT INTO public.outsource_orders(id,outsource_no,kind,work_order_id,work_order_item_id,order_no,customer,product_name,material,quantity,supplier)
   VALUES(dest_id,'OS-'||dest_id::text,'MANUFACTURING',parent.id,item->>'id',parent.order_no,parent.customer,item->>'product_name',item->>'material',qty,trim(p_command->>'supplier'));
 ELSIF action='return' THEN
  SELECT * INTO outsource FROM public.outsource_orders WHERE id=(p_command->>'outsource_id')::uuid FOR UPDATE;
  IF NOT FOUND OR outsource.status<>'SENT' THEN RAISE EXCEPTION '委外單已全數回廠或不存在'; END IF;
  IF coalesce(p_command->>'quantity','') !~ '^[1-9][0-9]{0,8}$' THEN RAISE EXCEPTION '請輸入實到正整數件數'; END IF;
  qty:=(p_command->>'quantity')::integer;
  SELECT coalesce(sum(quantity),0) INTO used FROM public.mes_outsource_receipts WHERE outsource_id=outsource.id;
  IF used+qty>outsource.quantity THEN RAISE EXCEPTION '實到件數超過未回廠數量'; END IF;
  dest_id:=gen_random_uuid();
  INSERT INTO public.mes_outsource_receipts(id,outsource_id,receipt_no,quantity,received_by)
   VALUES(dest_id,outsource.id,'RT-'||dest_id::text,qty,auth.uid());
  IF used+qty=outsource.quantity THEN
   UPDATE public.outsource_orders SET status='RETURNED',returned_at=now() WHERE id=outsource.id;
  END IF;
 ELSE RAISE EXCEPTION '不支援的操作'; END IF;
 response:=jsonb_build_object('id',dest_id);
 INSERT INTO public.quality_workflow_requests(id,command,response,actor_id) VALUES(p_request_id,p_command,response,auth.uid());
 RETURN response;
END; $$;
REVOKE ALL ON FUNCTION public.quality_order_item_v4(public.work_orders,text), public.quality_workflow_sources_v4(), public.read_quality_workflow_v4(), public.quality_workflow_command_v4(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.read_quality_workflow_v4(), public.quality_workflow_command_v4(uuid,jsonb) TO authenticated;
-- Helpers and direct table writes remain unavailable to browser roles.
-- Retire unused legacy writes when present. Retain all existing rows.
DO $$ BEGIN
 IF to_regprocedure('public.quality_workflow_command(uuid,jsonb)') IS NOT NULL THEN
  EXECUTE 'REVOKE EXECUTE ON FUNCTION public.quality_workflow_command(uuid,jsonb) FROM PUBLIC,anon,authenticated';
 END IF;
END $$;
REVOKE INSERT,UPDATE,DELETE ON public.warehouse_entries,public.shipment_orders FROM PUBLIC,anon,authenticated;
CREATE FUNCTION public.mes_confirm_shipment_v4(p_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE row_found public.shipment_orders%ROWTYPE;
BEGIN
 IF public.mes_member_v4('/shipment') IS NULL THEN
  RAISE EXCEPTION '此帳號無出貨權限' USING ERRCODE='42501';
 END IF;
 SELECT * INTO row_found FROM public.shipment_orders WHERE id=p_id FOR UPDATE;
 IF NOT FOUND OR row_found.quality_job_id IS NULL THEN RAISE EXCEPTION '舊單或未連結品質放行，請先核對'; END IF;
 IF row_found.status='Pending' THEN UPDATE public.shipment_orders SET status='Shipped' WHERE id=p_id;
 ELSIF row_found.status<>'Shipped' THEN RAISE EXCEPTION '出貨單狀態無效'; END IF;
 RETURN p_id;
END $$;
REVOKE ALL ON FUNCTION public.mes_confirm_shipment_v4(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.mes_confirm_shipment_v4(uuid) TO authenticated;
ALTER TABLE public.shipment_orders ADD COLUMN IF NOT EXISTS warehouse_entry_id uuid REFERENCES public.warehouse_entries(id);
CREATE INDEX IF NOT EXISTS mes_ship_stock_lookup ON public.shipment_orders(warehouse_entry_id);
CREATE FUNCTION public.mes_ship_stock_v4(p_request_id uuid,p_entry_id uuid,p_quantity integer,p_ship_date date)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE prev public.quality_workflow_requests%ROWTYPE; cmd jsonb; job public.quality_workflow_jobs%ROWTYPE;
 entry public.warehouse_entries%ROWTYPE; used bigint; result uuid;
BEGIN
 IF public.mes_member_v4('/shipment') IS NULL THEN RAISE EXCEPTION '此帳號無出貨權限' USING ERRCODE='42501'; END IF;
 IF p_request_id IS NULL OR p_quantity IS NULL OR p_quantity<=0 OR p_ship_date IS NULL THEN RAISE EXCEPTION '請輸入正整數件數與出貨日期'; END IF;
 cmd:=jsonb_build_object('action','ship_stock','entry',p_entry_id,'quantity',p_quantity,'date',p_ship_date);
 PERFORM pg_advisory_xact_lock(72928403);
 SELECT * INTO prev FROM public.quality_workflow_requests WHERE id=p_request_id;
 IF FOUND THEN
  IF prev.actor_id IS DISTINCT FROM auth.uid() OR prev.command IS DISTINCT FROM cmd THEN RAISE EXCEPTION '同一請求不可變更人員或內容'; END IF;
  RETURN (prev.response->>'id')::uuid;
 END IF;
 SELECT * INTO entry FROM public.warehouse_entries WHERE id=p_entry_id FOR UPDATE;
 IF NOT FOUND OR entry.quality_job_id IS NULL THEN RAISE EXCEPTION '庫存缺少可追溯的品檢放行，需先核對'; END IF;
 SELECT * INTO job FROM public.quality_workflow_jobs WHERE id=entry.quality_job_id AND destination='WAREHOUSE' AND destination_id=entry.id;
 IF NOT FOUND THEN RAISE EXCEPTION '庫存與核可記錄不符'; END IF;
 SELECT coalesce(sum(quantity),0) INTO used FROM public.shipment_orders WHERE warehouse_entry_id=entry.id;
 IF used+p_quantity>entry.quantity OR used+p_quantity>job.pass_quantity THEN RAISE EXCEPTION '出貨數量超過此批可用庫存'; END IF;
 result:=gen_random_uuid();
 INSERT INTO public.shipment_orders(id,shipment_no,work_order_id,work_order_item_id,order_no,customer,quantity,ship_date,status,warehouse_entry_id)
 VALUES(result,'SH-'||result::text,job.work_order_id,job.work_order_item_id,job.order_no,job.customer,p_quantity,p_ship_date,'Pending',entry.id);
 INSERT INTO public.quality_workflow_requests(id,command,response,actor_id)
 VALUES(p_request_id,cmd,jsonb_build_object('id',result),auth.uid());
 RETURN result;
END $$;
-- Stock-derived shipments are also traceable, through the warehouse entry.
CREATE OR REPLACE FUNCTION public.mes_confirm_shipment_v4(p_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE s public.shipment_orders%ROWTYPE;
BEGIN
 IF public.mes_member_v4('/shipment') IS NULL THEN RAISE EXCEPTION '此帳號無出貨權限' USING ERRCODE='42501'; END IF;
 SELECT * INTO s FROM public.shipment_orders WHERE id=p_id FOR UPDATE;
 IF NOT FOUND OR (s.quality_job_id IS NULL AND s.warehouse_entry_id IS NULL) THEN RAISE EXCEPTION '舊單或未連結品質放行，請先核對'; END IF;
 IF s.status='Pending' THEN UPDATE public.shipment_orders SET status='Shipped' WHERE id=p_id;
 ELSIF s.status<>'Shipped' THEN RAISE EXCEPTION '出貨單狀態無效'; END IF;
 RETURN p_id;
END $$;
CREATE FUNCTION public.mes_stock_v4() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF public.mes_member_v4('/warehouse') IS NULL AND public.mes_member_v4('/shipment') IS NULL THEN
  RAISE EXCEPTION '沒有庫存查看權限' USING ERRCODE='42501';
 END IF;
 RETURN coalesce((SELECT jsonb_agg(to_jsonb(w)||jsonb_build_object('remaining',CASE WHEN w.quality_job_id IS NOT NULL THEN greatest(0,w.quantity-coalesce(s.used,0)) END,'product_name',j.product_name,'order_no',j.order_no) ORDER BY w.created_at DESC)
 FROM public.warehouse_entries w LEFT JOIN public.quality_workflow_jobs j ON j.id=w.quality_job_id
 LEFT JOIN LATERAL(SELECT sum(quantity) used FROM public.shipment_orders WHERE warehouse_entry_id=w.id) s ON true),'[]');
END $$;
CREATE FUNCTION public.mes_shipments_v4() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF public.mes_member_v4('/shipment') IS NULL THEN RAISE EXCEPTION '沒有出貨查看權限' USING ERRCODE='42501'; END IF;
 RETURN coalesce((SELECT jsonb_agg(to_jsonb(s)||jsonb_build_object('batch_no',coalesce(w.batch_no,j.source_no)) ORDER BY s.created_at DESC)
 FROM public.shipment_orders s LEFT JOIN public.warehouse_entries w ON w.id=s.warehouse_entry_id
 LEFT JOIN public.quality_workflow_jobs j ON j.id=s.quality_job_id),'[]');
END $$;
CREATE FUNCTION public.mes_outsource_allocations_v4() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF public.mes_member_v4('/molding') IS NULL AND public.mes_member_v4('/work-orders') IS NULL THEN
  RAISE EXCEPTION '沒有工單餘量查看權限' USING ERRCODE='42501';
 END IF;
 RETURN coalesce((SELECT jsonb_agg(to_jsonb(o)) FROM (
 SELECT work_order_id,work_order_item_id,sum(quantity) quantity FROM public.outsource_orders
 WHERE kind='MANUFACTURING' GROUP BY work_order_id,work_order_item_id) o),'[]');
END $$;
-- Molding and outsourced manufacturing both lock the parent work order before taking capacity.
CREATE FUNCTION public.mes_molding_capacity_v4() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE w public.work_orders%ROWTYPE; item jsonb; itemid text; mold bigint; outs bigint;
BEGIN
 IF NEW.work_order_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO w FROM public.work_orders WHERE id=NEW.work_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION '找不到工單'; END IF;
 itemid:=coalesce(nullif(NEW.work_order_item_id,''),CASE WHEN jsonb_array_length(w.items)=1 THEN w.items->0->>'id' ELSE 'legacy' END);
 item:=public.quality_order_item_v4(w,itemid);
 SELECT coalesce(sum(quantity_planned),0) INTO mold FROM public.molding_batches WHERE work_order_id=w.id AND id<>NEW.id AND coalesce(work_order_item_id,'legacy')=itemid;
 SELECT coalesce(sum(quantity),0) INTO outs FROM public.outsource_orders WHERE kind='MANUFACTURING' AND work_order_id=w.id AND work_order_item_id=itemid;
 IF NEW.quantity_planned IS NULL OR NEW.quantity_planned<=0 OR mold+outs+NEW.quantity_planned>(item->>'quantity')::integer THEN
  RAISE EXCEPTION '廠內造模與委外合計超過工單品項數量';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS mes_molding_capacity_v4 ON public.molding_batches;
CREATE TRIGGER mes_molding_capacity_v4 BEFORE INSERT OR UPDATE OF work_order_id,work_order_item_id,quantity_planned
ON public.molding_batches FOR EACH ROW EXECUTE FUNCTION public.mes_molding_capacity_v4();
CREATE FUNCTION public.mes_order_capacity_v4() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE row_q record; item jsonb;
BEGIN
 FOR row_q IN SELECT work_order_item_id,sum(quantity) qty FROM (
  SELECT work_order_item_id,quantity FROM public.outsource_orders WHERE kind='MANUFACTURING' AND work_order_id=NEW.id
  UNION ALL SELECT coalesce(work_order_item_id,'legacy'),quantity_planned FROM public.molding_batches WHERE work_order_id=NEW.id
 ) q GROUP BY work_order_item_id LOOP
  item:=public.quality_order_item_v4(NEW,row_q.work_order_item_id);
  IF row_q.qty>(item->>'quantity')::integer THEN RAISE EXCEPTION '工單不可縮減至低於已造模與已委外合計數量'; END IF;
 END LOOP;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS mes_order_capacity_v4 ON public.work_orders;
CREATE TRIGGER mes_order_capacity_v4 BEFORE UPDATE OF quantity,items ON public.work_orders
FOR EACH ROW EXECUTE FUNCTION public.mes_order_capacity_v4();
REVOKE ALL ON FUNCTION public.mes_ship_stock_v4(uuid,uuid,integer,date),public.mes_stock_v4(),public.mes_shipments_v4(),public.mes_outsource_allocations_v4(),public.mes_molding_capacity_v4(),public.mes_order_capacity_v4() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.mes_ship_stock_v4(uuid,uuid,integer,date),public.mes_stock_v4(),public.mes_shipments_v4(),public.mes_outsource_allocations_v4() TO authenticated;
CREATE FUNCTION public.mes_order_progress_v4() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF public.mes_member_v4('/work-orders') IS NULL THEN RAISE EXCEPTION '無工單進度權限' USING ERRCODE='42501'; END IF;
 RETURN coalesce((SELECT jsonb_agg(to_jsonb(p)) FROM (
   SELECT work_order_id,sum(outsourced) outsourced,sum(released) released,sum(shipped) shipped FROM (
    SELECT work_order_id,quantity outsourced,0 released,0 shipped FROM public.outsource_orders WHERE kind='MANUFACTURING'
    UNION ALL SELECT work_order_id,0,pass_quantity,0 FROM public.quality_workflow_jobs WHERE stage='RELEASED' AND destination IN ('WAREHOUSE','SHIPMENT')
    UNION ALL SELECT work_order_id,0,0,quantity FROM public.shipment_orders WHERE status='Shipped'
   ) q WHERE work_order_id IS NOT NULL GROUP BY work_order_id
 ) p),'[]');
END $$;
REVOKE ALL ON FUNCTION public.mes_order_progress_v4() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.mes_order_progress_v4() TO authenticated;
COMMIT;
