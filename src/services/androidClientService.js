/**
 * Android Lean Client Service (Facade Architecture)
 * 
 * In accordance with the USSM Protocol & Android Decoupled Architecture:
 * - This client does NOT run the full engine logic or heavy calculations on mobile.
 * - Communicates solely with the established PC engine's IPC API Endpoints:
 *     - GET  /ussm          -> Reads authoritative Context Integrity Score, JTI, Cipher specs, ASIR status
 *     - POST /ussm/harvest  -> Synchronously triggers heavy dynamic harvesting on the PC engine
 *     - POST /asir/probe    -> Triggers low-overhead ASIR resilience probe on the PC engine
 * - Strictly adheres to the API contract without forcing Android to recalculate scores.
 */

import { unifiedFetch } from '../utils/transport.js';
import { getPartitionItem, setPartitionItem } from '../utils/partitionStorage.js';

class AndroidClientService {
  constructor() {
    this.hostUrl = this.getStoredHostUrl();
    this.isConnected = false;
    this.isSyncing = false;
    this.isHarvesting = false;
    this.isProbing = false;
    this.lastSyncTime = null;
    this.latencyMs = null;
    this.error = null;

    // Authoritative State Snapshot populated directly from PC engine GET /ussm
    this.context = null;
    this.asir = null;

    this.listeners = new Set();
    this.pollInterval = null;
    this.isPollingActive = false;
    this._ussmInFlight = false;
  }

  /**
   * Resolves the configured PC Host URL.
   * Priority:
   * 1. Saved 'android_pc_host' in partitioned storage
   * 2. Saved 'edge_url' in partitioned storage
   * 3. Browser origin (if remote host)
   * 4. Fallback default (empty or localhost:5199)
   */
  getStoredHostUrl() {
    const configHost = import.meta.env?.VITE_ENGINE_URL;
    if (configHost && typeof configHost === 'string' && configHost.trim()) {
      return configHost.trim().replace(/\/+$/, '');
    }
    try {
      const explicitHost = getPartitionItem('android_pc_host');
      if (explicitHost && typeof explicitHost === 'string' && explicitHost.trim()) {
        return explicitHost.trim().replace(/\/+$/, '');
      }

      const edgeUrl = getPartitionItem('edge_url');
      if (edgeUrl && typeof edgeUrl === 'string' && edgeUrl.trim()) {
        return edgeUrl.trim().replace(/\/+$/, '');
      }
    } catch {}

    if (typeof window !== 'undefined' && window.location && window.location.origin) {
      const origin = window.location.origin;
      if (origin.startsWith('https://') && !origin.includes('localhost') && !origin.includes('127.0.0.1')) {
        return origin.replace(/\/+$/, '');
      }
    }

    return '';
  }

  /**
   * Sets and persists the target PC Host URL.
   */
  setHostUrl(url) {
    let clean = (url || '').trim().replace(/\/+$/, '');
    if (clean) {
      if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
        // Default to http for local IPs, https for domain names
        if (clean.includes(':') || clean.split('.').every((part) => !isNaN(Number(part)))) {
          clean = `http://${clean}`;
        } else {
          clean = `https://${clean}`;
        }
      }
    }

    this.hostUrl = clean;
    try {
      setPartitionItem('android_pc_host', clean);
      setPartitionItem('edge_url', clean);
    } catch {}

