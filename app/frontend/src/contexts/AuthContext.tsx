import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { UserProfile } from '@/lib/types';
import { getCurrentUser, login as storeLogin, logout as storeLogout, initDemoUsers } from '@/lib/store';
import { dsLogin } from '@/lib/dataService';
import { supabase } from '@/lib/supabase';
import { createVerifiedAuth } from '@/lib/verifiedAuth';

interface AuthContextType {
  user: UserProfile | null;
  login: (employeeId: string, password: string) => Promise<{ success: boolean; error?: string }>;
  logout: () => void;
  isLoading: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    // Ensure demo users exist after every sync event
    initDemoUsers();
    const currentUser = getCurrentUser();
    setUser(currentUser);
    let cancelled = false;
    const verifiedAuth = createVerifiedAuth(supabase);

    void (async () => {
      try {
        const { data: sessionData } = await supabase.auth.getSession();
        if (sessionData.session) {
          if (!currentUser) {
            await verifiedAuth.clearCloudSession();
          } else {
            const cloudProfile = await verifiedAuth.currentProfile(currentUser);
            if (cloudProfile.employee_id !== currentUser.employee_id) {
              await verifiedAuth.clearCloudSession();
            } else if (!cancelled) {
              localStorage.setItem('foundry_current_user', JSON.stringify(cloudProfile));
              setUser(cloudProfile);
            }
          }
        }
      } catch {
        // A stale or unmapped cloud session must never grant quality access.
        await verifiedAuth.clearCloudSession().catch(() => undefined);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, []);

  const login = async (employeeId: string, password: string): Promise<{ success: boolean; error?: string }> => {
    // Ensure demo users exist before attempting login
    initDemoUsers();

    const verifiedAuth = createVerifiedAuth(supabase);
    // Do not allow a previous employee's cloud token to survive a new local login.
    await verifiedAuth.clearCloudSession().catch(() => undefined);

    try {
      // Try Supabase login first (dsLogin handles fallback to localStorage internally)
      const loggedInUser = await dsLogin(employeeId, password);
      if (loggedInUser) {
        let activeUser = loggedInUser;
        let cloudWarning: string | undefined;
        try {
          activeUser = await verifiedAuth.loginEmployee(employeeId, password);
        } catch {
          // Preserve the original login path. Cloud-only operations remain
          // fail-closed until a trusted employee/auth membership is configured.
          await verifiedAuth.clearCloudSession().catch(() => undefined);
          cloudWarning = '員工編號與密碼的本機登入成功，但雲端身分驗證未成功，因此品質清單不會載入、操作也不會保存。請管理員核對員工雲端帳號連結；密碼必須能驗證該雲端帳號。';
        }
        // Save to localStorage for session persistence
        localStorage.setItem('foundry_current_user', JSON.stringify(activeUser));
        setUser(activeUser);
        return { success: true, error: cloudWarning };
      }
      return { success: false, error: '員工編號或密碼錯誤' };
    } catch (err: unknown) {
      // If Supabase fails with network error, try local login as fallback
      console.warn('[AuthContext] Supabase login failed, trying local:', err);
      const localUser = storeLogin(employeeId, password);
      if (localUser) {
        setUser(localUser);
        return { success: true, error: '（離線模式登入）' };
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('timeout') || msg.includes('network') || msg.includes('fetch')) {
        return { success: false, error: '網路連線逾時，請確認網路狀態後重試' };
      }
      return { success: false, error: '登入失敗，請稍後重試' };
    }
  };

  const logout = () => {
    void supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
    storeLogout();
    setUser(null);
  };

  return (
    <AuthContext.Provider value={{ user, login, logout, isLoading }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
