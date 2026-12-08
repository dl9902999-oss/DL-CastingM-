-- Exact predicate rollback for supabase_quality_membership_compatibility.sql.
-- This restores the formerly deployed checks, which reference the absent
-- employee_memberships.enabled column and therefore reintroduce the failure.
BEGIN;
DO $rollback$
DECLARE read_definition text; command_definition text;
BEGIN
  SELECT pg_get_functiondef('public.read_quality_workflow()'::regprocedure) INTO read_definition;
  SELECT pg_get_functiondef('public.quality_workflow_command(uuid,jsonb)'::regprocedure) INTO command_definition;
  IF read_definition IS NULL OR command_definition IS NULL
     OR position($current$AND m.role IN ('Admin','Production','QC','Warehouse') AND m.permissions @> ARRAY['/quality']::text[]$current$ IN read_definition)=0
     OR position($current$AND m.role IN ('Admin','Production','QC','Warehouse') AND (CASE WHEN action IN ('manufacture','return') THEN '/outsourcing' ELSE '/quality' END)=ANY(m.permissions)$current$ IN command_definition)=0 THEN
    RAISE EXCEPTION '品質 RPC 版本與預期不符；中止回復';
  END IF;
  EXECUTE replace(read_definition,
    $current$AND m.role IN ('Admin','Production','QC','Warehouse') AND m.permissions @> ARRAY['/quality']::text[]$current$,
    $old$AND m.enabled AND m.permissions && ARRAY['/quality','/outsourcing']::text[]$old$);
  EXECUTE replace(command_definition,
    $current$AND m.role IN ('Admin','Production','QC','Warehouse') AND (CASE WHEN action IN ('manufacture','return') THEN '/outsourcing' ELSE '/quality' END)=ANY(m.permissions)$current$,
    $old$AND m.enabled AND (CASE WHEN action IN ('manufacture','return') THEN '/outsourcing' ELSE '/quality' END)=ANY(m.permissions)$old$);
END;
$rollback$;
COMMIT;
