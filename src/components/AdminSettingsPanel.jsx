import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Settings,
  Bot,
  Send,
  Code2,
  Copy,
  Check,
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Sliders,
  RefreshCw,
  Terminal as TerminalIcon,
  Users,
  UserPlus,
  Play,
  Trash2,
  Download,
  Clock,
  Search,
  CheckCheck,
  Radio,
  ShieldAlert
} from 'lucide-react';
import { edgeBridge } from '../services/edgeBridge';

const TELEGRAM_TEMPLATE_CODE = `/* =========================================================================
 * 🤖 TELEGRAM BOT ACTION HANDLER & BIDIRECTIONAL CONTROL BLOCK
 * -------------------------------------------------------------------------
 * Left blank for custom implementation.
 * Use this block to code custom Telegram bot command handlers (/status,
 * /start, /stop, /claim, /balance), interactive inline keyboards, webhooks,
 * and dispatch system actions.
 * ========================================================================= */

export async function handleTelegramBotAction(update, context = {}) {
  // [USER TODO: Code your custom Telegram bot action logic here]
  // Example incoming update structure:
  // update = { message: { text: '/status', from: { id: 123456789, username: 'trader' } } }
  
  const text = update?.message?.text || '';
  console.log('[TelegramBotAction] Update received:', text);

  // Example action routing (left blank for your implementation):
  // switch (text.toLowerCase()) {
  //   case '/start':
  //     // Code start behavior
  //     break;
  //   case '/status':
  //     // Code status behavior
  //     break;
  //   case '/stop':
  //     // Code emergency stop behavior
  //     break;
  //   default:
  //     // Code default handler
  //     break;
  // }

  return {
    handled: true,
    timestamp: new Date().toISOString()
  };
}
`;