    this.notify({ type: 'HOST_CHANGED', hostUrl: clean });
    if (clean) {
      this.fetchUssm();
    } else {
      this.isConnected = false;
      this.error = 'No PC host URL configured';
      this.notify({ type: 'DISCONNECTED' });
    }
  }

  /**
   * Subscribes a React component to state updates.
   */
  subscribe(listener) {
    this.listeners.add(listener);
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  /**
   * Returns current client state.
   */
  getState() {
    return {
      hostUrl: this.hostUrl,
      isConnected: this.isConnected,
      isSyncing: this.isSyncing,
      isHarvesting: this.isHarvesting,
      isProbing: this.isProbing,
      lastSyncTime: this.lastSyncTime,
      latencyMs: this.latencyMs,
      error: this.error,
      context: this.context,
      asir: this.asir
    };
  }

  notify(event = null) {
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(state, event);
      } catch (err) {
        console.warn('[AndroidClient] Listener error:', err);
      }
    }
  }

  /**
   * API Contract Adherence: GET /ussm
   * 
   * Reads the authoritative context package computed by the PC engine:
   * - Context Integrity Score (0-100)
   * - Session Identifiers (sessionId / JTI, subject, role, tenantId)
   * - Cipher Security Specs (RS256, JA4 profile, clock skew, token length)
   * - Token Lifespan (remaining TTL, consumption %)
   * - ASIR Resilience Monitor status (status, probes, auto-remediations, handshake RTT)
   * 
   * Strict Rule: Android does NOT recalculate any scores; it strictly presents PC engine data.
   */
  async fetchUssm() {
    if (!this.hostUrl) {
      this.isConnected = false;
      this.error = 'Please configure your PC Host IP or Cloud URL';
      this.notify({ type: 'NO_HOST' });
      return { ok: false, error: this.error };
    }
    if (this._ussmInFlight) {
      return { ok: false, skipped: true };
    }

    this._ussmInFlight = true;
    this.isSyncing = true;
    const t0 = performance.now();

    try {
      const res = await unifiedFetch({
        url: `${this.hostUrl}/ussm`,
        method: 'GET',
        headers: { 'Accept': 'application/json' }
      });

      const rtt = Math.round(performance.now() - t0);
      this.latencyMs = rtt;
      this.isSyncing = false;

      if (res.ok && res.body && res.body.ok) {
        this.isConnected = true;
        this.error = null;
        this.lastSyncTime = new Date().toISOString();

        // Direct ingestion of PC engine's authoritative data structures
        if (res.body.context) {
          this.context = res.body.context;
        }
        if (res.body.asir) {
          this.asir = res.body.asir;
        }

        this.notify({ type: 'USSM_SYNC_SUCCESS', rtt, context: this.context, asir: this.asir });
        return { ok: true, data: res.body, rtt };
      }

      this.isConnected = false;
      this.error = res.body?.error || `HTTP ${res.status}: Failed to reach PC engine`;
      this.notify({ type: 'USSM_SYNC_ERROR', error: this.error });
      return { ok: false, error: this.error };
    } catch (err) {
      this.isSyncing = false;
      this.isConnected = false;
      this.error = err.message || 'Network unreachable';
      this.notify({ type: 'USSM_SYNC_ERROR', error: this.error });
      return { ok: false, error: this.error };
    } finally {
      this._ussmInFlight = false;
    }
  }

  /**
   * Trigger Synchronization: POST /ussm/harvest
   * 
   * Tapping 'Dynamic Context Harvest' on Android triggers the remote heavy harvesting
   * process running on the authoritative PC engine.
   */
  async triggerHarvest() {
    if (!this.hostUrl) {
      return { ok: false, error: 'No PC host URL configured' };
    }

    this.isHarvesting = true;
    this.notify({ type: 'HARVEST_START' });

    try {
      const res = await unifiedFetch({
        url: `${this.hostUrl}/ussm/harvest`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }
      });

      this.isHarvesting = false;

      if (res.ok && res.body && res.body.ok) {
        if (res.body.context) {
          this.context = res.body.context;
        }
        if (res.body.asir) {
          this.asir = res.body.asir;
        }
        this.lastSyncTime = new Date().toISOString();
        this.isConnected = true;
        this.error = null;

        this.notify({ type: 'HARVEST_SUCCESS', context: this.context, asir: this.asir });
        return { ok: true, context: this.context, asir: this.asir };
      }

      const errMsg = res.body?.error || 'Remote harvest failed on PC engine';
      this.error = errMsg;
      this.notify({ type: 'HARVEST_ERROR', error: errMsg });
      return { ok: false, error: errMsg };
    } catch (err) {
      this.isHarvesting = false;
      this.error = err.message || 'Harvest request failed';
      this.notify({ type: 'HARVEST_ERROR', error: this.error });
      return { ok: false, error: this.error };
    }
  }

  /**
   * Trigger Synchronization: POST /asir/probe
   * 
   * Initiates a remote low-overhead ASIR resilience handshake on the PC engine.
   */
  async triggerAsirProbe() {
    if (!this.hostUrl) {
      return { ok: false, error: 'No PC host URL configured' };
    }

    this.isProbing = true;
    this.notify({ type: 'PROBE_START' });

    try {
      const res = await unifiedFetch({
        url: `${this.hostUrl}/asir/probe`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }
      });

      this.isProbing = false;

      if (res.ok && res.body && res.body.ok) {
        if (res.body.asir) {
          this.asir = res.body.asir;
        }
        if (res.body.context) {
          this.context = res.body.context;
        }
        this.notify({ type: 'PROBE_SUCCESS', asir: this.asir, context: this.context });
        return { ok: true, result: res.body.result, asir: this.asir };
      }

      const errMsg = res.body?.error || 'Remote ASIR probe failed';
      this.notify({ type: 'PROBE_ERROR', error: errMsg });
      return { ok: false, error: errMsg };
    } catch (err) {
      this.isProbing = false;
      this.notify({ type: 'PROBE_ERROR', error: err.message });
      return { ok: false, error: err.message };
    }
  }

  /**
   * Starts a low-overhead periodic polling loop (default: every 3s)
   * to keep the Android UI in sync with the PC engine.
   */
  startPolling(intervalMs = 3000) {
    if (this.isPollingActive) return;
    this.isPollingActive = true;
    this.fetchUssm();
    this.pollInterval = setInterval(() => {
      this.fetchUssm();
    }, intervalMs);
  }

  stopPolling() {
    this.isPollingActive = false;
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }
}

export const androidClientService = new AndroidClientService();
