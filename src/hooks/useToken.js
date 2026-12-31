import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { decodeJwt, parseCurlToSession, silentReauthenticate } from '../utils/auth';
import { getPartitionItem, setPartitionItem, removePartitionItem } from '../utils/partitionStorage';

const FALLBACK_KEYS = [
  'nexus_flow_token',
  'nexus_active_token',
  'vdesk_auth_token',
  'token',
  'jwt',
  'accessToken',
  'p2p_auth_token'
];

function findStoredToken() {
  // 1. Check partition-scoped token first
  try {
    const partitioned = getPartitionItem('flow_token') || getPartitionItem('token');
    if (partitioned && typeof partitioned === 'string' && partitioned.includes('.')) {
      return partitioned.trim().replace(/^Bearer\s+/i, '');
    }
  } catch {}

  if (typeof localStorage === 'undefined') return null;

  // 2. Check known keys
  for (const key of FALLBACK_KEYS) {
    const val = localStorage.getItem(key);
    if (val && typeof val === 'string' && val.includes('.')) {
      return val.trim().replace(/^Bearer\s+/i, '');
    }
  }

  // 3. Check JSON sessions like vdesk_session
  try {
    const rawSession = localStorage.getItem('vdesk_session');
    if (rawSession) {
      const parsed = JSON.parse(rawSession);
      const token = parsed?.token || parsed?.accessToken || parsed?.jwt;
      if (token && typeof token === 'string') {
        return token.trim().replace(/^Bearer\s+/i, '');
      }
    }
  } catch {}

  return null;
}

export function useToken() {
  const [token, setTokenState] = useState(() => {
    return findStoredToken();
  });
  const [cookies, setCookiesState] = useState(() => {
    try {
      return getPartitionItem('cookies') || (typeof localStorage !== 'undefined' ? localStorage.getItem('nexus_flow_cookies') : null);
    } catch {
      return null;
    }
  });
  const [isReauthenticating, setIsReauthenticating] = useState(false);
  const reauthTimerRef = useRef(null);

  const setToken = useCallback((newToken, newCookies = null) => {
    if (newToken && typeof newToken === 'string') {
      const clean = newToken.trim().replace(/^Bearer\s+/i, '');
      setPartitionItem('flow_token', clean);
      setPartitionItem('token', clean);
      if (newCookies) {
        setPartitionItem('cookies', newCookies);
        try { localStorage.setItem('nexus_flow_cookies', newCookies); } catch {}
        setCookiesState(newCookies);
      }
      setTokenState(clean);
    } else {
      removePartitionItem('flow_token');
      removePartitionItem('token');
      removePartitionItem('cookies');
      try { localStorage.removeItem('nexus_flow_cookies'); } catch {}
      setCookiesState(null);
      setTokenState(null);
    }
  }, []);

  const importCurl = useCallback((curlString) => {
    const { token: extractedToken, cookies: extractedCookies } = parseCurlToSession(curlString);
    if (extractedToken) {
      setToken(extractedToken, extractedCookies);
      return true;
    }
    return false;
  }, [setToken]);

  const clearToken = useCallback(() => {
    setToken(null);
  }, [setToken]);

  const payload = useMemo(() => {
    return decodeJwt(token);
  }, [token]);

  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10000);
    return () => clearInterval(timer);
  }, []);

  const isExpired = useMemo(() => {
    if (!payload?.exp) return false;
    return now >= payload.exp;
  }, [payload, now]);

  const role = payload?.role || (token ? 'ROLE_TRADER' : 'NONE');

  const hasSavedCredentials = useMemo(() => {
    void token;
    try {
      return Boolean(getPartitionItem('saved_username') && getPartitionItem('saved_password'));
    } catch {
      return false;
    }
  }, [token]);

  const reauthenticate = useCallback(async () => {
    setIsReauthenticating(true);
    try {
      const res = await silentReauthenticate();
      if (res.ok && res.token) {
        setToken(res.token);
        return { ok: true, token: res.token };
      }
      return { ok: false, error: res.error };
    } finally {
      setIsReauthenticating(false);
    }
  }, [setToken]);

  // Proactive background auto-renewal before token expires
  useEffect(() => {
    if (reauthTimerRef.current) {
      clearTimeout(reauthTimerRef.current);
      reauthTimerRef.current = null;
    }

    if (!token || !payload?.exp || !hasSavedCredentials) return;

    const msUntilExpiry = payload.exp - Date.now();
    // If expired or expiring in < 60 seconds, refresh asynchronously
    if (msUntilExpiry <= 60000) {
      const asyncRenew = setTimeout(() => {
        reauthenticate();
      }, 0);
      return () => clearTimeout(asyncRenew);
    } else {
      // Otherwise schedule renewal 60 seconds before expiration
      const triggerInMs = msUntilExpiry - 60000;
      reauthTimerRef.current = setTimeout(() => {
        reauthenticate();
      }, triggerInMs);
    }

    return () => {
      if (reauthTimerRef.current) {
        clearTimeout(reauthTimerRef.current);
      }
    };
  }, [token, payload?.exp, hasSavedCredentials, reauthenticate]);

  return {
    token,
    cookies,
    payload,
    isExpired,
    role,
    setToken,
    importCurl,
    clearToken,
    reauthenticate,
    isReauthenticating,
    hasSavedCredentials
  };
}
