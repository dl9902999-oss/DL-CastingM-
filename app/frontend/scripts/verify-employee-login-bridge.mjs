import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync('supabase/functions/employee-login/index.ts', 'utf8');
const bridgeSql = readFileSync('supabase_employee_login_bridge.sql', 'utf8');
assert.match(source, /rpc\('lookup_employee_login_membership'/);
const executableSource = source.replace(/\/\/.*$/gm, '');
assert.doesNotMatch(executableSource, /users_profile|updateUserById|email_confirm/);
assert.match(source, /signInWithPassword\(\{ email: authUser\.email, password \}\)/);
assert.match(source, /HMAC/);
assert.match(bridgeSql, /employee_memberships.*auth_user_id/s);
assert.doesNotMatch(bridgeSql, /(?:FROM|UPDATE|JOIN) public\.users_profile|ALTER TABLE public\.employee_memberships.*enabled/s);
assert.match(bridgeSql, /SECURITY DEFINER SET search_path=pg_catalog,public/);
assert.match(bridgeSql, /IF mapping_count<>1 THEN RETURN NULL; END IF/);
assert.match(bridgeSql, /GRANT EXECUTE ON FUNCTION public\.lookup_employee_login_membership\(text\) TO service_role/);
assert.match(bridgeSql, /REVOKE ALL ON FUNCTION public\.lookup_employee_login_membership\(text\) FROM PUBLIC,anon,authenticated/);
assert.match(bridgeSql, /max_attempts := CASE WHEN bucket=p_account_bucket THEN 8 ELSE 60 END/);
assert.match(bridgeSql, /GRANT EXECUTE ON FUNCTION public\.consume_employee_login_attempt\(text,text\) TO service_role/);
assert.match(bridgeSql, /GRANT EXECUTE ON FUNCTION public\.clear_employee_login_attempt\(text,text\) TO service_role/);
assert.match(source, /readBoundedBody\(request, 4096\)/);
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  reportDiagnostics: true,
});
const diagnostics = (compiled.diagnostics || []).filter(item => item.category === ts.DiagnosticCategory.Error);
assert.equal(diagnostics.length, 0, diagnostics.map(item => ts.flattenDiagnosticMessageText(item.messageText, '\n')).join('\n'));

const exportsForFunction = {};
new Function('exports', 'require', 'Deno', compiled.outputText)(
  exportsForFunction,
  () => ({ createClient: () => ({}) }),
  { serve: () => undefined, env: { get: () => undefined } },
);

const authId = '00000000-0000-0000-0000-000000000001';
const membership = {
  auth_user_id: authId,
  employee_id: 'A001',
  name: '管理員',
  role: 'Admin',
  permissions: ['/dashboard', '/quality'],
};

function setup({ rateAllowed = true, permissions = membership.permissions, authError = null, missingSecrets = false } = {}) {
  const calls = { adminLookups: 0, signIns: [], rate: [], cleared: [], secrets: [] };
  const admin = {
    rpc: async (name, args) => {
      if (name === 'consume_employee_login_attempt') {
        calls.rate.push(args);
        return { data: rateAllowed, error: null };
      }
      if (name === 'lookup_employee_login_membership') {
        calls.adminLookups += 1;
        assert.deepEqual(args, { p_employee_id: 'A001' });
        return { data: { ...membership, permissions }, error: null };
      }
      calls.cleared.push([name, args]);
      return { data: null, error: null };
    },
    auth: { admin: { getUserById: async id => {
      assert.equal(id, authId);
      return { data: { user: { id: authId, email: 'private@example.invalid' } }, error: null };
    } } },
  };
  const passwordClient = {
    auth: { signInWithPassword: async credentials => {
      calls.signIns.push(credentials);
      return authError
        ? { data: { session: null }, error: authError }
        : { data: { session: {
          user: { id: authId },
          access_token: 'access-token',
          refresh_token: 'refresh-token',
        } }, error: null };
    } },
  };
  const env = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
    SUPABASE_ANON_KEY: 'test-anon-key',
    EMPLOYEE_LOGIN_RATE_LIMIT_SECRET: 'test-rate-key',
  };
  const handler = exportsForFunction.createEmployeeLoginHandler(
    () => admin,
    () => passwordClient,
    name => { calls.secrets.push(name); return missingSecrets ? undefined : env[name]; },
  );
  return { handler, calls };
}

function request({ employeeId = 'a001', password = 'original-password', method = 'POST' } = {}) {
  return new Request('https://example.supabase.co/functions/v1/employee-login', {
    method,
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.8' },
    body: method === 'POST' ? JSON.stringify({ employee_id: employeeId, password }) : undefined,
  });
}

let test = setup();
let response = await test.handler(request());
assert.equal(response.status, 200);
const success = await response.json();
assert.deepEqual(success, {
  user_id: authId,
  employee_id: 'A001',
  name: '管理員',
  role: 'Admin',
  permissions: membership.permissions,
  access_token: 'access-token',
  refresh_token: 'refresh-token',
});
assert.equal(JSON.stringify(success).includes('private@example.invalid'), false);
assert.deepEqual(test.calls.signIns, [{ email: 'private@example.invalid', password: 'original-password' }]);
assert.equal(test.calls.adminLookups, 1);
assert.equal(test.calls.rate.length, 1);
assert.match(test.calls.rate[0].p_account_bucket, /^[a-f0-9]{64}$/);
assert.match(test.calls.rate[0].p_ip_bucket, /^[a-f0-9]{64}$/);
assert.notEqual(test.calls.rate[0].p_account_bucket, 'A001');
assert.equal(test.calls.cleared.length, 1);

test = setup({ authError: { message: 'invalid credentials' } });
response = await test.handler(request());
assert.equal(response.status, 401);
assert.deepEqual(await response.json(), { error: '員工編號或密碼錯誤，或此帳號尚未啟用雲端品質權限' });
assert.equal(test.calls.cleared.length, 0);

test = setup({ permissions: ['/dashboard'] });
response = await test.handler(request());
assert.equal(response.status, 401);
assert.equal(test.calls.signIns.length, 0);

test = setup({ rateAllowed: false });
response = await test.handler(request());
assert.equal(response.status, 429);
assert.equal(test.calls.adminLookups, 0);
assert.equal(test.calls.signIns.length, 0);

test = setup({ missingSecrets: true });
response = await test.handler(request());
assert.equal(response.status, 503);
assert.equal(test.calls.adminLookups, 0);

test = setup();
response = await test.handler(request({ employeeId: 'bad id' }));
assert.equal(response.status, 401);
assert.equal(test.calls.adminLookups, 0);
response = await test.handler(request({ method: 'GET' }));
assert.equal(response.status, 405);
test = setup();
response = await test.handler(new Request('https://example.supabase.co/functions/v1/employee-login', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(4097),
}));
assert.equal(response.status, 413);
assert.equal(test.calls.adminLookups, 0);

console.log('PASS: employee-ID bridge checks the five-column membership and /quality permission, rate limits before lookup, verifies password with Supabase Auth, returns tokens without email, and fails closed. Supabase calls mocked; no live account or data changed.');
