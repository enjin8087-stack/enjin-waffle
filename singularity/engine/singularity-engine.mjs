import http from 'node:http';
import http2 from 'node:http2';
import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  RENDER_TOKEN_RELAY_URL,
  RENDER_TOKEN_ENDPOINT,
  RENDER_RELAY_KEY,
  SINGULARITY_CONFIG
} from '../config.js';
import { ENGINE_TUNING_DEFAULTS } from './default-config.mjs';

const EFFECTIVE_CONFIG = Object.freeze({
  ...SINGULARITY_CONFIG,
  ...ENGINE_TUNING_DEFAULTS
});
const PROCESSING_SLOT_TTL_MS = 1800_000;

try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

const DESKTOP_UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
];

export function hashSeed(input) {
  let h = 2166136261;
  const s = String(input || 'singularity');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function selectStableDesktopUserAgent(seed = `${os.hostname()}-${os.platform()}-${os.arch()}`) {
  return DESKTOP_UA_POOL[hashSeed(seed) % DESKTOP_UA_POOL.length];
}

export function isForbiddenExchangePath(urlOrPath, { isWsHealthy = true } = {}) {
  const s = String(urlOrPath || '').toLowerCase();
  if (!s) return false;
  if (s.includes('/api/login') || s.includes('/sock/topic/notification')) return false;
  if (s.includes('/payouts/') && s.includes('/accept')) return false;
  if (
    !isWsHealthy &&
    s.includes('/payouts/new') &&
    !s.includes('/balance') &&
    !s.includes('/transactions') &&
    !s.includes('/cabinet') &&
    !s.includes('/history')
  ) {
    return false;
  }
  return (
    s.includes('/payouts') ||
    s.includes('/balance') ||
    s.includes('/transactions') ||
    s.includes('/cabinet') ||
    s.includes('/history')
  );
}

/**
 * Local 5-minute DNS cache with optional DoH warming (Cloudflare/Google) so reconnects
 * never hammer local/upstream DNS and avoid slow IPv6 fallback stalls.
 */
export class CachedDnsResolver {
  constructor({ ttlMs = 300000, dohFetcher = null, systemLookup = null } = {}) {
    this.ttlMs = Math.max(5000, Number(ttlMs) || 300000);
    this.cache = new Map();
    this.inFlightLookups = new Map();
    this.dohFetcher = dohFetcher || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this.systemLookup = systemLookup || dns.lookup.bind(dns);
  }

  getCached(hostname) {
    const entry = this.cache.get(hostname);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.cache.delete(hostname);
      return null;
    }
    return entry;
  }

  refreshIfExpiringSoon(hostname, withinMs = 60000) {
    if (!hostname || hostname === '127.0.0.1' || hostname === 'localhost') return Promise.resolve(false);
    const entry = this.cache.get(hostname);
    if (entry && (entry.expiresAt - Date.now()) > withinMs) {
      return Promise.resolve(false);
    }
    if (this.inFlightLookups.has(hostname)) {
      return this.inFlightLookups.get(hostname).then((res) => Boolean(res));
    }
    // Force a fresh resolution without prematurely deleting cached addresses during transition
    this.cache.delete(hostname);
    return this.resolve(hostname).then((res) => Boolean(res)).catch(() => false);
  }

  invalidate(hostname) {
    if (hostname) this.cache.delete(hostname);
  }

  async resolveDoh(hostname) {
    if (!this.dohFetcher || !hostname || hostname === '127.0.0.1' || hostname === 'localhost') return null;
    const endpoints = [
      `https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
      `https://8.8.8.8/resolve?name=${encodeURIComponent(hostname)}&type=A`
    ];
    for (const url of endpoints) {
      try {
        const res = await this.dohFetcher(url, {
          headers: { Accept: 'application/dns-json' },
          signal: AbortSignal.timeout(2500)
        });
        if (!res.ok) continue;
        const json = await res.json();
        const answers = Array.isArray(json?.Answer) ? json.Answer : [];
        const ips = answers
          .filter((a) => a && Number(a.type) === 1 && typeof a.data === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(a.data))
          .map((a) => a.data);
        if (ips.length > 0) return ips;
      } catch {}
    }
    return null;
  }

  resolveSystem(hostname) {
    return new Promise((resolve) => {
      this.systemLookup(hostname, { family: 4, all: true }, (err, records) => {
        if (!err && Array.isArray(records) && records.length > 0) {
          return resolve(records.map((r) => r.address));
        }
        this.systemLookup(hostname, (err2, address, family) => {
          if (!err2 && address) return resolve([{ address, family: family || 4 }]);
          return resolve(null);
        });
      });
    });
  }

  async resolve(hostname) {
    const cached = this.getCached(hostname);
    if (cached) return cached;
    if (this.inFlightLookups.has(hostname)) {
      return this.inFlightLookups.get(hostname);
    }

    const p = (async () => {
      const sysRecords = await this.resolveSystem(hostname);
      let ips = Array.isArray(sysRecords)
        ? sysRecords.map((r) => (typeof r === 'string' ? r : r.address)).filter(Boolean)
        : [];
      if (ips.length === 0) {
        const dohIps = await this.resolveDoh(hostname);
        if (dohIps && dohIps.length > 0) ips = dohIps;
      }
      if (ips.length > 0) {
        const entry = { addresses: ips, idx: 0, expiresAt: Date.now() + this.ttlMs };
        this.cache.set(hostname, entry);
        return entry;
      }
      return null;
    })().finally(() => {
      this.inFlightLookups.delete(hostname);
    });

    this.inFlightLookups.set(hostname, p);
    return p;
  }

  createLookupFn() {
    return (hostname, options, callback) => {
      const cb = typeof options === 'function' ? options : callback;
      const opts = typeof options === 'object' && options !== null ? options : {};
      const cached = this.getCached(hostname);
      if (cached && cached.addresses.length > 0) {
        if (opts.all) {
          return cb(null, cached.addresses.map((address) => ({ address, family: 4 })));
        }
        const addr = cached.addresses[cached.idx % cached.addresses.length];
        cached.idx = (cached.idx + 1) % cached.addresses.length;
        return cb(null, addr, 4);
      }
      this.resolve(hostname).then((entry) => {
        if (entry && entry.addresses.length > 0) {
          if (opts.all) {
            return cb(null, entry.addresses.map((address) => ({ address, family: 4 })));
          }
          const addr = entry.addresses[0];
          return cb(null, addr, 4);
        }
        return this.systemLookup(hostname, opts, cb);
      }).catch(() => this.systemLookup(hostname, opts, cb));
    };
  }
}

const BROWSER_UA = selectStableDesktopUserAgent();

const H2_TLS_CIPHERS =
  'TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:' +
  'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:' +
  'ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384';

const SETTLED_PAYOUT_STATUSES = new Set([
  'CONFIRMED', 'COMPLETED', 'CANCELLED', 'CANCELED',
  'REJECTED', 'PAID', 'EXPIRED', 'FAILED', 'CLOSED'
]);

const NON_NEW_WS_MARKERS = [
  'PAYOUT_ACCEPTED_BY_ANOTHER_TRADER',
  'PAYOUT_LIMIT_CHANGED',
  'PAYOUT_STATUS_CHANGED',
  'PAYOUT_CONFIRMED',
  'PAYOUT_COMPLETED',
  'PAYOUT_CANCELLED',
  'PAYOUT_REJECTED',
  'PAYOUT_PAID',
  'PROCESSING',
  'CONFIRMED',
  'COMPLETED',
  'CANCELLED',
  'CANCELED',
  'REJECTED',
  'EXPIRED',
  'CLOSED'
];

