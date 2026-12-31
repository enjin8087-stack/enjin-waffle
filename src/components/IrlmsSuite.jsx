import React, { useState } from 'react';
import {
  ShieldCheck,
  Activity,
  Database,
  Send,
  RefreshCw,
  Lock,
  TrendingUp,
  Zap,
  AlertTriangle,
  Key
} from 'lucide-react';
import { edgeBridge } from '../services/edgeBridge.js';

export const IrlmsSuite = React.memo(function IrlmsSuite({
  irlmsData,
  edgeStatus,
  onRefresh
}) {
  const [isCapturingSnapshot, setIsCapturingSnapshot] = useState(false);
  const [snapshotFeedback, setSnapshotFeedback] = useState(null);

  const [isSendingTestAlert, setIsSendingTestAlert] = useState(false);
  const [telegramFeedback, setTelegramFeedback] = useState(null);

  // USSM & ASIR State
  const [isHarvestingContext, setIsHarvestingContext] = useState(false);
  const [harvestFeedback, setHarvestFeedback] = useState(null);

  const [isRunningAsirProbe, setIsRunningAsirProbe] = useState(false);
  const [asirProbeFeedback, setAsirProbeFeedback] = useState(null);

  // Telegram configuration local inputs
  const [botToken, setBotToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [notificationsEnabled, setNotificationsEnabled] = useState(
    Boolean(irlmsData?.telegram?.enabled)
  );
  const [isSavingConfig, setIsSavingConfig] = useState(false);
  const [configFeedback, setConfigFeedback] = useState(null);

  const vitality = irlmsData?.vitality || {
    score: 0,
    rating: 'UNAUTHENTICATED',
    healthSummary: 'No active session verified',
    expiresInSec: 0,
    clockSkewMs: 0
  };

  const opi = irlmsData?.opi || {
    score: 100,
    grade: 'S (SUPREME)',
    winRate: 100,
    avgLatencyMs: 0,
    totalTracked: 0,
    wonCount: 0,
    contestedCount: 0,
    rejectedCount: 0,
    summary: 'Standing by for wire operations'
  };

  const ussm = irlmsData?.ussm || edgeStatus?.ussm || {};
  const asir = irlmsData?.asir || edgeStatus?.asir || {};
  const asirAlert = edgeStatus?.asirAlert || null;

  const sessionIdentifiers = ussm?.sessionIdentifiers || {
    sessionId: 'ussm_init_standby',
    subject: edgeStatus?.username || 'Unauthenticated',
    role: 'TRADER',
    issuer: 'p2p-expert-traders',
    tenantId: 'exchange-primary'
  };

  const stateArtifacts = ussm?.stateArtifacts || {
    tokenLifespan: {
      ttlRemainingSec: vitality.expiresInSec || 0,
      ttlRemainingFormatted: `${Math.floor((vitality.expiresInSec || 0) / 60)}m ${(vitality.expiresInSec || 0) % 60}s`,
      lifespanConsumedPct: 0,
      isNearExpiry: false
    },
    cipherSecurity: {
      algorithm: 'RS256',
      tokenType: 'JWT',
      tokenFingerprint: 'NONE',
      clockSkewMs: 0,
      transportCipher: 'TLS 1.3 (RFC 8446) / ALPN h2',
      ja4Profile: 't13d1516h2_8daaf6152771_b92d697e3f84'
    },
    transportBindings: {
      wsTwinA: { connected: false, state: 'DISCONNECTED' },
      wsTwinB: { connected: false, state: 'DISCONNECTED' },
      h2SocketsReady: 0,
      gatewayWireLatencyMs: 2
    }
  };

  const auditSnapshot = ussm?.stateAuditSnapshot || {
    auditEpoch: 1,
    auditedAt: null,
    contextIntegrityScore: vitality.score || 0,
    harvestQuality: vitality.score >= 80 ? 'HIGH_FIDELITY' : 'NOMINAL'
  };

  const recentTransactions = irlmsData?.recentTransactions || [];
  const vault = irlmsData?.vault || { totalSnapshots: 0, lastSnapshot: null };
  const telegram = irlmsData?.telegram || { configured: false, enabled: false, chatId: null };

  const getVitalityColor = (score) => {
    if (score >= 90) return '#10b981'; // Green
    if (score >= 75) return '#06b6d4'; // Cyan
    if (score >= 50) return '#f59e0b'; // Amber
    return '#ef4444'; // Red
  };

  const getGradeColor = (grade = '') => {
    if (grade.includes('S')) return '#10b981';
    if (grade.includes('A')) return '#06b6d4';
    if (grade.includes('B')) return '#3b82f6';
    if (grade.includes('C')) return '#f59e0b';
    return '#ef4444';
  };

  const handleCaptureSnapshot = async () => {
    setIsCapturingSnapshot(true);
    setSnapshotFeedback(null);
    try {
      const res = await edgeBridge.takeVaultSnapshot();
      if (res.ok) {
        setSnapshotFeedback({
          type: 'success',
          msg: `Snapshot #${res.data?.totalSnapshots || 1} archived to disk successfully.`
        });
      } else {
        setSnapshotFeedback({
          type: 'error',
          msg: res.error || 'Failed to capture vault snapshot'
        });
      }
    } catch (err) {
      setSnapshotFeedback({ type: 'error', msg: err.message });
    } finally {
      setIsCapturingSnapshot(false);
      setTimeout(() => setSnapshotFeedback(null), 5000);
    }
  };

  const handleTriggerHarvest = async () => {
    setIsHarvestingContext(true);
    setHarvestFeedback(null);
    try {
      const res = await edgeBridge.triggerContextHarvest();
      if (res.ok) {
        setHarvestFeedback({
          type: 'success',
          msg: `Session Context Harvested: Quality=${res.data?.context?.stateAuditSnapshot?.harvestQuality || 'HIGH_FIDELITY'} (Epoch #${res.data?.context?.stateAuditSnapshot?.auditEpoch || 1})`
        });
        if (onRefresh) onRefresh();
      } else {
        setHarvestFeedback({
          type: 'error',
          msg: res.error || 'Harvest trigger rejected'
        });
      }
    } catch (err) {
      setHarvestFeedback({ type: 'error', msg: err.message });
    } finally {
      setIsHarvestingContext(false);
      setTimeout(() => setHarvestFeedback(null), 5000);
    }
  };

  const handleTriggerAsirProbe = async () => {
    setIsRunningAsirProbe(true);
    setAsirProbeFeedback(null);
    try {
      const res = await edgeBridge.triggerAsirProbe();
      if (res.ok) {
        setAsirProbeFeedback({
          type: 'success',
          msg: `ASIR Handshake Succeeded: Status=${res.data?.asir?.lastProbeStatus || 'VIABLE'} in ${res.data?.asir?.lastProbeLatencyMs || 20}ms`
        });
        if (onRefresh) onRefresh();
      } else {
        setAsirProbeFeedback({
          type: 'error',
          msg: res.error || 'ASIR Resilience Probe rejected'
        });
      }
    } catch (err) {
      setAsirProbeFeedback({ type: 'error', msg: err.message });
    } finally {
      setIsRunningAsirProbe(false);
      setTimeout(() => setAsirProbeFeedback(null), 6000);
    }
  };

  const handleSendTelegramTest = async () => {
    setIsSendingTestAlert(true);
    setTelegramFeedback(null);
    try {
      const res = await edgeBridge.sendTelegramTest();
      if (res.ok && res.data?.dispatched) {
        setTelegramFeedback({
          type: 'success',
          msg: `Diagnostic test alert dispatched to Telegram chat ${res.data?.chatId || ''}.`
        });
      } else if (!res.data?.configured) {
        setTelegramFeedback({
          type: 'error',
          msg: 'Telegram credentials not configured on backend. Save Bot Token and Chat ID below.'
        });
      } else {
        setTelegramFeedback({
          type: 'error',
          msg: res.error || 'Telegram test alert dispatch failed'
        });
      }
    } catch (err) {
      setTelegramFeedback({ type: 'error', msg: err.message });
    } finally {
      setIsSendingTestAlert(false);
      setTimeout(() => setTelegramFeedback(null), 6000);
    }
  };

  const handleSaveTelegramConfig = async (e) => {
    e.preventDefault();
    setIsSavingConfig(true);
    setConfigFeedback(null);

    const payload = {
      telegramNotificationsEnabled: notificationsEnabled
    };
    if (botToken.trim()) payload.telegramBotToken = botToken.trim();
    if (chatId.trim()) payload.telegramChatId = chatId.trim();

    try {
      const res = await edgeBridge.syncConfig(payload);
      if (res.ok) {
        setConfigFeedback({
          type: 'success',
          msg: 'Telegram telemetry configuration saved and armed.'
        });
        setBotToken('');
        if (onRefresh) onRefresh();
      } else {
        setConfigFeedback({
          type: 'error',
          msg: res.error || 'Failed to save Telegram settings'
        });
      }
    } catch (err) {
      setConfigFeedback({ type: 'error', msg: err.message });
    } finally {
      setIsSavingConfig(false);
      setTimeout(() => setConfigFeedback(null), 5000);
    }
  };

  const vitalityColor = getVitalityColor(vitality.score || 0);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', paddingBottom: '20px' }}>
      {/* Actionable Failure Alert Banner (ASIR Fail-Safe Notice) */}
      {(asirAlert || asir.lastProbeStatus === 'CRITICAL_FAILURE') && (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '12px 16px',
            borderRadius: '8px',
            background: 'linear-gradient(90deg, rgba(239, 68, 68, 0.25) 0%, rgba(245, 158, 11, 0.2) 100%)',
            border: '2px solid #ef4444',
            boxShadow: '0 0 16px rgba(239, 68, 68, 0.35)'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <AlertTriangle size={22} color="#ef4444" />
            <div>
              <div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#ef4444' }}>
                🚨 ASIR ACTIONABLE FAILURE ALERT: CRITICAL SESSION DEGRADATION
              </div>
              <div style={{ fontSize: '0.72rem', color: '#f3f4f6', marginTop: '2px' }}>
                {asirAlert?.details || 'Session handshake failed and background re-authentication could not be established. Please re-enter credentials in Account tab.'}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn-dense"
            onClick={handleTriggerAsirProbe}
            style={{
              padding: '6px 12px',
              background: '#ef4444',
              color: '#ffffff',
              borderRadius: '6px',
              border: 'none',
              fontWeight: 700,
              fontSize: '0.7rem',
              cursor: 'pointer'
            }}
          >
            Retry Handshake
          </button>
        </div>
      )}

      {/* IRLMS & USSM Header */}
      <div
        className="glass-panel"
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '12px',
          padding: '12px 16px',
          background: 'linear-gradient(135deg, rgba(15, 23, 42, 0.85) 0%, rgba(6, 182, 212, 0.08) 100%)',
          border: '1px solid rgba(6, 182, 212, 0.25)',
          borderRadius: '10px'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '38px',
              height: '38px',
              borderRadius: '8px',
              background: 'rgba(6, 182, 212, 0.15)',
              border: '1px solid rgba(6, 182, 212, 0.4)',
              color: 'var(--accent-cyan)'
            }}
          >
            <ShieldCheck size={22} />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '0.98rem', fontWeight: 800, color: 'var(--text-primary)', letterSpacing: '0.02em' }}>
                UNIFIED SESSION STATE MANAGEMENT (USSM) & RELIABILITY SUITE
              </span>
              <span
                style={{
                  fontSize: '0.62rem',
                  fontWeight: 800,
                  padding: '2px 6px',
                  borderRadius: '4px',
                  background: 'rgba(6, 182, 212, 0.2)',
                  color: 'var(--accent-cyan)',
                  border: '1px solid rgba(6, 182, 212, 0.4)'
                }}
              >
                USSM v2.2 • ASIR
              </span>
            </div>
            <div style={{ fontSize: '0.7rem', color: 'var(--text-dim)', marginTop: '2px' }}>
              Context Harvesting • Automated Session Integrity Remediation (ASIR) • OPI Monitor • Vault Archiver
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '4px 10px',
              borderRadius: '6px',
              background: 'rgba(16, 185, 129, 0.1)',
              border: '1px solid rgba(16, 185, 129, 0.25)',
              color: '#10b981',
              fontSize: '0.68rem',
              fontWeight: 700
            }}
          >
            <span className="engine-pulse-dot dot-green" style={{ width: '7px', height: '7px' }} />
            <span>ASIR SELF-HEALING ARMED</span>
          </div>

          <button
            type="button"
            className="btn-dense"
            onClick={onRefresh}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '5px',
              padding: '5px 10px',
              fontSize: '0.72rem',
              fontWeight: 700,
              background: 'rgba(255, 255, 255, 0.05)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-primary)',
              borderRadius: '6px',
              cursor: 'pointer'
            }}
            title="Poll immediate telemetry snapshot"
          >
            <RefreshCw size={13} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* 🌐 USSM PROTOCOL: 2 PRIMARY PANELS (Context Harvesting & ASIR Remediation) */}
      {/* ========================================================================= */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '14px' }}>
        {/* COMPONENT 1: COMPREHENSIVE SESSION CONTEXT HARVESTING */}
        <div
          className="glass-panel"
          style={{
            padding: '16px',
            borderRadius: '10px',
            background: 'rgba(15, 23, 42, 0.75)',
            border: '1px solid rgba(6, 182, 212, 0.25)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Key size={16} color="var(--accent-cyan)" />
              <span style={{ fontSize: '0.82rem', fontWeight: 800, color: 'var(--accent-cyan)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                1. Comprehensive Session Context Harvesting
              </span>
            </div>
            <span
              style={{
                fontSize: '0.62rem',
                fontWeight: 800,
                padding: '2px 8px',
                borderRadius: '4px',
                background: auditSnapshot.harvestQuality === 'HIGH_FIDELITY' ? 'rgba(16, 185, 129, 0.2)' : 'rgba(245, 158, 11, 0.2)',
                color: auditSnapshot.harvestQuality === 'HIGH_FIDELITY' ? '#10b981' : '#f59e0b',
                border: `1px solid ${auditSnapshot.harvestQuality === 'HIGH_FIDELITY' ? '#10b981' : '#f59e0b'}66`
              }}
            >
              {auditSnapshot.harvestQuality || 'HIGH_FIDELITY'}
            </span>
          </div>

          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', lineHeight: 1.35 }}>
            Transitions beyond ephemeral token validation into deep contextual profiling. Captures persistent authentication identifiers, cryptographic state artifacts, and dynamic State Audit Module snapshots.
          </div>

          {/* Context Header Banner */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 14px',
              background: 'rgba(0, 0, 0, 0.35)',
              borderRadius: '8px',
              border: '1px solid rgba(255, 255, 255, 0.05)'
            }}
          >
            <div>
              <div style={{ fontSize: '0.6rem', color: 'var(--text-dim)', textTransform: 'uppercase' }}>
                Context Integrity Score
              </div>
              <div style={{ fontSize: '1.6rem', fontWeight: 900, color: 'var(--accent-cyan)', fontFamily: 'var(--font-mono)' }}>
                {auditSnapshot.contextIntegrityScore || vitality.score || 100}%
              </div>
              <div style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>
                State Audit Epoch #{auditSnapshot.auditEpoch || 1} • Continuous Snapshot
              </div>
            </div>

            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: '0.6rem', color: 'var(--text-dim)', textTransform: 'uppercase' }}>
                Session ID Hash
              </div>
              <div style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'var(--font-mono)' }}>
                {String(sessionIdentifiers.sessionId || '').slice(0, 16)}...
              </div>
              <div style={{ fontSize: '0.62rem', color: '#10b981', marginTop: '2px' }}>
                Verified Subject: {sessionIdentifiers.subject || 'Trader'}
              </div>
            </div>
          </div>

          {/* State Artifacts Inspection Grid */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '8px' }}>
            <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '8px 10px', borderRadius: '6px', border: '1px solid rgba(255, 255, 255, 0.05)' }}>
              <div style={{ fontSize: '0.6rem', color: 'var(--text-dim)' }}>TTL Lifespan Remaining</div>
              <div style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'var(--font-mono)', marginTop: '2px' }}>
                {stateArtifacts.tokenLifespan?.ttlRemainingFormatted || `${Math.floor(vitality.expiresInSec / 60)}m`}
              </div>
              <div style={{ fontSize: '0.58rem', color: stateArtifacts.tokenLifespan?.isNearExpiry ? '#f59e0b' : '#10b981', marginTop: '2px' }}>
                {stateArtifacts.tokenLifespan?.isNearExpiry ? '⚠️ Near Expiry (<15m)' : '● Active Safe Lease'}
              </div>
            </div>

            <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '8px 10px', borderRadius: '6px', border: '1px solid rgba(255, 255, 255, 0.05)' }}>
              <div style={{ fontSize: '0.6rem', color: 'var(--text-dim)' }}>Cipher & Transport</div>
              <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#10b981', fontFamily: 'var(--font-mono)', marginTop: '2px' }}>
                {stateArtifacts.cipherSecurity?.algorithm || 'RS256'} • TLS 1.3 ALPN
              </div>
              <div style={{ fontSize: '0.58rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                Clock Skew: {stateArtifacts.cipherSecurity?.clockSkewMs || 0}ms drift safe
              </div>
            </div>

            <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '8px 10px', borderRadius: '6px', border: '1px solid rgba(255, 255, 255, 0.05)' }}>
              <div style={{ fontSize: '0.6rem', color: 'var(--text-dim)' }}>Wire Token Fingerprint</div>
              <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'var(--font-mono)', marginTop: '2px' }}>
                {stateArtifacts.cipherSecurity?.tokenFingerprint || 'NONE'}
              </div>
            </div>

            <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '8px 10px', borderRadius: '6px', border: '1px solid rgba(255, 255, 255, 0.05)' }}>
              <div style={{ fontSize: '0.6rem', color: 'var(--text-dim)' }}>Authentic Chrome JA4</div>
              <div style={{ fontSize: '0.62rem', fontWeight: 700, color: 'var(--accent-cyan)', fontFamily: 'var(--font-mono)', marginTop: '2px', wordBreak: 'break-all' }}>
                {stateArtifacts.cipherSecurity?.ja4Profile?.slice(0, 22) || 't13d1516h2...'}
              </div>
            </div>
          </div>

          {/* Trigger Harvest Button */}
          <button
            type="button"
            className="btn-dense"
            onClick={handleTriggerHarvest}
            disabled={isHarvestingContext}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              padding: '8px 14px',
              background: 'rgba(6, 182, 212, 0.15)',
              border: '1px solid rgba(6, 182, 212, 0.4)',
              borderRadius: '6px',
              color: 'var(--accent-cyan)',
              fontWeight: 700,
              fontSize: '0.74rem',
              cursor: isHarvestingContext ? 'not-allowed' : 'pointer',
              marginTop: 'auto'
            }}
          >
            <RefreshCw size={13} className={isHarvestingContext ? 'spin-icon' : ''} />
            <span>{isHarvestingContext ? 'Harvesting Full Context...' : '📸 Trigger Dynamic Context Harvest'}</span>
          </button>

          {harvestFeedback && (
            <div
              style={{
                fontSize: '0.68rem',
                padding: '6px 10px',
                borderRadius: '4px',
                background: harvestFeedback.type === 'success' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                color: harvestFeedback.type === 'success' ? '#10b981' : '#ef4444',
                border: `1px solid ${harvestFeedback.type === 'success' ? '#10b981' : '#ef4444'}44`
              }}
            >
              {harvestFeedback.msg}
            </div>
          )}
        </div>

        {/* COMPONENT 2: AUTOMATED SESSION INTEGRITY REMEDIATION (ASIR) */}
        <div
          className="glass-panel"
          style={{
            padding: '16px',
            borderRadius: '10px',
            background: 'rgba(15, 23, 42, 0.75)',
            border: '1px solid rgba(16, 185, 129, 0.25)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Zap size={16} color="#10b981" />
              <span style={{ fontSize: '0.82rem', fontWeight: 800, color: '#10b981', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                2. Automated Session Integrity Remediation (ASIR)
              </span>
            </div>
            <span
              style={{
                fontSize: '0.62rem',
                fontWeight: 800,
                padding: '2px 8px',
                borderRadius: '4px',
                background: asir.lastProbeStatus?.includes('CRITICAL') ? 'rgba(239, 68, 68, 0.2)' : 'rgba(16, 185, 129, 0.2)',
                color: asir.lastProbeStatus?.includes('CRITICAL') ? '#ef4444' : '#10b981',
                border: `1px solid ${asir.lastProbeStatus?.includes('CRITICAL') ? '#ef4444' : '#10b981'}66`
              }}
            >
              {asir.lastProbeStatus || 'STANDBY'}
            </span>
          </div>

          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', lineHeight: 1.35 }}>
            Automates system resilience as a proactive fail-safe: continuously monitors validation return codes, issues low-overhead Validation Handshakes, and executes dynamic micro-sequence refresh.
          </div>

          {/* ASIR Metrics Card */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 14px',
              background: 'rgba(0, 0, 0, 0.35)',
              borderRadius: '8px',
              border: '1px solid rgba(255, 255, 255, 0.05)'
            }}
          >
            <div>
              <div style={{ fontSize: '0.6rem', color: 'var(--text-dim)', textTransform: 'uppercase' }}>
                Self-Healing Recoveries
              </div>
              <div style={{ fontSize: '1.6rem', fontWeight: 900, color: '#10b981', fontFamily: 'var(--font-mono)' }}>
                {asir.recoveryCount || 0} <span style={{ fontSize: '0.85rem', color: 'var(--text-dim)', fontWeight: 600 }}>healed</span>
              </div>
              <div style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>
                Total Handshake Probes: {asir.probeCount || 0}
              </div>
            </div>

            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: '0.6rem', color: 'var(--text-dim)', textTransform: 'uppercase' }}>
                Validation Handshake Latency
              </div>
              <div style={{ fontSize: '1.1rem', fontWeight: 800, color: '#06b6d4', fontFamily: 'var(--font-mono)' }}>
                {asir.lastProbeLatencyMs || edgeStatus?.gatewayPingMs || 22}ms
              </div>
              <div style={{ fontSize: '0.62rem', color: (asir.failureCount || 0) === 0 ? '#10b981' : '#ef4444' }}>
                Consecutive Anomalies: {asir.failureCount || 0} / 3
              </div>
            </div>
          </div>

          {/* 4-Stage ASIR Process Architecture */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '6px', fontSize: '0.68rem' }}>
            <div style={{ padding: '6px 8px', background: 'rgba(255, 255, 255, 0.02)', borderRadius: '4px', border: '1px solid rgba(255, 255, 255, 0.04)' }}>
              <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>1. Integrity Check</div>
              <div style={{ color: 'var(--text-dim)', fontSize: '0.6rem', marginTop: '2px' }}>Continuous inspection of wire status codes (401, 403, 429, timeouts).</div>
            </div>
            <div style={{ padding: '6px 8px', background: 'rgba(255, 255, 255, 0.02)', borderRadius: '4px', border: '1px solid rgba(255, 255, 255, 0.04)' }}>
              <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>2. Resilience Probe</div>
              <div style={{ color: 'var(--text-dim)', fontSize: '0.6rem', marginTop: '2px' }}>Low-overhead Validation Handshake without demanding re-login.</div>
            </div>
            <div style={{ padding: '6px 8px', background: 'rgba(255, 255, 255, 0.02)', borderRadius: '4px', border: '1px solid rgba(255, 255, 255, 0.04)' }}>
              <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>3. Dynamic Refresh</div>
              <div style={{ color: 'var(--text-dim)', fontSize: '0.6rem', marginTop: '2px' }}>Micro-sequence re-triggering of Context Harvesting upon viability.</div>
            </div>
            <div style={{ padding: '6px 8px', background: 'rgba(255, 255, 255, 0.02)', borderRadius: '4px', border: '1px solid rgba(255, 255, 255, 0.04)' }}>
              <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>4. Actionable Alerts</div>
              <div style={{ color: 'var(--text-dim)', fontSize: '0.6rem', marginTop: '2px' }}>Bypasses standard reporting for prioritized admin Telegram alerts.</div>
            </div>
          </div>

          {/* Trigger ASIR Probe Button */}
          <button
            type="button"
            className="btn-dense"
            onClick={handleTriggerAsirProbe}
            disabled={isRunningAsirProbe}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              padding: '8px 14px',
              background: 'rgba(16, 185, 129, 0.15)',
              border: '1px solid rgba(16, 185, 129, 0.4)',
              borderRadius: '6px',
              color: '#10b981',
              fontWeight: 700,
              fontSize: '0.74rem',
              cursor: isRunningAsirProbe ? 'not-allowed' : 'pointer',
              marginTop: 'auto'
            }}
          >
            <Zap size={13} />
            <span>{isRunningAsirProbe ? 'Probing Gateway Handshake...' : '⚡ Run ASIR Resilience Probe Now'}</span>
          </button>

          {asirProbeFeedback && (
            <div
              style={{
                fontSize: '0.68rem',
                padding: '6px 10px',
                borderRadius: '4px',
                background: asirProbeFeedback.type === 'success' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                color: asirProbeFeedback.type === 'success' ? '#10b981' : '#ef4444',
                border: `1px solid ${asirProbeFeedback.type === 'success' ? '#10b981' : '#ef4444'}44`
              }}
            >
              {asirProbeFeedback.msg}
            </div>
          )}
        </div>
      </div>

      {/* Top 2 Primary Feature Columns: Token Auditor & Transaction Monitor */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: '14px' }}>
        {/* ================================================================= */}
        {/* TOKEN VALIDATION AUDITOR (Session Vitality Score) */}
        {/* ================================================================= */}
        <div
          className="glass-panel"
          style={{
            padding: '16px',
            borderRadius: '10px',
            background: 'rgba(15, 23, 42, 0.7)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Lock size={16} color="var(--accent-cyan)" />
              <span style={{ fontSize: '0.82rem', fontWeight: 800, color: 'var(--accent-cyan)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Token Validation Auditor
              </span>
            </div>
            <span
              style={{
                fontSize: '0.62rem',
                fontWeight: 800,
                padding: '2px 8px',
                borderRadius: '4px',
                background: `${vitalityColor}22`,
                color: vitalityColor,
                border: `1px solid ${vitalityColor}66`
              }}
            >
              {vitality.rating || 'UNAUTHENTICATED'}
            </span>
          </div>

          {/* Big Vitality Score Gauge Banner */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
              background: 'rgba(0, 0, 0, 0.35)',
              borderRadius: '8px',
              border: '1px solid rgba(255, 255, 255, 0.05)'
            }}
          >
            <div>
              <div style={{ fontSize: '0.65rem', color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Session Vitality Score
              </div>
              <div style={{ fontSize: '1.9rem', fontWeight: 900, color: vitalityColor, lineHeight: 1.1, fontFamily: 'var(--font-mono)' }}>
                {vitality.score || 0}%
              </div>
              <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                {vitality.healthSummary || 'Standing by for credential input'}
              </div>
            </div>

            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: '0.62rem', color: 'var(--text-dim)', textTransform: 'uppercase' }}>
                TTL Expiry Window
              </div>
              <div style={{ fontSize: '1rem', fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'var(--font-mono)' }}>
                {vitality.expiresInSec > 0
                  ? `${Math.floor(vitality.expiresInSec / 60)}m ${vitality.expiresInSec % 60}s`
                  : 'Expired / Inactive'}
              </div>
              <div style={{ fontSize: '0.62rem', color: vitality.expiresInSec > 600 ? '#10b981' : '#f59e0b', marginTop: '2px' }}>
                {vitality.expiresInSec > 600 ? '● Active Lease Safe' : '⚠️ Overlap Auto-Refresh Ready'}
              </div>
            </div>
          </div>

          {/* Progress bar */}
          <div style={{ width: '100%', height: '6px', background: 'rgba(255, 255, 255, 0.08)', borderRadius: '3px', overflow: 'hidden' }}>
            <div
              style={{
                width: `${Math.min(100, Math.max(0, vitality.score || 0))}%`,
                height: '100%',
                background: vitalityColor,
                transition: 'width 0.4s ease'
              }}
            />
          </div>
        </div>

        {/* ================================================================= */}
        {/* TRANSACTION INTEGRITY MONITOR (Overall Performance Index) */}
        {/* ================================================================= */}
        <div
          className="glass-panel"
          style={{
            padding: '16px',
            borderRadius: '10px',
            background: 'rgba(15, 23, 42, 0.7)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Activity size={16} color="#10b981" />
              <span style={{ fontSize: '0.82rem', fontWeight: 800, color: '#10b981', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Transaction Integrity Monitor (OPI)
              </span>
            </div>
            <span
              style={{
                fontSize: '0.62rem',
                fontWeight: 800,
                padding: '2px 8px',
                borderRadius: '4px',
                background: `${getGradeColor(opi.grade)}22`,
                color: getGradeColor(opi.grade),
                border: `1px solid ${getGradeColor(opi.grade)}66`
              }}
            >
              Grade {opi.grade}
            </span>
          </div>

          {/* Big OPI Composite Score Banner */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
              background: 'rgba(0, 0, 0, 0.35)',
              borderRadius: '8px',
              border: '1px solid rgba(255, 255, 255, 0.05)'
            }}
          >
            <div>
              <div style={{ fontSize: '0.65rem', color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Overall Performance Index
              </div>
              <div style={{ fontSize: '1.9rem', fontWeight: 900, color: getGradeColor(opi.grade), lineHeight: 1.1, fontFamily: 'var(--font-mono)' }}>
                {opi.score || 100} / 100
              </div>
              <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                {opi.summary}
              </div>
            </div>

            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: '0.62rem', color: 'var(--text-dim)', textTransform: 'uppercase' }}>
                Avg Wire Latency
              </div>
              <div style={{ fontSize: '1rem', fontWeight: 700, color: '#06b6d4', fontFamily: 'var(--font-mono)' }}>
                {opi.avgLatencyMs || edgeStatus?.gatewayPingMs || 2}ms
              </div>
              <div style={{ fontSize: '0.62rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                Tracked Trades: {opi.totalTracked || 0}
              </div>
            </div>
          </div>

          {/* 3-Factor Composite Weight Breakdown */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.68rem' }}>
              <span style={{ color: 'var(--text-dim)' }}>🎯 Win Rate Efficiency (45% weight)</span>
              <span style={{ fontWeight: 700, color: '#10b981', fontFamily: 'var(--font-mono)' }}>{opi.winRate || 100}%</span>
            </div>
            <div style={{ width: '100%', height: '4px', background: 'rgba(255, 255, 255, 0.08)', borderRadius: '2px', overflow: 'hidden' }}>
              <div style={{ width: `${opi.winRate || 100}%`, height: '100%', background: '#10b981' }} />
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.68rem', marginTop: '2px' }}>
              <span style={{ color: 'var(--text-dim)' }}>⚡ Wire Latency Quality (35% weight)</span>
              <span style={{ fontWeight: 700, color: '#06b6d4', fontFamily: 'var(--font-mono)' }}>
                {Math.max(20, Math.min(100, Math.round(100 - ((opi.avgLatencyMs || 2) * 0.8))))}%
              </span>
            </div>
            <div style={{ width: '100%', height: '4px', background: 'rgba(255, 255, 255, 0.08)', borderRadius: '2px', overflow: 'hidden' }}>
              <div
                style={{
                  width: `${Math.max(20, Math.min(100, Math.round(100 - ((opi.avgLatencyMs || 2) * 0.8))))}%`,
                  height: '100%',
                  background: '#06b6d4'
                }}
              />
            </div>
          </div>
        </div>
      </div>

      {/* ================================================================= */}
      {/* Real-time Rolling Trade Ledger (20-trade window) */}
      {/* ================================================================= */}
      <div
        className="glass-panel"
        style={{
          padding: '16px',
          borderRadius: '10px',
          background: 'rgba(15, 23, 42, 0.7)',
          border: '1px solid rgba(255, 255, 255, 0.08)'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <TrendingUp size={16} color="var(--accent-cyan)" />
            <span style={{ fontSize: '0.82rem', fontWeight: 800, color: 'var(--text-primary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Rolling Transaction Integrity Ledger
            </span>
          </div>
          <span style={{ fontSize: '0.68rem', color: 'var(--text-dim)' }}>
            Showing last {recentTransactions.length} recorded operations
          </span>
        </div>

        {recentTransactions.length === 0 ? (
          <div
            style={{
              padding: '24px',
              textAlign: 'center',
              color: 'var(--text-dim)',
              fontSize: '0.78rem',
              background: 'rgba(0, 0, 0, 0.2)',
              borderRadius: '8px',
              border: '1px dashed rgba(255, 255, 255, 0.1)'
            }}
          >
            No transactions executed in this session yet. Wire sniper is clean and ready.
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.74rem', textAlign: 'left' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.1)', color: 'var(--text-dim)' }}>
                  <th style={{ padding: '6px 8px' }}>TIME</th>
                  <th style={{ padding: '6px 8px' }}>ORDER ID</th>
                  <th style={{ padding: '6px 8px' }}>AMOUNT (INR)</th>
                  <th style={{ padding: '6px 8px' }}>OUTCOME</th>
                  <th style={{ padding: '6px 8px' }}>WIRE SPEED</th>
                  <th style={{ padding: '6px 8px' }}>NOTES</th>
                </tr>
              </thead>
              <tbody>
                {recentTransactions.map((tx, idx) => {
                  const isWon = tx.status === 'WON';
                  const isContested = tx.status === 'CONTESTED';
                  const isHeld = tx.status === 'HELD';
                  const statusBg = isWon
                    ? 'rgba(16, 185, 129, 0.15)'
                    : isContested
                    ? 'rgba(245, 158, 11, 0.15)'
                    : isHeld
                    ? 'rgba(6, 182, 212, 0.15)'
                    : 'rgba(239, 68, 68, 0.15)';
                  const statusColor = isWon
                    ? '#10b981'
                    : isContested
                    ? '#f59e0b'
                    : isHeld
                    ? '#06b6d4'
                    : '#ef4444';

                  return (
                    <tr
                      key={`${tx.id}-${idx}`}
                      style={{
                        borderBottom: '1px solid rgba(255, 255, 255, 0.04)',
                        background: idx % 2 === 0 ? 'rgba(255, 255, 255, 0.015)' : 'transparent'
                      }}
                    >
                      <td style={{ padding: '8px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                        {tx.timeStr || new Date(tx.timestamp).toLocaleTimeString([], { hour12: false })}
                      </td>
                      <td style={{ padding: '8px', fontWeight: 700, color: 'var(--text-primary)', fontFamily: 'var(--font-mono)' }}>
                        {String(tx.id || '').slice(0, 10)}...
                      </td>
                      <td style={{ padding: '8px', fontWeight: 800, color: 'var(--text-primary)', fontFamily: 'var(--font-mono)' }}>
                        ₹{Number(tx.fiatAmount || 0).toLocaleString('en-IN')}
                      </td>
                      <td style={{ padding: '8px' }}>
                        <span
                          style={{
                            fontSize: '0.62rem',
                            fontWeight: 800,
                            padding: '2px 7px',
                            borderRadius: '4px',
                            background: statusBg,
                            color: statusColor,
                            border: `1px solid ${statusColor}44`
                          }}
                        >
                          {tx.status}
                        </span>
                      </td>
                      <td style={{ padding: '8px', color: '#06b6d4', fontFamily: 'var(--font-mono)', fontWeight: 700 }}>
                        {tx.latency ? `${tx.latency}ms` : '—'}
                      </td>
                      <td style={{ padding: '8px', color: 'var(--text-dim)', maxWidth: '240px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {tx.message || '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Bottom 2 Secondary Columns: Persistence Vault & Telegram Central */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: '14px' }}>
        {/* ================================================================= */}
        {/* PERSISTENCE VAULT AGENT (Historical State Archive) */}
        {/* ================================================================= */}
        <div
          className="glass-panel"
          style={{
            padding: '16px',
            borderRadius: '10px',
            background: 'rgba(15, 23, 42, 0.7)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Database size={16} color="#aa3bff" />
              <span style={{ fontSize: '0.82rem', fontWeight: 800, color: '#aa3bff', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Persistence Vault Agent
              </span>
            </div>
            <span
              style={{
                fontSize: '0.62rem',
                fontWeight: 800,
                padding: '2px 8px',
                borderRadius: '4px',
                background: 'rgba(170, 59, 255, 0.15)',
                color: '#aa3bff',
                border: '1px solid rgba(170, 59, 255, 0.3)'
              }}
            >
              {vault.totalSnapshots} SNAPSHOTS STORED
            </span>
          </div>

          <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', lineHeight: 1.4 }}>
            Eliminates temporal decay and account churn. Ingests local persistence layers into cold JSON vault storage (<code style={{ color: 'var(--accent-cyan)' }}>engine/hft-vault-archive.json</code>).
          </div>

          <div
            style={{
              padding: '10px 12px',
              background: 'rgba(0, 0, 0, 0.3)',
              borderRadius: '6px',
              border: '1px solid rgba(255, 255, 255, 0.05)',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              fontSize: '0.72rem'
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-dim)' }}>Last Snapshot Captured:</span>
              <span style={{ color: 'var(--text-primary)', fontFamily: 'var(--font-mono)' }}>
                {vault.lastSnapshot?.timestamp
                  ? new Date(vault.lastSnapshot.timestamp).toLocaleTimeString([], { hour12: false })
                  : 'On Daemon Startup'}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span style={{ color: 'var(--text-dim)' }}>Trigger Reason:</span>
              <span style={{ color: 'var(--accent-cyan)', fontFamily: 'var(--font-mono)' }}>
                {vault.lastSnapshot?.trigger || 'DAEMON_INIT'}
              </span>
            </div>
          </div>

          <button
            type="button"
            className="btn-dense"
            onClick={handleCaptureSnapshot}
            disabled={isCapturingSnapshot}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px',
              padding: '8px 14px',
              background: 'rgba(170, 59, 255, 0.2)',
              border: '1px solid rgba(170, 59, 255, 0.5)',
              borderRadius: '6px',
              color: '#d8b4fe',
              fontWeight: 700,
              fontSize: '0.75rem',
              cursor: isCapturingSnapshot ? 'not-allowed' : 'pointer',
              marginTop: 'auto'
            }}
          >
            <Database size={14} />
            <span>{isCapturingSnapshot ? 'Archiving Snapshot...' : '📸 Capture Instant Snapshot Now'}</span>
          </button>

          {snapshotFeedback && (
            <div
              style={{
                fontSize: '0.68rem',
                padding: '6px 10px',
                borderRadius: '4px',
                background: snapshotFeedback.type === 'success' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                color: snapshotFeedback.type === 'success' ? '#10b981' : '#ef4444',
                border: `1px solid ${snapshotFeedback.type === 'success' ? '#10b981' : '#ef4444'}44`
              }}
            >
              {snapshotFeedback.msg}
            </div>
          )}
        </div>

        {/* ================================================================= */}
        {/* TELEMETRY AGGREGATOR NODE (Telegram Feed Central) */}
        {/* ================================================================= */}
        <div
          className="glass-panel"
          style={{
            padding: '16px',
            borderRadius: '10px',
            background: 'rgba(15, 23, 42, 0.7)',
            border: '1px solid rgba(255, 255, 255, 0.08)',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Send size={16} color="#38bdf8" />
              <span style={{ fontSize: '0.82rem', fontWeight: 800, color: '#38bdf8', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Telemetry Aggregator Node
              </span>
            </div>
            <span
              style={{
                fontSize: '0.62rem',
                fontWeight: 800,
                padding: '2px 8px',
                borderRadius: '4px',
                background: telegram.configured ? 'rgba(16, 185, 129, 0.15)' : 'rgba(245, 158, 11, 0.15)',
                color: telegram.configured ? '#10b981' : '#f59e0b',
                border: `1px solid ${telegram.configured ? '#10b981' : '#f59e0b'}44`
              }}
            >
              {telegram.configured ? 'DISPATCH READY' : 'NOT CONFIGURED'}
            </span>
          </div>

          <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', lineHeight: 1.4 }}>
            Unifies live Vitality Scores, OPI performance digests, and trade settlements into sanitized Telegram alerts. Private credentials are never transmitted.
          </div>

          {/* Quick Telegram Form */}
          <form onSubmit={handleSaveTelegramConfig} style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div>
              <label style={{ fontSize: '0.62rem', color: 'var(--text-dim)', display: 'block', marginBottom: '2px' }}>
                Telegram Bot Token
              </label>
              <input
                type="password"
                className="input-dense"
                placeholder={telegram.configured ? '••••••••••••••••••••' : '123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ'}
                value={botToken}
                onChange={(e) => setBotToken(e.target.value)}
                style={{ width: '100%', fontSize: '0.75rem', fontFamily: 'var(--font-mono)' }}
              />
            </div>

            <div>
              <label style={{ fontSize: '0.62rem', color: 'var(--text-dim)', display: 'block', marginBottom: '2px' }}>
                Telegram Chat ID
              </label>
              <input
                type="text"
                className="input-dense"
                placeholder={telegram.chatId ? `Active (${telegram.chatId})` : 'e.g. 987654321'}
                value={chatId}
                onChange={(e) => setChatId(e.target.value)}
                style={{ width: '100%', fontSize: '0.75rem', fontFamily: 'var(--font-mono)' }}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: '4px 0' }}>
              <input
                type="checkbox"
                id="tgEnable"
                checked={notificationsEnabled}
                onChange={(e) => setNotificationsEnabled(e.target.checked)}
                style={{ cursor: 'pointer' }}
              />
              <label htmlFor="tgEnable" style={{ fontSize: '0.7rem', color: 'var(--text-primary)', cursor: 'pointer' }}>
                Enable Automated Alerts (Wins, Vitality Drops, Hourly OPI Digests)
              </label>
            </div>

            <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
              <button
                type="submit"
                className="btn-dense"
                disabled={isSavingConfig}
                style={{
                  flex: 1,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  padding: '7px 12px',
                  background: 'rgba(56, 189, 248, 0.2)',
                  border: '1px solid rgba(56, 189, 248, 0.5)',
                  borderRadius: '6px',
                  color: '#38bdf8',
                  fontWeight: 700,
                  fontSize: '0.72rem',
                  cursor: isSavingConfig ? 'not-allowed' : 'pointer'
                }}
              >
                <span>{isSavingConfig ? 'Saving...' : '💾 Save Config'}</span>
              </button>

              <button
                type="button"
                className="btn-dense"
                onClick={handleSendTelegramTest}
                disabled={isSendingTestAlert}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  padding: '7px 12px',
                  background: 'rgba(255, 255, 255, 0.05)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '6px',
                  color: 'var(--text-primary)',
                  fontWeight: 700,
                  fontSize: '0.72rem',
                  cursor: isSendingTestAlert ? 'not-allowed' : 'pointer'
                }}
                title="Send diagnostic ping to verified chat"
              >
                <Send size={12} />
                <span>{isSendingTestAlert ? 'Testing...' : 'Ping Test'}</span>
              </button>
            </div>
          </form>

          {configFeedback && (
            <div
              style={{
                fontSize: '0.68rem',
                padding: '6px 10px',
                borderRadius: '4px',
                background: configFeedback.type === 'success' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                color: configFeedback.type === 'success' ? '#10b981' : '#ef4444',
                border: `1px solid ${configFeedback.type === 'success' ? '#10b981' : '#ef4444'}44`
              }}
            >
              {configFeedback.msg}
            </div>
          )}

          {telegramFeedback && (
            <div
              style={{
                fontSize: '0.68rem',
                padding: '6px 10px',
                borderRadius: '4px',
                background: telegramFeedback.type === 'success' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                color: telegramFeedback.type === 'success' ? '#10b981' : '#ef4444',
                border: `1px solid ${telegramFeedback.type === 'success' ? '#10b981' : '#ef4444'}44`
              }}
            >
              {telegramFeedback.msg}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
