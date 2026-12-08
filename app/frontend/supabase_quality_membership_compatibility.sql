-- Narrow production hotfix for the live five-column employee_memberships table.
-- It rewrites only the two deployed workflow RPC auth predicates, preserving
-- their full live implementations and privileges. Run transactionally.
BEGIN;
DO $compat$
DECLARE
  read_definition text;
  command_definition text;
  updated_read text;
  updated_command text;
BEGIN
  SELECT pg_get_functiondef('public.read_quality_workflow()'::regprocedure)
    INTO read_definition;
  SELECT pg_get_functiondef('public.quality_workflow_command(uuid,jsonb)'::regprocedure)
    INTO command_definition;

  IF read_definition IS NULL OR command_definition IS NULL
     OR position('m.enabled' IN read_definition)=0
     OR position('m.enabled' IN command_definition)=0 THEN
    RAISE EXCEPTION '正式品質函式與預期版本不符；已中止，未修改';
  END IF;

  updated_read := replace(
    read_definition,
    $old$AND m.enabled AND m.permissions && ARRAY['/quality','/outsourcing']::text[]$old$,
    $new$AND m.role IN ('Admin','Production','QC','Warehouse') AND m.permissions @> ARRAY['/quality']::text[]$new$
  );
  updated_command := replace(
    command_definition,
    $old$AND m.enabled AND (CASE WHEN action IN ('manufacture','return') THEN '/outsourcing' ELSE '/quality' END)=ANY(m.permissions)$old$,
    $new$AND m.role IN ('Admin','Production','QC','Warehouse') AND (CASE WHEN action IN ('manufacture','return') THEN '/outsourcing' ELSE '/quality' END)=ANY(m.permissions)$new$
  );

  IF updated_read=read_definition OR updated_command=command_definition
     OR position('m.enabled' IN updated_read)>0
     OR position('m.enabled' IN updated_command)>0 THEN
    RAISE EXCEPTION '品質函式授權條件未能完整更新；已中止';
  END IF;

  EXECUTE updated_read;
  EXECUTE updated_command;

  IF position('m.enabled' IN pg_get_functiondef('public.read_quality_workflow()'::regprocedure))>0
     OR position('m.enabled' IN pg_get_functiondef('public.quality_workflow_command(uuid,jsonb)'::regprocedure))>0 THEN
    RAISE EXCEPTION '品質函式仍引用不存在的欄位；已中止';
  END IF;
END;
$compat$;
COMMIT;