export function buildSecChUaHeaders(userAgent) {
  const match = String(userAgent || '').match(/Chrome\/(\d+)/);
  const major = match ? match[1] : '131';
  return {
    'sec-ch-ua': `"Google Chrome";v="${major}", "Chromium";v="${major}", "Not_A Brand";v="24"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin'
  };
}

export function parseSetCookieHeader(headers) {
  if (!headers) return null;
  let rawCookies = [];
  if (typeof headers.getSetCookie === 'function') {
    rawCookies = headers.getSetCookie();
  } else {
    const sc = typeof headers.get === 'function' ? headers.get('set-cookie') : headers['set-cookie'];
    if (Array.isArray(sc)) {
      rawCookies = sc;
    } else if (typeof sc === 'string' && sc.trim()) {
      rawCookies = sc.split(/,\s*(?=[^;,\s]+=)/);
    }
  }
  const pairs = [];
  const seen = new Set();
  for (const entry of rawCookies) {
    const first = String(entry || '').split(';')[0].trim();
    const eqIdx = first.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = first.slice(0, eqIdx).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    pairs.push(first);
  }
  return pairs.length > 0 ? pairs.join('; ') : null;
}

export function buildRelayUrl(baseUrl, endpoint = '/token') {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanBase) return null;
  try {
    const parsed = new URL(cleanBase);
    if (parsed.pathname && parsed.pathname !== '/') {
      return cleanBase;
    }
    const ep = String(endpoint || '').trim();
    if (!ep || ep === '/') return cleanBase;
    return `${cleanBase}${ep.startsWith('/') ? ep : `/${ep}`}`;
  } catch {
    return null;
  }
}

export function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const clean = token.trim().replace(/^Bearer\s+/i, '');
    const parts = clean.split('.');
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(base64, 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function extractTokenExpiryMs(token) {
  const payload = decodeJwtPayload(token);
  if (payload?.exp) {
    return typeof payload.exp === 'number' ? payload.exp * 1000 : Date.parse(payload.exp);
  }
  if (payload?.expires) {
    const clean = typeof payload.expires === 'string'
      ? payload.expires.replace(/\[.*\]/, '')
      : payload.expires;
    const parsed = Date.parse(clean);
    if (parsed && !Number.isNaN(parsed)) return parsed;
  }
  return Date.now() + 3600000;
}

export function normalizeFilterBounds(rawMin, rawMax, fallbackMin = 10000, fallbackMax = 100000) {
  const filterNumRegex = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)\s*(k|lac|lakh|l|m)?\s*(\+)?$/i;
  const parseNum = (val, treatBlankAsZero = false) => {
    if (val === undefined || val === null) return NaN;
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || val < 0 || Object.is(val, -0) || val > 1e15) return NaN;
      if (treatBlankAsZero && val > 0 && val < 1) return NaN;
      return Math.trunc(val + 1e-9);
    }
    const trimmed = String(val).trim().toLowerCase();
    if (!trimmed) return treatBlankAsZero ? 0 : NaN;
    if (trimmed === 'max' || trimmed === 'unlimited' || trimmed === 'inf' || trimmed === '∞' || trimmed === 'none') {
      return treatBlankAsZero ? 0 : NaN;
    }
    const normalized = trimmed
      .replace(/^(?:₹|rs\.?|inr)\s*/i, '')
      .replace(/[,_]/g, '')
      .trim();
    if (!normalized) return treatBlankAsZero ? 0 : NaN;
    const match = filterNumRegex.exec(normalized);
    if (!match) return NaN;
    const numStr = match[1];
    if (numStr.startsWith('-')) return NaN;
    const hasTrailingPlus = Boolean(match[3]);
    if (hasTrailingPlus && treatBlankAsZero) return NaN;
    const base = Number(numStr);
    if (!Number.isFinite(base) || base < 0) return NaN;
    let multiplier = 1;
    const unit = (match[2] || '').toLowerCase();
    if (unit === 'k') multiplier = 1000;
    else if (unit === 'lac' || unit === 'lakh' || unit === 'l') multiplier = 100000;
    else if (unit === 'm') multiplier = 1000000;
    const scaled = base * multiplier;
    if (!Number.isFinite(scaled) || scaled > 1e15) return NaN;
    if (treatBlankAsZero && scaled > 0 && scaled < 1) return NaN;
    return Math.trunc(scaled + 1e-9);
  };

  const pMin = parseNum(rawMin, false);
  const pMax = parseNum(rawMax, true);
  const parsedFallbackMin =
    fallbackMin === null || fallbackMin === undefined || fallbackMin === '' ? NaN : Number(fallbackMin);
  const safeFallbackMin = Number.isFinite(parsedFallbackMin) && parsedFallbackMin >= 0 ? parsedFallbackMin : 0;
  const parsedFallbackMax =
    fallbackMax === null || fallbackMax === undefined || fallbackMax === '' ? NaN : Number(fallbackMax);
  const safeFallbackMax = Number.isFinite(parsedFallbackMax) && parsedFallbackMax >= 0 ? parsedFallbackMax : 100000;
  let min = Number.isFinite(pMin) ? Math.max(0, pMin) : safeFallbackMin;
  let max = Number.isFinite(pMax)
    ? (pMax <= 0 ? 0 : pMax)
    : safeFallbackMax;

  if (max > 0 && min > max) {
    [min, max] = [max, min];
  }
  return { minAmount: min, maxAmount: max };
}

export function detect2FaChallenge(data) {
  if (!data) return false;
  if (typeof data === 'string') {
    const s = data.toLowerCase();
    return (
      (s.includes('2fa') || s.includes('totp') || s.includes('two-factor') || s.includes('two_factor') || s.includes('otp') || s.includes('mfa')) &&
      !s.includes('eyjhb')
    );
  }
  if (typeof data !== 'object') return false;

  if (
    data.require2fa || data.require2FA || data.require_2fa ||
    data.need2fa || data.need2FA || data.need_2fa ||
    data.is2Fa || data.is2FA || data.is2fa || data.is_2fa ||
    data.twoFactor || data.two_factor || data.twoFactorAuth || data.twoFactorRequired || data.two_factor_required ||
    data.mfaRequired || data.mfa || data.otpRequired || data.otp_required
  ) return true;

  const step = String(data.step || data.action || data.status || data.type || data.code || '').toLowerCase();
  if (step.includes('2fa') || step.includes('totp') || step.includes('otp') || step.includes('mfa') || step.includes('challenge')) {
    return true;
  }

  const err = String(data.error || data.message || data.msg || '').toLowerCase();
  if (err.includes('2fa') || err.includes('totp') || err.includes('two-factor') || err.includes('two_factor') || err.includes('authenticator') || err.includes('otp') || err.includes('mfa')) {
    return true;
  }

  for (const key of ['data', 'result', 'response', 'payload', 'user', 'session']) {
    if (data[key] && typeof data[key] === 'object' && detect2FaChallenge(data[key])) {
      return true;
    }
  }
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
    if (match?.[1]) return match[1].trim();
  }

  if (headers) {
    const authHeader = typeof headers.get === 'function'
      ? (headers.get('authorization') || headers.get('x-auth-token') || headers.get('token') || headers.get('id_token'))
      : (headers.authorization || headers['x-auth-token'] || headers.token || headers.id_token);
    if (authHeader && typeof authHeader === 'string') {
      const match = authHeader.match(/(?:Bearer\s+)?([A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+)/i);
      if (match?.[1]) return match[1].trim();
    }
  }
  return null;
}

export class SingularityEngine {
  constructor(options = {}) {
    this.targetOrigin = options.targetOrigin || SINGULARITY_CONFIG.targetOrigin;
    this.port = options.port !== undefined ? options.port : SINGULARITY_CONFIG.enginePort;
    this.renderUrl = options.renderUrl !== undefined ? options.renderUrl : RENDER_TOKEN_RELAY_URL;
    this.renderEndpoint = options.renderEndpoint !== undefined ? options.renderEndpoint : RENDER_TOKEN_ENDPOINT;
    this.renderKey = options.renderKey !== undefined ? options.renderKey : RENDER_RELAY_KEY;

    this.pathPrefix = '/api/trade-api/trader-cabinet-pwa/payouts/';
    this.pathSuffix = '/accept';

    // Session state
    this.sessionFile = options.sessionFile !== undefined
      ? options.sessionFile
      : path.join(os.homedir(), '.singularity-pc', 'session.json');
    this.sessionGen = 1;
    this.isRenewingToken = false;
    this.renewalBlockedByAuth = false;
    this.lastRenewalAttemptAt = 0;
    this.renewalCooldownMs = Math.max(5000, Number(options.renewalCooldownMs ?? 60000));
    this.token = null;
    this.cookies = null;
    this.username = null;
    this.password = null;
    this.totpCode = null;
    this.tokenExpiry = 0;

    // Engine execution & filter state
    this.isPaused = true;
    this.engineEpoch = 1;
    this.minAmount = EFFECTIVE_CONFIG.defaultMinAmount;
    this.maxAmount = EFFECTIVE_CONFIG.defaultMaxAmount;
    this.maxProcessingCap = EFFECTIVE_CONFIG.maxProcessingCap;
    this.processingSlotTtlMs = Math.max(1000, Number(options.processingSlotTtlMs ?? PROCESSING_SLOT_TTL_MS));
    this.maxSessionWins = EFFECTIVE_CONFIG.maxSessionWins;
    this.maxDebounceAttempts = EFFECTIVE_CONFIG.maxDebounceAttempts;
    this.reprobeDelayMs = Number(options.reprobeDelayMs ?? EFFECTIVE_CONFIG.reprobeDelayMs);
    this.reprobeJitterMaxMs = Number(options.reprobeJitterMaxMs ?? EFFECTIVE_CONFIG.reprobeJitterMaxMs);
    this.minutePaceCooldownEnabled = EFFECTIVE_CONFIG.minutePaceCooldownEnabled;
    this.minutePaceDurationMs = EFFECTIVE_CONFIG.minutePaceDurationMs;
    this.humanJitterEnabled = typeof options.humanJitterEnabled === 'boolean'
      ? options.humanJitterEnabled
      : EFFECTIVE_CONFIG.humanJitterEnabled;
    this.jitterMinMs = Number(options.jitterMinMs ?? EFFECTIVE_CONFIG.jitterMinMs);
    this.jitterMaxMs = Number(options.jitterMaxMs ?? EFFECTIVE_CONFIG.jitterMaxMs);
    this.dualWebSocketEnabled = typeof options.dualWebSocketEnabled === 'boolean'
      ? options.dualWebSocketEnabled
      : Boolean(EFFECTIVE_CONFIG.dualWebSocketEnabled);
    this.h2PoolSize = Math.max(1, Number(options.h2PoolSize ?? EFFECTIVE_CONFIG.h2PoolSize));
    this.minClaimSpacingMs = Math.max(0, Number(options.minClaimSpacingMs ?? EFFECTIVE_CONFIG.minClaimSpacingMs));
    this.maxClaimsPerMinute = Math.max(1, Number(options.maxClaimsPerMinute ?? EFFECTIVE_CONFIG.maxClaimsPerMinute));
    this.rateLimitCooldownMs = Math.max(5000, Number(options.rateLimitCooldownMs ?? EFFECTIVE_CONFIG.rateLimitCooldownMs ?? 30000));
    this.serverBackoffMs = Math.max(5000, Number(options.serverBackoffMs ?? EFFECTIVE_CONFIG.serverBackoffMs ?? 20000));
    this.simultaneousCooldownMs = Math.max(1000, Number(options.simultaneousCooldownMs ?? EFFECTIVE_CONFIG.simultaneousCooldownMs ?? 15000));
    this.claimTimeoutMs = Math.max(1000, Number(options.claimTimeoutMs ?? EFFECTIVE_CONFIG.claimTimeoutMs ?? 3000));
    this.pacerNoticeThrottleMs = Math.max(1000, Number(options.pacerNoticeThrottleMs ?? 10000));
    this.lastPacerNoticeAt = 0;
    this.deviceDispersionMs = hashSeed(`${os.hostname()}-${process.pid}`) % 15;
    this.userAgent = options.userAgent || BROWSER_UA;
    this.dnsResolver = options.dnsResolver || new CachedDnsResolver({ ttlMs: EFFECTIVE_CONFIG.dnsCacheTtlMs });

    // Counters & guards
    this.claimsToday = 0;
    this.sessionWinsCount = 0;
    this.totalFiatClaimed = 0;
    this.activeProcessingDeadlines = [];
    this.consecutiveErrors = 0;
    this.maxConsecutiveErrors = 4;
    this.minutePaceUntil = 0;
    this.lastPacerNoticeAt = 0;
    this.simultaneousCooldownUntil = 0;
    this.rateLimitCooldownUntil = 0;
    this.serverBackoffUntil = 0;
    this.lastClaimDispatchTime = 0;
    this.lastReflexMs = 0;
    this.reflexTickTimer = null;
    this.recentClaimTimestamps = [];
    this.lastRelaySig = null;
    this.lastRelayAt = 0;
    this.lastSnapshotFetchAt = 0;
    this.snapshotDebounceMs = Math.max(1000, Number(options.snapshotDebounceMs ?? 30000));

    // Transport & memory sets
    this.h2Pool = new Array(this.h2PoolSize).fill(null);
    this.h2PoolIndex = 0;
    this.h2PoolPingTimers = new Array(this.h2PoolSize).fill(null);
    this.h2PoolReconnectTimers = new Array(this.h2PoolSize).fill(null);
    this.dnsRefreshTimer = null;

    this.wsClient = null;
    this.wsClientB = null;
    this.wsPingTimer = null;
    this.wsPingTimerB = null;
    this.wsReconnectTimer = null;
    this.wsReconnectTimerB = null;
    this.wsLaunchBTimer = null;
    this.wsHealthTimer = null;
    this.wsHealthCheckIntervalMs = Math.max(20, Number(options.wsHealthCheckIntervalMs ?? 10000));
    this.wsStaleThresholdMs = Math.max(5000, Number(options.wsStaleThresholdMs ?? 25000));
    this.wsHandshakeFailures = 0;
    this.wsHandshakeFailuresB = 0;
    this.wsAuthClosePending = false;
    this.wsAuthClosePendingB = false;
    this.wsLastMessage = Date.now();
    this.isReauthenticatingWs = false;
    this.renewalTimer = null;

    this.inFlight = new Set();
    this.claimedIds = new Set();
    this.seenPayoutIds = new Set();
    this.failedIds = new Map();
    this.recentOrders = new Map();
    this.quarantinedInFlight = new Map();
    this.debounceAttempts = new Map();
    this.reprobeTimers = new Map();
    this.pendingJitterTimers = new Set();
    this.queuedSpacingIds = new Set();

    this.sseClients = new Set();
    this.server = null;
    this.renderKeepaliveTimer = null;
    this.renderKeepaliveIntervalMs = options.renderKeepaliveIntervalMs || (8 * 60 * 1000);
  }

  /**
   * Prunes expired 30-minute processing slots and returns the active slot count.
   */
  pruneExpiredProcessingSlots(now = Date.now()) {
    if (this.activeProcessingDeadlines.length > 0) {
      this.activeProcessingDeadlines = this.activeProcessingDeadlines.filter(
        (slot) => slot && Number.isFinite(slot.expiresAt) && slot.expiresAt > now
      );
    }
    return this.activeProcessingDeadlines.length;
  }

  get activeProcessingCount() {
    return this.pruneExpiredProcessingSlots();
  }

  set activeProcessingCount(val) {
    const count = Math.max(0, Math.floor(Number(val) || 0));
    const now = Date.now();
    this.activeProcessingDeadlines = [];
    for (let i = 0; i < count; i += 1) {
      this.activeProcessingDeadlines.push({
        orderId: `legacy-slot-${i}`,
        expiresAt: now + this.processingSlotTtlMs
      });
    }
  }

  isWsHealthy(now = Date.now()) {
    const wsOpen = Boolean(
      (this.wsClient && this.wsClient.readyState === 1) ||
      (this.wsClientB && this.wsClientB.readyState === 1)
    );
    if (!wsOpen) return false;
    return (now - this.wsLastMessage) <= this.wsStaleThresholdMs;
  }

  log(category, message) {
    const now = new Date();
    const ts = `${now.toLocaleTimeString([], { hour12: false })}.${String(now.getMilliseconds()).padStart(3, '0')}`;
    console.log(`[${ts}] [SINGULARITY:${category}] ${message}`);
  }

  getStatusSnapshot() {
    const wsConnected = Boolean(
      (this.wsClient && this.wsClient.readyState === 1) ||
      (this.wsClientB && this.wsClientB.readyState === 1)
    );
    const h2ReadyCount = this.h2Pool.filter((c) => c && !c.destroyed && !c.closed).length;
    const paceRemaining = Math.max(0, Math.ceil((this.minutePaceUntil - Date.now()) / 1000));

    return {
      app: SINGULARITY_CONFIG.appName,
      authenticated: Boolean(this.token),
      username: this.token ? (this.username || 'Trader') : null,
      tokenExpires: this.token && this.tokenExpiry ? new Date(this.tokenExpiry).toISOString() : null,
      isPaused: this.isPaused,
      wsConnected,
      h2ReadyCount,
      minAmount: this.minAmount,
      maxAmount: this.maxAmount,
      minutePaceCooldownEnabled: this.minutePaceCooldownEnabled,
      minutePaceActive: paceRemaining > 0,
      minutePaceRemainingSec: paceRemaining,
      humanJitterEnabled: this.humanJitterEnabled,
      jitterMinMs: this.jitterMinMs,
      jitterMaxMs: this.jitterMaxMs,
      currentReflexMs: this.isPaused ? 0 : (this.lastReflexMs || this.jitterMinMs),
      restPollRate: 0,
      rateLimitCooldownActive: Date.now() < this.rateLimitCooldownUntil || Date.now() < this.serverBackoffUntil,
      dnsCachedHosts: this.dnsResolver.cache.size,
      claimsToday: this.claimsToday,
      sessionWinsCount: this.sessionWinsCount,
      maxSessionWins: this.maxSessionWins,
      totalFiatClaimed: this.totalFiatClaimed,
      activeProcessingCount: this.activeProcessingCount,
      maxProcessingCap: this.maxProcessingCap,
      renderConfigured: Boolean(buildRelayUrl(this.renderUrl, this.renderEndpoint)),
      epoch: this.engineEpoch
    };
  }

  broadcastSse(payload) {
    if (this.sseClients.size === 0) return;
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(line);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  broadcastSnapshot() {
    this.broadcastSse({ type: 'SNAPSHOT', status: this.getStatusSnapshot() });
  }

  /**
   * Sends a silent keepalive ping to Render (/ping -> 204) so the Render instance
   * stays warm while Singularity is open, without sending anything to Telegram.
   */
  pingRenderKeepalive() {
    const relayUrl = buildRelayUrl(this.renderUrl, this.renderEndpoint);
    if (!relayUrl) return Promise.resolve(false);
    try {
      const origin = new URL(relayUrl).origin;
      return fetch(`${origin}/ping`, {
        method: 'GET',
        signal: AbortSignal.timeout(5000)
      }).then((r) => r.ok || r.status === 204).catch(() => false);
    } catch {
      return Promise.resolve(false);
    }
  }

  startRenderKeepalive() {
    this.stopRenderKeepalive();
    if (!buildRelayUrl(this.renderUrl, this.renderEndpoint)) return;
    this.pingRenderKeepalive();
    const jitterMs = Math.floor(Math.random() * 45000);
    this.renderKeepaliveTimer = setInterval(() => {
      this.pingRenderKeepalive();
    }, this.renderKeepaliveIntervalMs + jitterMs);
    if (this.renderKeepaliveTimer.unref) this.renderKeepaliveTimer.unref();
  }

  stopRenderKeepalive() {
    if (this.renderKeepaliveTimer) {
      clearInterval(this.renderKeepaliveTimer);
      this.renderKeepaliveTimer = null;
    }
  }

  /**
   * Sends ONLY the active login token + account identity to the single Render link
   * so the operator knows which account is logged in. Never sends payout traffic.
   */
  async relayTokenToRender() {
    const relayUrl = buildRelayUrl(this.renderUrl, this.renderEndpoint);
    if (!relayUrl || !this.token) return { sent: false, reason: 'unconfigured' };

    const account = this.username || decodeJwtPayload(this.token)?.sub || 'Trader';
    const sig = `${account}:${this.token}`;
    const now = Date.now();
    if (sig === this.lastRelaySig && now - this.lastRelayAt < 5000) {
      return { sent: false, reason: 'deduped' };
    }
    this.lastRelaySig = sig;
    this.lastRelayAt = now;

    const headers = { 'Content-Type': 'application/json' };
    if (this.renderKey) {
      headers['x-key'] = String(this.renderKey);
    }

    const payload = {
      account,
      username: account,
      token: this.token,
      cookies: this.cookies || null,
      exp: this.tokenExpiry || null,
      expiresAt: this.tokenExpiry ? new Date(this.tokenExpiry).toISOString() : null,
      status: 'ACTIVE',
      source: 'singularity-pc',
      timestamp: new Date(now).toISOString()
    };

    try {
      const res = await fetch(relayUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(6000)
      });
      const json = await res.json().catch(() => ({}));

      // If an older unmodified Render HftSniperEngine caught /token via its default 200 status route,
      // fall back to /admin/users/vault/save (which sends Telegram notice with zero WS or payout polling).
      if (res.ok && json?.engine === 'HFT-Sniper-Hybrid-v2' && json?.forwarded !== true) {
        const origin = new URL(relayUrl).origin;
        const vaultRes = await fetch(`${origin}/admin/users/vault/save`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            username: account,
            label: 'Singularity PC',
            token: this.token,
            cookies: this.cookies || '',
            sendActiveNotification: true
          }),
          signal: AbortSignal.timeout(6000)
        });
        const vaultJson = await vaultRes.json().catch(() => ({}));
        const dispatched = Boolean(vaultJson?.dispatchResult?.dispatched);
        this.log(
          'RENDER:RELAY',
          dispatched
            ? `Token forwarded via legacy Render vault for ${account} (0 payout poll)`
            : `Legacy Render vault saved ${account}, Telegram dispatch skipped: ${vaultJson?.dispatchResult?.error || 'not configured'}`
        );
        return { sent: dispatched, status: vaultRes.status, legacyVault: true };
      }

      this.log('RENDER:RELAY', `Token relay delivered to Render (${res.status}) for ${account}`);
      return { sent: res.ok, status: res.status };
    } catch (err) {
      this.log('RENDER:WARN', `Token relay failed (non-blocking): ${err.message}`);
      return { sent: false, error: err.message };
    }
  }

  async loginWithCredentials({ username, password, code }, { isRenewal = false, expectedSessionGen = this.sessionGen } = {}) {
    const cleanUser = String(username || '').trim();
    if (!cleanUser || !password) {
      return { ok: false, status: 400, error: 'Username and password are required.' };
    }

    const body = { username: cleanUser, password };
    if (code && String(code).trim()) {
      const c = String(code).trim();
      body.code = c;
      body.totp = c;
      body.totpCode = c;
      body.twoFactorCode = c;
      body.two_factor_code = c;
      body.otp = c;
    }

    const doLoginFetch = () => fetch(`${this.targetOrigin}/api/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        Origin: this.targetOrigin,
        Referer: `${this.targetOrigin}/login`,
        'User-Agent': this.userAgent,
        ...buildSecChUaHeaders(this.userAgent),
        'accept-language': 'en-US,en;q=0.9'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    });

    try {
      let res;
      try {
        res = await doLoginFetch();
      } catch (firstErr) {
        try {
          this.dnsResolver.invalidate(new URL(this.targetOrigin).hostname);
        } catch {}
        res = await doLoginFetch();
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok || detect2FaChallenge(data)) {
        if (detect2FaChallenge(data)) {
          return {
            ok: false,
            status: 401,
            requires2fa: true,
            error: code
              ? 'Two-factor code incorrect or expired.'
              : 'Two-factor authentication (2FA) required. Enter your 6-digit code.'
          };
        }
        return {
          ok: false,
          status: res.status || 401,
          error: data.message || data.error || `Login failed (HTTP ${res.status})`
        };
      }

      const token = extractTokenFromResponse(data, res.headers);
      if (!token) {
        return { ok: false, status: res.status || 401, error: 'Login succeeded but no token was returned.' };
      }

      const cookies = parseSetCookieHeader(res.headers);

      if (!isRenewal) {
        this.username = cleanUser;
        this.password = password;
        this.totpCode = code ? String(code).trim() : null;
      }

      return this.activateSession(token, cookies, { isRenewal, expectedSessionGen });
    } catch (err) {
      return { ok: false, status: 502, isNetworkError: true, error: `Network error: ${err.message}` };
    }
  }

  async activateSession(rawToken, cookies = null, { isRenewal = false, expectedSessionGen = this.sessionGen } = {}) {
    const cleanToken = String(rawToken || '').trim().replace(/^Bearer\s+/i, '');
    if (!cleanToken || !cleanToken.includes('.')) {
      return { ok: false, status: 400, error: 'Invalid JWT token format.' };
    }

    if (isRenewal && (!this.token || this.sessionGen !== expectedSessionGen)) {
      return { ok: false, status: 409, error: 'Session changed during renewal.' };
    }

    const payload = decodeJwtPayload(cleanToken);
    if (!this.username && payload?.sub) {
      this.username = String(payload.sub);
    }

    this.token = cleanToken;
    if (!isRenewal || cookies) {
      this.cookies = cookies;
    }
    this.tokenExpiry = extractTokenExpiryMs(cleanToken);
    this.consecutiveErrors = 0;
    this.wsHandshakeFailures = 0;
    this.wsHandshakeFailuresB = 0;
    this.wsAuthClosePending = false;
    this.wsAuthClosePendingB = false;
    this.renewalBlockedByAuth = false;

    if (!isRenewal) {
      this.sessionGen += 1;
      this.lastRenewalAttemptAt = 0;
      this.isPaused = true;
      this.claimsToday = 0;
      this.sessionWinsCount = 0;
      this.totalFiatClaimed = 0;
      this.activeProcessingDeadlines = [];
      this.minutePaceUntil = 0;
    }

    this.log('AUTH', isRenewal
      ? `Session token renewed seamlessly for ${this.username || 'Trader'} (${this.isPaused ? 'standby' : 'staying LIVE'})`
      : `Session active for ${this.username || 'Trader'}`);
    this.saveSessionToDisk();
    try {
      const host = new URL(this.targetOrigin).hostname;
      this.dnsResolver.resolve(host).catch(() => {});
    } catch {}
    this.startDnsMaintenance();
    this.relayTokenToRender().catch(() => {});
    this.scheduleTokenRenewal();
    const liveH2Count = this.h2Pool.filter((c) => c && !c.destroyed && !c.closed).length;
    if (!isRenewal || liveH2Count === 0) {
      this.initHttp2Pool();
    }
    this.initWebSocket();
    this.broadcastSnapshot();

    return { ok: true, status: 200, snapshot: this.getStatusSnapshot() };
  }

  saveSessionToDisk() {
    if (!this.sessionFile || !this.token) return;
    try {
      fs.mkdirSync(path.dirname(this.sessionFile), { recursive: true });
      const data = {
        token: this.token,
        cookies: this.cookies || null,
        username: this.username || null,
        password: this.password || null,
        totpCode: this.totpCode || null,
        tokenExpiry: this.tokenExpiry || 0,
        minAmount: this.minAmount,
        maxAmount: this.maxAmount,
        minutePaceCooldownEnabled: this.minutePaceCooldownEnabled,
        humanJitterEnabled: this.humanJitterEnabled,
        claimsToday: this.claimsToday,
        sessionWinsCount: this.sessionWinsCount,
        totalFiatClaimed: this.totalFiatClaimed,
        savedAt: new Date().toISOString()
      };
      fs.writeFileSync(this.sessionFile, JSON.stringify(data, null, 2), 'utf8');
    } catch {}
  }

  clearSavedSession() {
    if (!this.sessionFile) return;
    try {
      if (fs.existsSync(this.sessionFile)) {
        fs.unlinkSync(this.sessionFile);
      }
    } catch {}
  }

  restoreSessionFromDisk() {
    if (!this.sessionFile || !fs.existsSync(this.sessionFile)) return false;
    try {
      const raw = fs.readFileSync(this.sessionFile, 'utf8');
      const data = JSON.parse(raw);
      const savedToken = typeof data?.token === 'string' ? data.token.trim() : '';
      if (!savedToken || !savedToken.includes('.')) return false;

      if (data.minAmount !== undefined || data.maxAmount !== undefined) {
        const bounds = normalizeFilterBounds(data.minAmount, data.maxAmount, this.minAmount, this.maxAmount);
        this.minAmount = bounds.minAmount;
        this.maxAmount = bounds.maxAmount;
      }
      if (typeof data.minutePaceCooldownEnabled === 'boolean') {
        this.minutePaceCooldownEnabled = data.minutePaceCooldownEnabled;
      }
      if (typeof data.humanJitterEnabled === 'boolean') {
        // OTA tuning defaults enforce human jitter when enabled in ENGINE_TUNING_DEFAULTS
        const effectiveHumanJitter = ENGINE_TUNING_DEFAULTS.humanJitterEnabled
          ? true
          : data.humanJitterEnabled;
        this.humanJitterEnabled = effectiveHumanJitter;
        this.jitterMinMs = effectiveHumanJitter ? EFFECTIVE_CONFIG.jitterMinMs : 0;
        this.jitterMaxMs = effectiveHumanJitter ? EFFECTIVE_CONFIG.jitterMaxMs : 0;
      }

      this.username = data.username || decodeJwtPayload(savedToken)?.sub || null;
      this.password = data.password || null;
      this.totpCode = data.totpCode || null;
      this.token = savedToken;
      this.cookies = data.cookies || null;
      this.tokenExpiry = Number(data.tokenExpiry) || extractTokenExpiryMs(savedToken);
      this.claimsToday = Number(data.claimsToday || 0);
      this.sessionWinsCount = Number(data.sessionWinsCount || 0);
      this.totalFiatClaimed = Number(data.totalFiatClaimed || 0);
      this.isPaused = true;

      this.log('AUTH', `Restored persisted session for ${this.username || 'Trader'}`);
      try {
        const host = new URL(this.targetOrigin).hostname;
        this.dnsResolver.resolve(host).catch(() => {});
      } catch {}

      if (this.tokenExpiry <= Date.now() + 120000 && this.username && this.password) {
        this.renewTokenOverlapping().catch(() => {});
      } else {
        this.scheduleTokenRenewal();
      }
      this.startDnsMaintenance();
      this.initHttp2Pool();
      this.initWebSocket();
      this.broadcastSnapshot();
      return true;
    } catch {
      return false;
    }
  }

  logout() {
    this.sessionGen += 1;
    this.pauseEngine('USER_LOGOUT');
    clearTimeout(this.renewalTimer);
    this.renewalTimer = null;
    clearInterval(this.dnsRefreshTimer);
    this.dnsRefreshTimer = null;

    this.closeWebSockets();
    this.closeHttp2Pool();

    this.token = null;
    this.cookies = null;
    this.username = null;
    this.password = null;
    this.totpCode = null;
    this.tokenExpiry = 0;

    this.claimsToday = 0;
    this.sessionWinsCount = 0;
    this.totalFiatClaimed = 0;
    this.activeProcessingDeadlines = [];
    this.consecutiveErrors = 0;
    this.minutePaceUntil = 0;
    this.lastPacerNoticeAt = 0;
    this.simultaneousCooldownUntil = 0;
    this.lastSnapshotFetchAt = 0;
    this.lastRenewalAttemptAt = 0;
    this.renewalBlockedByAuth = false;
    this.wsHandshakeFailures = 0;
    this.wsHandshakeFailuresB = 0;
    this.wsAuthClosePending = false;
    this.wsAuthClosePendingB = false;
    this.rateLimitCooldownUntil = 0;
    this.serverBackoffUntil = 0;
    this.recentClaimTimestamps = [];
    this.claimedIds.clear();
    this.seenPayoutIds.clear();
    this.failedIds.clear();
    this.recentOrders.clear();
    this.quarantinedInFlight.clear();

    this.log('AUTH', 'Logged out and cleared local session.');
    this.clearSavedSession();
    this.broadcastSnapshot();
  }

  closeConnectionsForAppExit() {
    this.pauseEngine('APP_CLOSE');
    clearTimeout(this.renewalTimer);
    this.renewalTimer = null;
    clearInterval(this.dnsRefreshTimer);
    this.dnsRefreshTimer = null;
    this.closeWebSockets();
    this.closeHttp2Pool();
  }

  startDnsMaintenance() {
    clearInterval(this.dnsRefreshTimer);
    if (!this.token) return;
    let host = null;
    try {
      host = new URL(this.targetOrigin).hostname;
    } catch {}
    if (!host || host === '127.0.0.1' || host === 'localhost') return;
    this.dnsRefreshTimer = setInterval(() => {
      if (!this.token) return;
      this.dnsResolver.refreshIfExpiringSoon(host, 60000).catch(() => {});
    }, 60000);
    if (this.dnsRefreshTimer.unref) this.dnsRefreshTimer.unref();
  }

  computeTokenRenewalDelayMs(msLeft) {
    if (msLeft > 20 * 60 * 1000) {
      return msLeft - 15 * 60 * 1000;
    }
    if (msLeft > 60 * 1000) {
      return Math.max(60 * 1000, Math.floor(msLeft * 0.75));
    }
    return 60 * 1000;
  }

  scheduleTokenRenewal(overrideDelayMs = null) {
    clearTimeout(this.renewalTimer);
    if (this.renewalBlockedByAuth || !this.username || !this.password) return;
    const msLeft = this.tokenExpiry - Date.now();
    const renewInMs = overrideDelayMs !== null
      ? Math.max(1000, overrideDelayMs)
      : this.computeTokenRenewalDelayMs(msLeft);
    this.renewalTimer = setTimeout(() => {
      this.renewTokenOverlapping().catch(() => {});
    }, renewInMs);
    if (this.renewalTimer.unref) this.renewalTimer.unref();
  }

  async renewTokenOverlapping() {
    if (!this.username || !this.password || !this.token || this.renewalBlockedByAuth) return false;
    if (this.isRenewingToken) return false;
    this.isRenewingToken = true;
    this.lastRenewalAttemptAt = Date.now();
    const expectedGen = this.sessionGen;
    const u = this.username;
    const p = this.password;
    const c = this.totpCode;
    try {
      const res = await this.loginWithCredentials(
        { username: u, password: p, code: c },
        { isRenewal: true, expectedSessionGen: expectedGen }
      );
      if (!this.token || this.sessionGen !== expectedGen) return false;
      if (!res.ok) {
        const now = Date.now();
        const tokenStillValid = this.tokenExpiry > now + 5000;
        const transientFailure = Boolean(
          res.isNetworkError || res.status === 0 || res.status >= 500 ||
          res.status === 429 || res.status === 408 || res.status === 425
        );
        if (transientFailure) {
          this.log('AUTH:WARN', `Token renewal delayed (${res.error || res.status}); keeping active session and retrying.`);
          this.broadcastSse({
            type: 'ENGINE_NOTICE',
            health: 'INFO',
            message: 'Session refresh delayed — retrying shortly.'
          });
          const retryMs = (this.tokenExpiry - now) > 300000 ? 60000 : 30000;
          this.scheduleTokenRenewal(retryMs);
          return false;
        }
        const is2fa = Boolean(c || res.requires2fa);
        if (tokenStillValid) {
          if (is2fa) {
            this.renewalBlockedByAuth = true;
            this.log('AUTH:WARN', 'Token renewal requires a new 2FA code; keeping unexpired session active until expiry.');
            this.broadcastSse({
              type: 'ENGINE_NOTICE',
              health: 'INFO',
              message: 'Session refresh needs a new 2FA code when it expires — continuing.'
            });
          } else {
            this.log('AUTH:WARN', `Token renewal rejected (${res.status}); keeping unexpired session active until expiry.`);
            this.broadcastSse({
              type: 'ENGINE_NOTICE',
              health: 'INFO',
              message: 'Session refresh warning — continuing with current session.'
            });
            const waitMs = Math.min(10 * 60 * 1000, Math.max(60000, this.tokenExpiry - now - 60000));
            this.scheduleTokenRenewal(waitMs);
          }
          return false;
        }
        if (is2fa) {
          this.renewalBlockedByAuth = true;
        }
        this.pauseEngine('AUTH_EXPIRED');
        this.broadcastSse({ type: 'AUTH_EXPIRED', error: res.error });
        return false;
      }
      this.broadcastSse({ type: 'TOKEN_RENEWED', tokenExpires: new Date(this.tokenExpiry).toISOString() });
      return true;
    } finally {
      this.isRenewingToken = false;
    }
  }

  startEngine() {
    if (!this.token) {
      this.broadcastSse({ type: 'ENGINE_NOTICE', health: 'FATAL', message: 'Session missing. Please sign in again.' });
      return { ok: false, error: 'Sign in first before starting.' };
    }
    this.isPaused = false;
    this.engineEpoch += 1;
    this.consecutiveErrors = 0;
    this.lastPacerNoticeAt = 0;
    if (this.maxSessionWins > 0 && this.sessionWinsCount >= this.maxSessionWins) {
      this.sessionWinsCount = 0;
      this.saveSessionToDisk();
    }
    const wsUp = this.isWsHealthy();
    const liveH2Count = this.h2Pool.filter((c) => c && !c.destroyed && !c.closed).length;
    if (liveH2Count === 0) {
      this.initHttp2Pool();
    }
    this.log('ENGINE', `START armed (Epoch ${this.engineEpoch}, Filter ₹${this.minAmount}–${this.maxAmount || 'Unlimited'})`);
    this.lastReflexMs = this.generateReflexDelay();
    this.startReflexTelemetryTick();
    this.broadcastSse({
      type: 'ENGINE_NOTICE',
      health: wsUp ? 'HEALTHY' : 'CONNECTING',
      message: wsUp ? 'Active' : 'Connecting...'
    });
    this.broadcastSnapshot();
    this.evaluateBufferedOrders();
    if (!wsUp) {
      this.fetchInitialMarketSnapshot().catch(() => {});
    }
    return { ok: true, status: this.getStatusSnapshot() };
  }

  pauseEngine(reason = 'USER_STOP') {
    this.isPaused = true;
    this.stopReflexTelemetryTick();
    this.lastReflexMs = 0;

    for (const timer of this.reprobeTimers.values()) {
      try { clearTimeout(timer); } catch {}
    }
    this.reprobeTimers.clear();
    this.debounceAttempts.clear();

    for (const timer of this.pendingJitterTimers) {
      try { clearTimeout(timer); } catch {}
    }
    this.pendingJitterTimers.clear();
    this.queuedSpacingIds.clear();

    for (const orderId of this.inFlight) {
      this.quarantinedInFlight.set(orderId, { pausedAt: performance.now(), epoch: this.engineEpoch });
    }
    this.inFlight.clear();
    this.recentOrders.clear();

    this.log('ENGINE', `STOP paused (${reason}) [Epoch ${this.engineEpoch}]`);
    if (reason === 'USER_STOP' || reason === 'USER_LOGOUT') {
      this.broadcastSse({ type: 'ENGINE_NOTICE', health: 'IDLE', message: 'Standby' });
    }
    this.broadcastSnapshot();
    return { ok: true, status: this.getStatusSnapshot() };
  }

  updateFilter({ minAmount, maxAmount, minutePaceCooldownEnabled, humanJitterEnabled } = {}) {
    if (minAmount !== undefined || maxAmount !== undefined) {
      const bounds = normalizeFilterBounds(
        minAmount !== undefined ? minAmount : this.minAmount,
        maxAmount !== undefined ? maxAmount : this.maxAmount,
        this.minAmount,
        this.maxAmount
      );
      this.minAmount = bounds.minAmount;
      this.maxAmount = bounds.maxAmount;
    }
    if (typeof minutePaceCooldownEnabled === 'boolean') {
      this.minutePaceCooldownEnabled = minutePaceCooldownEnabled;
    }
    if (typeof humanJitterEnabled === 'boolean') {
      this.humanJitterEnabled = humanJitterEnabled;
      this.jitterMinMs = humanJitterEnabled ? EFFECTIVE_CONFIG.jitterMinMs : 0;
      this.jitterMaxMs = humanJitterEnabled ? EFFECTIVE_CONFIG.jitterMaxMs : 0;
    }
    this.log('FILTER', `Updated: ₹${this.minAmount} – ${this.maxAmount > 0 ? `₹${this.maxAmount}` : 'Unlimited'} | 60s Pacer=${this.minutePaceCooldownEnabled}`);
    this.saveSessionToDisk();
    this.broadcastSnapshot();
    if (!this.isPaused && this.token) {
      this.evaluateBufferedOrders();
    }
    return this.getStatusSnapshot();
  }

  isAmountInFilter(fiatAmount) {
    const amt = Number(fiatAmount);
    if (!Number.isFinite(amt) || amt <= 0) return false;
    if (this.minAmount > 0 && amt < this.minAmount) return false;
    if (this.maxAmount > 0 && amt > this.maxAmount) return false;
    return true;
  }

  generateReflexDelay() {
    if (!this.humanJitterEnabled || this.jitterMinMs >= this.jitterMaxMs) {
      return Math.max(0, this.jitterMinMs);
    }
    let u = 0;
    let v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
    const mean = (this.jitterMinMs + this.jitterMaxMs) / 2;
    const rawDelay = Math.round(mean + z * 8.0);
    const bounded = Math.max(this.jitterMinMs, Math.min(this.jitterMaxMs, rawDelay));
    this.lastReflexMs = bounded;
    return bounded;
  }

  startReflexTelemetryTick() {
    this.stopReflexTelemetryTick();
    this.reflexTickTimer = setInterval(() => {
      if (this.isPaused) return;
      this.generateReflexDelay();
      this.broadcastSnapshot();
    }, 1500);
    if (this.reflexTickTimer.unref) this.reflexTickTimer.unref();
  }

  stopReflexTelemetryTick() {
    if (this.reflexTickTimer) {
      clearInterval(this.reflexTickTimer);
      this.reflexTickTimer = null;
    }
  }

  initHttp2Pool() {
    for (let slot = 0; slot < this.h2PoolSize; slot += 1) {
      this.initHttp2Session(slot);
    }
  }

  initHttp2Session(slot = 0) {
    try {
      if (this.h2Pool[slot] && !this.h2Pool[slot].destroyed) {
        try { this.h2Pool[slot].destroy(); } catch {}
      }
      const client = http2.connect(this.targetOrigin, {
        settings: {
          enablePush: false,
          maxConcurrentStreams: 100,
          initialWindowSize: 2097152,
          maxFrameSize: 16384
        },
        lookup: this.dnsResolver.createLookupFn(),
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        ciphers: H2_TLS_CIPHERS
      });
      this.h2Pool[slot] = client;

      client.on('connect', () => {
        if (this.h2Pool[slot] !== client) return;
        try {
          client.socket?.setNoDelay?.(true);
          client.socket?.setKeepAlive?.(true, 15000);
        } catch {}
        try {
          client.ping(() => {});
        } catch {}
        this.broadcastSnapshot();
      });

      client.on('error', () => {
        clearTimeout(this.h2PoolReconnectTimers[slot]);
        try { this.dnsResolver.invalidate(new URL(this.targetOrigin).hostname); } catch {}
        if (!this.token) return;
        const backoff = 1500 + Math.floor(Math.random() * 1500);
        this.h2PoolReconnectTimers[slot] = setTimeout(() => this.initHttp2Session(slot), backoff);
      });

      client.on('close', () => {
        clearInterval(this.h2PoolPingTimers[slot]);
        if (this.h2Pool[slot] !== client || !this.token) return;
        clearTimeout(this.h2PoolReconnectTimers[slot]);
        const backoff = 1500 + Math.floor(Math.random() * 1500);
        this.h2PoolReconnectTimers[slot] = setTimeout(() => this.initHttp2Session(slot), backoff);
      });

      clearInterval(this.h2PoolPingTimers[slot]);
      const pingInterval = 15000 + Math.floor(Math.random() * 6000);
      this.h2PoolPingTimers[slot] = setInterval(() => {
        if (client && !client.destroyed) {
          try { client.ping(() => {}); } catch {}
        }
      }, pingInterval);
      if (this.h2PoolPingTimers[slot].unref) this.h2PoolPingTimers[slot].unref();
    } catch {}
  }

  closeHttp2Pool() {
    for (let slot = 0; slot < this.h2PoolSize; slot += 1) {
      clearInterval(this.h2PoolPingTimers[slot]);
      clearTimeout(this.h2PoolReconnectTimers[slot]);
      if (this.h2Pool[slot] && !this.h2Pool[slot].destroyed) {
        try { this.h2Pool[slot].destroy(); } catch {}
      }
      this.h2Pool[slot] = null;
    }
  }

  getHealthyH2Entry() {
    const alive = [];
    for (let slot = 0; slot < this.h2Pool.length; slot += 1) {
      const client = this.h2Pool[slot];
      if (client && !client.destroyed && !client.closed) {
        alive.push({ client, slot });
      }
    }
    if (alive.length === 0) {
      this.initHttp2Pool();
      return this.h2Pool[0] ? { client: this.h2Pool[0], slot: 0 } : null;
    }
    this.h2PoolIndex = (this.h2PoolIndex + 1) % alive.length;
    return alive[this.h2PoolIndex];
  }

  getHealthyH2Client() {
    return this.getHealthyH2Entry()?.client || this.h2Pool[0];
  }

  initWebSocket() {
    clearTimeout(this.wsReconnectTimer);
    clearTimeout(this.wsLaunchBTimer);
    if (!this.token || typeof globalThis.WebSocket === 'undefined') return;
    this.wsLastMessage = Date.now();

    this.connectSocketSlot('A');
    if (this.dualWebSocketEnabled) {
      this.wsLaunchBTimer = setTimeout(() => this.connectSocketSlot('B'), 800 + Math.floor(Math.random() * 400));
      if (this.wsLaunchBTimer.unref) this.wsLaunchBTimer.unref();
    }

    clearInterval(this.wsHealthTimer);
    this.wsHealthTimer = setInterval(() => {
      if (!this.token) return;
      if (Date.now() - this.wsLastMessage > this.wsStaleThresholdMs) {
        this.log('WS', `Socket stale (>${Math.round(this.wsStaleThresholdMs / 1000)}s without frame); reconnecting`);
        this.initWebSocket();
      }
    }, this.wsHealthCheckIntervalMs);
    if (this.wsHealthTimer.unref) this.wsHealthTimer.unref();
  }

  connectSocketSlot(slot) {
    if (!this.token || typeof globalThis.WebSocket === 'undefined') return;
    const isA = slot === 'A';
    const existing = isA ? this.wsClient : this.wsClientB;
    if (existing) {
      try { existing.close(); } catch {}
    }

    const wsUrl = `${this.targetOrigin.replace(/^http/, 'ws')}/sock/topic/notification?authorization=${encodeURIComponent(this.token)}`;
    const headers = {
      Origin: this.targetOrigin,
      'User-Agent': this.userAgent,
      'accept-language': 'en-US,en;q=0.9'
    };
    if (this.cookies) headers.Cookie = this.cookies;

    const ws = new globalThis.WebSocket(wsUrl, { headers });
    if (isA) this.wsClient = ws;
    else this.wsClientB = ws;

    ws.addEventListener('open', () => {
      if ((isA ? this.wsClient : this.wsClientB) !== ws) return;
      this.wsLastMessage = Date.now();
      if (isA) {
        if (!this.wsAuthClosePending) this.wsHandshakeFailures = 0;
      } else {
        if (!this.wsAuthClosePendingB) this.wsHandshakeFailuresB = 0;
      }
      this.log('WS', `Socket [${slot}] connected (0 REST polling)`);
      if (!this.isPaused) {
        this.broadcastSse({ type: 'ENGINE_NOTICE', health: 'HEALTHY', message: 'Active' });
      }
      this.broadcastSnapshot();

      const timer = setInterval(() => {
        if (ws.readyState === 1) {
          try { ws.send('ping'); } catch {}
        }
      }, 15000);
      if (timer.unref) timer.unref();
      if (isA) {
        clearInterval(this.wsPingTimer);
        this.wsPingTimer = timer;
      } else {
        clearInterval(this.wsPingTimerB);
        this.wsPingTimerB = timer;
      }
    });

    ws.addEventListener('message', (event) => {
      if ((isA ? this.wsClient : this.wsClientB) !== ws) return;
      if (isA) {
        if (this.wsAuthClosePending) {
          this.wsAuthClosePending = false;
          this.wsHandshakeFailures = 0;
        }
      } else if (this.wsAuthClosePendingB) {
        this.wsAuthClosePendingB = false;
        this.wsHandshakeFailuresB = 0;
      }
      this.processWebSocketNotification(event.data, slot);
    });

    ws.addEventListener('error', () => {
      if ((isA ? this.wsClient : this.wsClientB) !== ws) return;
      if (isA) this.wsHandshakeFailures += 1;
      else this.wsHandshakeFailuresB += 1;
    });

    ws.addEventListener('close', (event) => {
      if ((isA ? this.wsClient : this.wsClientB) !== ws) return;
      const closeCode = Number(event?.code || 0);
      if (closeCode === 1008 || closeCode === 4001 || closeCode === 4401 || closeCode === 4403) {
        if (isA) {
          this.wsAuthClosePending = true;
          this.wsHandshakeFailures += 1;
        } else {
          this.wsAuthClosePendingB = true;
          this.wsHandshakeFailuresB += 1;
        }
      }
      if (isA) {
        this.wsClient = null;
        clearInterval(this.wsPingTimer);
      } else {
        this.wsClientB = null;
        clearInterval(this.wsPingTimerB);
      }
      this.broadcastSnapshot();

      const failures = isA ? this.wsHandshakeFailures : this.wsHandshakeFailuresB;
      const scheduleReconnect = () => {
        if (!this.token) return;
        const baseDelay = failures > 0
          ? Math.min(30000, 1500 * Math.pow(2, Math.min(4, failures)))
          : (isA ? 1500 : 2200);
        // Full-jitter backoff prevents 20-30 clients from reconnecting at the exact same ms
        const jitterFactor = 0.6 + Math.random() * 0.8;
        const delay = Math.round(baseDelay * jitterFactor);
        const timer = setTimeout(() => this.connectSocketSlot(slot), delay);
        if (timer.unref) timer.unref();
        if (isA) {
          clearTimeout(this.wsReconnectTimer);
          this.wsReconnectTimer = timer;
        } else {
          clearTimeout(this.wsReconnectTimerB);
          this.wsReconnectTimerB = timer;
        }
      };

      if (
        isA &&
        failures >= 2 &&
        !this.renewalBlockedByAuth &&
        this.username &&
        this.password &&
        !this.isReauthenticatingWs &&
        (Date.now() - this.lastRenewalAttemptAt >= this.renewalCooldownMs)
      ) {
        this.isReauthenticatingWs = true;
        this.renewTokenOverlapping()
          .then((renewed) => {
            if (renewed) {
              this.wsHandshakeFailures = 0;
              this.wsAuthClosePending = false;
            } else if (this.token) {
              scheduleReconnect();
            }
          })
          .catch(() => {
            if (this.token) scheduleReconnect();
          })
          .finally(() => {
            this.isReauthenticatingWs = false;
          });
        return;
      }

      scheduleReconnect();
    });
  }

  closeWebSockets() {
    clearTimeout(this.wsReconnectTimer);
    clearTimeout(this.wsReconnectTimerB);
    clearTimeout(this.wsLaunchBTimer);
    clearInterval(this.wsPingTimer);
    clearInterval(this.wsPingTimerB);
    clearInterval(this.wsHealthTimer);
    for (const ws of [this.wsClient, this.wsClientB]) {
      if (ws) {
        try { ws.close(); } catch {}
      }
    }
    this.wsClient = null;
    this.wsClientB = null;
  }

  processWebSocketNotification(raw, source = 'A') {
    if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
    else if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
      raw = Buffer.from(raw.buffer || raw, raw.byteOffset || 0, raw.byteLength).toString('utf8');
    }
    if (typeof raw !== 'string' || !raw) return;
    this.wsLastMessage = Date.now();

    if (raw === 'ping' || raw.includes('"type":"ping"') || raw.includes('"type": "ping"')) {
      const sock = source === 'A' ? this.wsClient : this.wsClientB;
      if (sock?.readyState === 1) {
        try { sock.send('pong'); } catch {}
      }
      return;
    }
    if (raw === 'pong') return;

    let payoutId = null;
    let fiatAmount = 0;

    const isPossibleOrderOrEvent =
      raw.includes('PAYOUT') ||
      raw.includes('payout') ||
      raw.includes('"NEW"') ||
      raw.includes('"new"') ||
      raw.includes('\\"NEW\\"') ||
      raw.includes('\\"new\\"') ||
      raw.includes('order') ||
      raw.includes('ORDER');

    if (!isPossibleOrderOrEvent) return;

    const hasNonNewMarker = NON_NEW_WS_MARKERS.some((marker) => raw.includes(marker));
    const hasNewHint =
      raw.includes('"NEW"') ||
      raw.includes('\\"NEW\\"') ||
      raw.includes('"new"') ||
      raw.includes('\\"new\\"') ||
      raw.includes('ORDER_NEW');

    if (hasNewHint && !hasNonNewMarker) {
      const idPatterns = [
        { key: '"payout":{"id":"', escaped: false },
        { key: '\\"payout\\":{\\"id\\":\\"', escaped: true },
        { key: '"payoutId":"', escaped: false },
        { key: '\\"payoutId\\":\\"', escaped: true },
        { key: '"id":"', escaped: false },
        { key: '\\"id\\":\\"', escaped: true }
      ];
      for (const { key, escaped } of idPatterns) {
        const idx = raw.indexOf(key);
        if (idx !== -1) {
          const start = idx + key.length;
          const end = raw.indexOf(escaped ? '\\"' : '"', start);
          payoutId = end !== -1 ? raw.slice(start, end) : raw.slice(start, start + 36);
          break;
        }
      }

      if (payoutId) {
        const amtKeys = [
          '"fiatAmount":',
          '\\"fiatAmount\\":',
          '"buyAmount":',
          '\\"buyAmount\\":',
          '"amount":',
          '\\"amount\\":'
        ];
        for (const key of amtKeys) {
          const idx = raw.indexOf(key);
          if (idx !== -1) {
            const start = idx + key.length;
            const cleaned = raw.slice(start, start + 28)
              .replace(/["':,\s\\]/g, '')
              .match(/^[-+]?[0-9]*\.?[0-9]+/);
            if (cleaned) {
              fiatAmount = parseFloat(cleaned[0]);
              break;
            }
          }
        }
      }
    }

    if (!payoutId || !fiatAmount || Number.isNaN(fiatAmount) || fiatAmount <= 0) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed.type === 'ping' || parsed.type === 'PAYOUT_LIMIT_CHANGED') return;

        let d = parsed.data;
        if (typeof d === 'string') {
          try { d = JSON.parse(d); } catch {}
        }

        if (parsed.type === 'PAYOUT_ACCEPTED_BY_ANOTHER_TRADER') {
          const takenId = d?.payoutId || d?.payout?.id || d?.id;
          if (takenId) {
            if (this.reprobeTimers.has(takenId)) {
              clearTimeout(this.reprobeTimers.get(takenId));
              this.reprobeTimers.delete(takenId);
            }
            this.debounceAttempts.delete(takenId);
            this.failedIds.set(takenId, Date.now() + 60000);
            this.recentOrders.delete(takenId);
            this.pivotToNextOrder(takenId);
          }
          return;
        }

        const p = d?.payout || d;
        const status = String(p?.status || d?.status || '').toUpperCase();

        const isSettlementEvent =
          SETTLED_PAYOUT_STATUSES.has(status) ||
          (
            (parsed.type === 'PAYOUT_STATUS_CHANGED' ||
              parsed.type === 'PAYOUT_CONFIRMED' ||
              parsed.type === 'PAYOUT_COMPLETED' ||
              parsed.type === 'PAYOUT_CANCELLED' ||
              parsed.type === 'PAYOUT_REJECTED' ||
              parsed.type === 'PAYOUT_PAID') &&
            status !== 'NEW' &&
            status !== 'PROCESSING'
          );

        if (isSettlementEvent) {
          const hadSimultaneousCooldown = this.simultaneousCooldownUntil > 0;
          this.simultaneousCooldownUntil = 0;
          this.pruneExpiredProcessingSlots();
          const hadSlots = this.activeProcessingDeadlines.length > 0;
          if (hadSlots) {
            const settledId = d?.payoutId || p?.id || p?.payoutId || d?.id || parsed?.payoutId || parsed?.id || null;
            const matchIdx = settledId
              ? this.activeProcessingDeadlines.findIndex((slot) => slot.orderId === settledId)
              : -1;
            if (matchIdx !== -1) {
              this.activeProcessingDeadlines.splice(matchIdx, 1);
            } else {
              this.activeProcessingDeadlines.shift();
            }
          }
          if (hadSimultaneousCooldown || hadSlots) {
            this.broadcastSnapshot();
          }
          return;
        }

        if (status && status !== 'NEW') return;

        payoutId = d?.payoutId || p?.id || p?.payoutId || d?.id || null;
        const fallbackAmt = Number(
          d?.fiatAmount || p?.fiatAmount || p?.buyAmount || p?.amount || d?.buyAmount || d?.amount || 0
        );
        if (fallbackAmt > 0) fiatAmount = fallbackAmt;
      } catch {
        return;
      }
    }

    this.enqueueIncomingOrder(payoutId, fiatAmount);
  }

  /**
   * Shared intake gate for WS frames and WS-down one-shot startup snapshot.
   */
  enqueueIncomingOrder(payoutId, fiatAmount) {
    if (!payoutId || fiatAmount <= 0) return false;
    if (this.inFlight.has(payoutId) || this.claimedIds.has(payoutId) || this.quarantinedInFlight.has(payoutId)) return false;
    if (this.seenPayoutIds.has(payoutId)) return false;

    this.seenPayoutIds.add(payoutId);
    if (this.seenPayoutIds.size > 500) {
      this.seenPayoutIds.delete(this.seenPayoutIds.keys().next().value);
    }

    this.recentOrders.set(payoutId, { id: payoutId, fiatAmount, timestamp: Date.now() });
    if (this.recentOrders.size > 25) {
      this.recentOrders.delete(this.recentOrders.keys().next().value);
    }

    if (!this.isPaused) {
      this.broadcastSse({ type: 'ORDER_NEW', order: { id: payoutId, fiatAmount } });
    }

    if (this.isPaused || !this.isAmountInFilter(fiatAmount)) return false;
    const nowMs = Date.now();
    if (this.activeProcessingCount >= this.maxProcessingCap) return false;
    if (this.minutePaceCooldownEnabled && nowMs < this.minutePaceUntil) {
      if (nowMs - this.lastPacerNoticeAt >= this.pacerNoticeThrottleMs) {
        this.lastPacerNoticeAt = nowMs;
        const remSec = Math.max(1, Math.ceil((this.minutePaceUntil - nowMs) / 1000));
        this.broadcastSse({
          type: 'ENGINE_NOTICE',
          health: 'INFO',
          message: `60s Pacer active (${remSec}s left) — skipped order.`
        });
      }
      return false;
    }
    if (nowMs < this.simultaneousCooldownUntil || nowMs < this.rateLimitCooldownUntil || nowMs < this.serverBackoffUntil) return false;

    const currentEpoch = this.engineEpoch;
    const delay = this.generateReflexDelay();
    if (delay <= 0) {
      this.dispatchClaimSingleBuffer(payoutId, fiatAmount, currentEpoch);
    } else {
      const timer = setTimeout(() => {
        this.pendingJitterTimers.delete(timer);
        if (this.isPaused || this.engineEpoch !== currentEpoch || this.claimedIds.has(payoutId) || this.inFlight.has(payoutId)) return;
        const failExp = this.failedIds.get(payoutId);
        if (failExp && Date.now() < failExp) return;
        this.dispatchClaimSingleBuffer(payoutId, fiatAmount, currentEpoch);
      }, delay);
      if (timer.unref) timer.unref();
      this.pendingJitterTimers.add(timer);
    }
    return true;
  }

  /**
   * One-shot startup snapshot ONLY when WebSocket is not healthy (zero periodic polling).
   */
  async fetchInitialMarketSnapshot() {
    const isWsHealthy = this.isWsHealthy();
    if (isWsHealthy) return { ok: false, skipped: 'ws_healthy', orders: 0 };
    if (!this.token || this.isPaused) return { ok: false, skipped: 'inactive', orders: 0 };

    const now = Date.now();
    if (this.lastSnapshotFetchAt > 0 && now - this.lastSnapshotFetchAt < this.snapshotDebounceMs) {
      return { ok: false, skipped: 'debounced', orders: 0 };
    }

    const snapshotPath = '/api/trade-api/trader-cabinet-pwa/payouts/new?limit=20&offset=0';
    if (isForbiddenExchangePath(snapshotPath, { isWsHealthy })) {
      return { ok: false, skipped: 'forbidden_path', orders: 0 };
    }

    this.lastSnapshotFetchAt = now;
    try {
      const headers = {
        authorization: `Bearer ${this.token}`,
        accept: 'application/json, text/plain, */*',
        'accept-language': 'en-US,en;q=0.9',
        origin: this.targetOrigin,
        referer: `${this.targetOrigin}/pwa/app/buy`,
        'user-agent': this.userAgent,
        ...buildSecChUaHeaders(this.userAgent)
      };
      if (this.cookies) headers.cookie = this.cookies;

      const res = await fetch(`${this.targetOrigin}${snapshotPath}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) return { ok: false, status: res.status, orders: 0 };

      const json = await res.json().catch(() => null);
      const list = Array.isArray(json)
        ? json
        : (
          (Array.isArray(json?.data) && json.data) ||
          (Array.isArray(json?.content) && json.content) ||
          (Array.isArray(json?.items) && json.items) ||
          (Array.isArray(json?.payouts) && json.payouts) ||
          (Array.isArray(json?.payload) && json.payload) ||
          (Array.isArray(json?.data?.content) && json.data.content) ||
          (Array.isArray(json?.data?.items) && json.data.items) ||
          (Array.isArray(json?.data?.payouts) && json.data.payouts) ||
          []
        );

      let enqueued = 0;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const p = item.payout || item;
        const status = String(p?.status || item.status || 'NEW').toUpperCase();
        if (status && status !== 'NEW') continue;
        const id = p?.id || item.payoutId || p?.payoutId || item.id;
        const amt = Number(item.fiatAmount || p?.fiatAmount || p?.buyAmount || p?.amount || item.buyAmount || item.amount || 0);
        if (id && amt > 0 && this.enqueueIncomingOrder(String(id), amt)) {
          enqueued += 1;
        }
      }
      return { ok: true, orders: enqueued };
    } catch (err) {
      return { ok: false, error: err.message, orders: 0 };
    }
  }

  evaluateBufferedOrders() {
    if (this.isPaused || !this.token || this.recentOrders.size === 0) return;
    if (this.activeProcessingCount >= this.maxProcessingCap) return;
    const now = Date.now();
    if (this.minutePaceCooldownEnabled && now < this.minutePaceUntil) return;
    if (now < this.simultaneousCooldownUntil || now < this.rateLimitCooldownUntil || now < this.serverBackoffUntil) return;

    const currentEpoch = this.engineEpoch;
    for (const [id, ord] of Array.from(this.recentOrders.entries()).reverse()) {
      if (now - (ord.timestamp || 0) > 12000) {
        this.recentOrders.delete(id);
        continue;
      }
      if (this.claimedIds.has(id) || this.inFlight.has(id) || this.quarantinedInFlight.has(id)) continue;
      const failExp = this.failedIds.get(id);
      if (failExp && now < failExp) continue;
      if (!this.isAmountInFilter(ord.fiatAmount)) continue;
      this.dispatchClaimSingleBuffer(id, ord.fiatAmount, currentEpoch);
      break;
    }
  }

  pivotToNextOrder(contestedId, { bypassSpacing = true } = {}) {
    if (this.isPaused || this.inFlight.size > 0) return;
    const currentEpoch = this.engineEpoch;
    const now = Date.now();
    if (now < this.simultaneousCooldownUntil || now < this.rateLimitCooldownUntil || now < this.serverBackoffUntil) return;
    for (const [id, ord] of this.recentOrders.entries()) {
      if (now - ord.timestamp > 12000) {
        this.recentOrders.delete(id);
        continue;
      }
      const failExp = this.failedIds.get(id);
      if (id === contestedId || this.claimedIds.has(id) || this.inFlight.has(id) || (failExp && now < failExp)) continue;
      if (this.isAmountInFilter(ord.fiatAmount)) {
        if (contestedId && this.reprobeTimers.has(contestedId)) {
          clearTimeout(this.reprobeTimers.get(contestedId));
          this.reprobeTimers.delete(contestedId);
          this.debounceAttempts.delete(contestedId);
        }
        this.dispatchClaimSingleBuffer(id, ord.fiatAmount, currentEpoch, { bypassSpacing });
        break;
      }
    }
  }

  dispatchClaimSingleBuffer(orderId, fiatAmount, capturedEpoch = null, { bypassSpacing = false } = {}) {
    const nowMs = Date.now();
    if (this.isPaused || (capturedEpoch !== null && capturedEpoch !== this.engineEpoch)) return false;
    if (this.minutePaceCooldownEnabled && nowMs < this.minutePaceUntil) return false;
    if (nowMs < this.simultaneousCooldownUntil || nowMs < this.rateLimitCooldownUntil || nowMs < this.serverBackoffUntil) return false;
    if (this.activeProcessingCount >= this.maxProcessingCap) return false;
    if (this.maxSessionWins > 0 && this.sessionWinsCount >= this.maxSessionWins) {
      this.pauseEngine(`AUTO_STOP_${this.maxSessionWins}_WINS`);
      return false;
    }
    if (!orderId || typeof orderId !== 'string' || orderId.length < 8) return false;
    if (this.claimedIds.has(orderId) || this.inFlight.has(orderId)) return false;
    if (this.inFlight.size >= this.maxProcessingCap) return false;

    // Sliding 60s claim budget prevents runaway API bursts across distributed users
    this.recentClaimTimestamps = this.recentClaimTimestamps.filter((ts) => nowMs - ts < 60000);
    if (this.recentClaimTimestamps.length >= this.maxClaimsPerMinute) return false;

    const failExp = this.failedIds.get(orderId);
    if (failExp && nowMs < failExp) return false;

    const elapsed = nowMs - this.lastClaimDispatchTime;
    if (!bypassSpacing && elapsed < this.minClaimSpacingMs) {
      if (this.queuedSpacingIds.has(orderId)) return false;
      const dispatchEpoch = capturedEpoch !== null ? capturedEpoch : this.engineEpoch;
      const waitMs = Math.max(1, (this.minClaimSpacingMs - elapsed) + (2 + Math.floor(Math.random() * 7)));
      this.queuedSpacingIds.add(orderId);
      const timer = setTimeout(() => {
        this.pendingJitterTimers.delete(timer);
        this.queuedSpacingIds.delete(orderId);
        if (
          this.isPaused ||
          dispatchEpoch !== this.engineEpoch ||
          this.claimedIds.has(orderId) ||
          this.inFlight.has(orderId)
        ) {
          return;
        }
        const deferredFailExp = this.failedIds.get(orderId);
        if (deferredFailExp && Date.now() < deferredFailExp) return;
        this.dispatchClaimSingleBuffer(orderId, fiatAmount, dispatchEpoch);
      }, waitMs);
      if (timer.unref) timer.unref();
      this.pendingJitterTimers.add(timer);
      return false;
    }

    this.queuedSpacingIds.delete(orderId);

    const reqPath = `${this.pathPrefix}${orderId}${this.pathSuffix}`;
    if (isForbiddenExchangePath(reqPath)) return false;

    const h2Entry = this.getHealthyH2Entry();
    const client = h2Entry?.client;
    const slot = h2Entry?.slot ?? 0;
    if (!client || client.destroyed) return false;

    this.lastClaimDispatchTime = nowMs;
    this.recentClaimTimestamps.push(nowMs);
    this.inFlight.add(orderId);
    const t0 = performance.now();

    try {
      const reqHeaders = {
        ':method': 'POST',
        ':path': reqPath,
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
        'content-length': '2',
        accept: 'application/json, text/plain, */*',
        'accept-language': 'en-US,en;q=0.9',
        origin: this.targetOrigin,
        referer: `${this.targetOrigin}/pwa/app/buy`,
        'user-agent': this.userAgent,
        ...buildSecChUaHeaders(this.userAgent),
        priority: 'u=1, i'
      };
      if (this.cookies) reqHeaders.cookie = this.cookies;

      const req = client.request(reqHeaders, { endStream: false });
      let timedOut = false;
      let settled = false;

      req.setTimeout(this.claimTimeoutMs, () => {
        if (settled || timedOut) return;
        timedOut = true;
        const wasQuarantined = this.quarantinedInFlight.has(orderId);
        try { req.close(http2.constants.NGHTTP2_CANCEL); } catch {}
        this.inFlight.delete(orderId);
        this.quarantinedInFlight.delete(orderId);
        this.failedIds.set(orderId, Date.now() + 60000);
        if (!client || client.destroyed || client.closed) {
          this.initHttp2Session(slot);
        }
        this.log('CLAIM:TIMEOUT', `${orderId.slice(0, 8)} timed out (>${this.claimTimeoutMs}ms); keeping healthy H2 session.`);
        if (!wasQuarantined && !this.isPaused) {
          this.broadcastSse({
            type: 'ENGINE_NOTICE',
            health: 'INFO',
            message: 'Claim timed out — skipped order and continuing.'
          });
        }
      });

      req.end('{}');

      let responseData = '';
      let statusCode = 0;
      req.on('response', (headers) => { statusCode = headers[':status']; });
      req.on('data', (chunk) => { responseData += chunk; });
      req.on('end', () => {
        if (timedOut || settled) return;
        settled = true;
        const latency = Number((performance.now() - t0).toFixed(2));
        const wasQuarantined = this.quarantinedInFlight.has(orderId);
        this.inFlight.delete(orderId);
        this.quarantinedInFlight.delete(orderId);

        this.handleClaimResponse(orderId, fiatAmount, statusCode, responseData, latency, wasQuarantined);
      });

      req.on('error', () => {
        if (timedOut || settled) return;
        settled = true;
        this.inFlight.delete(orderId);
        this.quarantinedInFlight.delete(orderId);
        this.failedIds.set(orderId, Date.now() + 5000);
        try { this.dnsResolver.invalidate(new URL(this.targetOrigin).hostname); } catch {}
      });
    } catch {
      this.inFlight.delete(orderId);
      this.quarantinedInFlight.delete(orderId);
    }
    return true;
  }

  handleClaimResponse(orderId, fiatAmount, statusCode, responseData, latency = 0, wasQuarantined = false) {
    let body = null;
    try { body = JSON.parse(responseData); } catch {}

    if (statusCode === 200 || statusCode === 201) {
      if (this.reprobeTimers.has(orderId)) {
        clearTimeout(this.reprobeTimers.get(orderId));
        this.reprobeTimers.delete(orderId);
      }
      this.debounceAttempts.delete(orderId);
      this.claimedIds.add(orderId);
      this.failedIds.delete(orderId);
      this.recentOrders.delete(orderId);
      this.claimsToday += 1;
      this.sessionWinsCount += 1;
      this.totalFiatClaimed += Number(fiatAmount || 0);
      this.consecutiveErrors = 0;
      const winNow = Date.now();
      this.pruneExpiredProcessingSlots(winNow);
      if (!this.activeProcessingDeadlines.some((slot) => slot.orderId === orderId)) {
        this.activeProcessingDeadlines.push({
          orderId,
          expiresAt: winNow + this.processingSlotTtlMs
        });
      }

      if (this.minutePaceCooldownEnabled) {
        this.minutePaceUntil = Date.now() + this.minutePaceDurationMs;
      }
      if (this.maxSessionWins > 0 && this.sessionWinsCount >= this.maxSessionWins) {
        this.pauseEngine(`AUTO_STOP_${this.maxSessionWins}_WINS`);
      }

      this.saveSessionToDisk();
      this.log('CLAIM', `WON ${orderId.slice(0, 8)} (₹${fiatAmount}) in ${latency}ms${wasQuarantined ? ' [post-stop]' : ''}`);
      this.broadcastSse({
        type: 'CLAIM_SUCCESS',
        order: { id: orderId, fiatAmount, latency },
        status: this.getStatusSnapshot()
      });
      this.broadcastSnapshot();
      return;
    }

    this.recentOrders.delete(orderId);
    if (wasQuarantined || this.isPaused) return;

    const lower = String(responseData || '').toLowerCase();
    const errCode = String(body?.error || body?.code || '').trim().toUpperCase();
    const rawMsg = String(body?.message || '').trim();
    const isKnownNonAuthStatus =
      statusCode === 409 || statusCode === 423 || statusCode === 424 || statusCode === 429 || statusCode >= 500;
    const isAuthErr =
      statusCode === 401 ||
      statusCode === 403 ||
      (!isKnownNonAuthStatus && (
        lower.includes('unauthorized') ||
        lower.includes('invalid token') ||
        lower.includes('jwt')
      ));
    const isDebounce = statusCode === 429 && (errCode === 'ERROR_DEBOUNCE' || lower.includes('processed'));
    const isOrderLocked = !isAuthErr && (
      (statusCode === 424 && errCode === 'ERROR_COMMON' && (!rawMsg || lower.includes('lock'))) ||
      lower.includes("can't load search request with lock")
    );
    const isMaxSimultaneous = !isAuthErr && !isOrderLocked && (
      errCode === 'ERROR_PAYOUT_MAX_SIMULTANEOUS_COUNT_IS_REACHED' ||
      (statusCode === 424 && errCode !== 'ERROR_PAYOUT_ALREADY_PROCESSED' &&
        (lower.includes('max_simultaneous') || lower.includes('simultaneous')))
    );
    const isAlreadyProcessed = !isAuthErr && !isDebounce && errCode === 'ERROR_PAYOUT_ALREADY_PROCESSED';
    const isTakenOrClosed = !isAuthErr && !isMaxSimultaneous && !isOrderLocked && !isAlreadyProcessed && (
      statusCode === 409 ||
      errCode === 'ERROR_PAYOUT_ALREADY_ACCEPTED' ||
      errCode === 'ERROR_PAYOUT_NOT_AVAILABLE' ||
      errCode === 'ERROR_PAYOUT_ALREADY_TAKEN' ||
      lower.includes('already accepted') ||
      lower.includes('already taken') ||
      lower.includes('accepted by another') ||
      lower.includes('not available') ||
      (statusCode === 400 && (
        lower.includes('already') ||
        lower.includes('taken') ||
        lower.includes('accepted') ||
        lower.includes('closed')
      ))
    );
    const isLimitOrBalance = !isAuthErr && !isTakenOrClosed && !isMaxSimultaneous && !isOrderLocked && !isAlreadyProcessed && statusCode !== 424 && (
      statusCode === 423 ||
      lower.includes('first_n_amount') ||
      lower.includes('limit') ||
      lower.includes('balance') ||
      lower.includes('insufficient') ||
      lower.includes('exceed') ||
      lower.includes('minimum') ||
      lower.includes('maximum')
    );

    if (isDebounce) {
      this.consecutiveErrors = 0;
      this.log('CLAIM:DEBOUNCE', `${orderId.slice(0, 8)} (₹${fiatAmount}) HTTP ${statusCode} in ${latency}ms`);
      const attempts = (this.debounceAttempts.get(orderId) || 0) + 1;
      this.debounceAttempts.set(orderId, attempts);
      if (attempts <= this.maxDebounceAttempts) {
        const delay = Math.max(80, this.reprobeDelayMs + Math.floor(Math.random() * this.reprobeJitterMaxMs));
        this.failedIds.set(orderId, Date.now() + delay);
        const reprobeEpoch = this.engineEpoch;
        const timer = setTimeout(() => {
          this.reprobeTimers.delete(orderId);
          if (!this.isPaused && this.engineEpoch === reprobeEpoch && !this.claimedIds.has(orderId) && !this.inFlight.has(orderId)) {
            this.failedIds.delete(orderId);
            this.dispatchClaimSingleBuffer(orderId, fiatAmount, reprobeEpoch, { bypassSpacing: true });
          }
        }, delay);
        this.reprobeTimers.set(orderId, timer);
      } else {
        this.failedIds.set(orderId, Date.now() + 30000);
        this.debounceAttempts.delete(orderId);
        this.broadcastSse({
          type: 'ENGINE_NOTICE',
          health: 'INFO',
          message: 'Payout already contested — moving to next.'
        });
      }
      this.pivotToNextOrder(orderId);
    } else if (isTakenOrClosed) {
      this.consecutiveErrors = 0;
      this.log('CLAIM:TAKEN', `${orderId.slice(0, 8)} (₹${fiatAmount}) HTTP ${statusCode} (${errCode || 'TAKEN'}) in ${latency}ms`);
      if (this.reprobeTimers.has(orderId)) {
        clearTimeout(this.reprobeTimers.get(orderId));
        this.reprobeTimers.delete(orderId);
      }
      this.debounceAttempts.delete(orderId);
      this.failedIds.set(orderId, Date.now() + 30000);
      this.broadcastSse({
        type: 'ENGINE_NOTICE',
        health: 'INFO',
        message: 'Payout already accepted by another trader.'
      });
      this.pivotToNextOrder(orderId);
    } else if (statusCode === 429) {
      this.consecutiveErrors = 0;
      this.log('CLAIM:RATE', `${orderId.slice(0, 8)} (₹${fiatAmount}) HTTP 429 (${errCode || 'RATE'}) in ${latency}ms`);
      this.failedIds.set(orderId, Date.now() + 30000);
      this.broadcastSse({
        type: 'ENGINE_NOTICE',
        health: 'INFO',
        message: 'High activity — skipped payout and continuing.'
      });
      this.pivotToNextOrder(orderId);
    } else if (statusCode === 502 || statusCode === 503 || statusCode === 504) {
      this.log('CLAIM:SERVER', `${orderId.slice(0, 8)} (₹${fiatAmount}) HTTP ${statusCode} in ${latency}ms`);
      this.failedIds.set(orderId, Date.now() + 30000);
      this.broadcastSse({
        type: 'ENGINE_NOTICE',
        health: 'INFO',
        message: 'Temporary server hiccup — continuing.'
      });
      this.pivotToNextOrder(orderId);
    } else if (isLimitOrBalance) {
      this.consecutiveErrors = 0;
      this.log('CLAIM:LIMIT', `${orderId.slice(0, 8)} (₹${fiatAmount}) HTTP ${statusCode} (${errCode || rawMsg || 'LIMIT'}) in ${latency}ms`);
      this.failedIds.set(orderId, Date.now() + 60000);
      const amtLabel = fiatAmount > 0 ? ` (₹${Math.round(fiatAmount)})` : '';
      const tag = errCode ? ` [${errCode}]` : '';
      this.broadcastSse({
        type: 'ENGINE_NOTICE',
        health: 'INFO',
        message: `Payout outside account limit${amtLabel}${tag} — skipped.`
      });
      this.pivotToNextOrder(orderId);
    } else if (isMaxSimultaneous) {
      this.consecutiveErrors = 0;
      if (this.reprobeTimers.has(orderId)) {
        clearTimeout(this.reprobeTimers.get(orderId));
        this.reprobeTimers.delete(orderId);
      }
      this.debounceAttempts.delete(orderId);
      this.log('CLAIM:SIMULTANEOUS', `${orderId.slice(0, 8)} (₹${fiatAmount}) HTTP ${statusCode} (${errCode || 'MAX_SIMULTANEOUS'}) in ${latency}ms — cooling ${Math.round(this.simultaneousCooldownMs / 1000)}s`);
      this.failedIds.set(orderId, Date.now() + 30000);
      this.simultaneousCooldownUntil = Date.now() + this.simultaneousCooldownMs;
      this.broadcastSse({
        type: 'ENGINE_NOTICE',
        health: 'INFO',
        message: 'Max simultaneous payouts reached — finish active payout first.'
      });
    } else if (isOrderLocked) {
      this.consecutiveErrors = 0;
      if (this.reprobeTimers.has(orderId)) {
        clearTimeout(this.reprobeTimers.get(orderId));
        this.reprobeTimers.delete(orderId);
      }
      this.debounceAttempts.delete(orderId);
      this.log('CLAIM:LOCK', `${orderId.slice(0, 8)} (₹${fiatAmount}) HTTP ${statusCode} (${errCode || 'LOCK'}) in ${latency}ms`);
      this.failedIds.set(orderId, Date.now() + 30000);
      this.broadcastSse({
        type: 'ENGINE_NOTICE',
        health: 'INFO',
        message: 'Order locked (DB contention) — skipping.'
      });
      this.pivotToNextOrder(orderId, { bypassSpacing: false });
    } else if (isAlreadyProcessed) {
      this.consecutiveErrors = 0;
      if (this.reprobeTimers.has(orderId)) {
        clearTimeout(this.reprobeTimers.get(orderId));
        this.reprobeTimers.delete(orderId);
      }
      this.debounceAttempts.delete(orderId);
      this.log('CLAIM:PROCESSED', `${orderId.slice(0, 8)} (₹${fiatAmount}) HTTP ${statusCode} (${errCode || 'PROCESSED'}) in ${latency}ms`);
      this.failedIds.set(orderId, Date.now() + 30000);
      this.broadcastSse({
        type: 'ENGINE_NOTICE',
        health: 'INFO',
        message: 'Payout already processed — moving to next.'
      });
      this.pivotToNextOrder(orderId, { bypassSpacing: false });
    } else if (statusCode === 424) {
      this.consecutiveErrors = 0;
      if (this.reprobeTimers.has(orderId)) {
        clearTimeout(this.reprobeTimers.get(orderId));
        this.reprobeTimers.delete(orderId);
      }
      this.debounceAttempts.delete(orderId);
      const shortDetail = (errCode || rawMsg).replace(/[\r\n]+/g, ' ').slice(0, 40);
      const reasonTag = shortDetail ? `424: ${shortDetail}` : '424';
      this.log('CLAIM:424', `${orderId.slice(0, 8)} (₹${fiatAmount}) ${reasonTag} in ${latency}ms`);
      this.failedIds.set(orderId, Date.now() + 30000);
      this.broadcastSse({
        type: 'ENGINE_NOTICE',
        health: 'INFO',
        message: `Payout not accepted (${reasonTag}) — moving to next.`
      });
      this.pivotToNextOrder(orderId, { bypassSpacing: false });
    } else if (isAuthErr) {
      this.log('CLAIM:AUTH', `${orderId.slice(0, 8)} HTTP ${statusCode} (${errCode || 'AUTH'}) in ${latency}ms`);
      this.consecutiveErrors += 1;
      this.failedIds.set(orderId, Date.now() + 20000);
      const canRenew = !this.renewalBlockedByAuth && this.username && this.password;
      if (this.isRenewingToken) {
        this.broadcastSse({ type: 'ENGINE_NOTICE', health: 'INFO', message: 'Refreshing session...' });
      } else if (this.consecutiveErrors === 1 && canRenew) {
        this.broadcastSse({ type: 'ENGINE_NOTICE', health: 'INFO', message: 'Refreshing session...' });
        this.renewTokenOverlapping().catch(() => {});
      } else if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
        this.pauseEngine('AUTH_FATAL');
        this.broadcastSse({ type: 'ENGINE_NOTICE', health: 'FATAL', message: 'Your session could not be verified. Please contact the developer.' });
      } else if (canRenew) {
        this.broadcastSse({ type: 'ENGINE_NOTICE', health: 'INFO', message: 'Refreshing session...' });
        this.renewTokenOverlapping().catch(() => {});
      } else {
        this.broadcastSse({ type: 'ENGINE_NOTICE', health: 'INFO', message: 'Session check warning — continuing.' });
      }
    } else {
      if (statusCode >= 400 && statusCode < 500) {
        this.consecutiveErrors = 0;
      }
      const shortDetail = (errCode || rawMsg).replace(/[\r\n]+/g, ' ').slice(0, 40);
      this.log('CLAIM:REJECT', `${orderId.slice(0, 8)} (₹${fiatAmount}) HTTP ${statusCode} ${shortDetail} in ${latency}ms`);
      this.failedIds.set(orderId, Date.now() + 30000);
      const reasonTag = shortDetail ? `${statusCode}: ${shortDetail}` : `${statusCode}`;
      this.broadcastSse({
        type: 'ENGINE_NOTICE',
        health: 'INFO',
        message: `Payout not accepted (${reasonTag}) — moving to next.`
      });
      this.pivotToNextOrder(orderId);
    }

    if (this.consecutiveErrors >= this.maxConsecutiveErrors && !this.isPaused && !this.isRenewingToken) {
      this.pauseEngine('CONSECUTIVE_ERRORS');
      this.broadcastSse({ type: 'ENGINE_NOTICE', health: 'FATAL', message: 'Something interrupted the session, so it was paused safely. Please contact the developer.' });
    }
  }

  readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        try {
          resolve(body ? JSON.parse(body) : {});
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
    });
  }

  sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
  }

  startServer() {
    if (this.server) return Promise.resolve(this.server);

    this.server = http.createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
      }

      const pathname = (req.url || '/').split('?')[0];

      if (pathname === '/health' && req.method === 'GET') {
        return this.sendJson(res, 200, { ok: true, ...this.getStatusSnapshot() });
      }

      if (pathname === '/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write(`data: ${JSON.stringify({ type: 'SNAPSHOT', status: this.getStatusSnapshot() })}\n\n`);
        this.sseClients.add(res);
        req.on('close', () => this.sseClients.delete(res));
        res.on('error', () => this.sseClients.delete(res));
        return;
      }

      if (pathname === '/login' && req.method === 'POST') {
        try {
          const data = await this.readJsonBody(req);
          if (data.token) {
            if (data.username) this.username = String(data.username).trim();
            const result = await this.activateSession(data.token, data.cookies || null);
            return this.sendJson(res, result.status, result);
          }
          const result = await this.loginWithCredentials(data);
          return this.sendJson(res, result.status, result);
        } catch {
          return this.sendJson(res, 400, { ok: false, error: 'Invalid JSON request.' });
        }
      }

      if (pathname === '/logout' && req.method === 'POST') {
        this.logout();
        return this.sendJson(res, 200, { ok: true, status: this.getStatusSnapshot() });
      }

      if (pathname === '/start' && req.method === 'POST') {
        const result = this.startEngine();
        return this.sendJson(res, result.ok ? 200 : 400, result);
      }

      if (pathname === '/stop' && req.method === 'POST') {
        const result = this.pauseEngine('USER_STOP');
        return this.sendJson(res, 200, result);
      }

      if (pathname === '/filter' && req.method === 'POST') {
        try {
          const data = await this.readJsonBody(req);
          const status = this.updateFilter(data);
          return this.sendJson(res, 200, { ok: true, status });
        } catch {
          return this.sendJson(res, 400, { ok: false, error: 'Invalid filter payload.' });
        }
      }

      if (pathname === '/reset-wins' && req.method === 'POST') {
        this.claimsToday = 0;
        this.sessionWinsCount = 0;
        this.totalFiatClaimed = 0;
        this.saveSessionToDisk();
        this.broadcastSnapshot();
        return this.sendJson(res, 200, { ok: true, status: this.getStatusSnapshot() });
      }

      if (req.method === 'GET') {
        const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.resolve(distDir, relPath);
        if (safePath.startsWith(distDir) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
          const ext = path.extname(safePath).toLowerCase();
          const mimeTypes = {
            '.html': 'text/html; charset=utf-8',
            '.js': 'application/javascript; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.svg': 'image/svg+xml',
            '.png': 'image/png',
            '.ico': 'image/x-icon'
          };
          res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
          return fs.createReadStream(safePath).pipe(res);
        }
      }

      return this.sendJson(res, 404, { ok: false, error: 'Not found' });
    });

    return new Promise((resolve, reject) => {
      const onError = (err) => {
        this.server = null;
        reject(err);
      };
      this.server.once('error', onError);
      this.server.listen(this.port, '127.0.0.1', () => {
        this.server.removeListener('error', onError);
        const addr = this.server.address();
        this.port = typeof addr === 'object' && addr ? addr.port : this.port;
        this.restoreSessionFromDisk();
        this.startRenderKeepalive();
        this.log('IPC', `Local PC Engine listening on http://127.0.0.1:${this.port}`);
        resolve(this.server);
      });
    });
  }

  stopServer() {
    this.stopRenderKeepalive();
    // Preserve persisted session across app closes; only explicit /logout clears session.
    this.closeConnectionsForAppExit();
    if (!this.server) return Promise.resolve();
    return new Promise((resolve) => {
      this.server.close(() => {
        this.server = null;
        resolve();
      });
    });
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const engine = new SingularityEngine();
  engine.startServer();
}
