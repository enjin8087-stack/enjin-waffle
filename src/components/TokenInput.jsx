import React, { useState } from 'react';
import { login } from '../utils/auth';
import { Eye, EyeOff, ShieldCheck, RefreshCw, AlertCircle, CheckCircle2, Lock, Cloud, Server } from 'lucide-react';
import { getPartitionItem, setPartitionItem, removePartitionItem } from '../utils/partitionStorage';

export const TokenInput = React.memo(function TokenInput({
  token,
  role,
  payload,
  isExpired,
  onSetToken,
  onClearToken,
  reauthenticate,
  isReauthenticating,
  hasSavedCredentials: propHasSavedCredentials,
  edgeStatus,
  edgeUrl,
  onUpdateEdgeUrl,
  onSyncToEdge,
  onResetEngine,
  onReconnectEdge,
  onStopEngine,
  viewMode = 'all' // 'all' | 'cloud' | 'auth'
}) {
  const [isResetting, setIsResetting] = useState(false);
  const [resetFeedback, setResetFeedback] = useState('');

  const handleReset = async () => {
    if (!onResetEngine) return;
    setIsResetting(true);
    setResetFeedback('Resetting...');
    try {
      const res = await onResetEngine();
      if (res && res.ok) {
        setResetFeedback('✓ Circuit Cleared');
      } else {
        setResetFeedback('Reset Sent');
      }
      setTimeout(() => setResetFeedback(''), 3000);
    } catch {
      setResetFeedback('Reset Failed');
      setTimeout(() => setResetFeedback(''), 3000);
    } finally {
      setIsResetting(false);
    }
  };

  const [showPassword, setShowPassword] = useState(false);
  const [username, setUsername] = useState(() => {
    try { return getPartitionItem('saved_username') || ''; } catch { return ''; }
  });
  const [password, setPassword] = useState(() => {
    try { return getPartitionItem('saved_password') || ''; } catch { return ''; }
  });
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const [rememberSession, setRememberSession] = useState(true);
  const [loginLoading, setLoginLoading] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [inputEdgeUrl, setInputEdgeUrl] = useState(edgeUrl || '');
  const [prevEdgeUrl, setPrevEdgeUrl] = useState(edgeUrl);

  if (edgeUrl !== prevEdgeUrl) {
    setPrevEdgeUrl(edgeUrl);
    setInputEdgeUrl(edgeUrl || '');
  }

  const handleDirectLogin = async (e) => {
    if (e) e.preventDefault();
    if (!username || !password) return;

    setLoginLoading(true);
    setFeedback(null);
    try {
      let tokenAcquired = null;
      let cookiesAcquired = null;

      // Auto-connect to inputEdgeUrl if changed before login
      const cleanEdge = (inputEdgeUrl || '').trim();
      if (cleanEdge && cleanEdge !== (edgeUrl || '').trim() && onUpdateEdgeUrl) {
        onUpdateEdgeUrl(cleanEdge);
        await new Promise((r) => setTimeout(r, 400));
      }

      // 1. If Frankfurt Edge Engine is configured, authenticate via Edge pipeline first (Node.js in Frankfurt cloud - Zero CORS, 1ms latency)
      if ((edgeStatus?.isConnected || edgeUrl) && onSyncToEdge) {
        try {
          const edgeRes = await onSyncToEdge({
            username: username.trim(),
            password,
            code: twoFactorCode,
            totp: twoFactorCode,
            totpCode: twoFactorCode,
            twoFactorCode: twoFactorCode
          });
          const authError = edgeRes?.error || edgeRes?.data?.error;
          if (edgeRes?.ok && edgeRes.data?.token) {
            tokenAcquired = edgeRes.data.token;
          } else if (authError && !authError.includes('fetch') && !authError.includes('Network') && !authError.includes('Abort')) {
            throw new Error(authError);
          }
        } catch (edgeErr) {
          if (!edgeErr.message?.includes('fetch') && !edgeErr.message?.includes('Network') && !edgeErr.message?.includes('Abort')) {
            throw edgeErr;
          }
        }
      }

      // 2. Direct client login fallback
      if (!tokenAcquired) {
        const res = await login({ username: username.trim(), password, code: twoFactorCode });
        tokenAcquired = res.token;
        cookiesAcquired = res.cookies;
      }

      if (tokenAcquired) {
        onSetToken(tokenAcquired, cookiesAcquired);

        if (rememberSession) {
          try {
            setPartitionItem('saved_username', username.trim());
            setPartitionItem('saved_password', password);
          } catch {}
        }

        setFeedback({ type: 'success', msg: 'Authentication successful! Session active.' });
        setTimeout(() => setFeedback(null), 4000);
      } else {
        throw new Error('Authentication failed: No token returned by server.');
      }
    } catch (err) {
      const msg = err.message || 'Login failed';
      setFeedback({ type: 'error', msg });
    } finally {
      setLoginLoading(false);
    }
  };

  const handleClearAll = () => {
    onClearToken();
    try {
      removePartitionItem('saved_username');
      removePartitionItem('saved_password');
    } catch {}
    setUsername('');
    setPassword('');
    setTwoFactorCode('');
    setFeedback({ type: 'success', msg: 'Credentials cleared from secure storage' });
    setTimeout(() => setFeedback(null), 3000);
  };

  const hasSavedCredentials = Boolean(propHasSavedCredentials ?? (username && password));
  const isBusy = loginLoading || isReauthenticating;

  // Render Cloud Engine Configuration View
  const renderCloudBox = () => (
    <div style={{
      background: edgeStatus?.isConnected ? 'rgba(16, 185, 129, 0.08)' : 'rgba(239, 68, 68, 0.08)',
      border: `1px solid ${edgeStatus?.isConnected ? 'rgba(16, 185, 129, 0.25)' : 'rgba(239, 68, 68, 0.25)'}`,
      borderRadius: '8px',
      padding: '12px',
      marginBottom: '12px'
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
        <span style={{
          fontSize: '0.74rem',
          fontWeight: 700,
          letterSpacing: '0.04em',
          color: edgeStatus?.isConnected ? 'var(--accent-emerald)' : 'var(--accent-rose)',
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px'
        }}>
          <span className={`engine-pulse-dot ${edgeStatus?.isConnected ? 'dot-green' : inputEdgeUrl ? 'dot-red' : 'dot-amber'}`} style={{ width: '8px', height: '8px' }} />
          {edgeStatus?.isConnected
            ? `RENDER CLOUD: CONNECTED (${edgeStatus.telemetry?.rttMs || 2}ms)`
            : inputEdgeUrl
              ? 'RENDER CLOUD: DISCONNECTED'
              : 'RENDER CLOUD: NOT CONFIGURED'}
        </span>
        {edgeUrl && (
          <span style={{ fontSize: '0.62rem', color: 'var(--accent-cyan)', fontFamily: 'var(--font-mono)', fontWeight: 600 }}>
            🔗 {edgeUrl}
          </span>
        )}
      </div>

      <div style={{ display: 'flex', gap: '6px' }}>
        <input
          type="text"
          className="input-dense"
          placeholder={import.meta.env?.VITE_ENGINE_URL || edgeUrl || 'Enter Cloud Engine URL'}
          value={inputEdgeUrl}
          onChange={(e) => setInputEdgeUrl(e.target.value)}
          style={{ fontSize: '0.74rem', fontFamily: 'var(--font-mono)', flex: 1, padding: '10px 12px' }}
        />
        <button
          type="button"
          className="btn-dense"
          style={{ width: 'auto', padding: '8px 14px', fontSize: '0.72rem', background: 'var(--accent-cyan)', color: '#041017', fontWeight: 800, borderRadius: '6px' }}
          onClick={() => {
            const clean = (inputEdgeUrl || '').trim();
            if (!clean) return;
            if (clean.includes('localhost') || clean.includes('127.0.0.1') || clean.includes('0.0.0.0')) {
              setFeedback({
                type: 'error',
                message: '⚠️ Local daemon mode disabled for account safety. Cloud server required.'
              });
              return;
            }
            if (onUpdateEdgeUrl) onUpdateEdgeUrl(clean);
          }}
        >
          Connect
        </button>
        {edgeUrl && (
          <button
            type="button"
            className="btn-dense"
            style={{ width: 'auto', padding: '8px 10px', fontSize: '0.68rem', background: 'rgba(239, 68, 68, 0.15)', color: 'var(--accent-rose)' }}
            onClick={() => {
              setInputEdgeUrl('');
              if (onUpdateEdgeUrl) onUpdateEdgeUrl('');
            }}
            title="Clear cloud URL and disconnect"
          >
            ✕
          </button>
        )}
        {onReconnectEdge && (
          <button
            type="button"
            className="btn-dense"
            style={{ width: 'auto', padding: '8px 10px', fontSize: '0.72rem' }}
            onClick={onReconnectEdge}
            title="Force reconnect SSE event stream"
          >
            🔄
          </button>
        )}
      </div>

      {!edgeStatus?.isConnected && (
        <div style={{ fontSize: '0.68rem', color: 'var(--accent-amber)', marginTop: '8px', lineHeight: 1.4 }}>
          {!inputEdgeUrl
            ? '⚠️ Dedicated cloud backend required. Paste your unique Render or VPS URL above and click Connect.'
            : '⚠️ Disconnected from cloud backend. Checking connection or waiting for server...'}
        </div>
      )}

      {onResetEngine && (
        <div style={{ marginTop: '10px' }}>
          <button
            type="button"
            className="btn-dense"
            disabled={isResetting}
            onClick={handleReset}
            style={{
              width: '100%',
              padding: '8px 12px',
              fontSize: '0.72rem',
              fontWeight: 700,
              background: 'rgba(239, 68, 68, 0.15)',
              color: 'var(--accent-rose)',
              borderColor: 'rgba(239, 68, 68, 0.4)',
              borderRadius: '6px'
            }}
          >
            {resetFeedback || '⚡ Reset Circuit / Clear Contested Locks'}
          </button>
        </div>
      )}

      <div style={{ fontSize: '0.65rem', color: 'var(--text-dim)', marginTop: '10px', lineHeight: 1.45, borderTop: '1px solid var(--border-subtle)', paddingTop: '8px' }}>
        🔒 <strong>Independent Instance Isolation:</strong> This Android device connects to its own dedicated Render URL. Sessions and wire sockets are strictly isolated from all other devices.
      </div>
    </div>
  );

  // Render Authentication & Credentials View
  const renderAuthBox = () => (
    <>
      <div className="panel-header" style={{ padding: '0 0 10px 0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Lock size={15} style={{ color: 'var(--accent-cyan)' }} />
          <span style={{ fontWeight: 700, fontSize: '0.88rem' }}>Trader Direct Login</span>
          {hasSavedCredentials && (
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                padding: '1px 6px',
                borderRadius: '4px',
                fontSize: '0.62rem',
                fontFamily: 'var(--font-mono)',
                background: 'rgba(16, 185, 129, 0.12)',
                color: 'var(--accent-emerald)',
                border: '1px solid rgba(16, 185, 129, 0.25)'
              }}
              title="Silent background renewal enabled on token expiration"
            >
              <ShieldCheck size={11} /> Auto-Renew
            </span>
          )}
        </div>
      </div>

      {feedback && (
        <div style={{
          padding: '8px 12px',
          marginBottom: '10px',
          borderRadius: '6px',
          fontSize: '0.74rem',
          fontFamily: 'var(--font-mono)',
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          background: feedback.type === 'success' ? 'rgba(16, 185, 129, 0.15)' : 'rgba(244, 63, 94, 0.15)',
          color: feedback.type === 'success' ? 'var(--accent-emerald)' : 'var(--accent-rose)',
          border: `1px solid ${feedback.type === 'success' ? 'rgba(16, 185, 129, 0.3)' : 'rgba(244, 63, 94, 0.3)'}`
        }}>
          {feedback.type === 'success' ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
          <span>{feedback.msg}</span>
        </div>
      )}

      <form onSubmit={handleDirectLogin}>
        <div className="settings-group">
          <label className="settings-label" style={{ fontSize: '0.72rem' }}>Username / Email</label>
          <input
            type="text"
            className="input-dense"
            placeholder="trader@exchange.com"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            disabled={isBusy}
            required
            autoComplete="username"
            style={{ fontSize: '0.82rem', padding: '10px 12px', borderRadius: '6px' }}
          />
        </div>

        <div className="settings-group">
          <label className="settings-label" style={{ fontSize: '0.72rem' }}>Password</label>
          <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
            <input
              type={showPassword ? 'text' : 'password'}
              className="input-dense"
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={isBusy}
              style={{ paddingRight: '36px', width: '100%', fontSize: '0.82rem', padding: '10px 12px', borderRadius: '6px' }}
              required
              autoComplete="current-password"
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              style={{
                position: 'absolute',
                right: '10px',
                background: 'transparent',
                border: 'none',
                color: 'var(--text-muted)',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                padding: 0
              }}
              tabIndex={-1}
              title={showPassword ? 'Hide password' : 'Show password'}
            >
              {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
        </div>

        <div className="settings-group">
          <label className="settings-label" style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem' }}>
            <span>2FA / TOTP Code</span>
            <span style={{ fontSize: '0.62rem', color: 'var(--text-dim)' }}>Optional / If Enabled</span>
          </label>
          <input
            type="text"
            className="input-dense"
            placeholder="e.g. 123456"
            value={twoFactorCode}
            onChange={(e) => setTwoFactorCode(e.target.value)}
            disabled={isBusy}
            maxLength={8}
            autoComplete="one-time-code"
            style={{ letterSpacing: '2px', fontFamily: 'var(--font-mono)', fontSize: '0.82rem', padding: '10px 12px', borderRadius: '6px' }}
          />
        </div>

        <div className="settings-group" style={{ marginBottom: '12px' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.72rem', color: 'var(--text-muted)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={rememberSession}
              onChange={(e) => setRememberSession(e.target.checked)}
            />
            Remember Session &amp; Credentials (Auto-Login &amp; Renewal)
          </label>
        </div>

        <button
          type="submit"
          className="btn-dense"
          disabled={isBusy}
          style={{
            fontWeight: 800,
            padding: '12px',
            fontSize: '0.85rem',
            borderRadius: '8px',
            background: 'linear-gradient(135deg, #06b6d4 0%, #0284c7 100%)',
            color: '#fff'
          }}
        >
          {isBusy ? 'Authenticating...' : token ? '🔄 Switch Account / Re-Login' : '⚡ Direct Sign In'}
        </button>
      </form>

      {(!token || isExpired) && hasSavedCredentials && (
        <div style={{ marginTop: '10px' }}>
          <button
            type="button"
            className="btn-dense"
            style={{
              background: 'rgba(6, 182, 212, 0.2)',
              color: 'var(--accent-cyan)',
              borderColor: 'rgba(6, 182, 212, 0.4)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              padding: '10px',
              fontSize: '0.78rem',
              fontWeight: 700,
              borderRadius: '8px'
            }}
            disabled={isBusy}
            onClick={async () => {
              if (reauthenticate) {
                const res = await reauthenticate();
                if (res.ok) {
                  setFeedback({ type: 'success', msg: 'Session renewed successfully!' });
                  setTimeout(() => setFeedback(null), 3000);
                } else {
                  setFeedback({ type: 'error', msg: res.error || 'Re-authentication failed' });
                }
              } else {
                handleDirectLogin();
              }
            }}
          >
            <RefreshCw size={14} className={isBusy ? 'spin-icon' : ''} />
            {isBusy ? 'Renewing Session...' : `⚡ Re-Connect as ${username}`}
          </button>
        </div>
      )}

      {token && (
        <div style={{ marginTop: '16px', borderTop: '1px solid var(--border-subtle)', paddingTop: '12px' }}>
          <div className="telemetry-row" style={{ justifyContent: 'space-between', marginBottom: '8px' }}>
            <span style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}>ACCOUNT:</span>
            <span style={{ color: 'var(--accent-emerald)', fontSize: '0.78rem', fontWeight: 700, fontFamily: 'var(--font-mono)' }}>
              {payload?.sub || username || 'AUTHENTICATED TRADER'}
            </span>
          </div>
          <div className="telemetry-row" style={{ justifyContent: 'space-between', marginBottom: '8px' }}>
            <span style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}>ROLE:</span>
            <span style={{ color: 'var(--accent-cyan)', fontSize: '0.74rem' }}>{role}</span>
          </div>
          <div className="telemetry-row" style={{ justifyContent: 'space-between', marginBottom: '8px' }}>
            <span style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}>SESSION:</span>
            <span style={{ color: isExpired ? 'var(--accent-rose)' : 'var(--accent-emerald)', fontSize: '0.74rem', fontWeight: 700 }}>
              {isExpired ? 'EXPIRED' : 'ACTIVE ✓'}
            </span>
          </div>
          {payload?.exp && (
            <div className="telemetry-row" style={{ justifyContent: 'space-between', marginBottom: '12px' }}>
              <span style={{ color: 'var(--text-dim)', fontSize: '0.72rem' }}>EXPIRES:</span>
              <span style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>
                {new Date(payload.exp).toLocaleTimeString()}
              </span>
            </div>
          )}
          <button
            className="btn-dense btn-danger"
            onClick={handleClearAll}
            style={{ padding: '10px', fontSize: '0.75rem', fontWeight: 700, borderRadius: '8px' }}
          >
            Sign Out &amp; Clear Credentials
          </button>
        </div>
      )}
    </>
  );

  return (
    <div className="glass-panel settings-panel" style={{ borderRadius: '12px', padding: '14px' }}>
      {viewMode === 'cloud' && (
        <>
          <div className="panel-header" style={{ padding: '0 0 10px 0', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Cloud size={16} style={{ color: 'var(--accent-cyan)' }} />
            <span style={{ fontWeight: 700, fontSize: '0.88rem' }}>Dedicated Cloud Engine</span>
          </div>
          {renderCloudBox()}
        </>
      )}

      {viewMode === 'auth' && renderAuthBox()}

      {viewMode === 'all' && (
        <>
          {renderCloudBox()}
          {renderAuthBox()}
        </>
      )}
    </div>
  );
});
