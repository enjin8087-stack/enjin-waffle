/**
 * =========================================================================
 * 🛡️ MULTI-USER SESSION VAULT & TELEGRAM RELIABILITY BRIDGE
 * =========================================================================
 * Manages multi-user credentials, raw session tokens, session cookies,
 * real-time account status monitoring (ACTIVE vs REVOKED/EXPIRED),
 * and automated/manual Telegram bot notifications with 1-tap copyable
 * session cookies and authorization tokens.
 *
 * Designed for private administrative panels on PC workstations.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

class MultiUserSessionVault {
    constructor(engine, options = {}) {
        this.engine = engine;
        this.instanceId = engine?.instanceId || '1';
        this.vaultFilePath = options.vaultFilePath || path.join(__dirname, `hft-user-vault${this.instanceId === '1' ? '' : `-${this.instanceId}`}.json`);
        this.accounts = [];
        this.lastAuditTime = null;
        this.loadVault();
    }

    /**
     * Loads the stored multi-user session records from local disk.
     */
    loadVault() {
        try {
            if (fs.existsSync(this.vaultFilePath)) {
                const raw = fs.readFileSync(this.vaultFilePath, 'utf8');
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed.accounts)) {
                    this.accounts = parsed.accounts.map(acc => this.evaluateAccountStatus(acc));
                } else if (Array.isArray(parsed)) {
                    this.accounts = parsed.map(acc => this.evaluateAccountStatus(acc));
                }
            } else {
                this.accounts = [];
                // If the engine already has an active session, auto-seed it as primary operator
                if (this.engine && this.engine.token) {
                    this.seedFromActiveEngine();
                }
            }
        } catch (err) {
            console.error(`[VAULT:LOAD_ERROR] Failed to read ${this.vaultFilePath}:`, err.message);
            this.accounts = [];
        }
    }

    /**
     * Seeds the primary operator session from the running engine.
     */
    seedFromActiveEngine() {
        const username = this.engine.username || 'Primary Operator';
        const token = this.engine.token;
        const cookies = this.engine.cookies || '';
        const exp = this.engine.tokenExpiry || this.extractTokenExpiry(token);

        const primaryAccount = {
            id: `usr_${Date.now()}_primary`,
            username,
            label: `${username} (Active Engine)`,
            token,
            cookies,
            telegramChatId: this.engine.telegramChatId || '',
            telegramBotToken: '',
            status: exp > Date.now() ? 'ACTIVE' : 'EXPIRED',
            isRunning: true,
            tokenExpiry: exp,
            ttlRemainingSec: Math.max(0, Math.floor((exp - Date.now()) / 1000)),
            ttlFormatted: this.formatTtl(Math.max(0, Math.floor((exp - Date.now()) / 1000))),
            lastChecked: new Date().toISOString(),
            lastNotifiedAt: null,
            lastNotificationType: null,
            autoNotifyOnChange: true,
            notes: 'Primary session automatically ingested from active wire engine.',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        this.accounts.push(primaryAccount);
        this.saveVault();
    }

    /**
     * Atomically saves the vault to disk.
     */
    saveVault() {
        try {
            const data = {
                instanceId: this.instanceId,
                totalAccounts: this.accounts.length,
                updatedAt: new Date().toISOString(),
                accounts: this.accounts
            };
            const tmpPath = `${this.vaultFilePath}.tmp`;
            fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
            fs.renameSync(tmpPath, this.vaultFilePath);
            return true;
        } catch (err) {
            console.error(`[VAULT:SAVE_ERROR] Failed to save ${this.vaultFilePath}:`, err.message);
            return false;
        }
    }

    /**
     * Helper to parse JWT payload without external dependencies.
     */
    decodeJwtPayload(token) {
        if (!token || typeof token !== 'string') return null;
        try {
            const parts = token.trim().replace(/^Bearer\s+/i, '').split('.');
            if (parts.length < 2) return null;
            const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
            const padded = b64.padEnd(b64.length + (4 - (b64.length % 4)) % 4, '=');
            const str = Buffer.from(padded, 'base64').toString('utf8');
            return JSON.parse(str);
        } catch {
            return null;
        }
    }

    /**
     * Extracts token expiration timestamp in ms.
     */
    extractTokenExpiry(token) {
        const payload = this.decodeJwtPayload(token);
        if (!payload || !payload.exp) return 0;
        return Number(payload.exp) * 1000;
    }

    /**
     * Formats seconds into human-readable TTL string.
     */
    formatTtl(seconds) {
        if (seconds <= 0) return 'Expired';
        if (seconds < 60) return `${seconds}s`;
        if (seconds < 3600) {
            const m = Math.floor(seconds / 60);
            const s = seconds % 60;
            return `${m}m ${s}s`;
        }
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        return `${h}h ${m}m`;
    }

    /**
     * Evaluates account validity, expiry, and running status.
     */
    evaluateAccountStatus(account) {
        const now = Date.now();
        const token = (account.token || '').trim().replace(/^Bearer\s+/i, '');
        const payload = this.decodeJwtPayload(token);

        let tokenExpiry = account.tokenExpiry || 0;
        if (payload && payload.exp) {
            tokenExpiry = Number(payload.exp) * 1000;
        }

        const isJwtValidStructure = Boolean(token && token.split('.').length === 3 && payload);
        const ttlSec = tokenExpiry > now ? Math.floor((tokenExpiry - now) / 1000) : 0;

        let status = 'REVOKED';
        if (!isJwtValidStructure) {
            status = 'REVOKED';
        } else if (tokenExpiry <= now) {
            status = 'EXPIRED';
        } else if (account.isRunning) {
            status = 'ACTIVE';
        } else {
            status = 'ACTIVE'; // Valid unexpired session ready for execution
        }

        return {
            ...account,
            token,
            username: account.username || payload?.sub || 'Unknown Trader',
            tokenExpiry,
            ttlRemainingSec: ttlSec,
            ttlFormatted: this.formatTtl(ttlSec),
            status,
            lastChecked: new Date().toISOString()
        };
    }

    /**
     * Returns vault summary metrics and accounts list.
     */
    getSummary() {
        const activeCount = this.accounts.filter(a => a.status === 'ACTIVE').length;
        const runningCount = this.accounts.filter(a => a.isRunning).length;
        const revokedCount = this.accounts.filter(a => a.status === 'REVOKED').length;
        const expiredCount = this.accounts.filter(a => a.status === 'EXPIRED').length;
        const expiringSoonCount = this.accounts.filter(a => a.status === 'ACTIVE' && a.ttlRemainingSec > 0 && a.ttlRemainingSec <= 3600).length;

        return {
            ok: true,
            totalAccounts: this.accounts.length,
            activeCount,
            runningCount,
            revokedCount,
            expiredCount,
            expiringSoonCount,
            lastAuditTime: this.lastAuditTime,
            masterBotConfigured: Boolean(this.engine?.telegramBotToken && this.engine?.telegramChatId),
            masterChatIdMasked: this.engine?.telegramChatId ? `${String(this.engine.telegramChatId).slice(0, 3)}***` : null,
            activeEngineUser: this.engine?.username || null,
            accounts: this.accounts
        };
    }

    /**
     * Enrolls a new user account or updates an existing record.
     */
    async addOrUpdateAccount(data = {}) {
        const token = String(data.token || '').trim().replace(/^Bearer\s+/i, '');
        if (!token) {
            throw new Error('A valid session token is required.');
        }

        const payload = this.decodeJwtPayload(token);
        const username = String(data.username || payload?.sub || '').trim() || 'trader_user';
        const label = String(data.label || username).trim();
        const cookies = String(data.cookies || '').trim();
        const telegramChatId = String(data.telegramChatId || '').trim();
        const telegramBotToken = String(data.telegramBotToken || '').trim();
        const notes = String(data.notes || '').trim();
        const autoNotifyOnChange = data.autoNotifyOnChange !== undefined ? Boolean(data.autoNotifyOnChange) : true;

        const exp = this.extractTokenExpiry(token);
        const ttlSec = exp > Date.now() ? Math.floor((exp - Date.now()) / 1000) : 0;

        let existingIndex = -1;
        if (data.id) {
            existingIndex = this.accounts.findIndex(a => a.id === data.id);
        } else {
            existingIndex = this.accounts.findIndex(a => a.username === username || (a.token && a.token === token));
        }

        const nowIso = new Date().toISOString();
        let targetAccount;

        if (existingIndex >= 0) {
            const existing = this.accounts[existingIndex];
            const draft = {
                ...existing,
                username,
                label,
                token,
                cookies: cookies || existing.cookies,
                telegramChatId: telegramChatId || existing.telegramChatId,
                telegramBotToken: telegramBotToken || existing.telegramBotToken,
                autoNotifyOnChange,
                notes: notes !== undefined ? notes : existing.notes,
                updatedAt: nowIso
            };
            targetAccount = this.evaluateAccountStatus(draft);
            this.accounts[existingIndex] = targetAccount;
        } else {
            const newId = `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            const draft = {
                id: newId,
                username,
                label,
                token,
                cookies,
                telegramChatId,
                telegramBotToken,
                isRunning: false,
                lastChecked: nowIso,
                lastNotifiedAt: null,
                lastNotificationType: null,
                autoNotifyOnChange,
                notes,
                createdAt: nowIso,
                updatedAt: nowIso
            };
            targetAccount = this.evaluateAccountStatus(draft);
            this.accounts.push(targetAccount);
        }

        this.saveVault();

        // If requested, immediately dispatch the Active Notification with copyable cookies!
        let dispatchResult = null;
        if (data.sendActiveNotification && targetAccount.status === 'ACTIVE') {
            dispatchResult = await this.sendNotification(targetAccount.id, 'ACTIVE', {
                customNote: data.customNote || 'Session enrolled and active in administrative panel.'
            });
        }

        return {
            ok: true,
            account: targetAccount,
            dispatchResult
        };
    }

    /**
     * Removes an account from the vault.
     */
    deleteAccount(id) {
        const initialLen = this.accounts.length;
        this.accounts = this.accounts.filter(a => a.id !== id);
        const removed = this.accounts.length < initialLen;
        if (removed) {
            this.saveVault();
        }
        return { ok: true, removed, totalAccounts: this.accounts.length };
    }

    /**
     * Mounts / hot-swaps an account directly into the active wire sniper engine.
     */
    mountAccount(id) {
        const account = this.accounts.find(a => a.id === id);
        if (!account) {
            throw new Error(`Account not found: ${id}`);
        }

        if (account.status === 'EXPIRED' || account.status === 'REVOKED') {
            throw new Error(`Cannot mount account with status ${account.status}. Refresh session credentials first.`);
        }

        // 1. Hot-swap engine runtime credentials
        if (this.engine) {
            this.engine.token = account.token;
            this.engine.cookies = account.cookies || null;
            this.engine.username = account.username;
            this.engine.lastAccountUser = account.username;
            this.engine.tokenExpiry = account.tokenExpiry;

            // Trigger engine raw session save and state synchronization
            if (typeof this.engine.saveRawSession === 'function') {
                this.engine.saveRawSession();
            }
            if (typeof this.engine.savePersistentState === 'function') {
                this.engine.savePersistentState();
            }
            if (typeof this.engine.log === 'function') {
                this.engine.log('AUTH:HOT_SWAP', `⚡ Mounted user session: ${account.username} (${account.label}) into active wire sniper.`);
            }
        }

        // 2. Update isRunning state across all accounts
        this.accounts = this.accounts.map(acc => ({
            ...acc,
            isRunning: acc.id === id,
            updatedAt: new Date().toISOString()
        }));

        this.saveVault();

        return {
            ok: true,
            mountedAccountId: id,
            username: account.username,
            label: account.label,
            status: account.status,
            ttlFormatted: account.ttlFormatted
        };
    }

    /**
     * Audits all accounts, detects expirations/revocations, and fires notifications if configured.
     */
    async auditAllAccounts() {
        const now = Date.now();
        const results = [];
        let stateChanged = false;

        for (let i = 0; i < this.accounts.length; i++) {
            const acc = this.accounts[i];
            const prevStatus = acc.status;
            const updated = this.evaluateAccountStatus(acc);

            if (updated.status !== prevStatus) {
                stateChanged = true;
                results.push({
                    id: acc.id,
                    username: acc.username,
                    from: prevStatus,
                    to: updated.status
                });

                // Automated notification on revocation / expiration
                if (acc.autoNotifyOnChange && (updated.status === 'REVOKED' || updated.status === 'EXPIRED')) {
                    try {
                        await this.sendNotification(acc.id, 'REVOKE', {
                            reason: updated.status === 'EXPIRED' ? 'Session token reached expiration timestamp.' : 'Session token invalidated.'
                        });
                    } catch (err) {
                        console.error(`[VAULT:AUTO_NOTIFY_ERR] ${acc.username}:`, err.message);
                    }
                }
            }

            this.accounts[i] = updated;
        }

        this.lastAuditTime = new Date().toISOString();
        if (stateChanged) {
            this.saveVault();
        }

        return {
            ok: true,
            totalAudited: this.accounts.length,
            transitions: results,
            summary: this.getSummary()
        };
    }

    /**
     * Builds and dispatches a Telegram notification with 1-tap copyable session cookies.
     */
    async sendNotification(accountId, type = 'ACTIVE', options = {}) {
        const account = this.accounts.find(a => a.id === accountId);
        if (!account) {
            throw new Error(`Account not found: ${accountId}`);
        }

        // Resolve Bot Token & Chat ID
        const botToken = account.telegramBotToken || options.botToken || this.engine?.telegramBotToken;
        const chatId = account.telegramChatId || options.chatId || this.engine?.telegramChatId;

        if (!botToken || !chatId) {
            throw new Error(`Telegram bot token or Chat ID not configured for account ${account.username} (or in engine master settings).`);
        }

        const now = new Date();
        const timeStr = now.toLocaleTimeString([], { hour12: false }) + ' UTC ' + now.toISOString().slice(0, 10);
        const customNote = options.customNote ? `\n\n📌 <b>Note:</b> ${this.escapeHtml(options.customNote)}` : '';

        const cleanCookies = account.cookies || '(No cookies configured)';
        const cleanToken = account.token ? `Bearer ${account.token}` : '(No token configured)';

        let htmlMessage = '';

        if (type === 'ACTIVE') {
            htmlMessage =
`🟢 <b>NEXUS FLOW • SESSION ACTIVE & VERIFIED</b>

👤 <b>Account:</b> <code>${this.escapeHtml(account.username)}</code>
🏷️ <b>Label:</b> ${this.escapeHtml(account.label || 'Client')}
⚡ <b>Status:</b> <b>ACTIVE • RUNNING</b>
⏳ <b>Session TTL:</b> <code>${this.escapeHtml(account.ttlFormatted || 'Active')}</code>
🕒 <b>Verified:</b> ${timeStr}
🛡️ <b>Instance:</b> #${this.instanceId}

📋 <b>COPYABLE SESSION COOKIES (Tap to Copy):</b>
<code>${this.escapeHtml(cleanCookies)}</code>

🔑 <b>COPYABLE AUTHORIZATION HEADER (Tap to Copy):</b>
<code>${this.escapeHtml(cleanToken)}</code>
${customNote}
💡 <i>Your trading session is verified and running on the wire daemon. Use the copyable session cookies above to verify active login state.</i>`;
        } else if (type === 'REVOKE' || type === 'EXPIRED') {
            const reason = options.reason || (account.status === 'EXPIRED' ? 'Session lifetime expired' : 'Authentication revoked by exchange gateway');
            htmlMessage =
`🔴 <b>NEXUS FLOW • SESSION REVOKED / EXPIRED</b>

👤 <b>Account:</b> <code>${this.escapeHtml(account.username)}</code>
🏷️ <b>Label:</b> ${this.escapeHtml(account.label || 'Client')}
⚠️ <b>Status:</b> <b>REVOKED • DISCONNECTED</b>
🕒 <b>Timestamp:</b> ${timeStr}
🔍 <b>Reason:</b> <i>${this.escapeHtml(reason)}</i>

📋 <b>PREVIOUS SESSION COOKIES (Reference):</b>
<code>${this.escapeHtml(cleanCookies)}</code>
${customNote}
⚠️ <b>ACTION REQUIRED:</b>
<i>Your session has been revoked or expired. Please generate a fresh login session and provide the updated cookies/token to your administrator to resume trading.</i>`;
        } else {
            // General Status Digest
            htmlMessage =
`📊 <b>NEXUS FLOW • SESSION STATUS REPORT</b>

👤 <b>Account:</b> <code>${this.escapeHtml(account.username)}</code>
🏷️ <b>Label:</b> ${this.escapeHtml(account.label || 'Client')}
⚡ <b>Status:</b> <b>${this.escapeHtml(account.status)}</b>
⏳ <b>TTL Remaining:</b> <code>${this.escapeHtml(account.ttlFormatted)}</code>
🕒 <b>Timestamp:</b> ${timeStr}

📋 <b>ACTIVE SESSION COOKIES:</b>
<code>${this.escapeHtml(cleanCookies)}</code>
${customNote}`;
        }

        // Dispatch via HTTPS Telegram API
        const dispatchResult = await this.dispatchTelegramRequest(botToken, chatId, htmlMessage);

        // Update account record notification timestamp
        account.lastNotifiedAt = new Date().toISOString();
        account.lastNotificationType = type;
        this.saveVault();

        return {
            ok: true,
            dispatched: true,
            accountId: account.id,
            username: account.username,
            recipientChatId: `${String(chatId).slice(0, 3)}***`,
            type,
            response: dispatchResult
        };
    }

    /**
     * Executes HTTPS POST to Telegram Bot API with HTML parse mode.
     */
    dispatchTelegramRequest(botToken, chatId, htmlText) {
        return new Promise((resolve, reject) => {
            const postData = JSON.stringify({
                chat_id: chatId,
                text: htmlText,
                parse_mode: 'HTML',
                disable_web_page_preview: true
            });

            const options = {
                hostname: 'api.telegram.org',
                port: 443,
                path: `/bot${botToken}/sendMessage`,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(postData)
                },
                timeout: 7000
            };

            const req = https.request(options, (res) => {
                let data = '';
                res.on('data', chunk => { data += chunk; });
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(data);
                        if (parsed.ok) {
                            resolve(parsed);
                        } else {
                            reject(new Error(`Telegram API Error: ${parsed.description || 'Unknown error'}`));
                        }
                    } catch {
                        if (res.statusCode >= 200 && res.statusCode < 300) {
                            resolve({ ok: true, raw: data });
                        } else {
                            reject(new Error(`Telegram HTTP ${res.statusCode}: ${data}`));
                        }
                    }
                });
            });

            req.on('error', (err) => {
                reject(err);
            });

            req.on('timeout', () => {
                req.destroy();
                reject(new Error('Telegram API request timed out after 7000ms'));
            });

            req.write(postData);
            req.end();
        });
    }

    /**
     * Escapes HTML entities to prevent malformed tags in Telegram HTML mode.
     */
    escapeHtml(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
    }

    /**
     * Imports accounts from JSON array.
     */
    importAccounts(newAccounts = []) {
        if (!Array.isArray(newAccounts)) {
            throw new Error('Import data must be an array of account objects.');
        }

        let imported = 0;
        for (const raw of newAccounts) {
            if (raw.token) {
                const evaluated = this.evaluateAccountStatus({
                    id: raw.id || `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
                    username: raw.username || 'imported_trader',
                    label: raw.label || raw.username || 'Imported User',
                    token: raw.token,
                    cookies: raw.cookies || '',
                    telegramChatId: raw.telegramChatId || '',
                    telegramBotToken: raw.telegramBotToken || '',
                    status: raw.status || 'ACTIVE',
                    isRunning: Boolean(raw.isRunning),
                    autoNotifyOnChange: raw.autoNotifyOnChange !== false,
                    notes: raw.notes || 'Imported session',
                    createdAt: raw.createdAt || new Date().toISOString(),
                    updatedAt: new Date().toISOString()
                });
                const existingIdx = this.accounts.findIndex(a => a.id === evaluated.id || a.username === evaluated.username);
                if (existingIdx >= 0) {
                    this.accounts[existingIdx] = evaluated;
                } else {
                    this.accounts.push(evaluated);
                }
                imported++;
            }
        }

        this.saveVault();
        return { ok: true, imported, totalAccounts: this.accounts.length };
    }
}

module.exports = { MultiUserSessionVault };
