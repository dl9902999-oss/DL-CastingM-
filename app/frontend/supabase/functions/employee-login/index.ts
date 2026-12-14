import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.108.2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
};

const allowedRoles = new Set(['Admin', 'Production', 'QC', 'Warehouse']);
const allowedPaths = new Set([
  '/dashboard', '/customers', '/suppliers', '/outsourcing', '/work-orders', '/molding',
  '/melting-management', '/quality', '/warehouse', '/shipment', '/mold-management',
  '/traceability', '/sync-history', '/user-management', '/sync-verify',
]);
const genericFailure = { error: '員工編號或密碼錯誤，或此帳號尚未啟用雲端品質權限' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

async function readBoundedBody(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

async function hmacHex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function validPermissions(value: unknown, role: string): value is string[] {
  return Array.isArray(value) && value.every((path: unknown) =>
    typeof path === 'string' && allowedPaths.has(path) &&
    (role === 'Admin' || !['/user-management', '/sync-verify'].includes(path))) &&
    value.some(path => ['/quality','/outsourcing','/molding','/work-orders','/warehouse','/shipment'].includes(path));
}

export function createEmployeeLoginHandler(
  createAdminClient: typeof createClient,
  createPasswordClient: typeof createClient,
  getSecret: (name: string) => string | undefined,
) {
  return async (request: Request): Promise<Response> => {
    if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
    if (request.method !== 'POST') return json(genericFailure, 405);

    try {
      const contentLength = Number(request.headers.get('content-length') || 0);
      if (contentLength > 4096) return json(genericFailure, 413);
      const rawBody = await readBoundedBody(request, 4096);
      if (rawBody === null) return json(genericFailure, 413);
      const body = JSON.parse(rawBody);
      const employeeId = typeof body?.employee_id === 'string'
        ? body.employee_id.trim().toUpperCase() : '';
      const password = typeof body?.password === 'string' ? body.password : '';
      if (!/^[A-Z][A-Z0-9_-]{1,31}$/.test(employeeId) || password.length < 1 || password.length > 256) {
        return json(genericFailure, 401);
      }

      const url = getSecret('SUPABASE_URL');
      const serviceRoleKey = getSecret('SUPABASE_SERVICE_ROLE_KEY');
      const anonKey = getSecret('SUPABASE_ANON_KEY');
      if (!url || !serviceRoleKey || !anonKey) {
        return json({ error: '雲端登入服務尚未完成安全設定' }, 503);
      }

      const admin = createAdminClient(url, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const accountBucket = await hmacHex(serviceRoleKey, `employee:${employeeId}`);
      // Only trust the platform-provided Cloudflare address. If absent, the
      // account bucket still limits attempts; never trust a caller-set XFF.
      const clientIp = request.headers.get('cf-connecting-ip')?.trim() || '';
      const ipBucket = clientIp ? await hmacHex(serviceRoleKey, `ip:${clientIp}`) : null;
      const rate = await admin.rpc('consume_employee_login_attempt', {
        p_account_bucket: accountBucket,
        p_ip_bucket: ipBucket,
      });
      if (rate.error) return json({ error: '雲端登入服務暫不可用，請稍後再試' }, 503);
      if (rate.data !== true) return json(genericFailure, 429);

      // The existing mapping table is not exposed through the Data API. Read
      // only its five current columns through a service-role-only SQL function.
      const membershipResult = await admin.rpc('lookup_employee_login_membership', {
        p_employee_id: employeeId,
      });
      const membership = membershipResult.data;
      if (membershipResult.error || !membership || membership.employee_id !== employeeId ||
          !allowedRoles.has(membership.role) || typeof membership.name !== 'string' ||
          !validPermissions(membership.permissions, membership.role)) {
        return json(genericFailure, 401);
      }

      const authResult = await admin.auth.admin.getUserById(membership.auth_user_id);
      const authUser = authResult.data.user;
      if (authResult.error || authUser?.id !== membership.auth_user_id || !authUser.email) {
        return json(genericFailure, 401);
      }

      // Supabase Auth, not a plaintext legacy profile field, verifies the
      // password. The mapped email stays server-side; only the verified session
      // is returned to the employee-ID login UI.
      const passwordClient = createPasswordClient(url, anonKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const signIn = await passwordClient.auth.signInWithPassword({ email: authUser.email, password });
      const session = signIn.data.session;
      if (signIn.error || !session || session.user.id !== membership.auth_user_id ||
          !session.access_token || !session.refresh_token) {
        return json(genericFailure, 401);
      }

      // Failed cleanup must not invalidate an already verified Auth session;
      // the next attempt is still protected by Supabase Auth's token limiter.
      try {
        await admin.rpc('clear_employee_login_attempt', {
          p_account_bucket: accountBucket,
          p_ip_bucket: ipBucket,
        });
      } catch {
        // Keep the successful Auth session; the persistent IP counter is retained.
      }

      return json({
        user_id: membership.auth_user_id,
        employee_id: membership.employee_id,
        name: membership.name,
        role: membership.role,
        permissions: membership.permissions,
        access_token: session.access_token,
        refresh_token: session.refresh_token,
      });
    } catch {
      // Never log or return credentials, the mapped email, or service details.
      return json(genericFailure, 401);
    }
  };
}

Deno.serve(createEmployeeLoginHandler(createClient, createClient, name => Deno.env.get(name)));
