import React, { useEffect, useRef, useState } from 'react';
import { engineClient } from './services/engineClient';
import { audio } from './utils/audio';

const DEFAULT_STATUS = {
  app: 'Singularity',
  authenticated: false,
  username: null,
  isPaused: true,
  wsConnected: false,
  minAmount: 10000,
  maxAmount: 100000,
  minutePaceCooldownEnabled: true,
  minutePaceActive: false,
  minutePaceRemainingSec: 0,
  humanJitterEnabled: true,
  jitterMinMs: 15,
  jitterMaxMs: 45,
  currentReflexMs: 0,
  restPollRate: 0,
  claimsToday: 0,
  sessionWinsCount: 0,
  maxSessionWins: 3,
  totalFiatClaimed: 0
};

export default function App() {
  const [engineOnline, setEngineOnline] = useState(false);
  const [status, setStatus] = useState(DEFAULT_STATUS);

  // Login form state
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [twoFactorCode, setTwoFactorCode] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState('');

  // Filter state
  const [filterMode, setFilterMode] = useState('standard');
  const [minInput, setMinInput] = useState('10000');
  const [maxInput, setMaxInput] = useState('100000');
  const [filterNotice, setFilterNotice] = useState('');

  // Left slider & popup notice state
  const [sliderPercent, setSliderPercent] = useState(22);
  const [sliderState, setSliderState] = useState('idle'); // 'idle' | 'live' | 'wait'
  const [sliderLabel, setSliderLabel] = useState('Ready');
  const [bannerNotice, setBannerNotice] = useState('');
  const [bannerTone, setBannerTone] = useState('info'); // 'info' | 'success'
  const [noticeModal, setNoticeModal] = useState(null); // { title, message } | null
  const filterHydratedRef = useRef(false);
  const lastServerFilterRef = useRef(null);
  const editingFilterRef = useRef(false);
  const filterDirtyRef = useRef(false);

  useEffect(() => {
    let bannerTimer = null;
    const unsubscribe = engineClient.subscribe(
      (event) => {
        if (event.status) {
          setStatus(event.status);
          if (!event.status.authenticated) {
            filterHydratedRef.current = false;
            lastServerFilterRef.current = null;
            editingFilterRef.current = false;
            filterDirtyRef.current = false;
            setSliderPercent(22);
            setSliderState('idle');
            setSliderLabel('Ready');
            setBannerNotice('');
            setBannerTone('info');
          } else {
            const sMin = Number(event.status.minAmount ?? 10000);
            const sMax = Number(event.status.maxAmount ?? 100000);
            const filterSig = `${sMin}:${sMax}`;
            const serverChanged = lastServerFilterRef.current !== filterSig;
            if ((!filterHydratedRef.current || serverChanged) && !editingFilterRef.current && !filterDirtyRef.current) {
              filterHydratedRef.current = true;
              lastServerFilterRef.current = filterSig;
              if (sMin !== 10000 || sMax !== 100000) {
                setFilterMode('custom');
                setMinInput(String(sMin));
                setMaxInput(String(sMax));
              } else {
                setFilterMode('standard');
                setMinInput('10000');
                setMaxInput('100000');
              }
            }
          }
        }
        if (event.type === 'CLAIM_SUCCESS') {
          audio.playWin();
          const amt = Number(event.order?.fiatAmount || 0);
          const formatted = amt > 0 ? `₹${amt.toLocaleString('en-IN')}` : '';
          setBannerTone('success');
          setBannerNotice(formatted ? `Payout accepted • ${formatted}` : 'Payout accepted');
          if (bannerTimer) clearTimeout(bannerTimer);
          bannerTimer = setTimeout(() => setBannerNotice(''), 6000);
        }
        if (event.type === 'ENGINE_NOTICE') {
          if (event.health === 'IDLE') {
            setSliderPercent(22);
            setSliderState('idle');
            setSliderLabel('Ready');
          } else if (event.health === 'CONNECTING' || event.health === 'HEALTHY') {
            setSliderPercent(100);
            setSliderState('live');
            setSliderLabel('Active');
          } else if (event.health === 'INFO') {
            // Non-blocking notification only: never pause process or lock slider
            setBannerTone('info');
            setBannerNotice(event.message || 'Payout not accepted — continuing.');
            if (bannerTimer) clearTimeout(bannerTimer);
            bannerTimer = setTimeout(() => setBannerNotice(''), 8000);
          } else if (event.health === 'WAIT') {
            setBannerTone('info');
            setBannerNotice(event.message || 'Refreshing connection...');
            if (bannerTimer) clearTimeout(bannerTimer);
            bannerTimer = setTimeout(() => setBannerNotice(''), 8000);
          } else if (event.health === 'FATAL') {
            setSliderPercent(50);
            setSliderState('wait');
            setSliderLabel('Wait');
            setNoticeModal({
              title: 'Contact Developer',
              message: event.message || 'A critical session error occurred. Please contact the developer.'
            });
          }
        }
      },
      (connected) => {
        setEngineOnline(connected);
      }
    );
    return () => {
      if (bannerTimer) clearTimeout(bannerTimer);
      unsubscribe();
    };
  }, []);

  const handleLogin = async (e) => {
    e.preventDefault();
    if (!engineOnline) {
      setLoginError('Local PC engine is offline. Start Singularity using start-singularity.bat.');
      return;
    }

    setLoginBusy(true);
    setLoginError('');
    try {
      const payload = { username: username.trim(), password, code: twoFactorCode.trim() };

      const res = await engineClient.login(payload);
      if (!res.ok) {
        setLoginError(res.data?.error || 'Sign in failed.');
        return;
      }
      if (res.data?.snapshot) {
        setStatus(res.data.snapshot);
      }
      setPassword('');
      setShowPassword(false);
      setTwoFactorCode('');
    } catch {
      setLoginError('Could not reach local Singularity engine.');
    } finally {
      setLoginBusy(false);
    }
  };

  const handleToggleStart = async () => {
    audio.init();
    if (status.isPaused) {
      setSliderPercent(100);
      setSliderState('live');
      setSliderLabel('Active');
      await engineClient.start();
    } else {
      setSliderPercent(22);
      setSliderState('idle');
      setSliderLabel('Ready');
      await engineClient.stop();
    }
  };

  const handleLogout = async () => {
    filterHydratedRef.current = false;
    lastServerFilterRef.current = null;
    editingFilterRef.current = false;
    filterDirtyRef.current = false;
    setSliderPercent(22);
    setSliderState('idle');
    setSliderLabel('Ready');
    await engineClient.logout();
    setFilterNotice('');
  };

  const handleSelectStandard = async () => {
    editingFilterRef.current = false;
    filterDirtyRef.current = false;
    filterHydratedRef.current = true;
    lastServerFilterRef.current = '10000:100000';
    setFilterMode('standard');
    setMinInput('10000');
    setMaxInput('100000');
    await engineClient.updateFilter({ minAmount: 10000, maxAmount: 100000 });
    setFilterNotice('Applied');
    setTimeout(() => setFilterNotice(''), 1500);
  };

  const handleApplyCustom = async (e) => {
    e.preventDefault();
    editingFilterRef.current = false;
    const res = await engineClient.updateFilter({ minAmount: minInput, maxAmount: maxInput });
    if (res.ok && res.data?.status) {
      filterDirtyRef.current = false;
      filterHydratedRef.current = true;
      const sMin = Number(res.data.status.minAmount ?? 10000);
      const sMax = Number(res.data.status.maxAmount ?? 100000);
      lastServerFilterRef.current = `${sMin}:${sMax}`;
      setMinInput(String(sMin));
      setMaxInput(String(sMax));
      setFilterNotice('Applied');
    } else if (res.ok) {
      filterDirtyRef.current = false;
      setFilterNotice('Applied');
    } else {
      setFilterNotice('Failed');
    }
    setTimeout(() => setFilterNotice(''), 1500);
  };

  const handleTogglePacer = async () => {
    await engineClient.updateFilter({
      minutePaceCooldownEnabled: !status.minutePaceCooldownEnabled
    });
  };

  const isAuthenticated = Boolean(status.authenticated);
  const isRunning = isAuthenticated && !status.isPaused;

  let sessionLabel = 'OFFLINE';
  let sessionTone = 'offline';
  if (!engineOnline) {
    sessionLabel = 'ENGINE OFF';
    sessionTone = 'offline';
  } else if (isRunning && status.wsConnected) {
    sessionLabel = 'LIVE';
    sessionTone = 'live';
  } else if (isRunning) {
    sessionLabel = 'CONNECTING';
    sessionTone = 'standby';
  } else if (isAuthenticated) {
    sessionLabel = 'STANDBY';
    sessionTone = 'standby';
  }

  return (
    <div className="sg-page">
      {/* Top Bar */}
      <header className="sg-topbar">
        <div className="sg-brand">
          <span className="sg-brand-dot" />
          <span className="sg-brand-name">Singularity</span>
        </div>

        <div className="sg-topbar-right">
          {isAuthenticated && status.username && (
            <span className="sg-chip sg-user-chip">{status.username}</span>
          )}

          {isAuthenticated && (
            <span className="sg-chip sg-wins-chip">
              Wins {status.sessionWinsCount}/{status.maxSessionWins}
              {status.sessionWinsCount > 0 && (
                <button
                  type="button"
                  className="sg-reset-link"
                  onClick={() => engineClient.resetWins()}
                  title="Reset session wins"
                >
                  Reset
                </button>
              )}
            </span>
          )}

          <span className={`sg-status-pill sg-status-${sessionTone}`}>
            <span className="sg-status-dot" />
            <span>{sessionLabel}</span>
          </span>
        </div>
      </header>

      {/* Moving Blue Line Downside of Top Border */}
      {isAuthenticated && (
        <div
          className={`sg-border-slider ${sliderState === 'live' ? 'is-running' : ''} ${sliderState === 'wait' ? 'is-wait' : ''}`}
          role="progressbar"
          aria-label={sliderLabel}
        >
          <div
            className="sg-border-slider-bar"
            style={sliderState === 'wait' ? { width: '50%' } : sliderState === 'idle' ? { width: '18%' } : undefined}
          />
        </div>
      )}

      {/* Single Dynamic Stage */}
      <main className="sg-stage">
        {!isAuthenticated ? (
          <form className="sg-login-card" onSubmit={handleLogin}>
            <div className="sg-login-head">
              <h1>Sign in to Singularity</h1>
              <p>Local PC execution • Zero server stress</p>
            </div>

            <label className="sg-field">
              <span>Username</span>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Enter username"
                autoComplete="username"
                required
              />
            </label>

            <label className="sg-field">
              <span>Password</span>
              <div className="sg-password-wrap">
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter password"
                  autoComplete="current-password"
                  required
                />
                <button
                  type="button"
                  className="sg-pass-toggle"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
            </label>

            <label className="sg-field">
              <span>2FA Code (Optional)</span>
              <input
                type="text"
                inputMode="numeric"
                value={twoFactorCode}
                onChange={(e) => setTwoFactorCode(e.target.value)}
                placeholder="6-digit authenticator code"
              />
            </label>

            {loginError && <div className="sg-error">{loginError}</div>}

            <button type="submit" className="sg-btn-primary" disabled={loginBusy}>
              {loginBusy ? 'Signing in...' : 'Sign In'}
            </button>
          </form>
        ) : (
          <section className="sg-control-shell" aria-label="Singularity Controls">
            {/* 3-Column Row: Live Poll Rate Left | Big Circle START Center | Logout Right */}
            <div className="sg-center-row">
              <div className="sg-left-rate">
                <div className={`sg-rate-card ${isRunning ? 'is-running' : ''}`}>
                  <span className="sg-rate-label">POLL RATE</span>
                  <div className="sg-rate-value">
                    <span className={`sg-rate-dot ${isRunning ? 'is-running' : ''}`} />
                    <span>{isRunning ? `${status.currentReflexMs || status.jitterMinMs || 15} ms` : 'Standby'}</span>
                  </div>
                  <span className="sg-rate-sub">
                    {status.restPollRate ?? 0}/s REST · {status.jitterMinMs ?? 15}–{status.jitterMaxMs ?? 45}ms
                  </span>
                </div>
              </div>

              <div className="sg-circle-wrap">
                <button
                  type="button"
                  className={`sg-circle-btn ${isRunning ? 'is-running' : ''}`}
                  onClick={handleToggleStart}
                >
                  <span className="sg-circle-title">{isRunning ? 'STOP' : 'START'}</span>
                  <span className="sg-circle-sub">
                    {isRunning
                      ? (status.wsConnected ? 'Live Wire' : 'Connecting...')
                      : 'Standby'}
                  </span>
                </button>
              </div>

              <div className="sg-right-actions">
                <button type="button" className="sg-logout-btn" onClick={handleLogout}>
                  Logout
                </button>
              </div>
            </div>

            {/* Downside of START: Clean Filter Bar */}
            <div className="sg-filter-panel">
              <div className="sg-filter-row">
                <span className="sg-filter-label">Filter</span>

                <button
                  type="button"
                  className={`sg-pill-btn ${filterMode === 'standard' ? 'is-active' : ''}`}
                  onClick={handleSelectStandard}
                >
                  ₹10k – ₹100k
                </button>

                <button
                  type="button"
                  className={`sg-pill-btn ${filterMode === 'custom' ? 'is-active' : ''}`}
                  onClick={() => setFilterMode('custom')}
                >
                  Custom
                </button>

                <button
                  type="button"
                  className={`sg-pill-btn ${status.minutePaceCooldownEnabled ? 'is-subtle-active' : ''}`}
                  onClick={handleTogglePacer}
                  title="60-second cooldown after each win"
                >
                  {status.minutePaceActive
                    ? `60s Cooldown (${status.minutePaceRemainingSec}s)`
                    : status.minutePaceCooldownEnabled
                      ? '60s Pacer ON'
                      : 'No Cooldown'}
                </button>

                {filterNotice && <span className="sg-filter-saved">{filterNotice}</span>}
              </div>

              {filterMode === 'custom' && (
                <form className="sg-custom-form" onSubmit={handleApplyCustom}>
                  <input
                    type="number"
                    min="0"
                    value={minInput}
                    onFocus={() => { editingFilterRef.current = true; }}
                    onBlur={() => { editingFilterRef.current = false; }}
                    onChange={(e) => { filterDirtyRef.current = true; setMinInput(e.target.value); }}
                    placeholder="Min ₹"
                    aria-label="Minimum INR amount"
                  />
                  <span className="sg-dash">–</span>
                  <input
                    type="number"
                    min="0"
                    value={maxInput}
                    onFocus={() => { editingFilterRef.current = true; }}
                    onBlur={() => { editingFilterRef.current = false; }}
                    onChange={(e) => { filterDirtyRef.current = true; setMaxInput(e.target.value); }}
                    placeholder="Max ₹ (0 = ∞)"
                    aria-label="Maximum INR amount"
                  />
                  <button type="submit" className="sg-apply-btn">Apply</button>
                </form>
              )}

              {bannerNotice && (
                <div className={`sg-inline-notice ${bannerTone === 'success' ? 'is-success' : ''}`} role="status" aria-live="polite">
                  {bannerNotice}
                </div>
              )}
            </div>
          </section>
        )}
      </main>

      {noticeModal && (
        <div className="sg-modal-backdrop" role="dialog" aria-modal="true">
          <div className="sg-modal-card">
            <h3>{noticeModal.title}</h3>
            <p>{noticeModal.message}</p>
            <button type="button" className="sg-btn-primary" onClick={() => setNoticeModal(null)}>
              OK
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
