import React, { useState, useEffect } from 'react';
import { androidClientService } from '../services/androidClientService';
import {
  ShieldCheck,
  Zap,
  Activity,
  RefreshCw,
  Server,
  Wifi,
  WifiOff,
  Copy,
  Check,
  AlertTriangle,
  Lock,
  ChevronDown,
  ChevronUp,
  Monitor,
  Radio
} from 'lucide-react';

export function AndroidUssmClient({ onSwitchToDesktop = null }) {
  const [clientState, setClientState] = useState(() => androidClientService.getState());
  const [hostInput, setHostInput] = useState(() => clientState.hostUrl || '');
  const [isHostConfigOpen, setIsHostConfigOpen] = useState(false);
  const [copiedField, setCopiedField] = useState(null);
  const [actionFeedback, setActionFeedback] = useState(null);

  // Subscribe to AndroidClientService updates and start 3s polling loop
  useEffect(() => {
    const unsubscribe = androidClientService.subscribe((state) => {
      setClientState(state);
    });

    androidClientService.startPolling(3000);

    return () => {
      unsubscribe();
      androidClientService.stopPolling();
    };
  }, []);

  const handleConnectHost = (e) => {
    e?.preventDefault();
    if (!hostInput.trim()) return;
    androidClientService.setHostUrl(hostInput.trim());
    setIsHostConfigOpen(false);
    showFeedback('Connecting to PC Engine...', 'info');
  };

  const handleApplyPreset = (url) => {
    setHostInput(url);
    androidClientService.setHostUrl(url);
    setIsHostConfigOpen(false);
    showFeedback(`Target set to ${url}`, 'info');
  };

  const showFeedback = (message, type = 'success') => {
    setActionFeedback({ message, type });
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(type === 'success' ? [15, 30, 15] : [30, 50, 30]);
      } catch {}
    }
    setTimeout(() => {
      setActionFeedback(null);
    }, 3500);
  };

  // Trigger Synchronization: POST /ussm/harvest
  const handleTriggerHarvest = async () => {
    const res = await androidClientService.triggerHarvest();
    if (res.ok) {
      showFeedback('Dynamic Context Harvest successfully executed on PC Engine!', 'success');
    } else {
      showFeedback(res.error || 'Harvest failed on PC Engine', 'error');
    }
  };

  // Trigger Synchronization: POST /asir/probe
  const handleTriggerProbe = async () => {
    const res = await androidClientService.triggerAsirProbe();
    if (res.ok) {
      const ms = res.asir?.lastHandshakeMs ?? 0;
      showFeedback(`ASIR Handshake Verified in ${ms}ms`, 'success');
    } else {
      showFeedback(res.error || 'ASIR probe failed', 'error');
    }
  };

  const copyToClipboard = (text, fieldName) => {
    if (!text) return;
    try {
      navigator.clipboard.writeText(text);
      setCopiedField(fieldName);
      setTimeout(() => setCopiedField(null), 2000);
    } catch {}
  };

  const context = clientState.context;
  const asir = clientState.asir;
  const isConnected = clientState.isConnected;
  const latencyMs = clientState.latencyMs;

  // Authoritative metrics directly from PC Engine
  const snapshot = context?.stateAuditSnapshot;
  const integrityScore = snapshot?.contextIntegrityScore ?? 0;
  const harvestQuality = snapshot?.harvestQuality ?? 'UNAUTHENTICATED';
  const vitalityScore = snapshot?.vitalityScore ?? 0;
  const vitalityRating = snapshot?.vitalityRating ?? 'UNKNOWN';

  const identifiers = context?.sessionIdentifiers;
  const sessionId = identifiers?.sessionId || 'ussm_standby_uninitialized';
  const subject = identifiers?.subject || identifiers?.activeUsername || 'Unauthenticated';
  const role = identifiers?.role || 'STANDBY';

  const artifacts = context?.stateArtifacts;
  const cipherSec = artifacts?.cipherSecurity;
  const algorithm = cipherSec?.algorithm || 'RS256';
  const ja4Profile = cipherSec?.ja4Profile || 't13d1516h2_8daaf6152771_b92d697e3f84';
  const clockSkewMs = cipherSec?.clockSkewMs ?? 0;

  const lifespan = artifacts?.tokenLifespan;
  const ttlFormatted = lifespan?.ttlRemainingFormatted || '0m 0s';
  const consumedPct = lifespan?.lifespanConsumedPct ?? 0;
  const isNearExpiry = lifespan?.isNearExpiry ?? false;

  const bindings = artifacts?.transportBindings;
  const wsTwinA = bindings?.wsTwinA?.connected;
  const wsTwinB = bindings?.wsTwinB?.connected;
  const h2Count = bindings?.h2SocketsReady ?? 0;
  const wireLatency = bindings?.gatewayWireLatencyMs ?? 0;

  // Gauge Dynamic Styling
  const getScoreColor = (score) => {
    if (!isConnected) return '#64748b'; // Muted grey
    if (score >= 85) return '#10b981'; // Emerald
    if (score >= 60) return '#06b6d4'; // Cyan
    if (score >= 40) return '#f59e0b'; // Amber
    return '#ef4444'; // Rose / Red
  };

  const scoreColor = getScoreColor(integrityScore);
  const circumference = 2 * Math.PI * 45; // r=45
  const strokeDashoffset = circumference - (integrityScore / 100) * circumference;

  return (
    <div className="android-client-container">
      {/* 1. Android Top Header & Status Bar */}
      <header className="android-top-bar">
        <div className="android-brand-box">
          <div className="android-brand-title">
            <span style={{ color: '#06b6d4' }}>NEXUS</span> FLOW
          </div>
          <span className="android-facade-badge">ANDROID LEAN CLIENT</span>
        </div>

        <div className="android-header-actions">


          <button
            type="button"
            className={`android-host-pill ${isConnected ? 'pill-connected' : 'pill-disconnected'}`}
            onClick={() => setIsHostConfigOpen(!isHostConfigOpen)}
          >
            {isConnected ? <Wifi size={13} /> : <WifiOff size={13} />}
            <span>{isConnected ? `${latencyMs ?? 0}ms` : 'OFFLINE'}</span>
            {isHostConfigOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          </button>
        </div>
      </header>

      {/* 2. Expandable PC Host Configuration Drawer */}
      {isHostConfigOpen && (
        <div className="android-host-drawer">
          <div className="drawer-header">
            <Server size={14} style={{ color: '#06b6d4' }} />
            <span className="drawer-title">Target PC Engine IPC Gateway</span>
          </div>

          <form onSubmit={handleConnectHost} className="drawer-form">
            <input
              type="text"
              className="drawer-input"
              placeholder="http://192.168.1.x:5199 or https://..."
              value={hostInput}
              onChange={(e) => setHostInput(e.target.value)}
            />
            <button type="submit" className="drawer-submit-btn">
              Connect
            </button>
          </form>

          <div className="drawer-presets">
            <span className="presets-label">Quick Connect:</span>
            <button
              type="button"
              className="preset-chip"
              onClick={() => handleApplyPreset(import.meta.env?.VITE_ENGINE_URL || androidClientService.getStoredHostUrl() || '')}
            >
              🌐 Configured Host
            </button>
            <button
              type="button"
              className="preset-chip"
              onClick={() => handleApplyPreset(import.meta.env?.VITE_EMULATOR_ENGINE_URL || androidClientService.getStoredHostUrl() || '')}
            >
              📱 Saved Host
            </button>
          </div>

          {clientState.error && (
            <div className="drawer-error">
              <AlertTriangle size={12} />
              <span>{clientState.error}</span>
            </div>
          )}
        </div>
      )}

      {/* Action Toast Feedback Banner */}
      {actionFeedback && (
        <div className={`android-toast toast-${actionFeedback.type}`}>
          {actionFeedback.type === 'success' ? <Check size={14} /> : <AlertTriangle size={14} />}
          <span>{actionFeedback.message}</span>
        </div>
      )}

      {/* Actionable ASIR Alert Banner */}
      {asir?.status === 'ALERT' && (
        <div className="android-actionable-alert">
          <AlertTriangle size={16} />
          <div>
            <strong>ASIR Alert:</strong> Session integrity compromised on wire.
            <div style={{ fontSize: '0.68rem', marginTop: '2px' }}>
              {asir.lastOutcome || 'Anomaly detected during validation handshake.'}
            </div>
          </div>
        </div>
      )}

      <main className="android-content-scroll">
        {/* 3. HERO: Context Integrity Score Radial Gauge */}
        <section className="android-card hero-gauge-card">
          <div className="card-sub-header">
            <ShieldCheck size={16} style={{ color: scoreColor }} />
            <span>CONTEXT INTEGRITY SCORE</span>
            <span className="authoritative-pill">PC Authoritative</span>
          </div>

          <div className="radial-gauge-wrapper">
            <svg className="radial-gauge-svg" viewBox="0 0 100 100">
              {/* Background Track */}
              <circle
                cx="50"
                cy="50"
                r="45"
                className="radial-gauge-bg"
                strokeWidth="7"
              />
              {/* Animated Progress Ring */}
              <circle
                cx="50"
                cy="50"
                r="45"
                className="radial-gauge-progress"
                strokeWidth="7"
                stroke={scoreColor}
                strokeDasharray={circumference}
                strokeDashoffset={strokeDashoffset}
                strokeLinecap="round"
                transform="rotate(-90 50 50)"
              />
            </svg>

            <div className="radial-gauge-text">
              <span className="gauge-number" style={{ color: scoreColor }}>
                {isConnected ? integrityScore : '--'}
              </span>
              <span className="gauge-unit">%</span>
            </div>
          </div>

          {/* Qualitative Quality Pill */}
          <div className="gauge-badges-row">
            <span
              className="quality-badge"
              style={{
                borderColor: `${scoreColor}44`,
                background: `${scoreColor}18`,
                color: scoreColor
              }}
            >
              {isConnected ? harvestQuality.replace('_', ' ') : 'STANDBY'}
            </span>

            <span className="vitality-pill">
              Vitality: {vitalityScore}% ({vitalityRating})
            </span>
          </div>

          <p className="gauge-footnote">
            Authoritatively calculated by PC Engine • Zero mobile battery overhead
          </p>
        </section>

        {/* 4. Trigger Synchronization: Remote PC Actions */}
        <section className="android-card action-triggers-card">
          <div className="card-sub-header">
            <Zap size={15} style={{ color: '#06b6d4' }} />
            <span>TRIGGER SYNCHRONIZATION</span>
          </div>

          <div className="triggers-grid">
            <button
              type="button"
              className="harvest-trigger-btn"
              onClick={handleTriggerHarvest}
              disabled={clientState.isHarvesting || !isConnected}
            >
              <RefreshCw
                size={16}
                className={clientState.isHarvesting ? 'spin-icon' : ''}
              />
              <span>
                {clientState.isHarvesting ? 'Harvesting on PC...' : '⚡ Dynamic Context Harvest'}
              </span>
            </button>

            <button
              type="button"
              className="probe-trigger-btn"
              onClick={handleTriggerProbe}
              disabled={clientState.isProbing || !isConnected}
            >
              <Activity
                size={15}
                className={clientState.isProbing ? 'pulse-icon' : ''}
              />
              <span>
                {clientState.isProbing ? 'Probing Handshake...' : '🛡️ ASIR Resilience Probe'}
              </span>
            </button>
          </div>
        </section>

        {/* 5. Session Identifiers & Security Artifacts */}
        <section className="android-card session-artifacts-card">
          <div className="card-sub-header">
            <Lock size={15} style={{ color: '#10b981' }} />
            <span>SESSION IDENTIFIERS & CIPHER SPECS</span>
          </div>

          {/* JTI / Session ID */}
          <div className="artifact-row">
            <span className="artifact-label">Session ID (JTI):</span>
            <div className="artifact-value-copy">
              <span className="mono-value">{sessionId}</span>
              <button
                type="button"
                className="copy-btn"
                onClick={() => copyToClipboard(sessionId, 'jti')}
              >
                {copiedField === 'jti' ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </div>
          </div>

          {/* Active User & Role */}
          <div className="artifact-row">
            <span className="artifact-label">Active Subject:</span>
            <span className="artifact-value" style={{ fontWeight: 700, color: '#f8fafc' }}>
              {subject} ({role})
            </span>
          </div>

          {/* Cipher Algorithm & JA4 Profile */}
          <div className="artifact-row">
            <span className="artifact-label">Cipher Specs:</span>
            <span className="artifact-value mono-value">
              {algorithm} • Clock Skew {clockSkewMs}ms
            </span>
          </div>

          <div className="artifact-row">
            <span className="artifact-label">JA4 Profile:</span>
            <div className="artifact-value-copy">
              <span className="mono-value" style={{ fontSize: '0.62rem' }}>{ja4Profile}</span>
              <button
                type="button"
                className="copy-btn"
                onClick={() => copyToClipboard(ja4Profile, 'ja4')}
              >
                {copiedField === 'ja4' ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </div>
          </div>

          {/* Lifespan & TTL */}
          <div className="lifespan-container">
            <div className="lifespan-labels">
              <span>Token TTL Remaining:</span>
              <strong style={{ color: isNearExpiry ? '#ef4444' : '#10b981' }}>
                {ttlFormatted}
              </strong>
            </div>
            <div className="lifespan-track">
              <div
                className="lifespan-fill"
                style={{
                  width: `${Math.min(100, Math.max(0, consumedPct))}%`,
                  background: isNearExpiry
                    ? 'linear-gradient(90deg, #f59e0b, #ef4444)'
                    : 'linear-gradient(90deg, #06b6d4, #10b981)'
                }}
              />
            </div>
          </div>
        </section>

        {/* 6. ASIR Resilience Monitor Status */}
        <section className="android-card asir-status-card">
          <div className="card-sub-header">
            <Activity size={15} style={{ color: '#f59e0b' }} />
            <span>ASIR RESILIENCE MONITOR</span>
            <span
              className="asir-status-chip"
              style={{
                background: asir?.status === 'HEALTHY' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                color: asir?.status === 'HEALTHY' ? '#10b981' : '#ef4444',
                borderColor: asir?.status === 'HEALTHY' ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'
              }}
            >
              {asir?.status || 'STANDBY'}
            </span>
          </div>

          <div className="asir-metrics-grid">
            <div className="asir-metric-cell">
              <span className="metric-title">Probes Run</span>
              <span className="metric-value">{asir?.probesCount ?? 0}</span>
            </div>

            <div className="asir-metric-cell">
              <span className="metric-title">Auto-Recoveries</span>
              <span className="metric-value" style={{ color: '#10b981' }}>
                {asir?.remediationsCount ?? 0}
              </span>
            </div>

            <div className="asir-metric-cell">
              <span className="metric-title">Handshake Latency</span>
              <span className="metric-value mono-value" style={{ color: '#06b6d4' }}>
                {asir?.lastHandshakeMs ? `${asir.lastHandshakeMs}ms` : '--'}
              </span>
            </div>

            <div className="asir-metric-cell">
              <span className="metric-title">Actionable Alerts</span>
              <span className="metric-value" style={{ color: asir?.actionableAlertsCount ? '#ef4444' : '#64748b' }}>
                {asir?.actionableAlertsCount ?? 0}
              </span>
            </div>
          </div>

          {asir?.lastOutcome && (
            <div className="asir-outcome-box">
              <span className="outcome-label">Last Probe Outcome:</span>
              <div className="outcome-text">{asir.lastOutcome}</div>
            </div>
          )}
        </section>

        {/* 7. Transport Bindings Status */}
        <section className="android-card transport-bindings-card">
          <div className="card-sub-header">
            <Radio size={15} style={{ color: '#06b6d4' }} />
            <span>TRANSPORT BINDINGS (HOST PC)</span>
          </div>

          <div className="bindings-row">
            <div className="binding-pill">
              <span className={`binding-dot ${wsTwinA ? 'dot-active' : 'dot-inactive'}`} />
              <span>WS Twin A</span>
            </div>

            <div className="binding-pill">
              <span className={`binding-dot ${wsTwinB ? 'dot-active' : 'dot-inactive'}`} />
              <span>WS Twin B</span>
            </div>

            <div className="binding-pill">
              <span className={`binding-dot ${h2Count > 0 ? 'dot-active' : 'dot-inactive'}`} />
              <span>HTTP/2 ({h2Count} Pools)</span>
            </div>

            <div className="binding-pill">
              <span style={{ color: '#94a3b8' }}>Wire:</span>
              <strong style={{ color: '#f8fafc' }}>{wireLatency}ms</strong>
            </div>
          </div>
        </section>
      </main>

      {/* 8. Android Fixed Bottom Status Strip */}
      <footer className="android-bottom-bar">
        <div className="footer-status-item">
          <span className="status-label">Engine Host:</span>
          <span className="status-val">{clientState.hostUrl || 'Not configured'}</span>
        </div>
        <div className="footer-status-item" style={{ textAlign: 'right' }}>
          <span className="status-label">Last Sync:</span>
          <span className="status-val">
            {clientState.lastSyncTime ? new Date(clientState.lastSyncTime).toLocaleTimeString([], { hour12: false }) : '--:--:--'}
          </span>
        </div>
      </footer>
    </div>
  );
}
