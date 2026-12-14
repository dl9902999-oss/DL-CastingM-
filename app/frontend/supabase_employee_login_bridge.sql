-- Applied to the Supabase production project on 2026-12-08.
-- Matches the live five-column employee_memberships table. This script does
-- not read or alter users_profile, change passwords, create accounts, modify
-- employee permissions, or enable mappings. Quality RPCs remain the authority.
BEGIN;

DO $$
BEGIN
  IF to_regclass('public.employee_memberships') IS NULL
    OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='employee_memberships' AND column_name='auth_user_id')
    OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='employee_memberships' AND column_name='employee_id')
    OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='employee_memberships' AND column_name='name')
    OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='employee_memberships' AND column_name='role')
    OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='employee_memberships' AND column_name='permissions') THEN
    RAISE EXCEPTION '員工雲端映射結構與登入橋接不相容；中止';
  END IF;
END $$;

-- The live mapping table is marked API DISABLED. Read its minimum fields only
-- through this fixed-search-path, service-role-only function.
CREATE OR REPLACE FUNCTION public.lookup_employee_login_membership(p_employee_id text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  mapping_count bigint;
  mapping jsonb;
BEGIN
  IF coalesce(p_employee_id,'') !~ '^[A-Z][A-Z0-9_-]{1,31}$' THEN RETURN NULL; END IF;
  SELECT count(*) INTO mapping_count
    FROM public.employee_memberships m WHERE m.employee_id=p_employee_id;
  IF mapping_count<>1 THEN RETURN NULL; END IF;
  SELECT jsonb_build_object(
    'auth_user_id',m.auth_user_id,
    'employee_id',m.employee_id,
    'name',m.name,
    'role',m.role,
    'permissions',m.permissions
  ) INTO mapping
    FROM public.employee_memberships m
    WHERE m.employee_id=p_employee_id
      AND m.role IN ('Admin','Production','QC','Warehouse')
      AND m.permissions && ARRAY['/quality','/outsourcing','/molding','/work-orders','/warehouse','/shipment']::text[] AND coalesce((to_jsonb(m)->>'enabled')::boolean,true);
  RETURN mapping;
END;
$$;
REVOKE ALL ON FUNCTION public.lookup_employee_login_membership(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.lookup_employee_login_membership(text) TO service_role;

-- Store only keyed hashes of canonical employee IDs and platform-provided IPs.
-- The HMAC key is the Edge Function's service-role secret, never stored here.
CREATE TABLE IF NOT EXISTS public.employee_login_rate_limits (
  bucket_hash text PRIMARY KEY CHECK (bucket_hash ~ '^[a-f0-9]{64}$'),
  window_started_at timestamptz NOT NULL,
  attempt_count integer NOT NULL CHECK (attempt_count >= 0),
  blocked_until timestamptz
);
CREATE INDEX IF NOT EXISTS employee_login_rate_limits_window_idx
  ON public.employee_login_rate_limits(window_started_at);
ALTER TABLE public.employee_login_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.employee_login_rate_limits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.employee_login_rate_limits TO service_role;

CREATE OR REPLACE FUNCTION public.consume_employee_login_attempt(p_account_bucket text, p_ip_bucket text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  bucket text;
  current_row public.employee_login_rate_limits%ROWTYPE;
  allowed boolean := true;
  max_attempts integer;
  bucket_list text[];
BEGIN
  IF coalesce(p_account_bucket,'') !~ '^[a-f0-9]{64}$' OR
    (p_ip_bucket IS NOT NULL AND p_ip_bucket !~ '^[a-f0-9]{64}$') THEN
    RETURN false;
  END IF;

  bucket_list := CASE
    WHEN p_ip_bucket IS NULL OR p_ip_bucket=p_account_bucket THEN ARRAY[p_account_bucket]
    ELSE ARRAY[p_account_bucket,p_ip_bucket]
  END;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account_bucket, 72928403));
  DELETE FROM public.employee_login_rate_limits
    WHERE window_started_at < clock_timestamp()-interval '1 day'
      AND coalesce(blocked_until,'-infinity'::timestamptz) < clock_timestamp();

  FOREACH bucket IN ARRAY bucket_list LOOP
    max_attempts := CASE WHEN bucket=p_account_bucket THEN 8 ELSE 60 END;
    INSERT INTO public.employee_login_rate_limits(bucket_hash,window_started_at,attempt_count,blocked_until)
      VALUES(bucket,clock_timestamp(),0,NULL) ON CONFLICT(bucket_hash) DO NOTHING;
    SELECT * INTO current_row FROM public.employee_login_rate_limits WHERE bucket_hash=bucket FOR UPDATE;
    IF current_row.blocked_until IS NOT NULL AND current_row.blocked_until>clock_timestamp() THEN
      allowed := false;
    ELSIF current_row.window_started_at < clock_timestamp()-interval '15 minutes' THEN
      UPDATE public.employee_login_rate_limits
        SET window_started_at=clock_timestamp(),attempt_count=1,blocked_until=NULL
        WHERE bucket_hash=bucket;
    ELSE
      UPDATE public.employee_login_rate_limits
        SET attempt_count=attempt_count+1,
            blocked_until=CASE WHEN attempt_count+1>max_attempts
              THEN clock_timestamp()+interval '15 minutes' ELSE blocked_until END
        WHERE bucket_hash=bucket;
      IF current_row.attempt_count+1>max_attempts THEN allowed := false; END IF;
    END IF;
  END LOOP;
  RETURN allowed;
END; $$;
REVOKE ALL ON FUNCTION public.consume_employee_login_attempt(text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.consume_employee_login_attempt(text,text) TO service_role;

CREATE OR REPLACE FUNCTION public.clear_employee_login_attempt(p_account_bucket text, p_ip_bucket text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF coalesce(p_account_bucket,'') !~ '^[a-f0-9]{64}$' OR
    (p_ip_bucket IS NOT NULL AND p_ip_bucket !~ '^[a-f0-9]{64}$') THEN
    RETURN;
  END IF;
  -- Success resets only the known account counter; the shared IP bucket keeps
  -- its budget so a successful login cannot reset throttling for other users.
  DELETE FROM public.employee_login_rate_limits WHERE bucket_hash=p_account_bucket;
END; $$;
REVOKE ALL ON FUNCTION public.clear_employee_login_attempt(text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.clear_employee_login_attempt(text,text) TO service_role;

COMMIT;
