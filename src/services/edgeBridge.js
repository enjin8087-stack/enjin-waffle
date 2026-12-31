/**
 * Hybrid Edge Bridge Service
 * 
 * Seamlessly connects the Localhost Nexus Flow Terminal to the
 * Remote High-Frequency Wire Execution Engine (VPS in Frankfurt or Render Edge).
 * 
 * Provides:
 * - 0-Latency Bidirectional Event Streaming via SSE
 * - Synchronized Credentials & Proactive Direct Login
 * - Wire-level Claim Dispatch via Remote Pre-warmed HTTP/2 Pipeline
 * - Real-time Edge Gateway Latency Measurement
 */

import { logger } from '../utils/logger.js';
import { audio } from '../utils/audio.js';
import { getPartitionItem, setPartitionItem, removePartitionItem } from '../utils/partitionStorage.js';

class EdgeBridgeService {
  constructor() {
    this.edgeUrl = this.getStoredUrl();
    this.isConnected = false;
    this.telemetry = {
      engine: 'HFT-Sniper-Hybrid-v2',
      isPaused: true,
      autonomousMode: true,
      authenticated: false,
      username: null,
      tokenExpires: null,
      wsConnected: false,
      h2Ready: false,
      h2PoolReady: 0,
      rttMs: 0,
      claimsToday: 0,
      totalFiatClaimed: 0,
      dailyQuotaAmount: 0,
      competitorSpeed: null,
      gatewayPingMs: null,
      microBreakActive: false,
      minutePaceCooldownEnabled: true,
      minutePaceActive: false,
      minutePaceRemainingSec: 0,
      activeProcessingCount: 0,
      maxProcessingCap: 3,
      simultaneousCooldownActive: false,
      inFlight: 0,
      uptimeSec: 0,
      irlms: {
        vitality: {
          score: 0,
          rating: 'UNAUTHENTICATED',
          healthSummary: 'No active session'
        },
        opi: {
          score: 100,
          grade: 'S (SUPREME)',
          winRate: 100,
          avgLatencyMs: 0,
          totalTracked: 0,
          wonCount: 0,
          contestedCount: 0,
          rejectedCount: 0,
          summary: 'Engine standing by'
        },
        recentTransactions: [],
        vault: {
          totalSnapshots: 0,
          lastSnapshot: null
        },
        telegram: {
          configured: false,
          enabled: false,
          chatId: null
        }
      },
      ussm: null,
      asir: null,
      asirAlert: null
    };

    this.listeners = new Set();
    this.eventSource = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.isReconnecting = false;
    this._pingInFlight = false;
    this._sseErrorCount = 0;

    // Monotonic Command Sequence & Fencing Token Tracking
    this.clientSeq = 0;
    this.engineEpoch = 1;
    this.heartbeatTimer = null;
    this.activeConfigAbortController = null;
    this._configGeneration = 0;

    if (typeof window !== 'undefined') {
      const handleNetworkHandover = () => {
        logger.add('info', 'NET:HANDOVER', 'Cellular/Wi-Fi handover detected: Instant stream resync...');
        this.reconnect();
      };

      window.addEventListener('online', handleNetworkHandover);

      if (typeof navigator !== 'undefined' && navigator.connection) {
        navigator.connection.addEventListener('change', handleNetworkHandover);
      }

      const triggerImmediateHeartbeat = () => {
        if (!this.isConnected && this.edgeUrl) {
          this.reconnect();
        } else if (!this.telemetry.isPaused && this.edgeUrl && this.heartbeatTimer) {
          fetch(`${this.edgeUrl}/heartbeat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seq: ++this.clientSeq, epoch: this.engineEpoch }),
            signal: AbortSignal.timeout(2000)
          }).catch(() => {});
        }
      };
      window.addEventListener('focus', triggerImmediateHeartbeat);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            triggerImmediateHeartbeat();
          }
        });
      }
    }
  }

  getStoredUrl() {
    const configUrl = import.meta.env?.VITE_ENGINE_URL;
    if (configUrl && typeof configUrl === 'string' && configUrl.trim()) {
      return configUrl.trim().replace(/\/+$/, '');
    }
    try {
      const stored = getPartitionItem('edge_url');
      if (stored && typeof stored === 'string' && stored.trim()) {
        return stored.trim().replace(/\/+$/, '');
      }
    } catch {}
    if (typeof window !== 'undefined' && window.location && window.location.origin) {
      const origin = window.location.origin;
      // Auto-connect when loaded directly in browser from a remote cloud host (Render, VPS, custom domain)
      if (origin.startsWith('https://') && !origin.includes('localhost') && !origin.includes('127.0.0.1')) {
        return origin.replace(/\/+$/, '');
      }
    }
    return '';
  }

  setEdgeUrl(url) {
    let clean = (url || '').trim().replace(/\/+$/, '');
    if (clean) {
      if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
        clean = `https://${clean}`;
      }
    }

    // Account Safety Guard: Block localhost and residential loopback execution
    const isLocal = clean.includes('localhost') || clean.includes('127.0.0.1') || clean.includes('0.0.0.0');
    if (isLocal) {
      logger.warn('EDGE:REJECT', 'Local daemon mode is disabled for account safety. Dedicated cloud server (Render / VPS) required.');
      removePartitionItem('edge_url');
      this.edgeUrl = '';
      this.notify({ type: 'URL_REJECTED' });
      return { ok: false, error: 'Local daemon mode is disabled for account safety. Cloud server required.' };
    }

    this.edgeUrl = clean;

    if (clean) {
      setPartitionItem('edge_url', clean);
    } else {
      removePartitionItem('edge_url');
    }

    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem('nexus_cached_orders');
      }
    } catch {}

    // Clean reset telemetry for the new isolated backend
    this.isConnected = false;
    this.telemetry = {
      engine: 'HFT-Sniper-Hybrid-v2',
      isPaused: true,
      autonomousMode: true,
      authenticated: false,
      username: null,
      tokenExpires: null,
      wsConnected: false,
      h2Ready: false,
      h2PoolReady: 0,
      rttMs: 0,
      claimsToday: 0,
      totalFiatClaimed: 0,
      dailyQuotaAmount: 0,
      competitorSpeed: null,
      gatewayPingMs: null,
      microBreakActive: false,
      minutePaceCooldownEnabled: true,
      minutePaceActive: false,
      minutePaceRemainingSec: 0,
      activeProcessingCount: 0,
      maxProcessingCap: 3,
      simultaneousCooldownActive: false,
      inFlight: 0,
      uptimeSec: 0,
      irlms: {
        vitality: {
          score: 0,
          rating: 'UNAUTHENTICATED',
          healthSummary: 'No active session'
        },
        opi: {
          score: 100,
          grade: 'S (SUPREME)',
          winRate: 100,
          avgLatencyMs: 0,
          totalTracked: 0,
          wonCount: 0,
          contestedCount: 0,
          rejectedCount: 0,
          summary: 'Engine standing by'
        },
        recentTransactions: [],
        vault: {
          totalSnapshots: 0,
          lastSnapshot: null
        },
        telegram: {
          configured: false,
          enabled: false,
          chatId: null
        }
      },
      ussm: null,
      asir: null,
      asirAlert: null
    };

    this.reconnect();
    if (clean && !this.pingTimer) {
      this.startHealthCheck();
    }
    this.notify({ type: 'URL_CHANGED', edgeUrl: clean });
    return { ok: true, url: clean };
  }

