import type { SupabaseClient } from '@supabase/supabase-js';
import type { UserProfile } from './types';

const allowedPaths = new Set([
  '/dashboard', '/customers', '/suppliers', '/outsourcing', '/work-orders', '/molding',
  '/melting-management', '/quality', '/warehouse', '/shipment', '/mold-management',
  '/traceability', '/sync-history', '/user-management', '/sync-verify',
]);

// Employee-ID login remains the UI contract. Cloud workflow authorization is
// enforced by the database RPC against auth.uid() and employee_memberships.
export function createVerifiedAuth(client: SupabaseClient) {
  async function currentProfile(expectedProfile: UserProfile): Promise<UserProfile> {
    const { data, error } = await client.auth.getUser();
    if (error || !data.user) throw new Error('請重新登入');
    if (expectedProfile.id !== data.user.id ||
        !['Admin', 'Production', 'QC', 'Warehouse'].includes(expectedProfile.role) ||
        !Array.isArray(expectedProfile.permissions) || !expectedProfile.permissions.every((p: unknown) =>
          typeof p === 'string' && allowedPaths.has(p) &&
          (expectedProfile.role === 'Admin' || !['/user-management', '/sync-verify'].includes(p)))) {
      throw new Error('帳號尚未啟用或無法確認權限，請聯絡管理員');
    }
    return { ...expectedProfile, password: '' };
  }

  /**
   * Preserve the employee-number/password login while obtaining a separately
   * verified Supabase identity for protected cloud workflows. The public Edge
   * Function maps only an existing employee membership and lets Supabase Auth
   * verify the password. It never creates accounts or changes passwords.
   */
  async function loginEmployee(employeeId: string, password: string): Promise<UserProfile> {
    const { data, error } = await client.functions.invoke('employee-login', {
      body: { employee_id: employeeId.trim(), password },
    });
    if (error || !data || typeof data.user_id !== 'string' ||
        typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string' ||
        typeof data.employee_id !== 'string' || typeof data.name !== 'string' ||
        !['Admin', 'Production', 'QC', 'Warehouse'].includes(data.role) ||
        !Array.isArray(data.permissions) || !data.permissions.some((path: string) => ['/quality','/outsourcing','/molding','/work-orders','/warehouse','/shipment'].includes(path)) ||
        !data.permissions.every((p: unknown) => typeof p === 'string' && allowedPaths.has(p))) {
      throw new Error('雲端員工身分尚未連結或密碼不相符');
    }

    try {
      const { error: sessionError } = await client.auth.setSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
      });
      if (sessionError) throw sessionError;
      const profile: UserProfile = {
        id: data.user_id,
        employee_id: data.employee_id,
        name: data.name,
        role: data.role,
        permissions: data.permissions,
        password: '',
      };
      const verifiedProfile = await currentProfile(profile);
      if (verifiedProfile.employee_id !== employeeId.trim().toUpperCase()) {
        throw new Error('雲端員工身分不一致');
      }
      return profile;
    } catch {
      await clearCloudSession();
      throw new Error('雲端員工身分尚未啟用');
    }
  }

  async function clearCloudSession(): Promise<void> {
    await client.auth.signOut({ scope: 'local' });
  }

  return { loginEmployee, currentProfile, clearCloudSession };
}
