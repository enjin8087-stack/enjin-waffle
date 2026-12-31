/**
 * AUTH & ORDER CLAIM ENGINE
 * 
 * ACCEPT BODY VARIANTS DOCUMENTATION:
 * - Variant A: body null (Content-Length: 0, no Content-Type required). Recommended REST standard for action triggers.
 * - Variant B: body JSON.stringify({}) with Content-Type: application/json. Fallback when server requires JSON parser.
 * - Variant C: body JSON.stringify({ ...fields from detail body... }). Fallback when server requires order verification tokens/payload.
 * 
 * The acceptPayoutOrder function attempts Variant A first, and automatically executes Variant B and C
 * if the target node returns 400 Bad Request, 415 Unsupported Media Type, or 422 Unprocessable Entity.
 */

import { unifiedFetch } from './transport.js';
import { stableHeaders, TARGET_ORIGIN } from './headers.js';
import { Capacitor } from '@capacitor/core';
import { getPartitionItem, setPartitionItem } from './partitionStorage.js';
import { edgeBridge } from '../services/edgeBridge.js';

/**
 * Regex-extract Authorization: Bearer <token> and Cookie: <cookies> from pasted cURL.
 */
export function parseCurlToSession(curlString) {
  if (!curlString || typeof curlString !== 'string') {
    return { token: null, cookies: null };
  }

  const cleaned = curlString.replace(/\r\n/g, ' ').replace(/\n/g, ' ').replace(/\^/g, '');
  let token = null;
  let cookies = null;

  // 1. Extract Bearer token from -H / --header or PowerShell headers
  const authMatch = cleaned.match(/(?:-H|--header)\s+['"]?[Aa]uthorization:\s*(?:Bearer\s+)?([A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+)['"]?/i) ||
                    cleaned.match(/['"]?[Aa]uthorization['"]?\s*[:=]\s*['"]?(?:Bearer\s+)?([A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+)['"]?/i);
  if (authMatch && authMatch[1]) {
    token = authMatch[1].trim();
  } else {
    // Check for raw token paste
    const rawJwtMatch = cleaned.match(/([A-Za-z0-9-_=]{20,}\.[A-Za-z0-9-_=]{20,}\.[A-Za-z0-9-_=]{20,})/);
    if (rawJwtMatch && rawJwtMatch[1]) {
      token = rawJwtMatch[1].trim();
    }
  }

  // 2. Extract Cookie header
  const cookieMatch = cleaned.match(/(?:-H|--header)\s+['"]?[Cc]ookie:\s*([^'"\r\n]+)['"]?/i) ||
                      cleaned.match(/(?:-b|--cookie)\s+['"]?([^'"\r\n]+)['"]?/i) ||
                      cleaned.match(/['"]?[Cc]ookie['"]?\s*[:=]\s*['"]?([^'"\r\n]+)['"]?/i);
  if (cookieMatch && cookieMatch[1]) {
    cookies = cookieMatch[1].trim();
  }

  return { token, cookies };
}

/**
 * Decode JWT payload without verifying signature (safe client-side inspection).
 */
export function decodeJwt(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const cleanToken = token.trim().replace(/^Bearer\s+/i, '');
    const parts = cleanToken.split('.');
    if (parts.length < 2) return null;
    const base64Url = parts[1];
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    const jsonPayload = decodeURIComponent(
      atob(base64)
        .split('')
        .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
        .join('')
    );
    const parsed = JSON.parse(jsonPayload);

    let exp = null;
    if (parsed.exp) {
      exp = typeof parsed.exp === 'number' ? parsed.exp * 1000 : Date.parse(parsed.exp);
    } else if (parsed.expires) {
      const cleanExpires = typeof parsed.expires === 'string' ? parsed.expires.replace(/\[.*\]/, '') : parsed.expires;
      exp = Date.parse(cleanExpires);
    }

    let iat = null;
    if (parsed.iat) {
      iat = typeof parsed.iat === 'number' ? parsed.iat * 1000 : Date.parse(parsed.iat);
    }

    return {
      ...parsed,
      sub: parsed.sub || null,
      role: parsed.role || parsed.roles || 'ROLE_TRADER',
      exp,
      iat
    };
  } catch {
    return null;
  }
}

/**
 * Translates exchange authentication errors into clear, actionable human messages.
 */
export function detect2FaChallenge(data) {
  if (!data) return false;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      const s = data.toLowerCase();
      return (s.includes('2fa') || s.includes('totp') || s.includes('two-factor') || s.includes('two_factor') || s.includes('mfa')) && !s.includes('eyjhb');
    }
  }
  if (!data || typeof data !== 'object') return false;

  if (
    data.require2fa || data.need2fa || data.require_2fa || data.need_2fa ||
    data.is2Fa || data.is2FA || data.is2fa || data.is_2fa ||
    data.twoFactor || data.two_factor || data.twoFactorAuth || data.twoFactorRequired || data.two_factor_required ||
    data.mfaRequired || data.mfa || data.otpRequired || data.otp_required
  ) return true;

  const step = String(data.step || data.action || data.status || data.type || data.code || '').toLowerCase();
  if (step.includes('2fa') || step.includes('totp') || step.includes('otp') || step.includes('mfa') || step.includes('challenge')) return true;

  const err = String(data.error || data.message || data.msg || '').toLowerCase();
  if (err.includes('2fa') || err.includes('totp') || err.includes('two-factor') || err.includes('two_factor') || err.includes('authenticator') || err.includes('otp') || err.includes('mfa')) return true;

  for (const key of ['data', 'result', 'response', 'payload', 'user', 'session']) {
    if (data[key] && typeof data[key] === 'object' && detect2FaChallenge(data[key])) {
      return true;
    }
  }

  try {
    const str = JSON.stringify(data).toLowerCase();
    if ((str.includes('2fa') || str.includes('totp') || str.includes('two-factor') || str.includes('two_factor') || str.includes('otp')) && !str.includes('eyjhb')) {
      return true;
    }
  } catch {}

  return false;
}

export function extractTokenFromResponse(data, headers) {
  if (!data && !headers) return null;

  if (data && typeof data === 'object') {
    let t = data.token || data.id_token || data.accessToken || data.access_token ||
            data.jwt || data.jwtToken || data.authToken || data.auth_token ||
            data.sessionToken || data.session_token;
    if (t && typeof t === 'string' && t.length > 20) return t.trim();

    for (const key of ['data', 'result', 'response', 'payload', 'session', 'user', 'auth']) {
      const nested = data[key];
      if (nested && typeof nested === 'string' && nested.length > 20 && nested.includes('.')) {
        return nested.trim();
      }
      if (nested && typeof nested === 'object') {
        t = nested.token || nested.id_token || nested.accessToken || nested.access_token ||
            nested.jwt || nested.jwtToken || nested.authToken || nested.sessionToken;
        if (t && typeof t === 'string' && t.length > 20) return t.trim();
      }
    }
  }

  if (data) {
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    const match = str.match(/([A-Za-z0-9-_=]{20,}\.[A-Za-z0-9-_=]{20,}\.[A-Za-z0-9-_=]{20,})/);
    if (match && match[1]) return match[1].trim();
  }

  if (headers) {
    const authHeader = typeof headers.get === 'function'
      ? (headers.get('authorization') || headers.get('x-auth-token') || headers.get('token') || headers.get('id_token'))
      : (headers['authorization'] || headers['x-auth-token'] || headers['token'] || headers['id_token']);
    if (authHeader && typeof authHeader === 'string') {
      const match = authHeader.match(/(?:Bearer\s+)?([A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+)/i);
      if (match && match[1]) return match[1].trim();
    }
    const cookieHeader = typeof headers.get === 'function' ? headers.get('set-cookie') : headers['set-cookie'];
    if (cookieHeader) {
      const str = typeof cookieHeader === 'string' ? cookieHeader : JSON.stringify(cookieHeader);
      const match = str.match(/([A-Za-z0-9-_=]{20,}\.[A-Za-z0-9-_=]{20,}\.[A-Za-z0-9-_=]{20,})/);
      if (match && match[1]) return match[1].trim();
    }
  }

  return null;
}

export function mapLoginError(response) {
  const status = response?.status || 0;
  const body = response?.body;
  const rawError = body?.error || '';
  const rawMsg = body?.message || '';

  if (detect2FaChallenge(body)) {
    return 'Two-factor authentication code required or incorrect. Please enter your 6-digit TOTP code.';
  }
  if (rawError === 'ERROR_INVALID_CREDENTIALS') {
    return 'Invalid username or password. Please verify your credentials.';
  }
  if (rawError === 'ERROR_AUTH_COOLDOWN' || String(rawMsg).toLowerCase().includes('wait before requesting')) {
    return rawMsg || 'Please wait a moment before requesting a new authentication code.';
  }
  const errStr = String(rawError || rawMsg || '').toLowerCase();
  if (rawError === 'ERROR_2FA_REQUIRED' || rawError === 'ERROR_INVALID_2FA_CODE' || rawError === 'ERROR_2FA_CODE_REQUIRED' || errStr.includes('2fa') || errStr.includes('two-factor') || errStr.includes('totp') || errStr.includes('otp')) {
    return 'Two-factor authentication code required or incorrect. Please enter your 6-digit TOTP code.';
  }
  if (status === 403 || (typeof body === 'string' && body.includes('Attention Required! | Cloudflare'))) {
    return 'Cloudflare security challenge detected. Please use the "Use cURL / Token" tab to import your browser session.';
  }
  if (rawError === 'Failed to fetch' || String(rawError).includes('Failed to fetch') || rawError === 'Browser network error') {
    return 'Network connection to exchange timed out or blocked by CORS. Retrying via Frankfurt Edge Wire...';
  }
  if (rawMsg) return rawMsg;
  if (rawError) return `Authentication failed: ${rawError}`;
  if (status === 417) return 'Authentication expectation failed. Check username and password.';
  if (status === 400) return 'Invalid request format or missing credentials.';
  return `Login failed (HTTP ${status || 'Network Error'})`;
}

/**
 * Direct login via credentials.
 */
export async function login({ username, password, code, useProxy = true }) {
  const isNative = Capacitor.isNativePlatform();
  const baseUrl = useProxy && !isNative
    ? '/trade-proxy/api/login'
    : `${TARGET_ORIGIN}/api/login`;

  const headers = stableHeaders(null, true);
  const bodyData = {
    username: username.trim(),
    password: password
  };
  if (code && typeof code === 'string' && code.trim()) {
    const cleanCode = code.trim();
    bodyData.code = cleanCode;
    bodyData.totp = cleanCode;
    bodyData.totpCode = cleanCode;
    bodyData.twoFactorCode = cleanCode;
    bodyData.two_factor_code = cleanCode;
    bodyData.otp = cleanCode;
    bodyData.twoFactor = cleanCode;
    bodyData.twofa = cleanCode;
    bodyData.twoFa = cleanCode;
    bodyData.authCode = cleanCode;
    bodyData.verificationCode = cleanCode;
    bodyData.googleCode = cleanCode;
    bodyData.secondPassword = cleanCode;
    bodyData.mfaCode = cleanCode;
  }

  const response = await unifiedFetch({
    url: baseUrl,
    method: 'POST',
    headers,
    body: bodyData
  });

  if (!response.ok) {
    const friendlyMsg = mapLoginError(response);
    throw new Error(friendlyMsg);
  }

  // 1. Guard against HTML returned as 200 OK (e.g. from server SPA fallbacks)
  if (typeof response.body === 'string' && (response.body.includes('<!doctype') || response.body.includes('<html') || response.body.includes('Access Denied'))) {
    throw new Error('Local server reverse proxy returned HTML instead of API response. Please restart server.cjs.');
  }

  // 2. Parse JSON if body is a string
  let parsedBody = response.body;
  if (typeof parsedBody === 'string') {
    try {
      const parsed = JSON.parse(parsedBody);
      if (parsed && typeof parsed === 'object') {
        parsedBody = parsed;
      }
    } catch {}
  }

  // 3. Deep token extraction across all payload schemas and headers
  let token = extractTokenFromResponse(parsedBody, response.headers);

  // 4. If no token found, evaluate recursive 2FA challenge detection
  if (!token && detect2FaChallenge(parsedBody)) {
    if (code && typeof code === 'string' && code.trim()) {
      throw new Error('Two-factor authentication (2FA) code incorrect or expired. Please check your authenticator app and enter the current 6-digit code.');
    }
    throw new Error('Two-factor authentication (2FA) is required on this account. Please enter your 6-digit TOTP code in the 2FA field.');
  }

  if (!token) {
    if (parsedBody && typeof parsedBody === 'object' && (parsedBody.message || parsedBody.error)) {
      throw new Error(parsedBody.message || parsedBody.error);
    }
    throw new Error('Authentication succeeded but no token was returned. If 2FA is enabled, please enter your 6-digit TOTP code.');
  }

  // Preserve session cookies if returned
  let cookies = null;
  if (response.headers) {
    cookies = response.headers['set-cookie'] || response.headers['x-session-cookie'] || null;
    if (cookies && typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem('nexus_flow_cookies', cookies);
      } catch {}
    }
  }

  return {
    token,
    payload: decodeJwt(token),
    headers: response.headers,
    cookies
  };
}

/**
 * Automatically re-authenticates using saved credentials in localStorage without throwing unhandled UI errors.
 * Returns { ok: boolean, token?: string, error?: string, payload?: object }
 */
export async function silentReauthenticate() {
  const username = getPartitionItem('saved_username');
  const password = getPartitionItem('saved_password');

  if (!username || !password) {
    return { ok: false, error: 'No saved credentials found' };
  }

  // 1. Proactively authenticate via Frankfurt Cloud Edge if configured (Zero CORS, 1ms latency)
  try {
    if (edgeBridge?.edgeUrl) {
      const edgeRes = await edgeBridge.syncConfig({
        username: username.trim(),
        password
      });
      if (edgeRes?.ok && edgeRes.data?.token) {
        setPartitionItem('token', edgeRes.data.token);
        setPartitionItem('flow_token', edgeRes.data.token);
        return { ok: true, token: edgeRes.data.token, payload: decodeJwt(edgeRes.data.token) };
      }
    }
  } catch {}

  // 2. Fallback to local reverse proxy
  try {
    const res = await login({ username, password });
    if (res?.token) {
      setPartitionItem('token', res.token);
      setPartitionItem('flow_token', res.token);
      return { ok: true, token: res.token, payload: res.payload };
    }
    return { ok: false, error: 'No token in re-authentication response' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Step 1: Pre-requisite GET to acquire order details and server-side state lock.
 */
export async function fetchPayoutDetail({ orderId, token, useProxy = true }) {
  if (!orderId || !token) throw new Error('Missing orderId or token');

  const isNative = Capacitor.isNativePlatform();
  const url = useProxy && !isNative
    ? `/trade-proxy/api/trade-api/trader-cabinet-pwa/payouts/${orderId}`
    : `${TARGET_ORIGIN}/api/trade-api/trader-cabinet-pwa/payouts/${orderId}`;

  const headers = stableHeaders(token, false);
  return await unifiedFetch({
    url,
    method: 'GET',
    headers
  });
}

/**
 * Accept payout order: Single-shot clean claim with null body (Content-Length: 0)
 * matching official PWA Burp Suite verified signature.
 * Disables Variant B/C retries on 400/422 to prevent burning rate limits on already-taken orders.
 */
export async function acceptPayoutOrder({ orderId, token, useProxy = true }) {
  if (!orderId || !token) throw new Error('Missing orderId or token');

  const isNative = Capacitor.isNativePlatform();
  const url = useProxy && !isNative
    ? `/trade-proxy/api/trade-api/trader-cabinet-pwa/payouts/${orderId}/accept`
    : `${TARGET_ORIGIN}/api/trade-api/trader-cabinet-pwa/payouts/${orderId}/accept`;

  // Single-shot Variant A: body null (Content-Length: 0)
  const headers = stableHeaders(token, false);
  return await unifiedFetch({
    url,
    method: 'POST',
    headers,
    body: null
  });
}

/**
 * Chained claim routine: detail -> accept
 */
export async function claimOrder({ orderId, token, useProxy = true }) {
  // Step 1: Detail
  const detailRes = await fetchPayoutDetail({ orderId, token, useProxy });
  if (!detailRes.ok) {
    return {
      ok: false,
      step: 'detail',
      status: detailRes.status,
      detail: detailRes,
      accept: null
    };
  }

  // Step 2: Accept
  const acceptRes = await acceptPayoutOrder({
    orderId,
    token,
    useProxy,
    detail: detailRes
  });

  return {
    ok: acceptRes.ok,
    step: 'accept',
    status: acceptRes.status,
    detail: detailRes,
    accept: acceptRes
  };
}