export function AdminSettingsPanel({
  edgeStatus = null,
  edgeUrl = '',
  onSyncToEdge = null,
  onSendTelegramTest = null,
  onDispatchTelegramAction = null
}) {
  const telemetry = edgeStatus?.telemetry || {};
  const irlms = telemetry.irlms || {};
  const currentTelegram = irlms.telegram || { configured: false, enabled: false, chatId: null };

  // Active sub-tab in Admin Panel: 'vault' (User Sessions & Reliability) | 'telegram' (Bot Config & Code) | 'overrides' (Engine Limits)
  const [adminTab, setAdminTab] = useState('vault');

  // Multi-User Session Vault State
  const [vaultSummary, setVaultSummary] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL'); // 'ALL' | 'ACTIVE' | 'REVOKED' | 'EXPIRED'
  const [copiedKey, setCopiedKey] = useState(null); // 'token_id' or 'cookies_id' or 'code'

  // Enrollment Modal State
  const [showEnrollModal, setShowEnrollModal] = useState(false);
  const [enrollForm, setEnrollForm] = useState({
    label: '',
    username: '',
    token: '',
    cookies: '',
    telegramChatId: '',
    telegramBotToken: '',
    sendActiveNotification: true,
    autoNotifyOnChange: true,
    notes: ''
  });
  const [isSubmittingAccount, setIsSubmittingAccount] = useState(false);
  const [actionInProgressId, setActionInProgressId] = useState(null);

  // Telegram Settings State
  const [botToken, setBotToken] = useState('');
  const [chatId, setChatId] = useState(currentTelegram.chatId || '');
  const [notificationsEnabled, setNotificationsEnabled] = useState(
    Boolean(currentTelegram.notificationsEnabled ?? currentTelegram.enabled)
  );
  const [botPollingEnabled, setBotPollingEnabled] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [isSimulatingAction, setIsSimulatingAction] = useState(false);

  // Admin Override Settings
  const [maxProcessingCap, setMaxProcessingCap] = useState(
    telemetry.maxProcessingCap || 3
  );
  const [debounceAttempts, setDebounceAttempts] = useState(
    telemetry.maxDebounceAttempts || 1
  );

  // Load User Session Vault Data
  const refreshVault = useCallback(async () => {
    try {
      const res = await edgeBridge.fetchUserVault();
      if (res?.ok) {
        setVaultSummary(res);
        setAccounts(res.accounts || []);
      }
    } catch (err) {
      console.warn('[AdminVault] Failed to refresh vault:', err.message);
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    const loadInitialVault = async () => {
      try {
        const res = await edgeBridge.fetchUserVault();
        if (mounted && res?.ok) {
          setVaultSummary(res);
          setAccounts(res.accounts || []);
        }
      } catch (err) {
        console.warn('[AdminVault] Failed to refresh vault:', err.message);
      }
    };

    loadInitialVault();
    const interval = setInterval(loadInitialVault, 15000);
    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, []);

  // Copy Helper with visual feedback
  const handleCopyText = (text, key) => {
    if (!text) return;
    try {
      navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {}
  };

  // Save Master Telegram Config
  const handleSaveTelegramConfig = async (e) => {
    e?.preventDefault();
    if (!onSyncToEdge) return;
    setIsSaving(true);
    setFeedback(null);

    try {
      const payload = {
        telegramNotificationsEnabled: notificationsEnabled,
        maxProcessingCap: Number(maxProcessingCap),
        maxDebounceAttempts: Number(debounceAttempts)
      };

      if (botToken.trim()) payload.telegramBotToken = botToken.trim();
      if (chatId.trim()) payload.telegramChatId = chatId.trim();

      const res = await onSyncToEdge(payload);
      if (res?.ok) {
        setFeedback({
          type: 'success',
          msg: 'Admin settings & Telegram bot configuration synchronized to PC engine.'
        });
      } else {
        setFeedback({
          type: 'error',
          msg: res?.error || 'Failed to save admin settings'
        });
      }
    } catch (err) {
      setFeedback({ type: 'error', msg: err.message });
    } finally {
      setIsSaving(false);
      setTimeout(() => setFeedback(null), 4000);
    }
  };

  // Test Dispatch Alert Ping
  const handleTestDispatch = async () => {
    if (onSendTelegramTest) {
      setIsTesting(true);
      setFeedback(null);
      try {
        const res = await onSendTelegramTest();
        if (res?.ok) {
          setFeedback({
            type: 'success',
            msg: `Diagnostic test ping dispatched to Telegram (Chat ID: ${chatId || currentTelegram.chatId || 'Active'}).`
          });
        } else {
          setFeedback({
            type: 'error',
            msg: res?.error || 'Telegram test alert dispatch failed.'
          });
        }
      } catch (err) {
        setFeedback({ type: 'error', msg: err.message });
      } finally {
        setIsTesting(false);
        setTimeout(() => setFeedback(null), 4000);
      }
    }
  };

  // Simulate /status Bot Command via Action Bridge
  const handleSimulateAction = async () => {
    if (!onDispatchTelegramAction) return;
    setIsSimulatingAction(true);
    setFeedback(null);
    try {
      const res = await onDispatchTelegramAction({
        update: {
          update_id: Date.now(),
          message: {
            text: '/status',
            from: { id: 7007, username: 'admin_test' }
          }
        }
      });
      if (res?.ok) {
        setFeedback({
          type: 'success',
          msg: `Action Bridge response: ${res.data?.result?.note || 'Update received and queued.'}`
        });
      } else {
        setFeedback({
          type: 'error',
          msg: res?.error || 'Failed to dispatch test action to bridge'
        });
      }
    } catch (err) {
      setFeedback({ type: 'error', msg: err.message });
    } finally {
      setIsSimulatingAction(false);
      setTimeout(() => setFeedback(null), 4500);
    }
  };

  // Save / Enroll User Account
  const handleSaveEnrollAccount = async (e) => {
    e?.preventDefault();
    if (!enrollForm.token.trim()) {
      setFeedback({ type: 'error', msg: 'A session token is required to enroll an account.' });
      return;
    }

    setIsSubmittingAccount(true);
    setFeedback(null);
    try {
      const res = await edgeBridge.saveUserVaultAccount(enrollForm);
      if (res?.ok) {
        setFeedback({
          type: 'success',
          msg: `Account "${res.account?.label || res.account?.username}" enrolled successfully! ${res.dispatchResult ? 'Active Telegram notification dispatched.' : ''}`
        });
        setShowEnrollModal(false);
        setEnrollForm({
          label: '',
          username: '',
          token: '',
          cookies: '',
          telegramChatId: '',
          telegramBotToken: '',
          sendActiveNotification: true,
          autoNotifyOnChange: true,
          notes: ''
        });
        await refreshVault();
      } else {
        setFeedback({ type: 'error', msg: res?.error || 'Failed to enroll account' });
      }
    } catch (err) {
      setFeedback({ type: 'error', msg: err.message });
    } finally {
      setIsSubmittingAccount(false);
      setTimeout(() => setFeedback(null), 5000);
    }
  };

  // Audit All Sessions Health
  const handleAuditAll = async () => {
    setActionInProgressId('audit_all');
    setFeedback(null);
    try {
      const res = await edgeBridge.auditUserVault();
      if (res?.ok) {
        setFeedback({
          type: 'success',
          msg: `Session audit complete: ${res.totalAudited} accounts scanned, ${res.transitions?.length || 0} status transitions recorded.`
        });
        await refreshVault();
      } else {
        setFeedback({ type: 'error', msg: res?.error || 'Audit failed' });
      }
    } catch (err) {
      setFeedback({ type: 'error', msg: err.message });
    } finally {
      setActionInProgressId(null);
      setTimeout(() => setFeedback(null), 4500);
    }
  };

  // Hot-Swap Mount Account into Active Sniper
  const handleMountAccount = async (accountId) => {
    setActionInProgressId(`mount_${accountId}`);
    setFeedback(null);
    try {
      const res = await edgeBridge.mountUserVaultAccount(accountId);
      if (res?.ok) {
        setFeedback({
          type: 'success',
          msg: `⚡ Swapped engine session: Account "${res.label || res.username}" is now mounted as the active wire sniper!`
        });
        await refreshVault();
      } else {
        setFeedback({ type: 'error', msg: res?.error || 'Failed to mount account' });
      }
    } catch (err) {
      setFeedback({ type: 'error', msg: err.message });
    } finally {
      setActionInProgressId(null);
      setTimeout(() => setFeedback(null), 5000);
    }
  };

  // Dispatch Notification (Active or Revoke) to User Telegram
  const handleNotifyUser = async (accountId, type) => {
    setActionInProgressId(`notify_${accountId}_${type}`);
    setFeedback(null);
    try {
      const res = await edgeBridge.notifyUserVaultAccount(accountId, type, {
        customNote: type === 'ACTIVE'
          ? 'Live session verified by administrator.'
          : 'Session has been invalidated or revoked. Please provide fresh session credentials.'
      });
      if (res?.ok) {
        setFeedback({
          type: 'success',
          msg: `Telegram ${type} notification dispatched with copyable cookies to Chat ID ${res.recipientChatId}!`
        });
        await refreshVault();
      } else {
        setFeedback({ type: 'error', msg: res?.error || 'Failed to dispatch Telegram notification' });
      }
    } catch (err) {
      setFeedback({ type: 'error', msg: err.message });
    } finally {
      setActionInProgressId(null);
      setTimeout(() => setFeedback(null), 5000);
    }
  };

  // Delete User Account
  const handleDeleteAccount = async (accountId, label) => {
    if (!window.confirm(`Are you sure you want to remove account "${label}" from the vault?`)) return;
    setActionInProgressId(`del_${accountId}`);
    setFeedback(null);
    try {
      const res = await edgeBridge.deleteUserVaultAccount(accountId);
      if (res?.ok) {
        setFeedback({ type: 'success', msg: `Account "${label}" removed from vault.` });
        await refreshVault();
      } else {
        setFeedback({ type: 'error', msg: res?.error || 'Failed to delete account' });
      }
    } catch (err) {
      setFeedback({ type: 'error', msg: err.message });
    } finally {
      setActionInProgressId(null);
      setTimeout(() => setFeedback(null), 4000);
    }
  };

  // Export Vault JSON
  const handleExportVault = () => {
    try {
      const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(accounts, null, 2));
      const downloadAnchor = document.createElement('a');
      downloadAnchor.setAttribute('href', dataStr);
      downloadAnchor.setAttribute('download', `hft-user-vault-${new Date().toISOString().slice(0, 10)}.json`);
      document.body.appendChild(downloadAnchor);
      downloadAnchor.click();
      downloadAnchor.remove();
    } catch (err) {
      setFeedback({ type: 'error', msg: `Export failed: ${err.message}` });
    }
  };

  // Filtered Accounts
  const filteredAccounts = useMemo(() => {
    return accounts.filter((acc) => {
      const matchesSearch =
        (acc.label || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
        (acc.username || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
        (acc.telegramChatId || '').includes(searchQuery);

      if (!matchesSearch) return false;
      if (statusFilter === 'ALL') return true;
      if (statusFilter === 'ACTIVE') return acc.status === 'ACTIVE';
      if (statusFilter === 'REVOKED') return acc.status === 'REVOKED';
      if (statusFilter === 'EXPIRED') return acc.status === 'EXPIRED';
      return true;
    });
  }, [accounts, searchQuery, statusFilter]);

  return (
    <div className="terminal-content" style={{ display: 'flex', flexDirection: 'column', gap: '16px', paddingBottom: '30px' }}>
      {/* 1. Admin Control Header Banner */}
      <section className="glass-panel" style={{ padding: '16px 20px', borderRadius: '12px', border: '1px solid rgba(6, 182, 212, 0.3)', background: 'linear-gradient(135deg, rgba(6, 182, 212, 0.08) 0%, rgba(15, 23, 42, 0.95) 100%)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <div style={{ background: 'rgba(6, 182, 212, 0.2)', padding: '8px', borderRadius: '8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <Settings size={22} style={{ color: 'var(--accent-cyan)' }} />
            </div>
            <div>
              <h2 style={{ fontSize: '1.05rem', fontWeight: 800, letterSpacing: '0.04em', margin: 0, color: 'var(--text-primary)' }}>
                ADMIN SETTINGS & USER RELIABILITY PANEL
              </h2>
              <p style={{ fontSize: '0.68rem', color: 'var(--text-muted)', margin: 0, marginTop: '2px' }}>
                Private operator terminal for multi-user bot credential management, session cookie delivery, and live sniper control.
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {edgeUrl && (
              <span style={{ fontSize: '0.62rem', fontWeight: 600, padding: '3px 8px', borderRadius: '4px', background: 'rgba(6, 182, 212, 0.1)', color: '#38bdf8', fontFamily: 'var(--font-mono)' }}>
                {edgeUrl.replace(/^https?:\/\//, '')}
              </span>
            )}
            <span style={{ fontSize: '0.62rem', fontWeight: 800, padding: '3px 8px', borderRadius: '4px', background: 'rgba(16, 185, 129, 0.15)', color: '#10b981', border: '1px solid rgba(16, 185, 129, 0.3)' }}>
              ADMIN PRIVILEGES ACTIVE
            </span>
            <span style={{ fontSize: '0.62rem', fontWeight: 700, padding: '3px 8px', borderRadius: '4px', background: 'rgba(255, 255, 255, 0.06)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)' }}>
              EPOCH {telemetry.engineEpoch || 1}
            </span>
          </div>
        </div>

        {/* Admin Navigation Pills */}
        <div style={{ display: 'flex', gap: '8px', marginTop: '14px', borderTop: '1px solid rgba(255, 255, 255, 0.06)', paddingTop: '12px' }}>
          <button
            type="button"
            onClick={() => setAdminTab('vault')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '6px 14px',
              borderRadius: '6px',
              fontSize: '0.72rem',
              fontWeight: 700,
              cursor: 'pointer',
              border: '1px solid',
              borderColor: adminTab === 'vault' ? 'var(--accent-cyan)' : 'transparent',
              background: adminTab === 'vault' ? 'rgba(6, 182, 212, 0.15)' : 'rgba(255, 255, 255, 0.03)',
              color: adminTab === 'vault' ? 'var(--accent-cyan)' : 'var(--text-dim)'
            }}
          >
            <Users size={14} />
            <span>User Reliability & Session Vault ({accounts.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setAdminTab('telegram')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '6px 14px',
              borderRadius: '6px',
              fontSize: '0.72rem',
              fontWeight: 700,
              cursor: 'pointer',
              border: '1px solid',
              borderColor: adminTab === 'telegram' ? 'var(--accent-cyan)' : 'transparent',
              background: adminTab === 'telegram' ? 'rgba(6, 182, 212, 0.15)' : 'rgba(255, 255, 255, 0.03)',
              color: adminTab === 'telegram' ? 'var(--accent-cyan)' : 'var(--text-dim)'
            }}
          >
            <Bot size={14} />
            <span>Master Telegram Bot & Action Bridge</span>
          </button>

          <button
            type="button"
            onClick={() => setAdminTab('overrides')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '6px 14px',
              borderRadius: '6px',
              fontSize: '0.72rem',
              fontWeight: 700,
              cursor: 'pointer',
              border: '1px solid',
              borderColor: adminTab === 'overrides' ? 'var(--accent-cyan)' : 'transparent',
              background: adminTab === 'overrides' ? 'rgba(6, 182, 212, 0.15)' : 'rgba(255, 255, 255, 0.03)',
              color: adminTab === 'overrides' ? 'var(--accent-cyan)' : 'var(--text-dim)'
            }}
          >
            <Sliders size={14} />
            <span>Engine Safeguards</span>
          </button>
        </div>
      </section>

      {/* Feedback Toast Banner */}
      {feedback && (
        <div style={{
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          padding: '10px 14px',
          borderRadius: '8px',
          fontSize: '0.74rem',
          fontWeight: 600,
          background: feedback.type === 'success' ? 'rgba(16, 185, 129, 0.2)' : 'rgba(239, 68, 68, 0.2)',
          border: `1px solid ${feedback.type === 'success' ? '#10b981' : '#ef4444'}55`,
          color: feedback.type === 'success' ? '#10b981' : '#ef4444'
        }}>
          {feedback.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
          <span>{feedback.msg}</span>
        </div>
      )}

      {/* ========================================================================= */}
      {/* SECTION 1: USER RELIABILITY & SESSION VAULT (CORE TESTING MODULE)         */}
      {/* ========================================================================= */}
      {adminTab === 'vault' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {/* KPI Summary Cards */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px' }}>
            <div className="glass-panel" style={{ padding: '12px 16px', borderRadius: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '0.65rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Total Enrolled</span>
                <Users size={14} style={{ color: 'var(--accent-cyan)' }} />
              </div>
              <div style={{ fontSize: '1.3rem', fontWeight: 800, marginTop: '4px', color: 'var(--text-primary)' }}>
                {vaultSummary?.totalAccounts || accounts.length}
              </div>
              <span style={{ fontSize: '0.62rem', color: 'var(--text-dim)' }}>Registered client profiles</span>
            </div>

            <div className="glass-panel" style={{ padding: '12px 16px', borderRadius: '8px', border: '1px solid rgba(16, 185, 129, 0.3)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '0.65rem', fontWeight: 700, color: '#10b981', textTransform: 'uppercase' }}>Active / Running</span>
                <Radio size={14} style={{ color: '#10b981' }} />
              </div>
              <div style={{ fontSize: '1.3rem', fontWeight: 800, marginTop: '4px', color: '#10b981' }}>
                {vaultSummary?.activeCount || accounts.filter(a => a.status === 'ACTIVE').length}
              </div>
              <span style={{ fontSize: '0.62rem', color: 'var(--text-dim)' }}>
                {accounts.filter(a => a.isRunning).length} live on wire sniper
              </span>
            </div>

            <div className="glass-panel" style={{ padding: '12px 16px', borderRadius: '8px', border: '1px solid rgba(239, 68, 68, 0.3)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '0.65rem', fontWeight: 700, color: '#ef4444', textTransform: 'uppercase' }}>Revoked / Expired</span>
                <ShieldAlert size={14} style={{ color: '#ef4444' }} />
              </div>
              <div style={{ fontSize: '1.3rem', fontWeight: 800, marginTop: '4px', color: '#ef4444' }}>
                {(vaultSummary?.revokedCount || 0) + (vaultSummary?.expiredCount || 0)}
              </div>
              <span style={{ fontSize: '0.62rem', color: 'var(--text-dim)' }}>Dispatched revoke notices</span>
            </div>

            <div className="glass-panel" style={{ padding: '12px 16px', borderRadius: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '0.65rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Expiring Soon</span>
                <Clock size={14} style={{ color: 'var(--accent-amber)' }} />
              </div>
              <div style={{ fontSize: '1.3rem', fontWeight: 800, marginTop: '4px', color: '#f59e0b' }}>
                {vaultSummary?.expiringSoonCount || 0}
              </div>
              <span style={{ fontSize: '0.62rem', color: 'var(--text-dim)' }}>TTL &lt; 1 hour remaining</span>
            </div>
          </div>

          {/* Action Toolbar */}
          <div className="glass-panel" style={{ padding: '12px 16px', borderRadius: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: 1, minWidth: '240px' }}>
              <div style={{ position: 'relative', width: '100%', maxWidth: '280px' }}>
                <Search size={14} style={{ position: 'absolute', left: '10px', top: '10px', color: 'var(--text-dim)' }} />
                <input
                  type="text"
                  placeholder="Filter by label, user, or chat ID..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="input-field"
                  style={{ width: '100%', paddingLeft: '32px', fontSize: '0.72rem', height: '34px' }}
                />
              </div>

              <div style={{ display: 'flex', gap: '4px' }}>
                {['ALL', 'ACTIVE', 'REVOKED', 'EXPIRED'].map((filter) => (
                  <button
                    key={filter}
                    type="button"
                    onClick={() => setStatusFilter(filter)}
                    style={{
                      padding: '4px 8px',
                      borderRadius: '5px',
                      fontSize: '0.62rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      border: '1px solid',
                      borderColor: statusFilter === filter ? 'var(--accent-cyan)' : 'var(--border-subtle)',
                      background: statusFilter === filter ? 'rgba(6, 182, 212, 0.15)' : 'rgba(255, 255, 255, 0.02)',
                      color: statusFilter === filter ? 'var(--accent-cyan)' : 'var(--text-dim)'
                    }}
                  >
                    {filter}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <button
                type="button"
                onClick={handleAuditAll}
                disabled={actionInProgressId === 'audit_all'}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  background: 'rgba(255, 255, 255, 0.06)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '6px',
                  color: 'var(--text-primary)',
                  padding: '7px 12px',
                  fontSize: '0.72rem',
                  fontWeight: 700,
                  cursor: 'pointer'
                }}
              >
                <RefreshCw size={13} className={actionInProgressId === 'audit_all' ? 'spin-icon' : ''} />
                <span>Audit Sessions Health</span>
              </button>

              <button
                type="button"
                onClick={handleExportVault}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px',
                  background: 'rgba(255, 255, 255, 0.06)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '6px',
                  color: 'var(--text-muted)',
                  padding: '7px 10px',
                  fontSize: '0.72rem',
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
                title="Download local vault backup JSON"
              >
                <Download size={13} />
                <span>Export</span>
              </button>

              <button
                type="button"
                onClick={() => setShowEnrollModal(true)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  background: 'linear-gradient(135deg, #06b6d4 0%, #0284c7 100%)',
                  border: 'none',
                  borderRadius: '6px',
                  color: '#fff',
                  padding: '7px 14px',
                  fontSize: '0.72rem',
                  fontWeight: 800,
                  cursor: 'pointer'
                }}
              >
                <UserPlus size={14} />
                <span>+ Enroll Client Credential</span>
              </button>
            </div>
          </div>

          {/* Accounts Cards List */}
          {filteredAccounts.length === 0 ? (
            <div className="glass-panel" style={{ padding: '36px 20px', textAlign: 'center', borderRadius: '10px' }}>
              <Users size={32} style={{ color: 'var(--text-dim)', marginBottom: '10px', opacity: 0.5 }} />
              <p style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-muted)' }}>
                {accounts.length === 0 ? 'No client accounts enrolled yet.' : 'No accounts match the current filter.'}
              </p>
              <p style={{ fontSize: '0.68rem', color: 'var(--text-dim)', marginTop: '4px', maxWidth: '420px', margin: '6px auto 14px' }}>
                Add your clients' bot credentials and session tokens to monitor active vs revoked states and dispatch copyable session cookies to their Telegram.
              </p>
              <button
                type="button"
                onClick={() => setShowEnrollModal(true)}
                style={{
                  background: 'linear-gradient(135deg, #06b6d4 0%, #0284c7 100%)',
                  color: '#fff',
                  border: 'none',
                  borderRadius: '6px',
                  padding: '8px 16px',
                  fontSize: '0.75rem',
                  fontWeight: 700,
                  cursor: 'pointer'
                }}
              >
                + Enroll First User Credential
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {filteredAccounts.map((account) => {
                const isActive = account.status === 'ACTIVE';
                const isRunning = Boolean(account.isRunning);
                const isExpired = account.status === 'EXPIRED';

                return (
                  <div
                    key={account.id}
                    className="glass-panel"
                    style={{
                      padding: '14px 18px',
                      borderRadius: '10px',
                      border: isRunning
                        ? '1px solid rgba(6, 182, 212, 0.5)'
                        : isActive
                          ? '1px solid rgba(16, 185, 129, 0.25)'
                          : '1px solid rgba(239, 68, 68, 0.25)',
                      background: isRunning
                        ? 'linear-gradient(135deg, rgba(6, 182, 212, 0.05) 0%, rgba(15, 23, 42, 0.95) 100%)'
                        : 'rgba(15, 23, 42, 0.85)',
                      boxShadow: isRunning ? '0 0 15px rgba(6, 182, 212, 0.15)' : 'none'
                    }}
                  >
                    {/* Header Row: Label, Status, and Controls */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <div style={{
                          width: '32px',
                          height: '32px',
                          borderRadius: '8px',
                          background: isRunning ? 'rgba(6, 182, 212, 0.2)' : isActive ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: isRunning ? 'var(--accent-cyan)' : isActive ? '#10b981' : '#ef4444',
                          fontWeight: 800,
                          fontSize: '0.85rem'
                        }}>
                          {account.label ? account.label.slice(0, 2).toUpperCase() : 'TR'}
                        </div>

                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <span style={{ fontSize: '0.88rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                              {account.label || account.username}
                            </span>
                            {account.username && account.username !== account.label && (
                              <span style={{ fontSize: '0.68rem', fontFamily: 'var(--font-mono)', color: 'var(--text-dim)' }}>
                                ({account.username})
                              </span>
                            )}
                            {isRunning && (
                              <span style={{
                                fontSize: '0.6rem',
                                fontWeight: 800,
                                padding: '2px 6px',
                                borderRadius: '4px',
                                background: 'rgba(6, 182, 212, 0.2)',
                                color: 'var(--accent-cyan)',
                                border: '1px solid rgba(6, 182, 212, 0.4)',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '4px'
                              }}>
                                <span className="engine-pulse-dot dot-green" style={{ width: '5px', height: '5px' }} />
                                LIVE ON WIRE
                              </span>
                            )}
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginTop: '2px' }}>
                            <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)' }}>
                              TTL: <strong style={{ color: isActive ? '#10b981' : '#ef4444', fontFamily: 'var(--font-mono)' }}>{account.ttlFormatted || 'Unknown'}</strong>
                            </span>
                            {account.telegramChatId && (
                              <span style={{ fontSize: '0.65rem', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)' }}>
                                Telegram: <strong>{account.telegramChatId}</strong>
                              </span>
                            )}
                            {account.lastNotifiedAt && (
                              <span style={{ fontSize: '0.62rem', color: 'var(--text-dim)' }}>
                                Alert sent: {new Date(account.lastNotifiedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ({account.lastNotificationType})
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Right Badge & Quick Mount */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span style={{
                          fontSize: '0.65rem',
                          fontWeight: 800,
                          padding: '3px 8px',
                          borderRadius: '4px',
                          background: isActive ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                          color: isActive ? '#10b981' : '#ef4444',
                          border: `1px solid ${isActive ? '#10b981' : '#ef4444'}44`
                        }}>
                          {isActive ? '● ACTIVE' : isExpired ? '▲ EXPIRED' : '✕ REVOKED'}
                        </span>

                        {!isRunning && isActive && (
                          <button
                            type="button"
                            onClick={() => handleMountAccount(account.id)}
                            disabled={actionInProgressId === `mount_${account.id}`}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '4px',
                              background: 'rgba(6, 182, 212, 0.12)',
                              border: '1px solid rgba(6, 182, 212, 0.3)',
                              color: 'var(--accent-cyan)',
                              borderRadius: '6px',
                              padding: '5px 10px',
                              fontSize: '0.68rem',
                              fontWeight: 700,
                              cursor: 'pointer'
                            }}
                            title="Mount this account into the wire sniper as the active trading session"
                          >
                            <Play size={12} />
                            <span>Mount as Live</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Copyable Credentials Strip */}
                    <div style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
                      gap: '8px',
                      marginTop: '12px',
                      background: 'rgba(0, 0, 0, 0.35)',
                      padding: '8px 12px',
                      borderRadius: '8px',
                      border: '1px solid rgba(255, 255, 255, 0.04)'
                    }}>
                      {/* Session Cookies Box */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: '0.62rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                            🍪 Active Session Cookies
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopyText(account.cookies, `cookies_${account.id}`)}
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: copiedKey === `cookies_${account.id}` ? '#10b981' : 'var(--accent-cyan)',
                              cursor: 'pointer',
                              fontSize: '0.62rem',
                              fontWeight: 700,
                              display: 'flex',
                              alignItems: 'center',
                              gap: '3px',
                              padding: '2px 4px'
                            }}
                          >
                            {copiedKey === `cookies_${account.id}` ? <Check size={11} /> : <Copy size={11} />}
                            <span>{copiedKey === `cookies_${account.id}` ? 'Copied Cookies!' : 'Copy Cookies'}</span>
                          </button>
                        </div>
                        <div style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: '0.65rem',
                          color: '#38bdf8',
                          background: 'rgba(0, 0, 0, 0.4)',
                          padding: '6px 8px',
                          borderRadius: '4px',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          border: '1px solid rgba(255, 255, 255, 0.04)'
                        }}>
                          {account.cookies || '(No cookies configured - token only)'}
                        </div>
                      </div>

                      {/* Authorization Token Box */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: '0.62rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                            🔑 Authorization Bearer Token
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopyText(`Bearer ${account.token}`, `token_${account.id}`)}
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: copiedKey === `token_${account.id}` ? '#10b981' : 'var(--accent-cyan)',
                              cursor: 'pointer',
                              fontSize: '0.62rem',
                              fontWeight: 700,
                              display: 'flex',
                              alignItems: 'center',
                              gap: '3px',
                              padding: '2px 4px'
                            }}
                          >
                            {copiedKey === `token_${account.id}` ? <Check size={11} /> : <Copy size={11} />}
                            <span>{copiedKey === `token_${account.id}` ? 'Copied Token!' : 'Copy Token'}</span>
                          </button>
                        </div>
                        <div style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: '0.65rem',
                          color: '#a78bfa',
                          background: 'rgba(0, 0, 0, 0.4)',
                          padding: '6px 8px',
                          borderRadius: '4px',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          border: '1px solid rgba(255, 255, 255, 0.04)'
                        }}>
                          Bearer {account.token ? `${account.token.slice(0, 20)}...${account.token.slice(-10)}` : '(No token)'}
                        </div>
                      </div>
                    </div>

                    {/* Telegram Actions Bar */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '10px', flexWrap: 'wrap', gap: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        {/* Send Active Notification Button */}
                        <button
                          type="button"
                          onClick={() => handleNotifyUser(account.id, 'ACTIVE')}
                          disabled={actionInProgressId === `notify_${account.id}_ACTIVE`}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '4px',
                            background: 'rgba(16, 185, 129, 0.12)',
                            border: '1px solid rgba(16, 185, 129, 0.3)',
                            color: '#10b981',
                            borderRadius: '6px',
                            padding: '5px 10px',
                            fontSize: '0.68rem',
                            fontWeight: 700,
                            cursor: 'pointer'
                          }}
                          title="Sends active status message to user's Telegram with 1-tap copyable session cookies"
                        >
                          <Send size={11} />
                          <span>Dispatch Active Alert</span>
                        </button>

                        {/* Send Revoke Notification Button */}
                        <button
                          type="button"
                          onClick={() => handleNotifyUser(account.id, 'REVOKE')}
                          disabled={actionInProgressId === `notify_${account.id}_REVOKE`}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '4px',
                            background: 'rgba(239, 68, 68, 0.12)',
                            border: '1px solid rgba(239, 68, 68, 0.3)',
                            color: '#ef4444',
                            borderRadius: '6px',
                            padding: '5px 10px',
                            fontSize: '0.68rem',
                            fontWeight: 700,
                            cursor: 'pointer'
                          }}
                          title="Sends revoke notice to user's Telegram informing them session expired"
                        >
                          <ShieldAlert size={11} />
                          <span>Dispatch Revoke Alert</span>
                        </button>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <button
                          type="button"
                          onClick={() => handleDeleteAccount(account.id, account.label || account.username)}
                          disabled={actionInProgressId === `del_${account.id}`}
                          style={{
                            background: 'transparent',
                            border: 'none',
                            color: 'var(--text-dim)',
                            cursor: 'pointer',
                            padding: '4px',
                            display: 'flex',
                            alignItems: 'center'
                          }}
                          title="Delete account record from vault"
                        >
                          <Trash2 size={13} style={{ color: '#ef4444' }} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ========================================================================= */}
      {/* SECTION 2: MASTER TELEGRAM BOT & ACTION INTEGRATION                       */}
      {/* ========================================================================= */}
      {adminTab === 'telegram' && (
        <section className="glass-panel" style={{ padding: '18px', borderRadius: '12px', border: '1px solid var(--border-subtle)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Bot size={18} style={{ color: '#06b6d4' }} />
              <span style={{ fontSize: '0.85rem', fontWeight: 800, color: 'var(--text-primary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Master Telegram Bot Configuration & Action Bridge
              </span>
            </div>

            <span style={{
              fontSize: '0.62rem',
              fontWeight: 800,
              padding: '2px 8px',
              borderRadius: '4px',
              background: currentTelegram.configured ? 'rgba(16, 185, 129, 0.15)' : 'rgba(245, 158, 11, 0.15)',
              color: currentTelegram.configured ? '#10b981' : '#f59e0b',
              border: `1px solid ${currentTelegram.configured ? '#10b981' : '#f59e0b'}44`
            }}>
              {currentTelegram.configured ? 'MASTER BOT CONFIGURED' : 'AWAITING MASTER CREDENTIALS'}
            </span>
          </div>

          <p style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginBottom: '16px', lineHeight: 1.5 }}>
            Configure the administrator's master Telegram bot. This bot handles default system alerts, claim wins, and serves as the fallback dispatch channel for client session reliability notifications.
          </p>

          {/* Telegram Credentials Form */}
          <form onSubmit={handleSaveTelegramConfig} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '12px' }}>
              {/* Bot Token */}
              <div className="settings-group">
                <label className="settings-label" style={{ fontSize: '0.72rem', display: 'flex', justifyContent: 'space-between' }}>
                  <span>Master Bot Token</span>
                  <span style={{ color: 'var(--text-dim)', fontSize: '0.62rem' }}>From @BotFather</span>
                </label>
                <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                  <input
                    type={showToken ? 'text' : 'password'}
                    className="input-field"
                    placeholder={currentTelegram.configured ? '••••••••••••••••••••••••••••••••' : '123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ'}
                    value={botToken}
                    onChange={(e) => setBotToken(e.target.value)}
                    style={{ width: '100%', fontFamily: 'var(--font-mono)', fontSize: '0.75rem', paddingRight: '36px' }}
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken(!showToken)}
                    style={{ position: 'absolute', right: '8px', background: 'transparent', border: 'none', color: 'var(--text-dim)', cursor: 'pointer', padding: '4px' }}
                  >
                    {showToken ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
              </div>

              {/* Chat ID */}
              <div className="settings-group">
                <label className="settings-label" style={{ fontSize: '0.72rem', display: 'flex', justifyContent: 'space-between' }}>
                  <span>Admin Master Chat ID / Channel</span>
                  <span style={{ color: 'var(--text-dim)', fontSize: '0.62rem' }}>User ID or @channel</span>
                </label>
                <input
                  type="text"
                  className="input-field"
                  placeholder={currentTelegram.chatId ? `Active (${currentTelegram.chatId})` : 'e.g. 987654321 or -100123456789'}
                  value={chatId}
                  onChange={(e) => setChatId(e.target.value)}
                  style={{ width: '100%', fontFamily: 'var(--font-mono)', fontSize: '0.75rem' }}
                />
              </div>
            </div>

            {/* Toggle Switches */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px', background: 'rgba(0, 0, 0, 0.25)', padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--border-subtle)' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.72rem', color: 'var(--text-primary)', fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={notificationsEnabled}
                  onChange={(e) => setNotificationsEnabled(e.target.checked)}
                />
                <span>Enable Outgoing Alerts (Claim Wins, Vitality Drops, Health Digests)</span>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.72rem', color: 'var(--text-primary)', fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={botPollingEnabled}
                  onChange={(e) => setBotPollingEnabled(e.target.checked)}
                />
                <span>Enable Incoming Action Listener / Webhook Poller</span>
              </label>
            </div>

            {/* Action Buttons */}
            <div style={{ display: 'flex', gap: '10px', marginTop: '6px' }}>
              <button
                type="submit"
                disabled={isSaving}
                style={{
                  flex: 1,
                  background: 'linear-gradient(135deg, #06b6d4 0%, #0284c7 100%)',
                  color: '#fff',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '10px 16px',
                  fontSize: '0.78rem',
                  fontWeight: 800,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px'
                }}
              >
                <RefreshCw size={14} className={isSaving ? 'spin-icon' : ''} />
                <span>{isSaving ? 'Synchronizing...' : 'Save Telegram Configuration'}</span>
              </button>

              {onSendTelegramTest && (
                <button
                  type="button"
                  onClick={handleTestDispatch}
                  disabled={isTesting}
                  style={{
                    background: 'rgba(255, 255, 255, 0.06)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '8px',
                    color: 'var(--text-primary)',
                    padding: '10px 16px',
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px'
                  }}
                >
                  <Send size={14} />
                  <span>{isTesting ? 'Sending...' : 'Test Master Alert Ping'}</span>
                </button>
              )}
            </div>
          </form>

          {/* Dedicated Code Block for Telegram Bot */}
          <div style={{ marginTop: '20px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Code2 size={16} style={{ color: 'var(--accent-emerald)' }} />
                <span style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--text-primary)', textTransform: 'uppercase' }}>
                  Telegram Action Handler Block (Blank Canvas for Further Code)
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {onDispatchTelegramAction && (
                  <button
                    type="button"
                    onClick={handleSimulateAction}
                    disabled={isSimulatingAction}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '5px',
                      background: 'rgba(6, 182, 212, 0.1)',
                      border: '1px solid rgba(6, 182, 212, 0.3)',
                      color: '#38bdf8',
                      borderRadius: '6px',
                      padding: '4px 8px',
                      fontSize: '0.65rem',
                      fontWeight: 600,
                      cursor: 'pointer'
                    }}
                  >
                    <TerminalIcon size={12} className={isSimulatingAction ? 'spin-icon' : ''} />
                    <span>{isSimulatingAction ? 'Testing...' : 'Test Action Bridge'}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => handleCopyText(TELEGRAM_TEMPLATE_CODE, 'code_template')}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '5px',
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid var(--border-subtle)',
                    color: copiedKey === 'code_template' ? '#10b981' : 'var(--text-muted)',
                    borderRadius: '6px',
                    padding: '4px 8px',
                    fontSize: '0.65rem',
                    fontWeight: 600,
                    cursor: 'pointer'
                  }}
                >
                  {copiedKey === 'code_template' ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedKey === 'code_template' ? 'Copied' : 'Copy Handler Template'}</span>
                </button>
              </div>
            </div>

            <div style={{ position: 'relative', background: '#030712', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)', overflow: 'hidden' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 12px', background: 'rgba(255, 255, 255, 0.03)', borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                <div style={{ display: 'flex', gap: '5px' }}>
                  <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#ef4444', display: 'inline-block' }} />
                  <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#f59e0b', display: 'inline-block' }} />
                  <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#10b981', display: 'inline-block' }} />
                </div>
                <span style={{ fontSize: '0.62rem', fontFamily: 'var(--font-mono)', color: 'var(--text-dim)' }}>
                  engine/telegramBotBridge.js (Action Stub)
                </span>
              </div>

              <pre style={{
                margin: 0,
                padding: '14px',
                fontFamily: 'var(--font-mono)',
                fontSize: '0.72rem',
                color: '#38bdf8',
                lineHeight: 1.5,
                overflowX: 'auto',
                maxHeight: '260px'
              }}>
                <code>{TELEGRAM_TEMPLATE_CODE}</code>
              </pre>
            </div>
            <p style={{ fontSize: '0.62rem', color: 'var(--text-dim)', marginTop: '6px' }}>
              💡 This block is wired into the system's IPC channel (`POST /admin/telegram/action`). You can code custom handlers for remote trading commands, notifications, or external integrations.
            </p>
          </div>
        </section>
      )}

      {/* ========================================================================= */}
      {/* SECTION 3: LOW-LEVEL ENGINE OVERRIDES                                     */}
      {/* ========================================================================= */}
      {adminTab === 'overrides' && (
        <section className="glass-panel" style={{ padding: '18px', borderRadius: '12px', border: '1px solid var(--border-subtle)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '14px', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '10px' }}>
            <Sliders size={18} style={{ color: 'var(--accent-amber)' }} />
            <span style={{ fontSize: '0.85rem', fontWeight: 800, color: 'var(--text-primary)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Administrative System Overrides
            </span>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '14px' }}>
            {/* Max Processing Cap */}
            <div className="settings-group">
              <label className="settings-label" style={{ fontSize: '0.72rem' }}>
                Simultaneous Processing Cap (Zero-Load Guard)
              </label>
              <div style={{ display: 'flex', gap: '8px' }}>
                {[1, 2, 3].map((cap) => (
                  <button
                    key={cap}
                    type="button"
                    onClick={() => setMaxProcessingCap(cap)}
                    style={{
                      flex: 1,
                      padding: '8px',
                      borderRadius: '6px',
                      border: '1px solid',
                      borderColor: maxProcessingCap === cap ? 'var(--accent-cyan)' : 'var(--border-subtle)',
                      background: maxProcessingCap === cap ? 'rgba(6, 182, 212, 0.15)' : 'rgba(255, 255, 255, 0.03)',
                      color: maxProcessingCap === cap ? 'var(--accent-cyan)' : 'var(--text-dim)',
                      fontSize: '0.72rem',
                      fontWeight: 700,
                      cursor: 'pointer'
                    }}
                  >
                    {cap} Order{cap > 1 ? 's' : ''} {cap === 3 ? '(Default)' : ''}
                  </button>
                ))}
              </div>
            </div>

            {/* Debounce Attempts */}
            <div className="settings-group">
              <label className="settings-label" style={{ fontSize: '0.72rem' }}>
                Debounce Reprobe Cap (Contested Order Guard)
              </label>
              <div style={{ display: 'flex', gap: '8px' }}>
                {[1, 2].map((att) => (
                  <button
                    key={att}
                    type="button"
                    onClick={() => setDebounceAttempts(att)}
                    style={{
                      flex: 1,
                      padding: '8px',
                      borderRadius: '6px',
                      border: '1px solid',
                      borderColor: debounceAttempts === att ? 'var(--accent-emerald)' : 'var(--border-subtle)',
                      background: debounceAttempts === att ? 'rgba(16, 185, 129, 0.15)' : 'rgba(255, 255, 255, 0.03)',
                      color: debounceAttempts === att ? 'var(--accent-emerald)' : 'var(--text-dim)',
                      fontSize: '0.72rem',
                      fontWeight: 700,
                      cursor: 'pointer'
                    }}
                  >
                    {att} Attempt{att > 1 ? 's' : ''} {att === 1 ? '(Strict Invariant)' : ''}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* ========================================================================= */}
      {/* ENROLL USER BOT CREDENTIAL MODAL                                          */}
      {/* ========================================================================= */}
      {showEnrollModal && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: 'rgba(0, 0, 0, 0.75)',
          backdropFilter: 'blur(4px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
          padding: '20px'
        }}>
          <div className="glass-panel" style={{
            width: '100%',
            maxWidth: '560px',
            maxHeight: '90vh',
            overflowY: 'auto',
            borderRadius: '12px',
            padding: '22px',
            border: '1px solid rgba(6, 182, 212, 0.4)',
            boxShadow: '0 20px 40px rgba(0, 0, 0, 0.6)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '10px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <UserPlus size={18} style={{ color: 'var(--accent-cyan)' }} />
                <h3 style={{ fontSize: '0.95rem', fontWeight: 800, margin: 0, color: 'var(--text-primary)' }}>
                  Enroll User Session & Bot Credential
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowEnrollModal(false)}
                style={{ background: 'transparent', border: 'none', color: 'var(--text-dim)', fontSize: '1.1rem', cursor: 'pointer', padding: '4px' }}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveEnrollAccount} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                <div className="settings-group">
                  <label className="settings-label" style={{ fontSize: '0.72rem' }}>Client Display Name / Label *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. VIP Trader 1"
                    className="input-field"
                    value={enrollForm.label}
                    onChange={(e) => setEnrollForm({ ...enrollForm, label: e.target.value })}
                    style={{ width: '100%', fontSize: '0.75rem' }}
                  />
                </div>

                <div className="settings-group">
                  <label className="settings-label" style={{ fontSize: '0.72rem' }}>Exchange Username (Optional)</label>
                  <input
                    type="text"
                    placeholder="Auto-extracted from JWT"
                    className="input-field"
                    value={enrollForm.username}
                    onChange={(e) => setEnrollForm({ ...enrollForm, username: e.target.value })}
                    style={{ width: '100%', fontSize: '0.75rem' }}
                  />
                </div>
              </div>

              {/* Raw Session Token */}
              <div className="settings-group">
                <label className="settings-label" style={{ fontSize: '0.72rem', display: 'flex', justifyContent: 'space-between' }}>
                  <span>Raw Session Token (JWT) *</span>
                  <span style={{ color: 'var(--text-dim)', fontSize: '0.62rem' }}>Bearer or raw eyJ...</span>
                </label>
                <textarea
                  required
                  rows={3}
                  placeholder="eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9..."
                  className="input-field"
                  value={enrollForm.token}
                  onChange={(e) => setEnrollForm({ ...enrollForm, token: e.target.value })}
                  style={{ width: '100%', fontFamily: 'var(--font-mono)', fontSize: '0.7rem', resize: 'vertical' }}
                />
              </div>

              {/* Raw Session Cookies */}
              <div className="settings-group">
                <label className="settings-label" style={{ fontSize: '0.72rem', display: 'flex', justifyContent: 'space-between' }}>
                  <span>Raw Session Cookies (for copyable delivery)</span>
                  <span style={{ color: 'var(--text-dim)', fontSize: '0.62rem' }}>session=...; cf_clearance=...</span>
                </label>
                <textarea
                  rows={2}
                  placeholder="session=sess_xyz123; cf_clearance=clear_456; trader_id=trader001"
                  className="input-field"
                  value={enrollForm.cookies}
                  onChange={(e) => setEnrollForm({ ...enrollForm, cookies: e.target.value })}
                  style={{ width: '100%', fontFamily: 'var(--font-mono)', fontSize: '0.7rem', resize: 'vertical' }}
                />
              </div>

              {/* Telegram Delivery Configuration */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                <div className="settings-group">
                  <label className="settings-label" style={{ fontSize: '0.72rem' }}>User Telegram Chat ID</label>
                  <input
                    type="text"
                    placeholder="e.g. 987654321"
                    className="input-field"
                    value={enrollForm.telegramChatId}
                    onChange={(e) => setEnrollForm({ ...enrollForm, telegramChatId: e.target.value })}
                    style={{ width: '100%', fontFamily: 'var(--font-mono)', fontSize: '0.75rem' }}
                  />
                </div>

                <div className="settings-group">
                  <label className="settings-label" style={{ fontSize: '0.72rem' }}>Custom Bot Token (Optional)</label>
                  <input
                    type="password"
                    placeholder="Defaults to Master Bot"
                    className="input-field"
                    value={enrollForm.telegramBotToken}
                    onChange={(e) => setEnrollForm({ ...enrollForm, telegramBotToken: e.target.value })}
                    style={{ width: '100%', fontFamily: 'var(--font-mono)', fontSize: '0.75rem' }}
                  />
                </div>
              </div>

              {/* Delivery Checkboxes */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', background: 'rgba(0, 0, 0, 0.25)', padding: '10px 12px', borderRadius: '6px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.72rem', color: 'var(--text-primary)', fontWeight: 600 }}>
                  <input
                    type="checkbox"
                    checked={enrollForm.sendActiveNotification}
                    onChange={(e) => setEnrollForm({ ...enrollForm, sendActiveNotification: e.target.checked })}
                  />
                  <span>⚡ Dispatch Active Notification with copyable cookies to Telegram immediately</span>
                </label>

                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.72rem', color: 'var(--text-primary)', fontWeight: 600 }}>
                  <input
                    type="checkbox"
                    checked={enrollForm.autoNotifyOnChange}
                    onChange={(e) => setEnrollForm({ ...enrollForm, autoNotifyOnChange: e.target.checked })}
                  />
                  <span>🛡️ Automatically send Revoke notification if session expires or is invalidated</span>
                </label>
              </div>

              {/* Notes */}
              <div className="settings-group">
                <label className="settings-label" style={{ fontSize: '0.72rem' }}>Administrative Notes</label>
                <input
                  type="text"
                  placeholder="e.g. Authorized for IMPS arbitrage payouts"
                  className="input-field"
                  value={enrollForm.notes}
                  onChange={(e) => setEnrollForm({ ...enrollForm, notes: e.target.value })}
                  style={{ width: '100%', fontSize: '0.75rem' }}
                />
              </div>

              {/* Submit / Cancel Buttons */}
              <div style={{ display: 'flex', gap: '10px', marginTop: '10px' }}>
                <button
                  type="button"
                  onClick={() => setShowEnrollModal(false)}
                  style={{
                    flex: 1,
                    background: 'rgba(255, 255, 255, 0.06)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '8px',
                    color: 'var(--text-dim)',
                    padding: '10px',
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    cursor: 'pointer'
                  }}
                >
                  Cancel
                </button>

                <button
                  type="submit"
                  disabled={isSubmittingAccount}
                  style={{
                    flex: 2,
                    background: 'linear-gradient(135deg, #06b6d4 0%, #0284c7 100%)',
                    border: 'none',
                    borderRadius: '8px',
                    color: '#fff',
                    padding: '10px',
                    fontSize: '0.78rem',
                    fontWeight: 800,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px'
                  }}
                >
                  <CheckCheck size={14} className={isSubmittingAccount ? 'spin-icon' : ''} />
                  <span>{isSubmittingAccount ? 'Enrolling & Testing...' : 'Save & Register Session'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