  subscribe(listener) {
    this.listeners.add(listener);
    // Immediately emit current state
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  notify(event = null) {
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(state, event);
      } catch (err) {
        console.warn('EdgeBridge listener error:', err);
      }
    }
  }

  getState() {
    return {
      edgeUrl: this.edgeUrl,
      isConnected: this.isConnected,
      telemetry: { ...this.telemetry }
    };
  }

  async init() {
    if (this.edgeUrl) {
      this.startHealthCheck();
      this.connectEventStream();
    } else {
      this.isConnected = false;
      this.notify({ type: 'NO_EDGE_URL' });
    }
  }

  reconnect() {
    if (this.eventSource) {
      try { this.eventSource.close(); } catch {}
      this.eventSource = null;
    }
    clearTimeout(this.reconnectTimer);
    if (this.edgeUrl) {
      this._sseErrorCount = 0;
      this.connectEventStream();
      this.pingNow();
    } else {
      this.isConnected = false;
      this.notify({ type: 'NO_EDGE_URL' });
    }
  }

  startHealthCheck() {
    clearInterval(this.pingTimer);
    this.pingNow();
    this.pingTimer = setInterval(() => {
      this.pingNow();
    }, 4000);
  }

  async pingNow() {
    if (!this.edgeUrl) {
      this.handleDisconnect();
      this.notify({ type: 'NO_EDGE_URL' });
      return;
    }
    if (this._pingInFlight) return;
    this._pingInFlight = true;
    const t0 = performance.now();
    try {
      const res = await fetch(`${this.edgeUrl}/status`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(8000)
      });

      if (res.ok) {
        const data = await res.json();
        const rtt = Math.round(performance.now() - t0);
        this.isConnected = true;
        const isAuthenticated = Boolean(data.authenticated && data.token && data.username);
        this.telemetry = {
          ...this.telemetry,
          ...data,
          authenticated: isAuthenticated,
          username: isAuthenticated ? (data.username || null) : null,
          claimsToday: isAuthenticated ? Number(data.claimsToday || 0) : 0,
          totalFiatClaimed: isAuthenticated ? Number(data.totalFiatClaimed || 0) : 0,
          activeProcessingCount: isAuthenticated ? Number(data.activeProcessingCount || 0) : 0,
          rttMs: rtt
        };
        if (typeof data.lastProcessedSeq === 'number') {
          this.clientSeq = Math.max(this.clientSeq, data.lastProcessedSeq);
        }
        if (data.irlms) {
          this.telemetry.irlms = data.irlms;
        }
        if (data.ussm) {
          this.telemetry.ussm = data.ussm;
        }
        if (data.asir) {
          this.telemetry.asir = data.asir;
        }
        if (typeof data.engineEpoch === 'number') {
          this.engineEpoch = data.engineEpoch;
        }
        const isRestarted = typeof data.uptimeSec === 'number' && typeof this._lastUptimeSec === 'number' && data.uptimeSec < this._lastUptimeSec;
        if (typeof data.uptimeSec === 'number') {
          this._lastUptimeSec = data.uptimeSec;
        }
        // Auto-reconnect heartbeat if engine is already armed on server
        if (data.isPaused === false && !this.heartbeatTimer) {
          this.startHeartbeat();
        } else if (data.isPaused === true && this.heartbeatTimer) {
          this.stopHeartbeat();
        }
        if (isRestarted) {
          this.notify({ type: 'ENGINE_RESTARTED', rtt });
        }
        this.notify({ type: 'HEARTBEAT', rtt });
      } else {
        this.handleDisconnect();
      }
    } catch {
      this.handleDisconnect();
    } finally {
      this._pingInFlight = false;
    }
  }

  handleDisconnect() {
    if (this.isConnected) {
      this.isConnected = false;
      this.telemetry.wsConnected = false;
      this.telemetry.h2Ready = false;
      this.notify({ type: 'DISCONNECTED' });
    }
  }

  connectEventStream() {
    if (typeof window === 'undefined' || !window.EventSource) return;

    if (this.eventSource) {
      try { this.eventSource.close(); } catch {}
      this.eventSource = null;
    }

    if (!this.edgeUrl) {
      this.handleDisconnect();
      return;
    }

    try {
      const streamUrl = `${this.edgeUrl}/events`;
      this.eventSource = new EventSource(streamUrl);

      this.eventSource.onopen = () => {
        this._sseErrorCount = 0;
        this.isConnected = true;
        logger.add('success', 'EDGE', `Connected to Edge Wire Engine: ${this.edgeUrl}`);
        this.notify({ type: 'STREAM_CONNECTED' });
      };

      this.eventSource.onmessage = (e) => {
        try {
          const payload = JSON.parse(e.data);
          this.handleEdgeEvent(payload);
        } catch {}
      };

      this.eventSource.onerror = () => {
        this.handleDisconnect();
        if (this.eventSource) {
          this.eventSource.close();
          this.eventSource = null;
        }
        clearTimeout(this.reconnectTimer);
        this._sseErrorCount += 1;
        // Fast 800ms reconnect for instant cellular handover; gentle backoff (up to 5s) during Render cold starts
        const retryDelayMs = this._sseErrorCount <= 1
          ? 800
          : Math.min(5000, 800 * Math.pow(2, Math.min(3, this._sseErrorCount - 1)));
        this.reconnectTimer = setTimeout(() => {
          this.connectEventStream();
        }, retryDelayMs);
      };
    } catch {
      this.handleDisconnect();
    }
  }

  handleEdgeEvent(payload) {
    if (!payload || !payload.type) return;

    switch (payload.type) {
      case 'ORDER_NEW': {
        // Only log active incoming orders when trading engine is running
        if (!this.telemetry.isPaused) {
          logger.add('info', 'EDGE:ORDER', `New Order ${String(payload.order?.id || '').slice(0, 8)} (₹${payload.order?.fiatAmount})`, null, payload.timestamp);
        }
        this.notify(payload);
        break;
      }
      case 'CLAIM_SUCCESS': {
        audio.cueForClaimed();
        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
          try {
            navigator.vibrate([150, 80, 300]);
          } catch {}
        }
        this.telemetry.claimsToday = (this.telemetry.claimsToday || 0) + 1;
        logger.add('success', 'EDGE:CLAIM', `🏆 CLAIM WON for ${String(payload.order?.id || '').slice(0, 8)} in ${payload.order?.latency}ms (Settlement)`, null, payload.timestamp);
        this.notify(payload);
        break;
      }
      case 'CLAIM_CONTENTION': {
        logger.add('warn', 'EDGE:CONTENTION', payload.order?.message || 'Contested order lock');
        this.notify(payload);
        break;
      }
      case 'CLAIM_REJECTED': {
        const msg = String(payload.order?.message || '');
        const isTierNotice = msg.includes('ceiling') || msg.includes('Limit') || msg.includes('FIRST_N') || msg.includes('exceeds account ceiling');
        if (!isTierNotice) {
          logger.add('error', 'EDGE:REJECT', msg || 'Claim rejected');
        }
        this.notify(payload);
        break;
      }
      case 'LOG': {
        const ev = payload.event;
        if (ev) {
          // Suppress noise when engine is paused or legacy tier skip messages
          if (ev.category?.includes('TIER_SKIP') || (this.telemetry.isPaused && (ev.category === 'WS:SKIP' || ev.category?.includes('SKIP')))) {
            break;
          }
          const isErr = (ev.category?.includes('ERROR') || ev.category?.includes('FAIL')) && 
                        !ev.category?.includes('TIER') && 
                        !ev.category?.includes('NOTICE');
          logger.add(
            isErr ? 'error' : ev.category?.includes('SUCCESS') ? 'success' : ev.category?.includes('WARN') ? 'warn' : 'info',
            `EDGE:${ev.category}`,
            ev.message,
            ev.meta,
            ev.timestamp
          );
        }
        break;
      }
      case 'WS_STATUS': {
        this.telemetry.wsConnected = Boolean(payload.connected);
        this.notify(payload);
        break;
      }
      case 'ENGINE_STATE': {
        if (typeof payload.isPaused === 'boolean') {
          this.telemetry.isPaused = payload.isPaused;
          if (payload.isPaused) {
            this.stopHeartbeat();
          } else {
            if (typeof payload.epoch === 'number') this.engineEpoch = payload.epoch;
            this.startHeartbeat();
          }
        }
        if (typeof payload.epoch === 'number') {
          this.engineEpoch = payload.epoch;
        }
        this.notify(payload);
        break;
      }
      case 'POST_STOP_IN_FLIGHT_WIN': {
        audio.play('ALERT_REPEAT');
        logger.add('error', 'EDGE:POST_STOP_WIN', payload.message || '⚠️ CRITICAL: In-flight claim settled during shutdown!');
        this.telemetry.postStopWinAlert = payload;
        this.notify(payload);
        break;
      }
      case 'COMPETITOR_SPEED': {
        if (payload.latencyMs) {
          this.telemetry.competitorSpeed = payload.latencyMs;
        }
        this.notify(payload);
        break;
      }
      case 'GATEWAY_PING': {
        if (typeof payload.pingMs === 'number') {
          this.telemetry.gatewayPingMs = payload.pingMs;
        }
        this.notify(payload);
        break;
      }
      case 'ADAPTIVE_MODE': {
        if (typeof payload.active === 'boolean') {
          this.telemetry.adaptiveLatencyMode = payload.active;
        }
        if (typeof payload.pingMs === 'number') {
          this.telemetry.gatewayPingMs = payload.pingMs;
        }
        this.notify(payload);
        break;
      }
      case 'TOKEN_RENEWED': {
        if (payload.tokenExpires) {
          this.telemetry.tokenExpires = payload.tokenExpires;
          logger.add('success', 'EDGE:AUTH', `🔄 Dual-token hot-swapped! Valid until ${new Date(payload.tokenExpires).toLocaleTimeString()}`);
        }
        this.notify(payload);
        break;
      }
      case 'STEALTH_REST': {
        this.telemetry.microBreakActive = true;
        logger.add('info', 'EDGE:STEALTH', `🧘 Natural human stealth break active (${payload.durationSec || 75}s)...`);
        setTimeout(() => {
          this.telemetry.microBreakActive = false;
        }, (payload.durationSec || 75) * 1000);
        this.notify(payload);
        break;
      }
      case 'ACCOUNT_CLEARED': {
        this.telemetry.claimsToday = 0;
        this.telemetry.totalFiatClaimed = 0;
        this.telemetry.activeProcessingCount = 0;
        this.telemetry.authenticated = false;
        this.telemetry.username = null;
        this.telemetry.tokenExpires = null;
        this.telemetry.isPaused = true;
        this.telemetry.microBreakActive = false;
        this.telemetry.minutePaceActive = false;
        this.telemetry.minutePaceRemainingSec = 0;
        try {
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.removeItem('nexus_cached_orders');
          }
        } catch {}
        logger.add('info', 'EDGE:AUTH', '🔒 Account session cleared. Counters and memory reset.');
        this.notify(payload);
        break;
      }
      case 'ACCOUNT_SWITCHED': {
        this.telemetry.claimsToday = Number(payload.claimsToday || 0);
        this.telemetry.totalFiatClaimed = Number(payload.totalFiatClaimed || 0);
        this.telemetry.activeProcessingCount = 0;
        this.telemetry.username = payload.username || null;
        this.telemetry.microBreakActive = false;
        this.telemetry.minutePaceActive = false;
        this.telemetry.minutePaceRemainingSec = 0;
        try {
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.removeItem('nexus_cached_orders');
          }
        } catch {}
        logger.add('success', 'EDGE:AUTH', `🔄 Switched to account: ${payload.username || 'New Account'}`);
        this.notify(payload);
        break;
      }
      case 'ENGINE_RESET': {
        this.telemetry.microBreakActive = false;
        this.telemetry.activeProcessingCount = 0;
        try {
          if (typeof sessionStorage !== 'undefined') {
            sessionStorage.removeItem('nexus_cached_orders');
          }
        } catch {}
        logger.add('success', 'EDGE:RESET', '🔄 Engine soft-reset: circuit cleared, all locks released.');
        this.notify(payload);
        break;
      }
      case 'CABINET_STATUS': {
        if (typeof payload.processingCount === 'number') {
          this.telemetry.activeProcessingCount = payload.processingCount;
          this.telemetry.simultaneousCooldownActive = payload.processingCount > 0;
          if (payload.processingCount === 0) {
            logger.add('success', 'EDGE:CABINET', '✅ Cabinet clear: 0 orders in PROCESSING. Full wire speed active.');
          } else {
            logger.add('info', 'EDGE:CABINET', `⏳ Cabinet has ${payload.processingCount} active order(s) in PROCESSING.`);
          }
        }
        this.notify(payload);
        break;
      }
      case 'PACER_TICK': {
        this.telemetry.minutePaceActive = Boolean(payload.active);
        this.telemetry.minutePaceRemainingSec = Number(payload.remainingSec || 0);
        if (typeof payload.activeProcessingCount === 'number') {
          this.telemetry.activeProcessingCount = payload.activeProcessingCount;
        }
        if (typeof payload.maxProcessingCap === 'number') {
          this.telemetry.maxProcessingCap = payload.maxProcessingCap;
        }
        this.notify(payload);
        break;
      }
      case 'PACER_STATUS': {
        this.telemetry.minutePaceActive = Boolean(payload.active);
        this.telemetry.minutePaceRemainingSec = Number(payload.remainingSec || 0);
        if (typeof payload.activeProcessingCount === 'number') {
          this.telemetry.activeProcessingCount = payload.activeProcessingCount;
        }
        if (typeof payload.maxProcessingCap === 'number') {
          this.telemetry.maxProcessingCap = payload.maxProcessingCap;
        }
        if (payload.active) {
          logger.add('info', 'EDGE:PACER', `⏳ 1-Minute Anti-Velocity Pacer Guard: Cooling down (${payload.remainingSec}s remaining). Strict 1 claim/minute.`);
        }
        this.notify(payload);
        break;
      }
      case 'IRLMS_UPDATE': {
        if (payload.data) {
          this.telemetry.irlms = payload.data;
          if (payload.data.ussm) this.telemetry.ussm = payload.data.ussm;
          if (payload.data.asir) this.telemetry.asir = payload.data.asir;
        }
        this.notify(payload);
        break;
      }
      case 'USSM_CONTEXT_UPDATE': {
        if (payload.data) {
          this.telemetry.ussm = payload.data;
        }
        this.notify(payload);
        break;
      }
      case 'ASIR_REMEDIATION_SUCCESS': {
        logger.add('success', 'ASIR:HEALED', `Session integrity restored: ${payload.status || 'VIABLE'}`);
        if (this.telemetry.asir) {
          this.telemetry.asir.lastProbeStatus = payload.status || 'VIABLE';
          if (payload.latencyMs) this.telemetry.asir.lastProbeLatencyMs = payload.latencyMs;
        }
        this.notify(payload);
        break;
      }
      case 'ASIR_CRITICAL_ALERT': {
        audio.play('ALERT_REPEAT');
        logger.add('error', 'ASIR:CRITICAL', `🚨 Failure Alert: ${payload.reason} - ${payload.details || ''}`);
        this.telemetry.asirAlert = payload;
        this.notify(payload);
        break;
      }
      default: {
        this.notify(payload);
      }
    }
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(async () => {
      if (!this.edgeUrl || this.telemetry.isPaused) {
        this.stopHeartbeat();
        return;
      }
      try {
        const res = await fetch(`${this.edgeUrl}/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ seq: ++this.clientSeq, epoch: this.engineEpoch }),
          signal: AbortSignal.timeout(2000)
        });
        if (res.status === 409) {
          this.telemetry.isPaused = true;
          this.stopHeartbeat();
          this.notify({ type: 'ENGINE_STATE', isPaused: true, reason: 'LEASE_EXPIRED_FAILSAFE' });
        }
      } catch {}
    }, 900);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Sync credentials and trading filters to the remote Edge Engine.
   * Strips isPaused to prevent state desynchronization (pause/resume are atomic).
   */
  async syncConfig(config, _retryGen = null) {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }

    // Hardening: strip isPaused and client-only control flags before hashing/sending
    // eslint-disable-next-line no-unused-vars
    const { isPaused, forceSync, ...safeConfig } = (config || {});
    const configKey = JSON.stringify(safeConfig);
    const now = Date.now();
    if (_retryGen === null && !forceSync && this._lastConfigKey === configKey && now - (this._lastConfigTime || 0) < 400) {
      return { ok: true, cached: true };
    }

    const gen = _retryGen ?? ++this._configGeneration;

    // Abort any pending non-auth config request before issuing a newer one
    if (this.activeConfigAbortController && !this._configInFlightHasAuth) {
      this.activeConfigAbortController.abort();
      this.activeConfigAbortController = null;
    }
    const abortCtrl = new AbortController();
    this.activeConfigAbortController = abortCtrl;
    this._configInFlightHasAuth = Boolean(config?.username || config?.password || config?.token);

    try {
      const payload = { ...safeConfig, seq: ++this.clientSeq };

      const res = await fetch(`${this.edgeUrl}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: abortCtrl.signal
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && typeof data?.lastProcessedSeq === 'number') {
        this.clientSeq = Math.max(this.clientSeq, data.lastProcessedSeq);
        // Never overwrite a newer config sync with an older superseded request
        if (gen !== this._configGeneration) {
          return { ok: false, superseded: true };
        }
        return this.syncConfig(config, gen);
      }
      if (res.ok && data?.ok !== false) {
        if (gen === this._configGeneration) {
          this._lastConfigKey = configKey;
          this._lastConfigTime = Date.now();
        }
        const isAuth = Boolean(data.authenticated && data.token);
        this.telemetry.authenticated = isAuth;
        if (typeof data.minAmount === 'number') this.telemetry.minAmount = data.minAmount;
        if (typeof data.maxAmount === 'number') this.telemetry.maxAmount = data.maxAmount;
        if (!isAuth || config?.clearSession) {
          this.telemetry.claimsToday = 0;
          this.telemetry.totalFiatClaimed = 0;
          this.telemetry.activeProcessingCount = 0;
          this.telemetry.authenticated = false;
          this.telemetry.username = null;
          this.telemetry.tokenExpires = null;
          try {
            if (typeof sessionStorage !== 'undefined') {
              sessionStorage.removeItem('nexus_cached_orders');
              sessionStorage.removeItem('nexus_cached_user');
            }
          } catch {}
        } else {
          if (data.username) this.telemetry.username = data.username;
          if (data.tokenExpires) this.telemetry.tokenExpires = data.tokenExpires;
          if (typeof data.epoch === 'number') this.engineEpoch = data.epoch;
          if (typeof data.claimsToday === 'number') this.telemetry.claimsToday = data.claimsToday;
          if (typeof data.totalFiatClaimed === 'number') this.telemetry.totalFiatClaimed = data.totalFiatClaimed;
        }
        this.notify({ type: 'CONFIG_SYNCED', data });
        return { ok: true, data };
      }
      return { ok: false, error: data.error || 'Config sync rejected', data };
    } catch (err) {
      if (err.name === 'AbortError') {
        return { ok: false, aborted: true };
      }
      return { ok: false, error: err.message };
    } finally {
      if (this.activeConfigAbortController === abortCtrl) {
        this.activeConfigAbortController = null;
        this._configInFlightHasAuth = false;
      }
    }
  }

  /**
   * Immediately halts all sniper activity on the engine.
   * Cancels in-flight claims, pending jitter timers, reprobe timers, and pacer countdowns.
   */
  async stopEngine() {
    // 1. Immediately abort any in-flight /config fetch requests preceding this stop
    if (this.activeConfigAbortController) {
      this.activeConfigAbortController.abort();
      this.activeConfigAbortController = null;
    }

    // 2. Cease lease heartbeats immediately
    this.stopHeartbeat();

    this.telemetry.isPaused = true;
    this.telemetry.minutePaceActive = false;
    this.telemetry.minutePaceRemainingSec = 0;
    this.notify({ type: 'ENGINE_STATE', isPaused: true, reason: 'USER_STOP', epoch: this.engineEpoch });

    if (!this.edgeUrl) {
      return { ok: true };
    }

    try {
      const res = await fetch(`${this.edgeUrl}/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seq: ++this.clientSeq }),
        signal: AbortSignal.timeout(3000)
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && typeof data?.lastProcessedSeq === 'number') {
        this.clientSeq = data.lastProcessedSeq;
        return this.stopEngine();
      }
      if (typeof data?.epoch === 'number') {
        this.engineEpoch = data.epoch;
      }
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Resumes active wire sniping on the engine and arms the monotonic lease.
   */
  async startEngine(options = {}) {
    this.telemetry.isPaused = false;
    this.notify({ type: 'ENGINE_STATE', isPaused: false });

    if (!this.edgeUrl) {
      return { ok: true };
    }

    try {
      const res = await fetch(`${this.edgeUrl}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seq: ++this.clientSeq,
          autonomous: options.autonomous !== false
        }),
        signal: AbortSignal.timeout(3000)
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && typeof data?.lastProcessedSeq === 'number') {
        this.clientSeq = data.lastProcessedSeq;
        return this.startEngine(options);
      }
      if (res.ok && data) {
        if (typeof data.epoch === 'number') {
          this.engineEpoch = data.epoch;
        }
        if (typeof data.autonomousMode === 'boolean') {
          this.telemetry.autonomousMode = data.autonomousMode;
        }
        this.startHeartbeat();
      }
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Soft-resets the engine circuit breaker, clears locks, without losing today's stats
   */
  async resetEngine() {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Dispatches an order claim via the European wire pipeline
   */
  async dispatchManualClaim(orderId, fiatAmount = 0) {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: orderId, fiatAmount, epoch: this.engineEpoch })
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Captures an instant snapshot in the Persistence Vault archive
   */
  async takeVaultSnapshot() {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/vault/snapshot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(4000)
      });
      const data = await res.json();
      if (res.ok && data.snapshot) {
        if (!this.telemetry.irlms) this.telemetry.irlms = {};
        if (!this.telemetry.irlms.vault) this.telemetry.irlms.vault = {};
        this.telemetry.irlms.vault.totalSnapshots = data.totalSnapshots || ((this.telemetry.irlms.vault.totalSnapshots || 0) + 1);
        this.telemetry.irlms.vault.lastSnapshot = data.snapshot;
        this.notify({ type: 'VAULT_SNAPSHOT_SAVED', snapshot: data.snapshot });
      }
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Triggers a diagnostic test alert to the configured Telegram bot & chat
   */
  async sendTelegramTest() {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/telegram/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000)
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Dispatches a Telegram bot action update or test execution to the engine's action bridge
   */
  async dispatchTelegramAction(actionPayload = {}) {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/admin/telegram/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(actionPayload),
        signal: AbortSignal.timeout(5000)
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Fetches the current Telegram Bot Action Bridge status
   */
  async fetchTelegramAdminStatus() {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/admin/telegram/status`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(3000)
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Fetches the User Session & Reliability Vault accounts & metrics
   */
  async fetchUserVault() {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/admin/users/vault`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(4000)
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Saves or updates a user session credential in the vault
   */
  async saveUserVaultAccount(accountData = {}) {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/admin/users/vault/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(accountData),
        signal: AbortSignal.timeout(6000)
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Deletes a user session credential from the vault
   */
  async deleteUserVaultAccount(accountId) {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/admin/users/vault/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: accountId }),
        signal: AbortSignal.timeout(4000)
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Hot-swaps and mounts a user session into the live wire sniper engine
   */
  async mountUserVaultAccount(accountId) {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/admin/users/vault/mount`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: accountId }),
        signal: AbortSignal.timeout(5000)
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Dispatches a Telegram notification (Active or Revoke) with copyable session cookies
   */
  async notifyUserVaultAccount(accountId, type = 'ACTIVE', options = {}) {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/admin/users/vault/notify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: accountId, type, ...options }),
        signal: AbortSignal.timeout(8000)
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Audits all accounts, evaluating expiration, active status, and transitions
   */
  async auditUserVault() {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/admin/users/vault/audit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(6000)
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Bulk imports user accounts into the vault
   */
  async importUserVault(accounts = []) {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/admin/users/vault/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accounts }),
        signal: AbortSignal.timeout(5000)
      });
      const data = await res.json();
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Fetches the latest IRLMS telemetry snapshot on-demand
   */
  async fetchIrlms() {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/irlms`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(3000)
      });
      const json = await res.json();
      if (res.ok && json.ok && json.data) {
        this.telemetry.irlms = json.data;
        this.notify({ type: 'IRLMS_UPDATE', data: json.data });
        return { ok: true, data: json.data };
      }
      return { ok: false, error: json.error || 'Failed to fetch IRLMS telemetry' };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Fetches the complete USSM session context harvesting & ASIR status
   */
  async fetchUssmContext() {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/ussm`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(3000)
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        if (data.context) this.telemetry.ussm = data.context;
        if (data.asir) this.telemetry.asir = data.asir;
        this.notify({ type: 'USSM_CONTEXT_UPDATE', data: data.context });
        return { ok: true, data };
      }
      return { ok: false, error: data.error || 'Failed to fetch USSM context' };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Forces dynamic re-harvesting of the full session profile
   */
  async triggerContextHarvest() {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/ussm/harvest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(3000)
      });
      const data = await res.json();
      if (res.ok && data.context) {
        this.telemetry.ussm = data.context;
        this.notify({ type: 'USSM_CONTEXT_UPDATE', data: data.context });
      }
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * Dispatches an on-demand ASIR resilience probe & handshake against the gateway
   */
  async triggerAsirProbe() {
    if (!this.edgeUrl) {
      return { ok: false, error: 'No Edge Engine URL configured' };
    }
    try {
      const res = await fetch(`${this.edgeUrl}/asir/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(6000)
      });
      const data = await res.json();
      if (res.ok) {
        if (data.asir) this.telemetry.asir = data.asir;
        if (data.context) this.telemetry.ussm = data.context;
        this.notify({ type: 'ASIR_PROBE_RESULT', data });
      }
      return { ok: res.ok, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  destroy() {
    this.stopHeartbeat();
    if (this.activeConfigAbortController) {
      this.activeConfigAbortController.abort();
      this.activeConfigAbortController = null;
    }
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    if (this.eventSource) {
      try { this.eventSource.close(); } catch {}
      this.eventSource = null;
    }
  }
}

export const edgeBridge = new EdgeBridgeService();
