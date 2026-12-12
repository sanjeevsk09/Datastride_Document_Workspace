import { createContext, ReactNode, useCallback, useContext, useEffect, useState } from 'react';
import { api, json, Me, UNAUTHORIZED_EVENT } from './api';

interface SessionValue {
  me: Me | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  /** Re-read the current role from the server (role changes apply without re-login). */
  refresh: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const res = await api<{ user: Me }>('/auth/me');
      setMe(res.user);
    } catch {
      setMe(null);
    }
  }, []);

  useEffect(() => {
    refresh().finally(() => setLoading(false));
    const onUnauthorized = () => setMe(null);
    // Pick up role changes made by an admin while this tab was open.
    const onFocus = () => void refresh();
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    window.addEventListener('focus', onFocus);
    const t = setInterval(() => void refresh(), 30_000);
    return () => {
      window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
      window.removeEventListener('focus', onFocus);
      clearInterval(t);
    };
  }, [refresh]);

  const login = async (username: string, password: string) => {
    const res = await api<{ user: Me }>('/auth/login', json('POST', { username, password }));
    setMe(res.user);
  };
  const logout = async () => {
    await api('/auth/logout', json('POST')).catch(() => undefined);
    setMe(null);
  };

  return <SessionContext.Provider value={{ me, loading, login, logout, refresh }}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const v = useContext(SessionContext);
  if (!v) throw new Error('useSession outside provider');
  return v;
}
