import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useToken } from '../hooks/useToken';
import { useEdgeBridge } from '../hooks/useEdgeBridge';
import { edgeBridge } from '../services/edgeBridge';
import { OrderFeed } from './OrderFeed';
import { TokenInput } from './TokenInput';
import { IrlmsSuite } from './IrlmsSuite';
import { audio } from '../utils/audio';
import { getPartitionItem, setPartitionItem } from '../utils/partitionStorage';
import { Zap, Cloud, Lock, RotateCw } from 'lucide-react';

function normalizeFilterBounds(minVal, maxVal) {
  const cleanMinStr = String(minVal ?? '').replace(/[^\d.]/g, '').trim();
  const cleanMaxStr = String(maxVal ?? '').replace(/[^\d.]/g, '').trim();
  let min = cleanMinStr === '' ? 0 : Math.max(0, Number(cleanMinStr) || 0);
  let max = cleanMaxStr === '' ? 100000 : Math.max(0, Number(cleanMaxStr) || 0);
  if (max > 0 && min > max) {
    [min, max] = [max, min];
  }
  return { minAmount: min, maxAmount: max };
}

export function Terminal({ onSwitchToAndroid: _onSwitchToAndroid = null } = {}) {
  const {
    token,
    cookies,
    payload,
    role,
    isExpired,
    setToken,
    clearToken,
    reauthenticate,
    isReauthenticating,
    hasSavedCredentials
  } = useToken();

  const [isPolling, setIsPolling] = useState(false);
  const [orders, setOrders] = useState(() => {
    try {
      const activeToken = getPartitionItem('flow_token') || getPartitionItem('token');
      if (!activeToken) return [];
      if (typeof sessionStorage !== 'undefined') {
        const cachedUser = sessionStorage.getItem('nexus_cached_user');
        const saved = sessionStorage.getItem('nexus_cached_orders');
        if (saved && cachedUser && cachedUser === activeToken) {
          return JSON.parse(saved);
        }
      }
    } catch {}
    return [];
  });

  const [claimingId, setClaimingId] = useState(null);
  const [claimsToday, setClaimsToday] = useState(0);
  const [_lastClaim, setLastClaim] = useState(null);
  const [_lastError, setLastError] = useState(null);
  const [postStopWinAlert, setPostStopWinAlert] = useState(null);
  const [engineBootNonce, setEngineBootNonce] = useState(0);

  // Tab state: 'orders' (Sniper) | 'cloud' (Render Engine) | 'account' (Trader Login)
  const [activeTab, setActiveTab] = useState('orders');

  // Filter mode: 'standard' (₹10k–₹100k) | 'custom' (user custom inputs)
  const [filterMode, setFilterMode] = useState(() => {
    try {
      return getPartitionItem('filter_mode') || 'standard';
    } catch {}
    return 'standard';
  });

  const [customMin, setCustomMin] = useState(() => {
    try {
      return getPartitionItem('custom_min') || '10000';
    } catch {}
    return '10000';
  });

  const [customMax, setCustomMax] = useState(() => {
    try {
      return getPartitionItem('custom_max') || '100000';
    } catch {}
    return '100000';
  });

  const [customSynced, setCustomSynced] = useState(false);
  const [appliedCustomBounds, setAppliedCustomBounds] = useState(() => {
    try {
      return normalizeFilterBounds(
        getPartitionItem('custom_min') || '10000',
        getPartitionItem('custom_max') || '100000'
      );
    } catch {}
    return { minAmount: 10000, maxAmount: 100000 };
  });

  // Speed Mode: 'ZERO_RTT' (0ms instant wire racing, laptop match) | 'HUMAN_REFLEX' (15-45ms Gaussian jitter)
  const [speedMode, setSpeedMode] = useState(() => {
    try {
      return getPartitionItem('speed_mode') || 'ZERO_RTT';
    } catch {}
    return 'ZERO_RTT';
  });

  // 1-Minute Anti-Velocity Pacer Guard (Default: ON)
  const [minutePaceEnabled, setMinutePaceEnabled] = useState(true);

  const isZeroRtt = speedMode === 'ZERO_RTT';
  const jitterSettings = useMemo(() => {
    return {
      humanJitterEnabled: !isZeroRtt,
      antibanMode: isZeroRtt ? 'ZERO_RTT' : 'HUMAN_REFLEX',
      jitterMinMs: isZeroRtt ? 0 : 15,
      jitterMaxMs: isZeroRtt ? 0 : 45,
      minutePaceCooldownEnabled: minutePaceEnabled
    };
  }, [isZeroRtt, minutePaceEnabled]);

  // Calculate actual numeric min/max based on committed filter selection (avoids half-typed keystroke floods)
  const currentBounds = useMemo(() => {
    if (filterMode === 'custom') {
      return appliedCustomBounds;
    }
    return { minAmount: 10000, maxAmount: 100000 };
  }, [filterMode, appliedCustomBounds]);

  // Cache live orders in sessionStorage ONLY while actively authenticated
  useEffect(() => {
    try {
      if (typeof sessionStorage !== 'undefined') {
        if (token && payload?.sub && orders.length > 0) {
          sessionStorage.setItem('nexus_cached_orders', JSON.stringify(orders.slice(0, 50)));
          sessionStorage.setItem('nexus_cached_user', token);
        } else if (!token) {
          sessionStorage.removeItem('nexus_cached_orders');
          sessionStorage.removeItem('nexus_cached_user');
        }
      }
    } catch {}
  }, [orders, token, payload?.sub]);

  // Hybrid Frankfurt Edge Bridge integration
  const handleEdgeEvent = useCallback((event) => {
    if (event.type === 'ORDERS' && Array.isArray(event.orders)) {
      setOrders((prev) => {
        const map = new Map();
        (event.orders || []).forEach((o) => { if (o?.id) map.set(o.id, o); });
        (prev || []).forEach((o) => { if (o?.id && !map.has(o.id)) map.set(o.id, o); });
        return Array.from(map.values()).slice(0, 60);
      });
    } else if (event.type === 'ORDER_NEW' && event.order) {
      setOrders((prev) => {
        if (prev.some((o) => o.id === event.order.id)) return prev;
        return [event.order, ...prev.slice(0, 59)];
      });
    } else if (event.type === 'CLAIM_SUCCESS' && event.order) {
      const now = event.order.time || new Date().toLocaleTimeString([], { hour12: false });
      if (typeof event.claimsToday === 'number') {
        setClaimsToday(event.claimsToday);
      } else {
        setClaimsToday((prev) => prev + 1);
      }
      setLastClaim({
        id: event.order.id,
        amount: event.order.fiatAmount,
        time: `${now} (${event.order.latency || 2}ms wire)`,
        latency: event.order.latency
      });
      setOrders((prev) =>
        prev.map((o) => (o.id === event.order.id ? { ...o, status: 'PROCESSING' } : o))
      );
      // Play win audio cue
      audio.cueForClaimed();
    } else if (event.type === 'POST_STOP_IN_FLIGHT_WIN') {
      setPostStopWinAlert(event);
      audio.play('ALERT_REPEAT');
    } else if (event.type === 'CLAIM_CONTENTION' && event.order) {
      setLastError({
        message: event.order.message || 'Contended order on wire',
        isContention: true,
        time: new Date().toLocaleTimeString([], { hour12: false }),
        orderId: event.order.id
      });
    } else if (event.type === 'CLAIM_REJECTED' && event.order) {
      setLastError({
        message: event.order.message || 'Claim rejected on wire',
        isContention: false,
        time: new Date().toLocaleTimeString([], { hour12: false }),
        orderId: event.order.id
      });
    } else if (event.type === 'ORDER_TAKEN' && event.id) {
      setOrders((prev) =>
        prev.map((o) => (o.id === event.id ? { ...o, status: 'TAKEN' } : o))
      );
    } else if (event.type === 'ENGINE_STATE' && typeof event.isPaused === 'boolean') {
      setIsPolling(!event.isPaused);
    } else if (event.type === 'CABINET_STATUS') {
      if (event.processingCount === 0) {
        setLastError((prev) => (prev?.isContention ? null : prev));
      }
    } else if (
      event.type === 'URL_CHANGED' ||
      event.type === 'URL_LOADED' ||
      event.type === 'ACCOUNT_SWITCHED' ||
      event.type === 'ACCOUNT_CLEARED' ||
      event.type === 'ENGINE_RESET'
    ) {
      setOrders([]);
      setClaimsToday(typeof event.claimsToday === 'number' ? event.claimsToday : 0);
      setLastClaim(null);
      setLastError(null);
      setPostStopWinAlert(null);
      try {
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.removeItem('nexus_cached_orders');
          sessionStorage.removeItem('nexus_cached_user');
        }
      } catch {}
    } else if (event.type === 'ENGINE_RESTARTED') {
      setEngineBootNonce((n) => n + 1);
    }
  }, []);

  const {
    edgeUrl,
    isConnected: isEdgeConnected,
    telemetry: edgeTelemetry,
    setEdgeUrl,
    syncConfig: syncEdgeConfig,
    dispatchManualClaim: edgeDispatchClaim,
    resetEngine: resetEdgeEngine,
    reconnect: reconnectEdge,
    stopEngine: stopEdgeEngine,
    startEngine: startEdgeEngine
  } = useEdgeBridge(handleEdgeEvent);

  const hasActiveSession = Boolean(token || edgeTelemetry?.authenticated);
  const activeAccountUser = payload?.sub || payload?.username || payload?.email || edgeTelemetry?.username || (token ? 'authenticated' : null);
  const lastAccountUserRef = useRef(activeAccountUser);

  useEffect(() => {
    if (!hasActiveSession || !activeAccountUser) {
      setOrders([]);
      setClaimsToday(0);
      setLastClaim(null);
      setLastError(null);
      setPostStopWinAlert(null);
      try {
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.removeItem('nexus_cached_orders');
          sessionStorage.removeItem('nexus_cached_user');
        }
      } catch {}
      lastAccountUserRef.current = null;
      return;
    }

    if (lastAccountUserRef.current !== activeAccountUser) {
      setOrders([]);
      setClaimsToday(0);
      setLastClaim(null);
      setLastError(null);
      setPostStopWinAlert(null);
      try {
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.removeItem('nexus_cached_orders');
          sessionStorage.removeItem('nexus_cached_user');
        }
      } catch {}
      lastAccountUserRef.current = activeAccountUser;
    }
  }, [hasActiveSession, activeAccountUser]);

  // Synchronize locked config invariants to Frankfurt Edge Engine
  useEffect(() => {
    if (isEdgeConnected && token && !isExpired) {
      syncEdgeConfig({
        token,
        cookies: cookies || null,
        acceptLimit: '3',
        maxSessionWins: 3,
        autoPauseOnWon: false,
        ...jitterSettings,
        humanMicroBreaksEnabled: false,
        dailyQuotaAmount: 0,
        maxConsecutiveErrors: 4,
        minAmount: currentBounds.minAmount,
        maxAmount: currentBounds.maxAmount,
        pollInterval: 0
      });
    }
  }, [isEdgeConnected, token, cookies, isExpired, currentBounds, jitterSettings, syncEdgeConfig, engineBootNonce]);

  const handleSelectMode = (mode) => {
    setFilterMode(mode);
    try {
      setPartitionItem('filter_mode', mode);
    } catch {}

    let bounds = { minAmount: 10000, maxAmount: 100000 };
    if (mode === 'custom') {
      bounds = normalizeFilterBounds(customMin, customMax);
      setCustomMin(String(bounds.minAmount));
      setCustomMax(String(bounds.maxAmount));
      setAppliedCustomBounds(bounds);
      try {
        setPartitionItem('custom_min', String(bounds.minAmount));
        setPartitionItem('custom_max', String(bounds.maxAmount));
      } catch {}
    }

    if (isEdgeConnected) {
      syncEdgeConfig({
        minAmount: bounds.minAmount,
        maxAmount: bounds.maxAmount,
        acceptLimit: '3',
        maxSessionWins: 3,
        autoPauseOnWon: false,
        ...jitterSettings,
        dailyQuotaAmount: 0,
        maxConsecutiveErrors: 4,
        pollInterval: 0,
        forceSync: true
      });
    }
  };

  const handleToggleSpeedMode = () => {
    const nextMode = speedMode === 'ZERO_RTT' ? 'HUMAN_REFLEX' : 'ZERO_RTT';
    setSpeedMode(nextMode);
    try {
      setPartitionItem('speed_mode', nextMode);
    } catch {}
    if (isEdgeConnected) {
      const isZ = nextMode === 'ZERO_RTT';
      syncEdgeConfig({
        humanJitterEnabled: !isZ,
        antibanMode: isZ ? 'ZERO_RTT' : 'HUMAN_REFLEX',
        jitterMinMs: isZ ? 0 : 15,
        jitterMaxMs: isZ ? 0 : 45
      });
    }
  };

  const handleToggleMinutePace = () => {
    const next = !minutePaceEnabled;
    setMinutePaceEnabled(next);
    try {
      setPartitionItem('minute_pace_enabled', String(next));
    } catch {}
    if (isEdgeConnected) {
      syncEdgeConfig({
        minutePaceCooldownEnabled: next
      });
    }
  };

  const handleApplyCustom = (newMin, newMax) => {
    const bounds = normalizeFilterBounds(newMin ?? customMin, newMax ?? customMax);
    setCustomMin(String(bounds.minAmount));
    setCustomMax(String(bounds.maxAmount));
    setAppliedCustomBounds(bounds);
    try {
      setPartitionItem('custom_min', String(bounds.minAmount));
      setPartitionItem('custom_max', String(bounds.maxAmount));
    } catch {}

    if (isEdgeConnected) {
      syncEdgeConfig({
        minAmount: bounds.minAmount,
        maxAmount: bounds.maxAmount,
        forceSync: true
      });
    }
    setCustomSynced(true);
    setTimeout(() => setCustomSynced(false), 2000);
  };

  const handleResetSessionWins = () => {
    setClaimsToday(0);
    setLastClaim(null);
    if (isEdgeConnected) {
      syncEdgeConfig({ claimsToday: 0 });
    }
  };

  const handleToggleEngine = useCallback(async () => {
    audio.initContext();
    if (!token) {
      setActiveTab('account');
      alert('⚠️ Sign In Required\n\nPlease log in to your exchange account in the Account tab first.');
      return;
    }
    if (!edgeUrl || !isEdgeConnected) {
      setActiveTab('cloud');
      alert('⚠️ Dedicated Cloud Backend Offline\n\nPlease paste your Render service URL in the Cloud tab and connect first.');
      return;
    }

    const isCurrentlyRunning = isEdgeConnected && edgeTelemetry.isPaused === false;
    const nextState = !isCurrentlyRunning;
    setIsPolling(nextState);

    if (!nextState) {
      // 🛑 EMERGENCY HARD STOP
      await stopEdgeEngine('USER_STOP');
    } else {
      // ▶ START ENGINE with verified token & strict safety invariants
      let boundsToUse = currentBounds;
      if (filterMode === 'custom') {
        boundsToUse = normalizeFilterBounds(customMin, customMax);
        setCustomMin(String(boundsToUse.minAmount));
        setCustomMax(String(boundsToUse.maxAmount));
        setAppliedCustomBounds(boundsToUse);
        try {
          setPartitionItem('custom_min', String(boundsToUse.minAmount));
          setPartitionItem('custom_max', String(boundsToUse.maxAmount));
        } catch {}
      }
      await syncEdgeConfig({
        token,
        autonomousMode: true,
        acceptLimit: '3',
        maxSessionWins: 3,
        autoPauseOnWon: false,
        ...jitterSettings,
        humanMicroBreaksEnabled: false,
        dailyQuotaAmount: 0,
        maxConsecutiveErrors: 4,
        minAmount: boundsToUse.minAmount,
        maxAmount: boundsToUse.maxAmount,
        pollInterval: 0,
        forceSync: true
      });
      await startEdgeEngine({ autonomous: true });
    }
  }, [token, edgeUrl, isEdgeConnected, edgeTelemetry.isPaused, stopEdgeEngine, startEdgeEngine, syncEdgeConfig, currentBounds, filterMode, customMin, customMax, jitterSettings]);

  const handleManualClaim = async (order) => {
    setClaimingId(order.id);
    try {
      await edgeDispatchClaim(order.id, order.fiatAmount || order.buyAmount || order.amount || 0);
    } finally {
      setClaimingId(null);
    }
  };

  const isEngineActive = isEdgeConnected && edgeTelemetry.isPaused === false && Boolean(token);
  const latencyDisplay = edgeTelemetry?.gatewayPingMs ?? edgeTelemetry?.rttMs ?? 2;

  return (
    <div className="terminal-container">
      {/* 1. Sleek Non-Overlaying App Bar with 1-Tap Quick Stream Reconnect */}
      <header className="mobile-top-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Zap size={18} style={{ color: 'var(--accent-cyan)' }} />
          <span style={{ fontWeight: 800, fontSize: '0.95rem', letterSpacing: '0.06em', color: '#fff' }}>
            NEXUS FLOW
          </span>
          <span style={{
            fontSize: '0.6rem',
            padding: '2px 6px',
            borderRadius: '4px',
            background: 'rgba(6, 182, 212, 0.15)',
            color: 'var(--accent-cyan)',
            fontFamily: 'var(--font-mono)',
            fontWeight: 700
          }}>
            v2.1
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span
            style={{
              fontSize: '0.64rem',
              padding: '3px 8px',
              borderRadius: '6px',
              fontWeight: 700,
              fontFamily: 'var(--font-mono)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              background: isEdgeConnected ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
              color: isEdgeConnected ? 'var(--accent-emerald)' : 'var(--accent-rose)',
              border: `1px solid ${isEdgeConnected ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`
            }}
          >
            <span className={`engine-pulse-dot ${isEdgeConnected ? 'dot-green' : 'dot-red'}`} style={{ width: '6px', height: '6px' }} />
            {isEdgeConnected ? `CLOUD ONLINE (${latencyDisplay}ms)` : 'CLOUD OFFLINE'}
          </span>

          {/* 1-Tap Quick Wire Resync Button */}
          {reconnectEdge && (
            <button
              type="button"
              onClick={reconnectEdge}
              style={{
                background: 'rgba(255, 255, 255, 0.08)',
                border: '1px solid var(--border-subtle)',
                borderRadius: '6px',
                color: 'var(--accent-cyan)',
                padding: '4px 6px',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center'
              }}
              title="Quick Resync SSE & WebSockets"
            >
              <RotateCw size={12} />
            </button>
          )}


        </div>
      </header>

      {/* Critical In-Flight Win Banner */}
      {postStopWinAlert && (
        <aside
          role="alert"
          aria-live="assertive"
          className="post-stop-win-banner"
          style={{
            background: 'linear-gradient(90deg, rgba(239, 68, 68, 0.25) 0%, rgba(245, 158, 11, 0.25) 100%)',
            border: '2px solid var(--accent-rose, #ef4444)',
            borderRadius: '8px',
            padding: '12px 16px',
            margin: '8px 12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            boxShadow: '0 0 20px rgba(239, 68, 68, 0.4)'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span style={{ fontSize: '20px' }}>🚨</span>
            <div>
              <div style={{ fontWeight: 800, fontSize: '13px', color: '#ff4d4f' }}>
                IN-FLIGHT ORDER WON DURING SHUTDOWN
              </div>
              <div style={{ fontSize: '12px', color: '#f3f4f6', marginTop: '2px' }}>
                Order #{postStopWinAlert.order?.id || postStopWinAlert.orderId} for ₹{Number(postStopWinAlert.order?.fiatAmount || postStopWinAlert.fiatAmount || 0).toLocaleString('en-IN')} won at origin. Check your cabinet!
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setPostStopWinAlert(null)}
            style={{
              background: '#ef4444',
              color: '#ffffff',
              border: 'none',
              borderRadius: '6px',
              padding: '6px 12px',
              fontWeight: 700,
              fontSize: '11px',
              cursor: 'pointer'
            }}
          >
            DISMISS
          </button>
        </aside>
      )}

      {/* Main Tab Content */}
      <main className="tab-content-area">
        {activeTab === 'orders' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {/* 2. Hero ARM / DISARM Action Control */}
            <button
              type="button"
              className={`hero-arm-btn ${isEngineActive ? 'armed' : 'paused'}`}
              onClick={handleToggleEngine}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className={`engine-pulse-dot ${isEngineActive ? 'dot-green' : 'dot-amber'}`} style={{ width: '10px', height: '10px' }} />
                <span>{isEngineActive ? '⚡ SNIPER ARMED & ACTIVE' : '▶ ARM WIRE SNIPER'}</span>
              </div>
              <span style={{ fontSize: '0.68rem', fontWeight: 600, opacity: 0.9, letterSpacing: '0.04em', textTransform: 'none' }}>
                {isEngineActive
                  ? '⚡ 0-RTT WIRE DISPATCH • ACTIVE MONITORING'
                  : 'STANDBY • 0 SERVER LOAD • CLICK TO START'}
              </span>
            </button>

            {/* 3. Compact KPI Dashboard Cards with Session Reset Button */}
            <div className="kpi-grid">
              <div className="kpi-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="kpi-title">🏆 SESSION WINS</span>
                  {claimsToday > 0 && (
                    <button
                      type="button"
                      onClick={handleResetSessionWins}
                      style={{
                        background: 'rgba(6, 182, 212, 0.15)',
                        border: '1px solid rgba(6, 182, 212, 0.3)',
                        borderRadius: '4px',
                        color: 'var(--accent-cyan)',
                        fontSize: '0.58rem',
                        padding: '1px 5px',
                        cursor: 'pointer',
                        fontWeight: 700
                      }}
                      title="Reset won orders counter to start a new 3-win batch"
                    >
                      🔄 Reset
                    </button>
                  )}
                </div>
                <span className="kpi-value" style={{ color: claimsToday >= 3 ? '#f59e0b' : '#10b981' }}>
                  {claimsToday} / 3 {claimsToday >= 3 ? '✓ CAP' : ''}
                </span>
              </div>

              <div className="kpi-card">
                <span className="kpi-title">💰 TODAY VOLUME</span>
                <span className="kpi-value">
                  ₹{Number(edgeTelemetry?.totalFiatClaimed || 0).toLocaleString('en-IN')}
                </span>
              </div>

              <div className="kpi-card">
                <span className="kpi-title">⚡ WIRE LATENCY</span>
                <span className="kpi-value" style={{ color: '#06b6d4' }}>
                  {latencyDisplay}ms
                </span>
              </div>

              <div
                className="kpi-card"
                onClick={handleToggleSpeedMode}
                style={{
                  cursor: 'pointer',
                  border: isZeroRtt ? '1px solid rgba(6, 182, 212, 0.45)' : '1px solid rgba(16, 185, 129, 0.45)',
                  background: isZeroRtt ? 'rgba(6, 182, 212, 0.08)' : 'rgba(16, 185, 129, 0.08)'
                }}
                title="Tap to toggle between 0ms Laptop Speed and 15–45ms Human Reflex"
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="kpi-title">{isZeroRtt ? '⚡ WIRE SPEED' : '🛡️ WIRE REFLEX'}</span>
                  <span style={{ fontSize: '0.52rem', color: isZeroRtt ? '#06b6d4' : '#10b981', fontWeight: 700 }}>
                    TOGGLE
                  </span>
                </div>
                <span className="kpi-value" style={{ fontSize: '0.72rem', color: isZeroRtt ? '#06b6d4' : '#10b981' }}>
                  {isZeroRtt ? '⚡ 0ms (Laptop Match)' : '🛡️ 15–45ms Reflex'}
                </span>
              </div>
            </div>

            {/* 4. Filter Selector: Standard (10k-100k) & Custom Filter Tab + 1-Min Pacer Quick Toggle */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div className="filter-presets-row" style={{ display: 'flex', alignItems: 'center' }}>
                <button
                  type="button"
                  className={`filter-preset-chip ${filterMode === 'standard' ? 'active' : ''}`}
                  onClick={() => handleSelectMode('standard')}
                >
                  🏆 ₹10k–₹100k (Standard)
                </button>

                <button
                  type="button"
                  className={`filter-preset-chip ${filterMode === 'custom' ? 'active' : ''}`}
                  onClick={() => handleSelectMode('custom')}
                >
                  ⚙️ Custom Filter
                </button>

                <button
                  type="button"
                  className={`filter-preset-chip ${minutePaceEnabled ? 'active' : ''}`}
                  onClick={handleToggleMinutePace}
                  title="Toggle 60s Anti-Velocity Cooldown"
                >
                  {minutePaceEnabled ? '⏳ 60s Pacer ON' : '⚡ No Cooldown'}
                </button>
              </div>

              {/* Custom Input Fields (Visible only when Custom is active) */}
              {filterMode === 'custom' && (
                <div className="custom-filter-box">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                      ⚙️ Custom INR Filter Range
                    </span>
                    <span style={{
                      fontSize: '0.62rem',
                      color: customSynced ? 'var(--accent-emerald)' : 'var(--accent-cyan)',
                      fontFamily: 'var(--font-mono)',
                      fontWeight: 700
                    }}>
                      {customSynced
                        ? '✓ Filter Applied'
                        : `₹${appliedCustomBounds.minAmount.toLocaleString('en-IN')} – ${appliedCustomBounds.maxAmount > 0 ? `₹${appliedCustomBounds.maxAmount.toLocaleString('en-IN')}` : 'Unlimited'}`}
                    </span>
                  </div>

                  <div className="custom-filter-inputs">
                    <div className="custom-input-group">
                      <label className="custom-input-label">Min Amount (₹)</label>
                      <input
                        type="number"
                        inputMode="numeric"
                        className="custom-input-field"
                        placeholder="10000"
                        value={customMin}
                        onChange={(e) => {
                          setCustomMin(e.target.value);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleApplyCustom(customMin, customMax);
                        }}
                        onBlur={() => handleApplyCustom(customMin, customMax)}
                      />
                    </div>

                    <div className="custom-input-group">
                      <label className="custom-input-label">Max Amount (₹ • 0 = Unlimited)</label>
                      <input
                        type="number"
                        inputMode="numeric"
                        className="custom-input-field"
                        placeholder="100000"
                        value={customMax}
                        onChange={(e) => {
                          setCustomMax(e.target.value);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleApplyCustom(customMin, customMax);
                        }}
                        onBlur={() => handleApplyCustom(customMin, customMax)}
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleApplyCustom(customMin, customMax)}
                    style={{
                      background: 'linear-gradient(135deg, #06b6d4 0%, #0284c7 100%)',
                      color: '#fff',
                      border: 'none',
                      borderRadius: '6px',
                      padding: '7px 12px',
                      fontSize: '0.72rem',
                      fontWeight: 800,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '6px'
                    }}
                  >
                    {customSynced ? '✓ Custom Range Applied to Wire' : '⚡ Apply Custom Range to Wire'}
                  </button>
                </div>
              )}
            </div>

            {/* 5. Live Order Feed (No test order button) */}
            <OrderFeed
              orders={orders}
              onClaimOrder={handleManualClaim}
              isClaimingId={claimingId}
              settings={{
                minAmount: (isEdgeConnected && typeof edgeTelemetry?.minAmount === 'number') ? edgeTelemetry.minAmount : currentBounds.minAmount,
                maxAmount: (isEdgeConnected && typeof edgeTelemetry?.maxAmount === 'number') ? edgeTelemetry.maxAmount : currentBounds.maxAmount
              }}
              token={token}
              isExpired={isExpired}
              isPolling={isEngineActive || isPolling}
            />
          </div>
        )}

        {activeTab === 'cloud' && (
          <TokenInput
            viewMode="cloud"
            token={token}
            role={role}
            payload={payload}
            isExpired={isExpired}
            onSetToken={setToken}
            onClearToken={clearToken}
            reauthenticate={reauthenticate}
            isReauthenticating={isReauthenticating}
            hasSavedCredentials={hasSavedCredentials}
            edgeStatus={{ isConnected: isEdgeConnected, telemetry: edgeTelemetry }}
            edgeUrl={edgeUrl}
            onUpdateEdgeUrl={setEdgeUrl}
            onSyncToEdge={syncEdgeConfig}
            onResetEngine={resetEdgeEngine}
            onReconnectEdge={reconnectEdge}
            onStopEngine={stopEdgeEngine}
          />
        )}

        {activeTab === 'account' && (
          <TokenInput
            viewMode="auth"
            token={token}
            role={role}
            payload={payload}
            isExpired={isExpired}
            onSetToken={setToken}
            onClearToken={clearToken}
            reauthenticate={reauthenticate}
            isReauthenticating={isReauthenticating}
            hasSavedCredentials={hasSavedCredentials}
            edgeStatus={{ isConnected: isEdgeConnected, telemetry: edgeTelemetry }}
            edgeUrl={edgeUrl}
            onUpdateEdgeUrl={setEdgeUrl}
            onSyncToEdge={syncEdgeConfig}
            onResetEngine={resetEdgeEngine}
            onReconnectEdge={reconnectEdge}
            onStopEngine={stopEdgeEngine}
          />
        )}

        {activeTab === 'irlms' && (
          <IrlmsSuite
            irlmsData={edgeTelemetry?.irlms}
            edgeStatus={edgeTelemetry}
            onRefresh={() => edgeBridge.fetchIrlms()}
          />
        )}
      </main>

      {/* 6. Modern Fixed Bottom Navigation Bar */}
      <nav className="mobile-nav-bar">
        <button
          type="button"
          className={`nav-tab-btn ${activeTab === 'orders' ? 'active' : ''}`}
          onClick={() => setActiveTab('orders')}
        >
          <Zap size={18} />
          <span>Sniper</span>
          {orders.length > 0 && <span className="tab-badge">{orders.length}</span>}
        </button>

        <button
          type="button"
          className={`nav-tab-btn ${activeTab === 'cloud' ? 'active' : ''}`}
          onClick={() => setActiveTab('cloud')}
        >
          <Cloud size={18} />
          <span>Cloud Wire</span>
          <span
            className={`engine-pulse-dot ${isEdgeConnected ? 'dot-green' : 'dot-red'}`}
            style={{ position: 'absolute', top: '8px', right: 'calc(50% - 16px)', width: '6px', height: '6px' }}
          />
        </button>

        <button
          type="button"
          className={`nav-tab-btn ${activeTab === 'account' ? 'active' : ''}`}
          onClick={() => setActiveTab('account')}
        >
          <Lock size={18} />
          <span>Account</span>
          {token && !isExpired && (
            <span
              className="engine-pulse-dot dot-green"
              style={{ position: 'absolute', top: '8px', right: 'calc(50% - 16px)', width: '6px', height: '6px' }}
            />
          )}
        </button>
      </nav>
    </div>
  );
}
