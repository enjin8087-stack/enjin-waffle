/**
 * HFT SNIPER ENGINE v2.1 - High-Frequency Wire-Level Order Execution Daemon
 * Build: 2026-10-22  |  Architecture: Argon Max Low-Latency HFT
 *
 * Features implemented:
 * 1. Triple HTTP/2 Socket Pool (0-RTT High Availability, zero-reconnect delay)
 * 2. Overlapping Dual-Token Hot-Swap (15-min proactive refresh, non-invasive canary probe)
 * 3. State Persistence & Crash Recovery (daily stats + contention cooldowns across restarts)
 * 4. Capital Budgeting & Auto-Stop Safeguards (daily volume quota + smart circuit breaker)
 * 5. Adaptive Latency Mode (auto-suppresses jitter when wire RTT > 80ms — 0ms synchronous dispatch)
 * 6. Zero-Allocation Byte-Splicing & Competitor Latency Sniffer (sub-microsecond fast-path)
 * 7. DRWS Concurrent Racing (Socket A + B race simultaneously — whichever wins fires instantly)
 * 8. Smart Circuit Breaker (only fatal errors trip the breaker — market losses don't)
 * 9. Instant Pivot (contested orders auto-pivots to next best order in buffered memory)
 */

const http2 = require('http2');
const http = require('http');
const fs = require('fs');
const path = require('path');

// Use Node.js native global WebSocket (available in Node 22+)
const NativeWebSocket = globalThis.WebSocket;

class HftSniperEngine {
    constructor(config = {}) {
        this.targetOrigin = config.targetOrigin || 'https://welcome.p2p-expert-traders.com';
        this.username = config.username || process.env.P2P_USERNAME || '';
        this.password = config.password || process.env.P2P_PASSWORD || '';
        this.totpCode = config.totpCode || config.code || process.env.P2P_2FA || '';
        this.token = config.token || process.env.P2P_TOKEN || '';
        this.tokenExpiry = 0;
        this.renewalTimer = null;

        // Standard User Filter Range (Default ₹10k – ₹100k, customized via UI)
        this.minAmount = Number(config.minAmount || 10000);
        this.maxAmount = Number(config.maxAmount || 100000);
        this.sessionWinsCount = 0;
        this.maxSessionWins = config.maxSessionWins !== undefined ? Number(config.maxSessionWins) : 3; // Auto-stop after 3 payouts won (0 = unlimited)
        this.hybridPollInterval = null;
        this.isPollInFlight = false;
        this.ipcPort = Number(config.ipcPort || process.env.PORT || 5174);
        this.startTime = Date.now();

        // Triple HTTP/2 Socket Pool (Slot 0, 1, 2 - third slot for burst claim resilience)
        this.h2Pool = [null, null, null];
        this.h2PoolPingTimers = [null, null, null];
        this.h2PoolReconnectTimers = [null, null, null];
        this.h2PoolIndex = 0;

        this.wsClient = null;
        this.wsClientB = null;          // ⚡ DRWS: second redundant WebSocket socket
        this.wsLastMessage = Date.now(); // Heartbeat tracker for stale WS detection
        this.wsHealthTimer = null;       // Periodic WS health-check timer
        this.claimedIds = new Set();
        this.failedIds = new Map();
        this.debounceAttempts = new Map(); // orderId -> retry count (max 1 retry)
        this.reprobeTimers = new Map();    // orderId -> NodeJS.Timeout
        this.inFlight = new Set();
        this.quarantinedInFlight = new Map(); // orderId -> meta for post-stop wire reconciliation
        this.seenPayoutIds = new Set();       // Ring buffer for DRWS observation mode deduplication
        this.sseClients = new Set();
        this.pendingJitterTimers = new Set();

        // Monotonic Fencing Epoch & Command Sequence
        this.engineEpoch = 1;
        this.lastProcessedSeq = 0;

        // 🛡️ Distributed Heartbeat & Fail-Safe Lease Architecture ("Dead-Man's Switch")
        this.leaseExpiresAt = 0;
        this.LEASE_TTL_MS = 30000; // 30s lease TTL: resilient against tab backgrounding, mobile sleep & latency blips
        this.autonomousMode = typeof config.autonomousMode === 'boolean'
            ? config.autonomousMode
            : Boolean(process.env.RENDER || process.env.AUTONOMOUS);
        this.watchdogInterval = setInterval(() => {
            // 🛡️ DEAD-MAN SWITCH: Only active when autonomousMode is disabled
            if (!this.autonomousMode && !this.isPaused && performance.now() > this.leaseExpiresAt) {
                this.pauseEngine('LEASE_EXPIRED_FAILSAFE');
            }
        }, 200);
        if (this.watchdogInterval.unref) this.watchdogInterval.unref();

        this.wsReconnectTimer = null;
        this.wsReconnectTimerB = null;
        this.isAlive = false;
        this.isPaused = typeof config.isPaused === 'boolean'
            ? config.isPaused
            : (Boolean(process.env.AUTO_START === 'true' || process.env.AUTONOMOUS_START === 'true') ? false : true);
        this.acceptLimit = String(config.acceptLimit || 'AUTO').toUpperCase();
        this.autoPauseOnWon = typeof config.autoPauseOnWon === 'boolean' ? config.autoPauseOnWon : false; // Default: Continuous Sniping
        this.humanJitterEnabled = typeof config.humanJitterEnabled === 'boolean' ? config.humanJitterEnabled : true; // 🛡️ Default: Antiban Reflex Jitter active (15-45ms)
        this.jitterMinMs = typeof config.jitterMinMs === 'number' ? config.jitterMinMs : 15;  // 🛡️ Natural stochastic Gaussian reflex timing
        this.jitterMaxMs = typeof config.jitterMaxMs === 'number' ? config.jitterMaxMs : 45;
        this.reprobeDelayMs = Math.max(120, Number(config.reprobeDelayMs || 150));
        this.maxDebounceAttempts = Number(config.maxDebounceAttempts || 1); // Strictly 1 single reprobe to prevent load flags
        this.warModeMinAmount = Infinity;
        this.allowRestFallbackPolling = false; // 🛡️ Strict Zero-Load Guard: REST polling disabled permanently
        this.loginAttempts = 0;
        this.ipcServer = null;
        this.adaptiveLatencyMode = false;
        this.recentOrders = new Map(); // orderId -> { id, fiatAmount, timestamp }

        // State Persistence & Capital Budgeting (Partitioned by Instance ID & Account)
        this.instanceId = config.instanceId || process.env.INSTANCE_ID || '1';
        this.stateFilePath = path.join(__dirname, `hft-engine-state${this.instanceId === '1' ? '' : `-${this.instanceId}`}.json`);
        this.accountStats = {};
        this.lastAccountUser = null;
        this.claimsToday = 0;
        this.totalFiatClaimed = 0;
        this.dailyQuotaAmount = Number(config.dailyQuotaAmount || 0); // 0 = unlimited
        this.consecutiveErrors = 0;
        this.maxConsecutiveErrors = Number(config.maxConsecutiveErrors || 4);

        // Stealth Micro-Breaks & Account Protection
        this.humanMicroBreaksEnabled = typeof config.humanMicroBreaksEnabled === 'boolean' ? config.humanMicroBreaksEnabled : true;
        this.consecutiveWins = 0;
        this.microBreakUntil = 0;

        // Market Sniffer & Gateway Latency Profiler
        this.competitorSpeed = null;
        this.gatewayPingMs = null;
        this.gatewayPingTimer = null;

        // Pre-allocated static path buffers and wire templates
        this.pathPrefix = '/api/trade-api/trader-cabinet-pwa/payouts/';
        this.pathSuffix = '/accept';

        // Real-Time Cabinet Protection & Non-Blocking Simultaneous Order Handling
        this.simultaneousCooldownUntil = 0;
        this.activeProcessingCount = 0;
        this.maxProcessingCap = Math.max(1, Math.min(3, Number(config.maxProcessingCap || 3))); // Strict Max 3 Cap in PROCESSING
        this._cabinetPollTimer = null;
        this.lastClaimDispatchTime = 0;

        // 🛡️ 1-Minute Anti-Velocity Pacer Guard (Strictly 1 entry per minute to prevent burst flags)
        this.minutePaceCooldownEnabled = typeof config.minutePaceCooldownEnabled === 'boolean' ? config.minutePaceCooldownEnabled : true;
        this.minutePaceDurationMs = Number(config.minutePaceDurationMs || 60000); // 60s cooldown per win
        this.minutePaceUntil = 0;

        // Periodic live pacer & status countdown broadcaster (1Hz)
        this.pacerBroadcastTimer = setInterval(() => {
            if (!this.sseClients || this.sseClients.size === 0) return;
            const now = Date.now();
            const isPacing = this.minutePaceUntil > now;
            const remaining = isPacing ? Math.ceil((this.minutePaceUntil - now) / 1000) : 0;
            this.broadcastSse({
                type: 'PACER_TICK',
                active: isPacing,
                remainingSec: remaining,
                activeProcessingCount: this.activeProcessingCount,
                maxProcessingCap: this.maxProcessingCap
            });
        }, 1000);
    }

    // Backwards compatibility getter/setter
    get h2Client() {
        return this.getHealthyH2Client();
    }
    set h2Client(val) {
        this.h2Pool[0] = val;
    }

    loadPersistentState() {
        try {
            if (fs.existsSync(this.stateFilePath)) {
                const raw = fs.readFileSync(this.stateFilePath, 'utf8');
                const state = JSON.parse(raw);
                const today = new Date().toISOString().slice(0, 10);
                if (state.date === today) {
                    if (state.accounts && typeof state.accounts === 'object') {
                        this.accountStats = state.accounts;
                    }
                    if (state.lastAccountUser) {
                        this.lastAccountUser = state.lastAccountUser;
                    }
                    const activeUser = this.username || this.lastAccountUser;
                    if (activeUser && this.accountStats[activeUser]) {
                        const acc = this.accountStats[activeUser];
                        this.claimsToday = Number(acc.claimsToday || 0);
                        this.totalFiatClaimed = Number(acc.totalFiatClaimed || 0);
                        if (Array.isArray(acc.claimedIds)) {
                            acc.claimedIds.forEach(id => this.claimedIds.add(id));
                        }
                    } else if (!activeUser && !state.accounts) {
                        this.claimsToday = Number(state.claimsToday || 0);
                        this.totalFiatClaimed = Number(state.totalFiatClaimed || 0);
                        if (Array.isArray(state.claimedIds)) {
                            state.claimedIds.forEach(id => this.claimedIds.add(id));
                        }
                    } else {
                        this.claimsToday = 0;
                        this.totalFiatClaimed = 0;
                    }
                    if (Array.isArray(state.failedIds)) {
                        const now = Date.now();
                        state.failedIds.forEach(([id, exp]) => {
                            if (exp > now) this.failedIds.set(id, exp);
                        });
                    }
                    this.log('STATE:RESTORE', `Recovered persisted state for ${today} (user: ${activeUser || 'none'}): ${this.claimsToday} claims, ₹${this.totalFiatClaimed.toLocaleString()} volume.`);
                } else {
                    this.log('STATE:RESET', `New trading day detected (${today}): Resetting daily volume quota counters.`);
                    this.accountStats = {};
                    this.claimsToday = 0;
                    this.totalFiatClaimed = 0;
                    this.savePersistentState();
                }
            }
        } catch (e) {
            this.log('STATE:WARN', `State restore notice: ${e.message}`);
        }
    }

    savePersistentState() {
        try {
            const today = new Date().toISOString().slice(0, 10);
            const activeUser = this.username || this.lastAccountUser;
            if (activeUser) {
                this.accountStats[activeUser] = {
                    claimsToday: this.claimsToday,
                    totalFiatClaimed: this.totalFiatClaimed,
                    claimedIds: Array.from(this.claimedIds).slice(-100)
                };
            }
            const state = {
                date: today,
                lastAccountUser: this.username || this.lastAccountUser || null,
                accounts: this.accountStats,
                claimsToday: this.claimsToday,
                totalFiatClaimed: this.totalFiatClaimed,
                claimedIds: Array.from(this.claimedIds).slice(-100),
                failedIds: Array.from(this.failedIds.entries()).filter(([_, exp]) => exp > Date.now()),
                updatedAt: new Date().toISOString()
            };
            const tmpPath = `${this.stateFilePath}.tmp`;
            fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
            fs.renameSync(tmpPath, this.stateFilePath);
        } catch { }
    }

    broadcastSse(data) {
        if (!this.sseClients || this.sseClients.size === 0) return;
        const payload = `data: ${JSON.stringify(data)}\n\n`;
        for (const res of this.sseClients) {
            try {
                if (res.writableEnded || res.destroyed) {
                    this.sseClients.delete(res);
                } else {
                    res.write(payload);
                }
            } catch {
                this.sseClients.delete(res);
            }
        }
    }

    generateGaussianJitter(fiatAmount = 0) {
        // ⚡ Lowest MS Latency Fast-Path: Zero artificial delay if jitter disabled or locked to min
        if (!this.humanJitterEnabled || this.jitterMinMs >= this.jitterMaxMs) {
            return this.jitterMinMs;
        }
        let u = 0, v = 0;
        while (u === 0) u = Math.random();
        while (v === 0) v = Math.random();
        const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
        const mean = (this.jitterMinMs + this.jitterMaxMs) / 2;
        const stdDev = 8.0;
        const delay = Math.round(mean + z * stdDev);
        return Math.max(this.jitterMinMs, Math.min(this.jitterMaxMs, delay));
    }

    validateSequence(reqSeq) {
        if (typeof reqSeq !== 'number') return true;
        if (reqSeq <= this.lastProcessedSeq) {
            return false; // Stale or out-of-order request
        }
        this.lastProcessedSeq = reqSeq;
        return true;
    }

    pivotToNextOrder(contestedId) {
        if (this.isPaused || this.inFlight.size > 0) return;
        const currentEpoch = this.engineEpoch;
        const now = Date.now();
        for (const [id, ord] of this.recentOrders.entries()) {
            if (now - ord.timestamp > 12000) {
                this.recentOrders.delete(id);
                continue;
            }
            if (id === contestedId || this.claimedIds.has(id) || this.inFlight.has(id) || this.failedIds.has(id)) continue;
            if (ord.fiatAmount >= this.minAmount && ord.fiatAmount <= this.maxAmount) {
                // Cancel pending reprobe on contestedId to prevent dual claim load
                if (this.reprobeTimers.has(contestedId)) {
                    clearTimeout(this.reprobeTimers.get(contestedId));
                    this.reprobeTimers.delete(contestedId);
                    this.debounceAttempts.delete(contestedId);
                }
                this.log('CLAIM:PIVOT', `⚡ Instant Race Pivot: Contested order bypassed, snapping to backup ${id.slice(0, 8)} (₹${ord.fiatAmount}) [Epoch ${currentEpoch}]`);
                this.dispatchClaimSingleBuffer(id, ord.fiatAmount, currentEpoch);
                break;
            }
        }
    }

    pauseEngine(reason = 'MANUAL_STOP') {
        this.isPaused = true;
        this.leaseExpiresAt = 0; // Revoke active lease immediately

        for (const timer of this.reprobeTimers.values()) {
            try { clearTimeout(timer); } catch { }
        }
        this.reprobeTimers.clear();
        this.debounceAttempts.clear();

        for (const timer of this.pendingJitterTimers) {
            try { clearTimeout(timer); } catch { }
        }
        this.pendingJitterTimers.clear();

        // Quarantine active in-flight claims instead of blind clearing so late responses can be reconciled
        for (const orderId of this.inFlight) {
            this.quarantinedInFlight.set(orderId, {
                pausedAt: performance.now(),
                epoch: this.engineEpoch
            });
        }
        this.inFlight.clear();

        this.recentOrders.clear();
        this.minutePaceUntil = 0;
        this.stopHybridPolling();

        this.log('ENGINE:PAUSE', `🛑 HARD STOP: Engine paused (${reason}) [Epoch ${this.engineEpoch}]. All timers, queues, and wire dispatches frozen immediately.`);
        this.broadcastSse({ type: 'ENGINE_STATE', isPaused: true, reason, epoch: this.engineEpoch });
    }

    resumeEngine(clientSeq = null, autonomous = null) {
        if (clientSeq !== null && !this.validateSequence(clientSeq)) {
            return false;
        }
        if (typeof autonomous === 'boolean') {
            this.autonomousMode = autonomous;
        }
        this.isPaused = false;
        this.engineEpoch += 1; // Monotonic fencing token increment on every ARM transition
        this.leaseExpiresAt = this.autonomousMode ? Infinity : (performance.now() + this.LEASE_TTL_MS);
        this.consecutiveErrors = 0;
        this.sessionWinsCount = 0; // Fresh 3-payout session budget
        this.startHybridPolling();
        this.log('ENGINE:RESUME', `▶ ENGINE ARMED: Resumed active wire sniping (Epoch ${this.engineEpoch}, Mode: ${this.autonomousMode ? 'Autonomous Cloud 24/7' : `Leased ${this.LEASE_TTL_MS}ms`}, Auto-Stop: 3 Wins).`);
        this.broadcastSse({ type: 'ENGINE_STATE', isPaused: false, epoch: this.engineEpoch, autonomousMode: this.autonomousMode });
        return true;
    }

    handleHeartbeat(clientEpoch) {
        if (this.isPaused) {
            return { ok: false, status: 409, error: 'Engine paused', isPaused: true, epoch: this.engineEpoch };
        }
        this.leaseExpiresAt = this.autonomousMode ? Infinity : (performance.now() + this.LEASE_TTL_MS);
        return {
            ok: true,
            status: 200,
            isPaused: false,
            epoch: this.engineEpoch,
            remainingMs: this.autonomousMode ? 999999 : this.LEASE_TTL_MS,
            autonomousMode: this.autonomousMode
        };
    }

    log(category, message, meta = null) {
        const now = new Date();
        const timeStr = now.toLocaleTimeString([], { hour12: false }) + '.' + String(now.getMilliseconds()).padStart(3, '0');
        const logEvent = { timestamp: timeStr, category, message, meta };
        console.log(`[${timeStr}] [${category}] ${message}`, meta ? JSON.stringify(meta) : '');

        // Broadcast to connected SSE clients
        this.broadcastSse({ type: 'LOG', event: logEvent });
    }

    detect2FaChallenge(data) {
        if (!data) return false;
        if (typeof data === 'string') {
            const s = data.toLowerCase();
            return s.includes('2fa') || s.includes('totp') || s.includes('two-factor') || s.includes('two_factor') || s.includes('otp') || s.includes('mfa');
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
        if (step.includes('2fa') || step.includes('totp') || step.includes('otp') || step.includes('mfa') || step.includes('challenge')) return true;

        const err = String(data.error || data.message || data.msg || '').toLowerCase();
        if (err.includes('2fa') || err.includes('totp') || err.includes('two-factor') || err.includes('two_factor') || err.includes('authenticator') || err.includes('otp') || err.includes('mfa')) return true;

        for (const key of ['data', 'result', 'response', 'payload', 'user', 'session']) {
            if (data[key] && typeof data[key] === 'object' && this.detect2FaChallenge(data[key])) {
                return true;
            }
        }

        try {
            const str = JSON.stringify(data).toLowerCase();
            if ((str.includes('2fa') || str.includes('totp') || str.includes('two-factor') || str.includes('two_factor') || str.includes('otp')) && !str.includes('eyjhb')) {
                return true;
            }
        } catch { }

        return false;
    }

    extractTokenFromResponse(data, headers) {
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
            if (match && match[1]) return match[1].trim();
        }

        if (headers) {
            const authHeader = typeof headers.get === 'function'
                ? (headers.get('authorization') || headers.get('x-auth-token') || headers.get('token') || headers.get('id_token'))
                : (headers['authorization'] || headers['x-auth-token'] || headers['token'] || headers['id_token']);
            if (authHeader && typeof authHeader === 'string') {
                const match = authHeader.match(/(?:Bearer\s+)?([A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+)/i);
                if (match && match[1]) return match[1].trim();
            }
            const cookieHeader = typeof headers.get === 'function' ? headers.get('set-cookie') : headers['set-cookie'];
            if (cookieHeader) {
                const str = typeof cookieHeader === 'string' ? cookieHeader : JSON.stringify(cookieHeader);
                const match = str.match(/([A-Za-z0-9-_=]{20,}\.[A-Za-z0-9-_=]{20,}\.[A-Za-z0-9-_=]{20,})/);
                if (match && match[1]) return match[1].trim();
            }
        }

        return null;
    }

    /**
     * Direct login using username + password (and optional 2FA code)
     */
    async directLogin() {
        if (!this.username || !this.password) {
            if (this.token) {
                this.tokenExpiry = this.extractTokenExpiry(this.token);
                this.log('AUTH', 'Using static P2P_TOKEN from environment');
                return true;
            }
            this.lastAuthError = 'No credentials provided. Set P2P_USERNAME and P2P_PASSWORD or P2P_TOKEN.';
            this.log('AUTH:ERROR', this.lastAuthError);
            return false;
        }

        this.lastAuthError = null;
        this.log('AUTH:LOGIN', `Authenticating with exchange as ${this.username}...`);
        try {
            const url = `${this.targetOrigin}/api/login`;
            const body = {
                username: this.username.trim(),
                password: this.password
            };
            if (this.totpCode) {
                const cleanCode = String(this.totpCode).trim();
                body.code = cleanCode;
                body.totp = cleanCode;
                body.totpCode = cleanCode;
                body.twoFactorCode = cleanCode;
                body.two_factor_code = cleanCode;
                body.otp = cleanCode;
                body.twoFactor = cleanCode;
                body.twofa = cleanCode;
                body.twoFa = cleanCode;
                body.authCode = cleanCode;
                body.verificationCode = cleanCode;
                body.googleCode = cleanCode;
                body.secondPassword = cleanCode;
                body.mfaCode = cleanCode;
            }

            const res = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json, text/plain, */*',
                    'Origin': this.targetOrigin,
                    'Referer': `${this.targetOrigin}/login`,
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
                    'sec-ch-ua-mobile': '?0',
                    'sec-ch-ua-platform': '"Windows"',
                    'sec-fetch-dest': 'empty',
                    'sec-fetch-mode': 'cors',
                    'sec-fetch-site': 'same-origin',
                    'accept-language': 'en-US,en;q=0.9'
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(10000)
            });

            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                const is2FaErr = this.detect2FaChallenge(data);
                if (is2FaErr) {
                    this.lastAuthError = this.totpCode
                        ? 'Two-factor authentication code incorrect or expired. Please check your authenticator app and enter the current 6-digit code.'
                        : 'Two-factor authentication (2FA) is required on this account. Please enter your 6-digit TOTP code in the 2FA field.';
                    this.log('AUTH:2FA_REQUIRED', this.lastAuthError);
                    this.broadcastSse({
                        type: 'LOG',
                        event: {
                            timestamp: new Date().toLocaleTimeString([], { hour12: false }),
                            category: 'AUTH:2FA_REQUIRED',
                            message: this.lastAuthError
                        }
                    });
                    return false;
                }
                this.lastAuthError = data.message || data.error || `Direct login failed (HTTP ${res.status})`;
                this.log('AUTH:FAIL', `Direct login failed (HTTP ${res.status}): ${this.lastAuthError}`);
                return false;
            }

            const is2Fa = this.detect2FaChallenge(data);
            if (is2Fa) {
                this.lastAuthError = this.totpCode
                    ? 'Two-factor authentication code incorrect or expired. Please check your authenticator app and enter the current 6-digit code.'
                    : 'Two-factor authentication (2FA) required. Please enter your 6-digit TOTP code.';
                this.log('AUTH:2FA_REQUIRED', this.lastAuthError);
                this.broadcastSse({
                    type: 'LOG',
                    event: {
                        timestamp: new Date().toLocaleTimeString([], { hour12: false }),
                        category: 'AUTH:2FA_REQUIRED',
                        message: this.lastAuthError
                    }
                });
                return false;
            }

            const token = this.extractTokenFromResponse(data, res.headers);
            if (!token) {
                this.lastAuthError = data.message || data.error || 'Authentication succeeded but no token was returned. If 2FA is enabled, please enter your 6-digit TOTP code.';
                this.log('AUTH:FAIL', this.lastAuthError, data);
                return false;
            }

            this.token = token;
            this.tokenExpiry = this.extractTokenExpiry(token);
            this.lastAuthError = null;
            this.log('AUTH:SUCCESS', `🎉 Logged in successfully! Token valid until ${new Date(this.tokenExpiry).toLocaleTimeString()}`);

            this.scheduleTokenRenewal();
            this.initWebSocket();
            this.prewarmHpackTable();
            return true;
        } catch (err) {
            this.lastAuthError = `Login network error: ${err.message}`;
            this.log('AUTH:EXCEPTION', this.lastAuthError);
            return false;
        }
    }

    extractTokenExpiry(token) {
        try {
            const parts = token.split('.');
            if (parts.length >= 2) {
                const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
                if (payload.exp) {
                    return typeof payload.exp === 'number' ? payload.exp * 1000 : Date.parse(payload.exp);
                } else if (payload.expires) {
                    const clean = typeof payload.expires === 'string' ? payload.expires.replace(/\[.*\]/, '') : payload.expires;
                    const parsedExp = Date.parse(clean);
                    if (parsedExp && !isNaN(parsedExp)) return parsedExp;
                }
            }
        } catch { }
        // Default 1 hour fallback
        return Date.now() + 3600000;
    }

    /**
     * Proactive Overlapping Dual-Token Renewal (15 minutes early)
     */
    scheduleTokenRenewal() {
        clearTimeout(this.renewalTimer);
        if (!this.username || !this.password) return;

        const timeUntilExpiry = this.tokenExpiry - Date.now();
        // Proactive refresh 15 minutes before expiry (or 10 seconds if already expiring)
        const renewInMs = Math.max(10000, timeUntilExpiry - (15 * 60 * 1000));
        this.log('AUTH:RENEW', `Early auto-renewal scheduled in ${(renewInMs / 1000 / 60).toFixed(1)} minutes (15m safety margin)`);

        this.renewalTimer = setTimeout(async () => {
            this.log('AUTH:RENEW', 'Initiating overlapping dual-token auto-renewal...');
            await this.renewTokenOverlapping();
        }, renewInMs);
    }

    async renewTokenOverlapping() {
        try {
            const url = `${this.targetOrigin}/api/login`;
            const body = {
                username: this.username.trim(),
                password: this.password
            };
            if (this.totpCode) {
                const cleanCode = String(this.totpCode).trim();
                body.code = cleanCode;
                body.totp = cleanCode;
                body.totpCode = cleanCode;
                body.twoFactorCode = cleanCode;
                body.two_factor_code = cleanCode;
                body.otp = cleanCode;
                body.twoFactor = cleanCode;
                body.twofa = cleanCode;
                body.twoFa = cleanCode;
                body.authCode = cleanCode;
                body.verificationCode = cleanCode;
                body.googleCode = cleanCode;
                body.secondPassword = cleanCode;
                body.mfaCode = cleanCode;
            }

            const res = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json, text/plain, */*',
                    'Origin': this.targetOrigin,
                    'Referer': `${this.targetOrigin}/login`,
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
                    'sec-ch-ua-mobile': '?0',
                    'sec-ch-ua-platform': '"Windows"',
                    'sec-fetch-dest': 'empty',
                    'sec-fetch-mode': 'cors',
                    'sec-fetch-site': 'same-origin',
                    'accept-language': 'en-US,en;q=0.9'
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(10000)
            });

            const data = await res.json().catch(() => ({}));
            const newToken = this.extractTokenFromResponse(data, res.headers);
            if (!res.ok || !newToken) {
                this.log('AUTH:WARN', `Early renewal attempt failed (status: ${res.status}).`, data);
                if (res.status === 401 || res.status === 417 || res.status === 403 || res.status === 400) {
                    this.log('AUTH:ABORT', `Authentication invalid (${res.status}). Aborting auto-renewal to protect account. Fresh login required.`);
                    this.broadcastSse({ type: 'AUTH_EXPIRED', status: res.status });
                    return false;
                }
                this.renewalTimer = setTimeout(() => this.renewTokenOverlapping(), 120000);
                return false;
            }

            // ⚡ HOT-SWAP TOKEN SEAMLESSLY (login endpoint already confirmed validity)
            this.token = newToken;
            this.tokenExpiry = this.extractTokenExpiry(newToken);
            this.log('AUTH:SUCCESS', `🔄 Overlapping Token Hot-Swap Successful! New token valid until ${new Date(this.tokenExpiry).toLocaleTimeString()}`);

            // Pre-warm dynamic table on both pool sockets with new token
            this.prewarmHpackTable();
            this.broadcastSse({
                type: 'TOKEN_RENEWED',
                tokenExpires: new Date(this.tokenExpiry).toISOString()
            });

            // Schedule next renewal 15 minutes before the new expiry
            this.scheduleTokenRenewal();
            return true;
        } catch (err) {
            this.log('AUTH:EXCEPTION', `Renewal exception: ${err.message}. Retrying in 2m...`);
            this.renewalTimer = setTimeout(() => this.renewTokenOverlapping(), 120000);
            return false;
        }
    }

    /**
     * Initializes Dual HTTP/2 Socket Pool (0-RTT High Availability)
     */
    initHttp2Pool() {
        this.initHttp2Session(0);
        this.initHttp2Session(1);
        this.initHttp2Session(2); // Third socket: burst-claim resilience
    }

    initHttp2Session(slot = 0) {
        try {
            if (this.h2Pool[slot] && !this.h2Pool[slot].destroyed) {
                try { this.h2Pool[slot].destroy(); } catch { }
            }

            this.log('H2:CONNECT', `Establishing persistent HTTP/2 socket [Pool-${slot}] to ${this.targetOrigin}`);
            const client = http2.connect(this.targetOrigin, {
                settings: {
                    enablePush: false,
                    maxConcurrentStreams: 100,
                    initialWindowSize: 2097152,
                    maxFrameSize: 16384
                },
                minVersion: 'TLSv1.3',
                maxVersion: 'TLSv1.3',
                ciphers: 'TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384'
            });

            this.h2Pool[slot] = client;

            client.on('connect', () => {
                this.log('H2:READY', `HTTP/2 socket [Pool-${slot}] TLS 1.3 multiplexed stream active (0-RTT warmed, TCP_NODELAY enabled)`);
                if (!client.destroyed) {
                    client.ping((err, duration) => {
                        if (!err && typeof duration === 'number') {
                            const ping = Math.round(duration);
                            this.gatewayPingMs = ping;
                            const wasAdaptive = this.adaptiveLatencyMode;
                            this.adaptiveLatencyMode = ping > 80;
                            if (wasAdaptive !== this.adaptiveLatencyMode) {
                                this.log(
                                    'LATENCY:MODE',
                                    this.humanJitterEnabled
                                        ? `🛡️ Antiban Guard ACTIVE: Gaussian reflex jitter (${this.jitterMinMs}–${this.jitterMaxMs}ms). Pure Wire RTT: ${ping}ms.`
                                        : `⚡ Pure Zero-RTT Mode ACTIVE. Pure Wire RTT: ${ping}ms.`
                                );
                                this.broadcastSse({ type: 'ADAPTIVE_MODE', active: this.adaptiveLatencyMode, pingMs: ping, humanJitterEnabled: this.humanJitterEnabled });
                            }
                            this.broadcastSse({ type: 'GATEWAY_PING', pingMs: ping });
                            this.log('H2:PING', `⚡ Pure Wire Transport RTT [Pool-${slot}]: ${ping}ms`);
                        }
                    });
                }
                this.prewarmHpackTable(slot);
            });

            client.on('error', (err) => {
                this.log('H2:ERROR', `HTTP/2 socket [Pool-${slot}] error: ${err.message}`);
                clearTimeout(this.h2PoolReconnectTimers[slot]);
                this.h2PoolReconnectTimers[slot] = setTimeout(() => this.initHttp2Session(slot), 1200);
            });

            client.on('close', () => {
                clearInterval(this.h2PoolPingTimers[slot]);
                if (this.h2Pool[slot] !== client) return; // Stale client handler guard: prevents duplicate reconnect churn
                this.log('H2:CLOSE', `HTTP/2 socket [Pool-${slot}] disconnected. Reconnecting in 1.2s...`);
                clearTimeout(this.h2PoolReconnectTimers[slot]);
                this.h2PoolReconnectTimers[slot] = setTimeout(() => this.initHttp2Session(slot), 1200);
            });

            // Keepalive PING frames every 25 seconds (RFC 7540 keepalive - zero API/server load)
            clearInterval(this.h2PoolPingTimers[slot]);
            this.h2PoolPingTimers[slot] = setInterval(() => {
                if (client && !client.destroyed) {
                    client.ping((err, duration) => {
                        if (!err && typeof duration === 'number') {
                            const ping = Math.round(duration);
                            this.gatewayPingMs = ping;
                            const wasAdaptive = this.adaptiveLatencyMode;
                            this.adaptiveLatencyMode = ping > 80;
                            if (wasAdaptive !== this.adaptiveLatencyMode) {
                                this.log(
                                    'LATENCY:MODE',
                                    this.humanJitterEnabled
                                        ? `🛡️ Antiban Guard ACTIVE: Gaussian reflex jitter (${this.jitterMinMs}–${this.jitterMaxMs}ms). Pure Wire RTT: ${ping}ms.`
                                        : `⚡ Pure Zero-RTT Mode ACTIVE. Pure Wire RTT: ${ping}ms.`
                                );
                                this.broadcastSse({ type: 'ADAPTIVE_MODE', active: this.adaptiveLatencyMode, pingMs: ping, humanJitterEnabled: this.humanJitterEnabled });
                            }
                            this.broadcastSse({ type: 'GATEWAY_PING', pingMs: ping });
                        }
                    });
                }
            }, 25000);

        } catch (e) {
            this.log('H2:FATAL', `Failed to initialize HTTP/2 socket [Pool-${slot}]: ${e.message}`);
        }
    }

    getHealthyH2Client() {
        const alive = this.h2Pool
            .map((c, i) => ({ c, i }))
            .filter(({ c }) => c && !c.destroyed && !c.closed);

        if (alive.length === 0) {
            // All sockets closed: emergency reconnect
            this.initHttp2Pool();
            return this.h2Pool[0];
        }

        // Round-robin across all healthy sockets
        this.h2PoolIndex = (this.h2PoolIndex + 1) % alive.length;
        return alive[this.h2PoolIndex % alive.length].c;
    }

    /**
     * Pre-warms the HTTP/2 HPACK dynamic table on Cloudflare Edge
     */
    /**
     * Pre-warms HTTP/2 socket connection with ping frames (zero DB/API load on exchange)
     */
    prewarmHpackTable(slot = null) {
        if (!this.token) return;
        const targets = slot === null ? [0, 1, 2] : [slot];
        for (const s of targets) {
            const client = this.h2Pool[s];
            if (!client || client.destroyed) continue;
            try {
                client.ping((err, duration) => {
                    if (!err && typeof duration === 'number') {
                        this.log('H2:WARMED', `HTTP/2 socket [Pool-${s}] verified active (0-RTT ping: ${Math.round(duration)}ms)`);
                    }
                });
            } catch { }
        }
    }

    /**
     * Passive cabinet verification (PERMANENTLY DECOMMISSIONED)
     * Exchange cabinet /payouts/counts probing causes account bans and server load warnings.
     * Concurrency is now tracked 100% in-memory with zero network traffic.
     */
    async verifyCabinetActiveOrders() {
        return Promise.resolve();
    }

    /**
     * High-Frequency Single-Buffer Coalesced Claim Dispatch
     */
    dispatchClaimSingleBuffer(orderId, fiatAmount, capturedEpoch = null) {
        // 🛡️ Hard Invariant at Wire Boundary: validate paused state, epoch fencing token, and monotonic lease
        if (this.isPaused || (capturedEpoch !== null && capturedEpoch !== undefined && capturedEpoch !== this.engineEpoch)) {
            this.log('WIRE:ABORTED', `Blocked stale claim dispatch for ${orderId ? orderId.slice(0, 8) : 'order'} (paused=${this.isPaused}, epoch=${capturedEpoch}/${this.engineEpoch})`);
            return false;
        }
        if (!this.autonomousMode && performance.now() > this.leaseExpiresAt) {
            this.pauseEngine('LEASE_EXPIRED_FAILSAFE');
            this.log('WIRE:ABORTED', `Blocked claim dispatch for ${orderId ? orderId.slice(0, 8) : 'order'} (No active lease or expired)`);
            return false;
        }

        // Stealth Micro-Break Guard
        if (this.humanMicroBreaksEnabled && Date.now() < this.microBreakUntil) {
            const waitSec = Math.ceil((this.microBreakUntil - Date.now()) / 1000);
            this.log('STEALTH:REST', `Skipping claim for ${orderId ? orderId.slice(0, 8) : 'order'}: Natural human micro-break active (${waitSec}s remaining).`);
            return;
        }

        // 🛡️ 1-Minute Anti-Velocity Burst Guard (Strictly 1 entry per minute to prevent flags)
        if (this.minutePaceCooldownEnabled && Date.now() < this.minutePaceUntil) {
            const waitSec = Math.ceil((this.minutePaceUntil - Date.now()) / 1000);
            this.log('PACE:HOLD', `⏳ 1-Minute Anti-Velocity Cooldown Active (${waitSec}s remaining). Skipping claim on ${orderId.slice(0, 8)} to prevent same-minute velocity flags.`);
            return;
        }

        // 🛡️ Exchange Simultaneous Limit Guard: Cooling after 424 to let active processing order settle
        if (Date.now() < this.simultaneousCooldownUntil) {
            const waitSec = Math.ceil((this.simultaneousCooldownUntil - Date.now()) / 1000);
            this.log('SIMULTANEOUS:HOLD', `⏳ Exchange simultaneous limit cooldown (${waitSec}s remaining). Active order in processing.`);
            return;
        }

        // 🛡️ Active Processing Cap: Prevent overloading trader cabinet (> maxProcessingCap)
        if (this.activeProcessingCount >= this.maxProcessingCap) {
            this.log('CLAIM:CAP_HOLD', `Active orders in PROCESSING (${this.activeProcessingCount}/${this.maxProcessingCap}) at cap limit. Holding claim on ${orderId ? orderId.slice(0, 8) : 'order'}.`);
            return false;
        }

        // 🛡️ Daily Fiat Quota Guard: Synchronously block claims if quota is reached
        if (this.dailyQuotaAmount > 0 && this.totalFiatClaimed >= this.dailyQuotaAmount) {
            this.pauseEngine('QUOTA_REACHED');
            this.log('CLAIM:QUOTA_HOLD', `🛑 Daily fiat quota reached (₹${this.totalFiatClaimed}/₹${this.dailyQuotaAmount}). Holding claims.`);
            return false;
        }

        // 🛡️ Session Win Limit: Stop cleanly after reaching maxSessionWins (default 3, 0 = unlimited)
        if (this.maxSessionWins > 0 && this.sessionWinsCount >= this.maxSessionWins) {
            this.pauseEngine(`AUTO_STOP_${this.maxSessionWins}_WINS`);
            this.log('CLAIM:HOLD', `🏆 Session limit reached (${this.sessionWinsCount}/${this.maxSessionWins} wins). Holding claims.`);
            return;
        }

        if (!orderId || typeof orderId !== 'string' || orderId.length < 8) return;
        if (this.claimedIds.has(orderId)) return;

        // ⚡ Socket Pool Flight Gate: Allow up to 3 parallel in-flight claims (one per HTTP/2 socket)
        if (this.inFlight.size >= this.h2Pool.length && !this.inFlight.has(orderId)) {
            this.log('CLAIM:GATE', `All ${this.h2Pool.length} HTTP/2 sockets busy in-flight. Dropping concurrent claim on ${orderId.slice(0, 8)}.`);
            return;
        }

        // Rate-limit consecutive dispatches to prevent microsecond bursts from tripping 424
        const nowMs = Date.now();
        if (nowMs - (this.lastClaimDispatchTime || 0) < 100) {
            this.log('CLAIM:BURST_DROP', `Dropping burst dispatch on ${orderId.slice(0, 8)} (${nowMs - this.lastClaimDispatchTime}ms since last claim) to prevent 424 collision.`);
            return;
        }
        this.lastClaimDispatchTime = nowMs;

        const expiry = this.failedIds.get(orderId);
        if (expiry && Date.now() < expiry) return;

        this.inFlight.add(orderId);
        const t0 = performance.now();
        this.log('CLAIM:DISPATCH', `⚡ WIRE DISPATCH for ${orderId.slice(0, 8)} (₹${fiatAmount}) [Epoch ${this.engineEpoch}]`);

        const path = `${this.pathPrefix}${orderId}${this.pathSuffix}`;

        try {
            const targetClient = this.getHealthyH2Client();
            if (!targetClient || targetClient.destroyed) {
                this.initHttp2Pool();
            }
            const client = (targetClient && !targetClient.destroyed) ? targetClient : this.h2Pool[0];
            if (!client || client.destroyed) {
                this.inFlight.delete(orderId);
                this.log('CLAIM:RETRY', `HTTP/2 pool not ready. Re-queuing order ${orderId.slice(0, 8)} in 500ms`);
                const retryEpoch = this.engineEpoch;
                const retryTimer = setTimeout(() => {
                    this.pendingJitterTimers.delete(retryTimer);
                    if (!this.isPaused && this.engineEpoch === retryEpoch && !this.claimedIds.has(orderId)) {
                        this.dispatchClaimSingleBuffer(orderId, fiatAmount, retryEpoch);
                    }
                }, 500);
                this.pendingJitterTimers.add(retryTimer);
                return;
            }

            // Single-Buffer Coalescing: send headers with endStream = false, then immediately write '{}' with endStream = true
            const req = client.request({
                ':method': 'POST',
                ':path': path,
                'authorization': `Bearer ${this.token}`,
                'content-type': 'application/json',
                'content-length': '2',
                'accept': 'application/json, text/plain, */*',
                'accept-language': 'en-US,en;q=0.9',
                'origin': this.targetOrigin,
                'referer': `${this.targetOrigin}/pwa/app/buy`,
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
                'sec-ch-ua-mobile': '?0',
                'sec-ch-ua-platform': '"Windows"',
                'sec-fetch-dest': 'empty',
                'sec-fetch-mode': 'cors',
                'sec-fetch-site': 'same-origin',
                'priority': 'u=1, i'
            }, { endStream: false });

            let isTimedOut = false;
            // ⚡ HTTP/2 Stream Timeout Guard: prevents TCP / Edge stalls from blocking the socket
            req.setTimeout(2000, () => {
                isTimedOut = true;
                this.log('H2:TIMEOUT', `⚠️ Claim stream timed out (>2000ms) on ${orderId.slice(0, 8)}. Aborting.`);
                try { req.close(http2.constants.NGHTTP2_CANCEL); } catch { }
                this.inFlight.delete(orderId);
                this.quarantinedInFlight.delete(orderId);
                this.failedIds.set(orderId, Date.now() + 60000);
                // Non-blocking timeout recovery: recycle H2 pool (engine remains ACTIVE)
                this.initHttp2Pool();
                this.log('CLAIM:TIMEOUT_RECOVER', `🛡️ Stream timed out on ${orderId.slice(0, 8)}. Recycled HTTP/2 pool (engine remains ACTIVE 🟢).`);
            });

            // Immediate write of the 2-byte body '{}' to ensure single TCP segment delivery
            req.end('{}');

            let responseData = '';
            let statusCode = 0;

            req.on('response', (headers) => {
                statusCode = headers[':status'];
            });

            req.on('data', (chunk) => {
                responseData += chunk;
            });

            req.on('end', () => {
                if (isTimedOut) return;
                const latency = (performance.now() - t0).toFixed(2);
                const wasQuarantined = this.quarantinedInFlight.has(orderId);
                this.inFlight.delete(orderId);
                this.quarantinedInFlight.delete(orderId);

                let body = null;
                try { body = JSON.parse(responseData); } catch { }

                if (statusCode === 200 || statusCode === 201) {
                    if (this.reprobeTimers.has(orderId)) {
                        clearTimeout(this.reprobeTimers.get(orderId));
                        this.reprobeTimers.delete(orderId);
                    }
                    this.debounceAttempts.delete(orderId);
                    this.claimedIds.add(orderId);
                    this.failedIds.delete(orderId);
                    this.recentOrders.delete(orderId);
                    this.claimsToday++;
                    this.sessionWinsCount = (this.sessionWinsCount || 0) + 1;
                    this.totalFiatClaimed += Number(fiatAmount || 0);
                    this.consecutiveErrors = 0;
                    this.consecutiveWins++;
                    this.activeProcessingCount++;

                    // 🛡️ 1-Minute Anti-Velocity Pacer Guard: Strictly 60s gap after every win to protect account & allow settlement
                    if (this.minutePaceCooldownEnabled) {
                        this.minutePaceUntil = Date.now() + (this.minutePaceDurationMs || 60000);
                        this.log('PACE:ENGAGE', `🛡️ Anti-Velocity Guard ENGAGED: 60-second cooldown active until ${new Date(this.minutePaceUntil).toLocaleTimeString()}. Wire claims strictly held.`);
                    }

                    this.savePersistentState();

                    const timeStr = new Date().toLocaleTimeString([], { hour12: false }) + '.' + String(new Date().getMilliseconds()).padStart(3, '0');

                    // 🚨 Post-Stop Settlement Interception:
                    if (wasQuarantined || this.isPaused) {
                        this.log('CLAIM:POST_STOP_WIN', `⚠️ CRITICAL: Order ${orderId.slice(0, 8)} (₹${fiatAmount}) was committed at exchange in-flight while stopping (${latency}ms). Immediate operator reconciliation required!`);
                        this.broadcastSse({
                            type: 'POST_STOP_IN_FLIGHT_WIN',
                            timestamp: timeStr,
                            order: {
                                id: orderId,
                                fiatAmount,
                                latency: Number(latency),
                                time: timeStr
                            },
                            message: `⚠️ IN-FLIGHT WIN ON STOP: Order ${orderId.slice(0, 8)} (₹${fiatAmount}) won during shutdown!`
                        });
                    }

                    this.log('CLAIM:SUCCESS', `🎉 CLAIM WON for ${orderId.slice(0, 8)} (₹${fiatAmount}) in ${latency}ms! [Session Wins: ${this.sessionWinsCount}/${this.maxSessionWins}] Total Today: ₹${this.totalFiatClaimed.toLocaleString()} (${this.claimsToday} claims)`, body);

                    // 🛡️ Automatic Payout Auto-Stop: Strictly in-memory (Zero cabinet / processing probes)
                    if (this.maxSessionWins > 0 && this.sessionWinsCount >= this.maxSessionWins) {
                        this.pauseEngine(`AUTO_STOP_${this.maxSessionWins}_WINS`);
                        this.log('CLAIM:AUTO_STOP', `🏆 Auto-Stop Complete: Reached ${this.sessionWinsCount}/${this.maxSessionWins} payouts won in this session. Engine paused safely.`);
                        this.broadcastSse({
                            type: 'SESSION_WINS_COMPLETE',
                            wins: this.sessionWinsCount,
                            maxWins: this.maxSessionWins,
                            message: `🏆 ${this.sessionWinsCount} payouts won successfully. Engine auto-stopped safely.`
                        });
                    } else if (this.dailyQuotaAmount > 0 && this.totalFiatClaimed >= this.dailyQuotaAmount) {
                        this.pauseEngine('QUOTA_REACHED');
                    } else if (this.autoPauseOnWon) {
                        this.pauseEngine('AUTO_PAUSE_ON_WON');
                    }

                    this.broadcastSse({
                        type: 'CLAIM_SUCCESS',
                        timestamp: timeStr,
                        order: {
                            id: orderId,
                            fiatAmount,
                            latency: Number(latency),
                            time: timeStr
                        },
                        claimsToday: this.claimsToday,
                        totalFiatClaimed: this.totalFiatClaimed
                    });
                } else {
                    // Failure handling: immediately delete from recentOrders so pivot never re-attempts dead order
                    this.recentOrders.delete(orderId);
                    this.consecutiveWins = 0;

                    if (wasQuarantined || this.isPaused) {
                        this.log('CLAIM:QUARANTINE_DROP', `Quarantined claim on ${orderId.slice(0, 8)} finished with status ${statusCode} after stop. Discarding without reprobe.`);
                        return; // Do NOT reprobe or pivot after stop!
                    }

                    const lowerResp = responseData.toLowerCase();
                    const isAuthOrTokenError = statusCode === 401 || statusCode === 403 ||
                        lowerResp.includes('token') || lowerResp.includes('auth') || lowerResp.includes('credential') || lowerResp.includes('unauthorized');

                    const isDebounce = statusCode === 429 && (body?.error === 'ERROR_DEBOUNCE' || responseData.includes('processed'));
                    const isTakenOrClosed = !isAuthOrTokenError && (
                        statusCode === 409 ||
                        body?.error === 'ERROR_PAYOUT_ALREADY_ACCEPTED' ||
                        body?.error === 'ERROR_PAYOUT_NOT_AVAILABLE' ||
                        body?.error === 'ERROR_PAYOUT_ALREADY_TAKEN' ||
                        (statusCode === 400 && (
                            lowerResp.includes('already') ||
                            lowerResp.includes('taken') ||
                            lowerResp.includes('not available') ||
                            lowerResp.includes('accepted') ||
                            lowerResp.includes('closed')
                        ))
                    );

                    if (isDebounce) {
                        const attempts = (this.debounceAttempts.get(orderId) || 0) + 1;
                        this.debounceAttempts.set(orderId, attempts);

                        if (this.reprobeTimers.has(orderId)) {
                            clearTimeout(this.reprobeTimers.get(orderId));
                            this.reprobeTimers.delete(orderId);
                        }

                        if (attempts > this.maxDebounceAttempts) {
                            // 🛑 Hard stop: exceeded max reprobe attempts and still locked. Contention lost to competitor.
                            this.failedIds.set(orderId, Date.now() + 30000);
                            this.debounceAttempts.delete(orderId);
                            this.recentOrders.delete(orderId);
                            this.log('CLAIM:CONTENTION', `⚠️ Mutex contention lost on ${orderId.slice(0, 8)} (${latency}ms) after ${attempts - 1} micro-probes. Abandoning.`);
                            this.broadcastSse({
                                type: 'CLAIM_CONTENTION',
                                order: {
                                    id: orderId,
                                    latency: Number(latency),
                                    isContention: true,
                                    message: `Contention lost on ${orderId.slice(0, 8)} (${latency}ms) — abandoned`
                                }
                            });
                            this.pivotToNextOrder(orderId);
                        } else {
                            // ⚡ Fast Micro-Probe with organic fuzz: Stage 1 ~85ms, Stage 2 ~105ms
                            const organicFuzz = Math.floor(Math.random() * 4); // 0ms - 3ms organic network fuzz
                            const baseDelay = attempts === 1 ? this.reprobeDelayMs : Math.round(this.reprobeDelayMs * 1.25);
                            const delay = Math.max(60, baseDelay + organicFuzz);
                            this.failedIds.set(orderId, Date.now() + delay);
                            this.log('CLAIM:DEBOUNCE', `⏳ Mutex lock active on ${orderId.slice(0, 8)} (${latency}ms). Micro-probe #${attempts} in ${delay}ms...`);
                            this.broadcastSse({
                                type: 'CLAIM_CONTENTION',
                                order: {
                                    id: orderId,
                                    latency: Number(latency),
                                    isContention: true,
                                    message: `Order ${orderId.slice(0, 8)} contested (${latency}ms) — Micro-probe #${attempts} in ${delay}ms`
                                }
                            });

                            const reprobeEpoch = this.engineEpoch;
                            const timer = setTimeout(() => {
                                this.reprobeTimers.delete(orderId);
                                const isFailed = (this.failedIds.get(orderId) || 0) > Date.now() + 1000;
                                if (
                                    !this.isPaused &&
                                    this.engineEpoch === reprobeEpoch &&
                                    !this.claimedIds.has(orderId) &&
                                    !this.inFlight.has(orderId) &&
                                    !isFailed
                                ) {
                                    this.failedIds.delete(orderId); // Clear temporary lock before dispatch so microsecond clock jitter does not drop re-probe!
                                    this.log('CLAIM:REPROBE', `⚡ Mutex micro-probe #${attempts} firing for ${orderId.slice(0, 8)} (₹${fiatAmount}) [Epoch ${reprobeEpoch}]`);
                                    this.dispatchClaimSingleBuffer(orderId, fiatAmount, reprobeEpoch);
                                } else {
                                    this.debounceAttempts.delete(orderId);
                                }
                            }, delay);

                            this.reprobeTimers.set(orderId, timer);
                            this.pivotToNextOrder(orderId);
                        }
                    } else if (isTakenOrClosed) {
                        if (this.reprobeTimers.has(orderId)) {
                            clearTimeout(this.reprobeTimers.get(orderId));
                            this.reprobeTimers.delete(orderId);
                        }
                        this.debounceAttempts.delete(orderId);
                        this.recentOrders.delete(orderId);
                        this.failedIds.set(orderId, Date.now() + 30000);
                        this.log('CLAIM:TAKEN', `⚡ Order ${orderId.slice(0, 8)} won by competitor (${latency}ms).`);
                        this.broadcastSse({
                            type: 'CLAIM_CONTENTION',
                            order: {
                                id: orderId,
                                latency: Number(latency),
                                isContention: true,
                                message: `Order ${orderId.slice(0, 8)} claimed by competitor (${latency}ms)`
                            }
                        });
                        this.pivotToNextOrder(orderId);
                    } else if (statusCode === 423 || responseData.includes('FIRST_N_AMOUNT') || body?.error === 'ERROR_PAYOUT_FIRST_N_AMOUNT_FIAT_EXCEEDED') {
                        // 🛡️ Exchange single-order limit: discard order without tripping error breaker or blocking future orders
                        this.failedIds.set(orderId, Date.now() + 60000);
                        this.log('CLAIM:NOTICE', `Exchange single-order tier reached on ${orderId.slice(0, 8)} (₹${fiatAmount}). Order discarded.`);
                        this.pivotToNextOrder(orderId);
                    } else if (statusCode === 424 || String(body?.message || '').toLowerCase().includes('simultaneous') || responseData.toLowerCase().includes('simultaneous')) {
                        // Discard this specific order and cool down for 15s so wire is not hammered while order processes
                        this.failedIds.set(orderId, Date.now() + 60000);
                        this.simultaneousCooldownUntil = Date.now() + 15000;
                        this.log('CLAIM:LIMIT', `⚠️ Order ${orderId.slice(0, 8)} reported simultaneous limit (${latency}ms). Cooling for 15s to let active processing order settle.`);
                        this.broadcastSse({
                            type: 'SIMULTANEOUS_LIMIT',
                            orderId,
                            cooldownSec: 15,
                            message: `Simultaneous limit on ${orderId.slice(0, 8)} (${latency}ms). Account has active order in processing.`
                        });
                        this.pivotToNextOrder(orderId);
                    } else {
                        // Real system / API / Auth error (e.g. 401 token expired, 403 forbidden, 500 server crash)
                        this.consecutiveErrors++;
                        this.failedIds.set(orderId, Date.now() + 20000);
                        this.log('CLAIM:REJECT', `Claim rejected (${statusCode}, ${latency}ms): ${body?.message || body?.error || 'Rejected'}`);
                        if (isAuthOrTokenError && this.username && this.password) {
                            this.log('AUTH:TRIGGER', '🔄 Token rejection detected on wire. Triggering immediate background re-authentication...');
                            this.renewTokenOverlapping().catch(() => { });
                        }
                    }

                    // Circuit breaker check for consecutive fatal errors
                    if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
                        this.pauseEngine('CONSECUTIVE_ERRORS');
                    }

                    this.savePersistentState();
                }
            });

            req.on('error', (err) => {
                this.inFlight.delete(orderId);
                this.quarantinedInFlight.delete(orderId);
                this.recentOrders.delete(orderId);
                this.consecutiveErrors++;
                this.consecutiveWins = 0;
                this.failedIds.set(orderId, Date.now() + 5000);
                this.log('CLAIM:NET_ERR', `HTTP/2 wire stream error: ${err.message}`);
            });

        } catch (err) {
            this.inFlight.delete(orderId);
            this.quarantinedInFlight.delete(orderId);
            this.consecutiveErrors++;
            this.consecutiveWins = 0;
            this.failedIds.set(orderId, Date.now() + 5000);
            this.log('CLAIM:FATAL', `Dispatch exception: ${err.message}`);
        }
    }

    /**
     * High-Frequency Unified WebSocket Notification Processor
     * Concurrently consumed by both Socket A and Socket B (DRWS race).
     * Whichever socket delivers the frame first claims the order immediately!
     */
    processWebSocketNotification(raw, source = 'A') {
        if (typeof raw !== 'string' || !raw) return;
        this.wsLastMessage = Date.now();

        if (raw === 'ping') {
            try {
                if (source === 'A' && this.wsClient?.readyState === 1) this.wsClient.send('pong');
                if (source === 'B' && this.wsClientB?.readyState === 1) this.wsClientB.send('pong');
            } catch { }
            return;
        }
        if (raw === 'pong') return;

        let payoutId = null;
        let fiatAmount = 0;

        // ⚡ SUB-MICROSECOND FAST-PATH: ASCII Raw Byte Splicing with robust string & key normalization
        if (raw.includes('"NEW"') || raw.includes('PAYOUT') || raw.includes('payout') || raw.includes('"new"')) {
            const idIdx = raw.indexOf('"payoutId":"');
            const altIdIdx = idIdx === -1 ? raw.indexOf('"id":"') : idIdx;
            if (altIdIdx !== -1) {
                const startPos = altIdIdx + (idIdx !== -1 ? 12 : 6);
                const endQuote = raw.indexOf('"', startPos);
                payoutId = endQuote !== -1 ? raw.slice(startPos, endQuote) : raw.slice(startPos, startPos + 36);

                let amtPos = -1;
                let amtOffset = 0;
                const fIdx = raw.indexOf('"fiatAmount":');
                if (fIdx !== -1) {
                    amtPos = fIdx;
                    amtOffset = 13;
                } else {
                    const bIdx = raw.indexOf('"buyAmount":');
                    if (bIdx !== -1) {
                        amtPos = bIdx;
                        amtOffset = 12;
                    } else {
                        const aIdx = raw.indexOf('"amount":');
                        if (aIdx !== -1) {
                            amtPos = aIdx;
                            amtOffset = 9;
                        }
                    }
                }

                if (amtPos !== -1) {
                    const snippet = raw.slice(amtPos + amtOffset, amtPos + amtOffset + 28);
                    const cleaned = snippet.replace(/["':,\s]/g, '').match(/^[-+]?[0-9]*\.?[0-9]+/);
                    if (cleaned) {
                        fiatAmount = parseFloat(cleaned[0]);
                    }
                }
            }
        }

        // Robust Fallback & Competitor Sniffer (handles JSON fallback if fast-path missed or parsed invalid amount)
        if (!payoutId || !fiatAmount || isNaN(fiatAmount) || fiatAmount <= 0) {
            if (raw.includes('payout') || raw.includes('PAYOUT') || raw.includes('"NEW"') || raw.includes('"new"') || raw.includes('order') || raw.includes('ORDER')) {
                try {
                    const parsed = JSON.parse(raw);
                    let d = parsed.data;
                    if (typeof d === 'string') {
                        try { d = JSON.parse(d); } catch { }
                    }
                    if (parsed.type === 'PAYOUT_ACCEPTED_BY_ANOTHER_TRADER') {
                        const takenId = d?.payoutId || d?.id;
                        if (takenId) {
                            if (this.reprobeTimers.has(takenId)) {
                                clearTimeout(this.reprobeTimers.get(takenId));
                                this.reprobeTimers.delete(takenId);
                            }
                            this.debounceAttempts.delete(takenId);

                            // Deduplicate taken event across DRWS twin sockets (only log once per order)
                            if (this.failedIds.has(takenId) && this.failedIds.get(takenId) > Date.now() + 10000) {
                                return;
                            }
                            const recorded = this.recentOrders.get(takenId);
                            let competitorLatency = null;
                            if (recorded) {
                                competitorLatency = Date.now() - recorded.timestamp;
                            }
                            this.failedIds.set(takenId, Date.now() + 60000);
                            this.recentOrders.delete(takenId);
                            this.competitorSpeed = competitorLatency;
                            this.log('WS:TAKEN', `Order ${takenId.slice(0, 8)} taken by competitor ${competitorLatency ? `(~${competitorLatency}ms)` : ''}`);
                            this.broadcastSse({
                                type: 'ORDER_TAKEN',
                                id: takenId,
                                competitorLatency
                            });
                            if (competitorLatency) {
                                this.broadcastSse({
                                    type: 'COMPETITOR_SPEED',
                                    latencyMs: competitorLatency,
                                    id: takenId
                                });
                            }
                            // ⚡ Instant Race Pivot
                            this.pivotToNextOrder(takenId);
                        }
                        return;
                    }

                    // 🛡️ Automatic Settlement Handler: Decouple user intervention when orders complete
                    if (parsed.type === 'PAYOUT_STATUS_CHANGED' ||
                        parsed.type === 'PAYOUT_CONFIRMED' ||
                        parsed.type === 'PAYOUT_COMPLETED' ||
                        parsed.type === 'PAYOUT_CANCELLED' ||
                        parsed.type === 'PAYOUT_REJECTED' ||
                        parsed.type === 'PAYOUT_PAID') {
                        if (this.activeProcessingCount > 0) {
                            this.activeProcessingCount = Math.max(0, this.activeProcessingCount - 1);
                            this.log('CABINET:SETTLED', `Order settled (${parsed.type}). Active processing: ${this.activeProcessingCount}/${this.maxProcessingCap}`);
                            this.broadcastSse({
                                type: 'CABINET_STATUS',
                                processingCount: this.activeProcessingCount,
                                message: `Order settled. ${this.activeProcessingCount} in PROCESSING.`
                            });
                        }
                        return;
                    }

                    const p = d?.payout || d;
                    payoutId = payoutId || d?.payoutId || p?.id || p?.payoutId || d?.id;
                    const fallbackAmt = Number(d?.fiatAmount || p?.fiatAmount || p?.buyAmount || p?.amount || d?.buyAmount || d?.amount || 0);
                    if (fallbackAmt > 0) fiatAmount = fallbackAmt;
                } catch { }
            }
        }

        if (payoutId && fiatAmount > 0) {
            // ⚡ Atomic deduplication ring buffer (kept warm in observation mode even when paused)
            if (this.inFlight.has(payoutId) || this.claimedIds.has(payoutId) || this.quarantinedInFlight.has(payoutId)) return;
            if (this.seenPayoutIds.has(payoutId)) return;
            this.seenPayoutIds.add(payoutId);
            if (this.seenPayoutIds.size > 500) {
                const oldest = this.seenPayoutIds.keys().next().value;
                this.seenPayoutIds.delete(oldest);
            }

            const existing = this.recentOrders.get(payoutId);
            if (existing && Date.now() - existing.timestamp < 2000) {
                return; // Sister socket already triggered jitter timer & broadcast!
            }

            // Track in recent orders memory window
            this.recentOrders.set(payoutId, { id: payoutId, fiatAmount, timestamp: Date.now() });
            if (this.recentOrders.size > 25) {
                const oldest = this.recentOrders.keys().next().value;
                this.recentOrders.delete(oldest);
            }

            const now = new Date();
            const timeStr = now.toLocaleTimeString([], { hour12: false }) + '.' + String(now.getMilliseconds()).padStart(3, '0');
            // Broadcast order to hybrid local terminal (Observation Mode: trader sees live flow even when paused)
            this.broadcastSse({
                type: 'ORDER_NEW',
                timestamp: timeStr,
                order: {
                    id: payoutId,
                    fiatAmount,
                    status: 'NEW',
                    created: now.toISOString(),
                    payMethod: { name: 'DICTIONARY_PAY_METHOD_IMPS' },
                    requisites: { name: 'Verified Trader', accountNumber: 'HFT Wire' }
                }
            });

            // =========================================================================
            // STAGE 2: HARD EXECUTION CIRCUIT BREAKER & INTENTIONAL LOGGING
            // =========================================================================
            if (this.isPaused) {
                this.log('CLAIM:PAUSED', `👁️ [OBSERVATION ONLY] Order ${payoutId.slice(0, 8)} (₹${fiatAmount}) arrived while engine is PAUSED. Click ▶ START ENGINE to arm wire claim!`);
                return;
            }
            if (!this.autonomousMode && performance.now() > this.leaseExpiresAt) {
                this.pauseEngine('LEASE_EXPIRED_FAILSAFE');
                return;
            }
            if ((this.minAmount > 0 && fiatAmount < this.minAmount) ||
                (this.maxAmount < Infinity && fiatAmount > this.maxAmount)) {
                this.log('CLAIM:FILTER', `⏭️ Order ${payoutId.slice(0, 8)} (₹${fiatAmount}) skipped: outside active filter (Min: ₹${this.minAmount}, Max: ₹${this.maxAmount}).`);
                return;
            }

            // 🛡️ Active Processing Cap: Prevent overloading trader cabinet (> maxProcessingCap)
            if (this.activeProcessingCount >= this.maxProcessingCap) {
                this.log('CLAIM:CAP_HOLD', `Active orders in PROCESSING (${this.activeProcessingCount}/${this.maxProcessingCap}) at cap limit. Skipping claim on ${payoutId.slice(0, 8)}.`);
                return;
            }

            // 🛡️ Daily Fiat Quota Guard: Synchronously block claims if quota is reached
            if (this.dailyQuotaAmount > 0 && this.totalFiatClaimed >= this.dailyQuotaAmount) {
                this.pauseEngine('QUOTA_REACHED');
                this.log('CLAIM:QUOTA_HOLD', `🛑 Daily fiat quota reached (₹${this.totalFiatClaimed}/₹${this.dailyQuotaAmount}). Skipping claim.`);
                return;
            }

            // 🛡️ 1-Minute Anti-Velocity Burst Guard: Strictly 1 entry per minute to prevent flags
            if (this.minutePaceCooldownEnabled && Date.now() < this.minutePaceUntil) {
                const waitSec = Math.ceil((this.minutePaceUntil - Date.now()) / 1000);
                this.log('PACE:HOLD', `⏳ 1-Minute Anti-Velocity Cooldown Active (${waitSec}s remaining). Skipping claim on ${payoutId.slice(0, 8)}.`);
                return;
            }

            const currentEpoch = this.engineEpoch;
            const jitter = this.generateGaussianJitter(fiatAmount);

            if (jitter <= 0) {
                // ⚡ ZERO-RTT INSTANT WIRE DISPATCH: Pure wire speed (< 1ms)
                this.log('CLAIM:ZERO_RTT', `⚡ Zero-RTT Wire Claim firing for ${payoutId.slice(0, 8)} (₹${fiatAmount}) [via WS-${source}, Epoch ${currentEpoch}]`);
                this.dispatchClaimSingleBuffer(payoutId, fiatAmount, currentEpoch);
            } else {
                this.log('CLAIM:JITTER', `🛡️ Anti-bot reflex jitter: ${jitter}ms applied before wire claim on ${payoutId.slice(0, 8)} [via WS-${source}, Epoch ${currentEpoch}]`);
                const jitterTimer = setTimeout(() => {
                    this.pendingJitterTimers.delete(jitterTimer);
                    if (this.isPaused || this.engineEpoch !== currentEpoch || this.claimedIds.has(payoutId) || this.inFlight.has(payoutId)) return;
                    const expiry = this.failedIds.get(payoutId);
                    if (expiry && Date.now() < expiry) return;
                    this.dispatchClaimSingleBuffer(payoutId, fiatAmount, currentEpoch);
                }, jitter);
                this.pendingJitterTimers.add(jitterTimer);
            }
        }
    }

    /**
     * Initializes Exchange WebSocket Real-Time Notification Stream
     * DRWS: Dual Redundant WebSocket - both sockets watch same stream.
     * Whichever delivers the frame first wins the execution race!
     */
    initWebSocket() {
        clearTimeout(this.wsReconnectTimer);
        clearTimeout(this.wsLaunchBTimer);
        if (!this.token) {
            this.log('WS:WARN', 'Awaiting token for WebSocket connection');
            return;
        }

        if (typeof NativeWebSocket === 'undefined') {
            this.log('WS:FATAL', 'Global WebSocket is not available. Please run with Node.js 22 or higher.');
            return;
        }

        try {
            if (this.wsClient) {
                const oldWs = this.wsClient;
                this.wsClient = null;
                try {
                    oldWs.onopen = null;
                    oldWs.onmessage = null;
                    oldWs.onerror = null;
                    oldWs.onclose = null;
                    oldWs.close();
                } catch { }
            }

            const wsUrl = `${this.targetOrigin.replace(/^http/, 'ws')}/sock/topic/notification?authorization=${encodeURIComponent(this.token)}`;
            this.log('WS:CONNECT', `Connecting to Push Stream: /sock/topic/notification`);

            this.wsClient = new NativeWebSocket(wsUrl, {
                headers: {
                    'Origin': this.targetOrigin,
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    'Accept-Language': 'en-US,en;q=0.9'
                }
            });

            const currentWs = this.wsClient;

            currentWs.addEventListener('open', () => {
                if (this.wsClient !== currentWs) return;
                this.wsHandshakeFailures = 0;
                this.log('WS:READY', 'Connected to real-time notification push stream');
                this.broadcastSse({ type: 'WS_STATUS', connected: true });

                // Maintain keepalive ping frame
                clearInterval(this.wsPingTimer);
                this.wsPingTimer = setInterval(() => {
                    if (this.wsClient && this.wsClient.readyState === 1) {
                        try { this.wsClient.send('ping'); } catch { }
                    }
                }, 15000);
            });

            currentWs.addEventListener('message', (event) => {
                if (this.wsClient !== currentWs) return;
                this.processWebSocketNotification(event.data, 'A');
            });

            currentWs.addEventListener('close', () => {
                if (this.wsClient !== currentWs) return; // Prevent ghost cascade reconnects from old sockets!
                this.wsClient = null;
                this.log('WS:WARN', 'WebSocket [A] push stream closed. Reconnecting...');
                // Only send disconnected if backup B is also down
                if (!this.wsClientB || this.wsClientB.readyState !== 1) {
                    this.broadcastSse({ type: 'WS_STATUS', connected: false });
                }
                clearInterval(this.wsPingTimer);
                clearTimeout(this.wsReconnectTimer);

                if (this.wsHandshakeFailures >= 2 && this.username && this.password && !this.isReauthenticatingWs) {
                    this.isReauthenticatingWs = true;

                    this.log('WS:AUTH_RENEW', '🔄 Repeated WebSocket handshake failure. Token rejected by exchange. Triggering auto-reauth...');
                    this.directLogin().finally(() => {
                        this.isReauthenticatingWs = false;
                        this.wsHandshakeFailures = 0;
                    });
                    return;
                }

                if (this.token) {
                    const backoffMs = this.wsHandshakeFailures > 0
                        ? Math.min(20000, 1000 * Math.pow(2, Math.min(4, this.wsHandshakeFailures)))
                        : 1000;
                    this.wsReconnectTimer = setTimeout(() => this.initWebSocket(), backoffMs);
                }
            });

            currentWs.addEventListener('error', (err) => {
                if (this.wsClient !== currentWs) return;
                this.wsHandshakeFailures = (this.wsHandshakeFailures || 0) + 1;
                this.log('WS:ERR', `WebSocket [A] transport error: ${err.message || 'Handshake failed'}`);
            });

        } catch (e) {
            this.log('WS:FATAL', `WebSocket [A] initialization failed: ${e.message}`);
        }

        // ⚡ DRWS: Launch Redundant WebSocket B (slight delay to stagger TLS handshakes)
        clearTimeout(this.wsLaunchBTimer);
        this.wsLaunchBTimer = setTimeout(() => this.initWebSocketB(), 800);

        // Stale WebSocket Health-Check: if no message or ping/pong for 120s, force full reconnect
        clearInterval(this.wsHealthTimer);
        this.wsHealthTimer = setInterval(() => {
            const staleSec = Math.round((Date.now() - this.wsLastMessage) / 1000);
            if (staleSec > 120) {
                this.log('WS:STALE', `⚠️ No WS message or heartbeat received in ${staleSec}s. Force-reconnecting both sockets...`);
                this.initWebSocket();
            }
        }, 30000);
    }

    /**
     * Redundant WebSocket B - shadow connection to catch any missed notifications
     */
    initWebSocketB() {
        clearTimeout(this.wsReconnectTimerB);
        if (!this.token || typeof NativeWebSocket === 'undefined') return;
        try {
            if (this.wsClientB) {
                const oldWsB = this.wsClientB;
                this.wsClientB = null;
                try {
                    oldWsB.onopen = null;
                    oldWsB.onmessage = null;
                    oldWsB.onerror = null;
                    oldWsB.onclose = null;
                    oldWsB.close();
                } catch { }
            }
            const wsUrl = `${this.targetOrigin.replace(/^http/, 'ws')}/sock/topic/notification?authorization=${encodeURIComponent(this.token)}`;
            this.wsClientB = new NativeWebSocket(wsUrl, {
                headers: {
                    'Origin': this.targetOrigin,
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    'Accept-Language': 'en-US,en;q=0.9'
                }
            });
            const currentWsB = this.wsClientB;
            currentWsB.addEventListener('open', () => {
                if (this.wsClientB !== currentWsB) return;
                this.wsHandshakeFailuresB = 0;
                this.log('WS:READY', '🔁 Redundant WebSocket [B] backup stream connected (DRWS active)');
                // Maintain keepalive ping frame for socket B
                clearInterval(this.wsPingTimerB);
                this.wsPingTimerB = setInterval(() => {
                    if (this.wsClientB && this.wsClientB.readyState === 1) {
                        try { this.wsClientB.send('ping'); } catch { }
                    }
                }, 15000);
            });
            currentWsB.addEventListener('message', (event) => {
                if (this.wsClientB !== currentWsB) return;
                this.processWebSocketNotification(event.data, 'B');
            });
            currentWsB.addEventListener('close', () => {
                if (this.wsClientB !== currentWsB) return;
                this.wsClientB = null;
                clearInterval(this.wsPingTimerB);
                clearTimeout(this.wsReconnectTimerB);

                if (this.wsHandshakeFailuresB >= 2 && this.username && this.password && !this.isReauthenticatingWs) {
                    return; // Let primary socket A handle the directLogin renewal!
                }

                if (this.token) {
                    const backoffMs = this.wsHandshakeFailuresB > 0
                        ? Math.min(25000, 1500 * Math.pow(2, Math.min(4, this.wsHandshakeFailuresB)))
                        : 1500;
                    this.wsReconnectTimerB = setTimeout(() => this.initWebSocketB(), backoffMs);
                }
            });
            currentWsB.addEventListener('error', (err) => {
                if (this.wsClientB !== currentWsB) return;
                this.wsHandshakeFailuresB = (this.wsHandshakeFailuresB || 0) + 1;
                this.log('WS:ERR', `WebSocket [B] redundant stream error: ${err?.message || 'Handshake failed'}`);
            });
        } catch (e) {
            this.log('WS:ERR', `WebSocket [B] init failed: ${e.message}`);
        }
    }

    /**
     * Hybrid HTTP/2 REST Poller (Queries ONLY /payouts/new - Zero Cabinet/Processing Load)
     * Runs in tandem with Dual WebSocket push streams to capture 100% of available market orders.
     */
    startHybridPolling() {
        this.stopHybridPolling();
        if (!this.token) return;
        this.log('HYBRID:POLL', '⚡ Dual WebSocket Push Intake Active (Zero REST Polling / Zero Server Load). Emergency HTTP/2 standby armed.');
        this.hybridPollInterval = setInterval(() => {
            this.pollNewPayoutsOnce();
        }, 2500);
        if (this.hybridPollInterval.unref) this.hybridPollInterval.unref();
    }

    stopHybridPolling() {
        if (this.hybridPollInterval) {
            clearInterval(this.hybridPollInterval);
            this.hybridPollInterval = null;
        }
    }

    async pollNewPayoutsOnce() {
        if (this.isPaused || !this.token || this.isPollInFlight) return;
        if (!this.allowRestFallbackPolling) return; // 🛡️ Strict Zero Server Load: REST polling is permanently disabled

        // 🛡️ Zero Server Load Guard: If Dual WebSockets are active, suppress polling completely!
        const isWsHealthy = (this.wsClient && this.wsClient.readyState === 1) ||
            (this.wsClientB && this.wsClientB.readyState === 1);
        if (isWsHealthy) {
            // Real-time Push Stream is active — zero REST polling required!
            return;
        }

        this.isPollInFlight = true;

        try {
            const client = this.getHealthyH2Client();
            if (!client || client.destroyed) {
                this.isPollInFlight = false;
                return;
            }

            const req = client.request({
                ':method': 'GET',
                ':path': '/api/trade-api/trader-cabinet-pwa/payouts/new?limit=20&offset=0',
                'authorization': `Bearer ${this.token}`,
                'accept': 'application/json, text/plain, */*',
                'origin': this.targetOrigin,
                'referer': `${this.targetOrigin}/pwa/app/buy`,
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
            });

            req.setTimeout(5000, () => {
                try { req.close(http2.constants.NGHTTP2_CANCEL); } catch { }
                this.isPollInFlight = false;
            });

            let data = '';
            req.on('data', chunk => { data += chunk; });
            req.on('end', () => {
                this.isPollInFlight = false;
                try {
                    const json = JSON.parse(data);
                    const list = json.records || json.payouts || json.data || (Array.isArray(json) ? json : []);
                    if (Array.isArray(list)) {
                        for (const item of list) {
                            const id = item.id || item.payoutId;
                            const amt = Number(item.fiatAmount || item.buyAmount || item.amount || 0);
                            const status = (item.status || 'NEW').toUpperCase();
                            if (id && amt > 0 && status === 'NEW') {
                                if (!this.seenPayoutIds.has(id) && !this.claimedIds.has(id) && !this.inFlight.has(id)) {
                                    this.processWebSocketNotification(JSON.stringify({ type: 'ORDER_NEW', data: { payoutId: id, fiatAmount: amt } }), 'HYBRID-REST');
                                }
                            }
                        }
                    }
                } catch { }
            });
            req.on('close', () => {
                this.isPollInFlight = false;
            });
            req.on('error', () => {
                this.isPollInFlight = false;
            });
            req.end();
        } catch {
            this.isPollInFlight = false;
        }
    }

    /**
     * Starts Native HTTP / SSE Server for GUI Integration
     */
    startIpcServer() {
        if (this.ipcServer) return; // Guard: prevent duplicate listeners and EADDRINUSE errors
        this.sseClients = new Set();
        const server = http.createServer((req, res) => {
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, DELETE');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, X-Requested-With, Origin');
            res.setHeader('Access-Control-Expose-Headers', '*');

            if (req.method === 'OPTIONS') {
                res.writeHead(204);
                return res.end();
            }

            const rawUrl = req.url || '/';
            const pathname = rawUrl.split('?')[0];

            if (pathname === '/events') {
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive'
                });
                res.write('data: {"type":"CONNECTED","engine":"HFT-Sniper-Hybrid-v2"}\n\n');
                res.write(`data: ${JSON.stringify({ type: 'ENGINE_STATE', isPaused: this.isPaused, epoch: this.engineEpoch })}\n\n`);
                this.sseClients.add(res);

                // Immediately burst recent buffered orders so the UI table is populated instantly (only when authenticated)
                if (this.token && this.recentOrders && this.recentOrders.size > 0) {
                    const bufferedList = Array.from(this.recentOrders.values()).map(o => ({
                        id: o.id,
                        fiatAmount: o.fiatAmount,
                        status: 'NEW',
                        created: new Date(o.timestamp || Date.now()).toISOString(),
                        payMethod: { name: 'DICTIONARY_PAY_METHOD_IMPS' },
                        requisites: { name: 'Verified Trader', accountNumber: 'HFT Wire' }
                    }));
                    res.write(`data: ${JSON.stringify({ type: 'ORDERS', orders: bufferedList })}\n\n`);
                }

                req.on('close', () => this.sseClients.delete(res));
                res.on('error', () => this.sseClients.delete(res));
                return;
            }

            if (pathname === '/orders') {
                const bufferedList = this.token ? Array.from((this.recentOrders || new Map()).values()).map(o => ({
                    id: o.id,
                    fiatAmount: o.fiatAmount,
                    status: 'NEW',
                    created: new Date(o.timestamp || Date.now()).toISOString(),
                    payMethod: { name: 'DICTIONARY_PAY_METHOD_IMPS' },
                    requisites: { name: 'Verified Trader', accountNumber: 'HFT Wire' }
                })) : [];
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, orders: bufferedList }));
                return;
            }

            if (pathname === '/claim' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => { body += chunk; if (body.length > 2e6) req.destroy(); });
                req.on('end', () => {
                    try {
                        if (this.isPaused) {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            return res.end(JSON.stringify({ error: 'Engine is PAUSED' }));
                        }
                        const data = JSON.parse(body);
                        const id = data.id || data.orderId;
                        const amount = Number(data.fiatAmount || data.amount || 0);
                        if (!id) throw new Error('Missing order ID');

                        this.dispatchClaimSingleBuffer(id, amount);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: true, dispatched: true, id }));
                    } catch (e) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: e.message }));
                    }
                });
                return;
            }

            if ((pathname === '/pause' || pathname === '/stop') && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => { body += chunk; if (body.length > 2e6) req.destroy(); });
                req.on('end', () => {
                    let data = {};
                    try { data = JSON.parse(body); } catch { }
                    // Pause-Preemption Override (Safety Bias):
                    // Always unconditionally pause the engine immediately!
                    this.pauseEngine('USER_STOP');
                    if (typeof data.seq === 'number') {
                        this.lastProcessedSeq = Math.max(this.lastProcessedSeq, data.seq) + 1;
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        ok: true,
                        isPaused: true,
                        stopped: true,
                        epoch: this.engineEpoch,
                        lastProcessedSeq: this.lastProcessedSeq
                    }));
                });
                return;
            }

            if ((pathname === '/resume' || pathname === '/start') && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => { body += chunk; if (body.length > 2e6) req.destroy(); });
                req.on('end', () => {
                    let data = {};
                    try { data = JSON.parse(body); } catch { }
                    if (typeof data.seq === 'number') {
                        this.lastProcessedSeq = Math.max(this.lastProcessedSeq, data.seq) + 1;
                    }
                    const autonomous = typeof data.autonomous === 'boolean' ? data.autonomous : null;
                    this.resumeEngine(null, autonomous);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        ok: true,
                        isPaused: false,
                        started: true,
                        epoch: this.engineEpoch,
                        autonomousMode: this.autonomousMode,
                        lastProcessedSeq: this.lastProcessedSeq,
                        remainingMs: this.autonomousMode ? 999999 : this.LEASE_TTL_MS
                    }));
                });
                return;
            }

            if (pathname === '/heartbeat' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => { body += chunk; if (body.length > 2e6) req.destroy(); });
                req.on('end', () => {
                    let data = {};
                    try { data = JSON.parse(body); } catch { }
                    if (typeof data.seq === 'number') {
                        this.validateSequence(data.seq);
                    }
                    const hb = this.handleHeartbeat(data.epoch);
                    res.writeHead(hb.status, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(hb));
                });
                return;
            }

            if (pathname === '/reset' && req.method === 'POST') {
                // ⚡ Full soft-reset: clears circuit breaker, locks, pacer, orders and in-flight without losing today's stats
                this.pauseEngine('SOFT_RESET');
                this.consecutiveErrors = 0;
                this.consecutiveWins = 0;
                this.microBreakUntil = 0;
                this.minutePaceUntil = 0;
                this.activeProcessingCount = 0;
                this.recentOrders.clear();
                this.inFlight.clear();
                this.seenPayoutIds.clear();
                this.log('IPC', '🔄 Engine soft-reset: circuit cleared, pacer reset, orders flushed, locks released.');
                this.broadcastSse({ type: 'ENGINE_RESET' });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, reset: true, epoch: this.engineEpoch }));
                return;
            }

            if (pathname === '/config' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => { body += chunk; if (body.length > 2e6) req.destroy(); });
                req.on('end', async () => {
                    try {
                        const data = JSON.parse(body);
                        if (typeof data.seq === 'number' && !this.validateSequence(data.seq)) {
                            res.writeHead(409, { 'Content-Type': 'application/json' });
                            return res.end(JSON.stringify({
                                ok: false,
                                error: 'Stale sequence number',
                                seq: data.seq,
                                lastProcessedSeq: this.lastProcessedSeq
                            }));
                        }
                        // CRITICAL HARDENING: /config is strictly forbidden from mutating lifecycle state (isPaused).
                        // Lifecycle transitions are strictly owned by /pause and /resume!
                        if (typeof data.autoPauseOnWon === 'boolean') this.autoPauseOnWon = data.autoPauseOnWon;
                        if (data.acceptLimit !== undefined) {
                            this.acceptLimit = String(data.acceptLimit).toUpperCase();
                            this.log('IPC', `Accept limit updated to: ${this.acceptLimit}`);
                        }
                        if (typeof data.minutePaceCooldownEnabled === 'boolean') {
                            this.minutePaceCooldownEnabled = data.minutePaceCooldownEnabled;
                            this.log('IPC', `1-Minute Anti-Velocity Pacer Guard set to: ${this.minutePaceCooldownEnabled ? 'ENABLED' : 'DISABLED'}`);
                        }
                        if (data.minutePaceDurationMs !== undefined) {
                            this.minutePaceDurationMs = Math.max(10000, Number(data.minutePaceDurationMs));
                        }
                        if (data.maxProcessingCap !== undefined) {
                            this.maxProcessingCap = Math.max(1, Math.min(3, Number(data.maxProcessingCap)));
                            this.log('IPC', `Max processing cap set to: ${this.maxProcessingCap}`);
                        }
                        if (typeof data.humanJitterEnabled === 'boolean') this.humanJitterEnabled = data.humanJitterEnabled;
                        if (typeof data.humanMicroBreaksEnabled === 'boolean') this.humanMicroBreaksEnabled = data.humanMicroBreaksEnabled;
                        if (data.dailyQuotaAmount !== undefined) this.dailyQuotaAmount = Number(data.dailyQuotaAmount);
                        if (data.jitterMinMs !== undefined) this.jitterMinMs = Math.max(0, Number(data.jitterMinMs));
                        if (data.jitterMaxMs !== undefined) this.jitterMaxMs = Math.min(150, Math.max(0, Number(data.jitterMaxMs)));
                        if (data.antibanMode !== undefined) {
                            if (data.antibanMode === 'ZERO_RTT') {
                                this.humanJitterEnabled = false;
                                this.jitterMinMs = 0;
                                this.jitterMaxMs = 0;
                                this.log('IPC', `⚡ Antiban Mode set to: ZERO-RTT (0ms Pure Wire Claim)`);
                            } else if (data.antibanMode === 'SAFE') {
                                this.humanJitterEnabled = true;
                                this.jitterMinMs = 40;
                                this.jitterMaxMs = 80;
                                this.log('IPC', `🛡️ Antiban Mode set to: SAFE (40–80ms Gaussian Reflex Jitter)`);
                            } else {
                                this.humanJitterEnabled = true;
                                this.jitterMinMs = 15;
                                this.jitterMaxMs = 45;
                                this.log('IPC', `🛡️ Antiban Mode set to: HUMAN REFLEX (15–45ms Gaussian Reflex Jitter)`);
                            }
                        } else if (data.pollInterval !== undefined) {
                            const p = Math.max(0, Math.min(100, Number(data.pollInterval)));
                            if (p <= 0) {
                                this.humanJitterEnabled = false;
                                this.jitterMinMs = 0;
                                this.jitterMaxMs = 0;
                                this.log('IPC', `⚡ Anti-ban reflex rate synced: 0ms (Zero-RTT Instant Wire Execution)`);
                            } else {
                                this.humanJitterEnabled = true;
                                this.jitterMinMs = Math.max(0, p - 15);
                                this.jitterMaxMs = Math.min(100, p + 15);
                                this.log('IPC', `🛡️ Anti-ban reflex rate synced: ${p}ms (Jitter range: ${this.jitterMinMs}-${this.jitterMaxMs}ms)`);
                            }
                        }
                        if (typeof data.autonomousMode === 'boolean') this.autonomousMode = data.autonomousMode;
                        if (data.reprobeDelayMs) this.reprobeDelayMs = Math.max(120, Number(data.reprobeDelayMs));
                        if (data.maxDebounceAttempts) this.maxDebounceAttempts = Number(data.maxDebounceAttempts);
                        const previousToken = this.token;
                        const previousUser = this.username;
                        const cleanToken = data.token ? String(data.token).trim() : null;
                        let cleanUser = data.username ? String(data.username).trim() : null;
                        if (!cleanUser && cleanToken) {
                            try {
                                const parts = cleanToken.split('.');
                                if (parts.length === 3) {
                                    const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
                                    if (payload.sub) cleanUser = payload.sub;
                                }
                            } catch { }
                        }

                        let loginOk = true;
                        const isSignOutOrClear = data.token === '' || data.token === null || data.clearSession === true || (data.username === '' && data.password === '');

                        if (isSignOutOrClear) {
                            this.token = null;
                            this.username = null;
                            this.tokenExpiry = null;
                            this.lastAccountUser = null;
                            this.claimsToday = 0;
                            this.totalFiatClaimed = 0;
                            this.activeProcessingCount = 0;
                            this.sessionWinsCount = 0;
                            this.consecutiveWins = 0;
                            this.consecutiveErrors = 0;
                            this.microBreakUntil = 0;
                            this.minutePaceUntil = 0;
                            this.recentOrders.clear();
                            this.claimedIds.clear();
                            this.failedIds.clear();
                            this.inFlight.clear();
                            this.seenPayoutIds.clear();
                            for (const timer of this.reprobeTimers.values()) {
                                try { clearTimeout(timer); } catch { }
                            }
                            this.reprobeTimers.clear();
                            this.debounceAttempts.clear();
                            this.pauseEngine('USER_SIGNOUT');
                            this.savePersistentState();
                            this.log('AUTH:CLEAR', '🔒 Session cleared: token and active trading memory reset.');
                            this.broadcastSse({ type: 'ACCOUNT_CLEARED' });
                        } else {
                            const isUserSwitched = (this.lastAccountUser && cleanUser && cleanUser !== this.lastAccountUser) ||
                                (previousUser && cleanUser && cleanUser !== previousUser) ||
                                (previousToken && cleanToken && cleanToken !== previousToken);

                            if (cleanUser) this.username = cleanUser;
                            if (data.password) this.password = data.password;
                            if (data.code || data.totpCode || data.totp || data.twoFactorCode || data.otp) {
                                this.totpCode = String(data.code || data.totpCode || data.totp || data.twoFactorCode || data.otp).trim();
                            }
                            if (data.minAmount !== undefined) this.minAmount = Number(data.minAmount);
                            if (data.maxAmount !== undefined) this.maxAmount = Number(data.maxAmount);
                            if (data.maxSessionWins !== undefined) this.maxSessionWins = Number(data.maxSessionWins);

                            if (isUserSwitched || (cleanUser && this.lastAccountUser && cleanUser !== this.lastAccountUser)) {
                                this.log('AUTH:SWITCH', `🔄 Account Switch Detected (${this.lastAccountUser || 'none'} -> ${cleanUser || 'new'})! Resetting memory, cooldowns & locks for new account...`);
                                this.claimedIds.clear();
                                this.failedIds.clear();
                                this.inFlight.clear();
                                this.seenPayoutIds.clear();
                                this.recentOrders.clear();
                                for (const timer of this.reprobeTimers.values()) {
                                    try { clearTimeout(timer); } catch { }
                                }
                                this.reprobeTimers.clear();
                                this.debounceAttempts.clear();
                                this.consecutiveWins = 0;
                                this.consecutiveErrors = 0;
                                this.microBreakUntil = 0;
                                this.minutePaceUntil = 0;
                                this.activeProcessingCount = 0;
                                this.sessionWinsCount = 0;
                                this.lastAccountUser = cleanUser;

                                const userStats = (cleanUser && this.accountStats && this.accountStats[cleanUser]) || { claimsToday: 0, totalFiatClaimed: 0, claimedIds: [] };
                                this.claimsToday = Number(userStats.claimsToday || 0);
                                this.totalFiatClaimed = Number(userStats.totalFiatClaimed || 0);
                                if (Array.isArray(userStats.claimedIds)) {
                                    userStats.claimedIds.forEach(id => this.claimedIds.add(id));
                                }
                                this.savePersistentState();
                                this.broadcastSse({
                                    type: 'ACCOUNT_SWITCHED',
                                    username: cleanUser,
                                    claimsToday: this.claimsToday,
                                    totalFiatClaimed: this.totalFiatClaimed
                                });
                            } else if (cleanUser && !this.lastAccountUser) {
                                this.lastAccountUser = cleanUser;
                                const userStats = (this.accountStats && this.accountStats[cleanUser]) || null;
                                if (userStats) {
                                    this.claimsToday = Number(userStats.claimsToday || 0);
                                    this.totalFiatClaimed = Number(userStats.totalFiatClaimed || 0);
                                    if (Array.isArray(userStats.claimedIds)) {
                                        userStats.claimedIds.forEach(id => this.claimedIds.add(id));
                                    }
                                }
                            } else if (!previousToken && cleanToken) {
                                this.log('AUTH:INIT', '🔑 Exchange session token initialized.');
                            }


                            if (data.username && data.password) {
                                this.loginAttempts = 0;
                                loginOk = await this.directLogin();
                            } else if (cleanToken) {
                                const tokenChanged = cleanToken !== previousToken;
                                this.token = cleanToken;
                                try {
                                    const parts = cleanToken.split('.');
                                    if (parts.length === 3) {
                                        const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
                                        if (payload.sub) {
                                            this.username = payload.sub;
                                            if (!this.lastAccountUser) this.lastAccountUser = payload.sub;
                                        }
                                        if (payload.exp) {
                                            this.tokenExpiry = typeof payload.exp === 'number' ? payload.exp * 1000 : Date.parse(payload.exp);
                                        } else if (payload.expires) {
                                            const clean = typeof payload.expires === 'string' ? payload.expires.replace(/\[.*\]/, '') : payload.expires;
                                            const parsedExp = Date.parse(clean);
                                            if (parsedExp && !isNaN(parsedExp)) this.tokenExpiry = parsedExp;
                                        }
                                    }
                                } catch { }
                                if (tokenChanged || !this.wsClient || this.wsClient.readyState !== 1) {
                                    this.initWebSocket();
                                }
                                if (tokenChanged) {
                                    this.prewarmHpackTable();
                                }
                            }
                        }

                        this.log('IPC', `Updated config: User=${this.username || 'Token'}, Min=₹${this.minAmount}, Max=₹${this.maxAmount}, Quota=₹${this.dailyQuotaAmount}, Paused=${this.isPaused}, Autonomous=${this.autonomousMode}`);
                        const configStatus = loginOk ? 200 : 401;
                        res.writeHead(configStatus, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({
                            ok: loginOk,
                            error: loginOk ? undefined : (this.lastAuthError || 'Direct login failed'),
                            isPaused: this.isPaused,
                            authenticated: Boolean(this.token),
                            token: this.token || null,
                            username: this.token ? (this.username || null) : null,
                            tokenExpires: (this.token && this.tokenExpiry) ? new Date(this.tokenExpiry).toISOString() : null,
                            acceptLimit: this.acceptLimit,
                            activeProcessingCount: this.token ? this.activeProcessingCount : 0,
                            maxProcessingCap: this.maxProcessingCap,
                            minutePaceCooldownEnabled: this.minutePaceCooldownEnabled,
                            minutePaceActive: Date.now() < this.minutePaceUntil,
                            minutePaceRemainingSec: Date.now() < this.minutePaceUntil ? Math.ceil((this.minutePaceUntil - Date.now()) / 1000) : 0,
                            claimsToday: this.token ? this.claimsToday : 0,
                            totalFiatClaimed: this.token ? this.totalFiatClaimed : 0,
                            epoch: this.engineEpoch,
                            lastProcessedSeq: this.lastProcessedSeq,
                            autonomousMode: this.autonomousMode
                        }));
                    } catch (e) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: e.message }));
                    }
                });
                return;
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                status: 'OK',
                engine: 'HFT-Sniper-Hybrid-v2',
                isPaused: this.isPaused,
                engineEpoch: this.engineEpoch,
                lastProcessedSeq: this.lastProcessedSeq,
                autonomousMode: this.autonomousMode,
                leaseActive: !this.isPaused && (this.autonomousMode || (this.leaseExpiresAt > 0 && performance.now() < this.leaseExpiresAt)),
                leaseRemainingMs: (!this.isPaused && (this.autonomousMode ? 999999 : (this.leaseExpiresAt > performance.now() ? Math.ceil(this.leaseExpiresAt - performance.now()) : 0))),
                quarantinedInFlightCount: this.quarantinedInFlight.size,
                autoPauseOnWon: this.autoPauseOnWon,
                humanJitterEnabled: this.humanJitterEnabled,
                antibanMode: !this.humanJitterEnabled ? 'ZERO_RTT' : (this.jitterMinMs >= 40 ? 'SAFE' : 'HUMAN_REFLEX'),
                adaptiveLatencyMode: this.adaptiveLatencyMode,
                jitterRange: `${this.jitterMinMs}-${this.jitterMaxMs}ms`,
                recentOrdersBuffered: this.recentOrders.size,
                authenticated: Boolean(this.token),
                username: this.token ? (this.username || null) : null,
                tokenExpires: (this.token && this.tokenExpiry) ? new Date(this.tokenExpiry).toISOString() : null,
                wsConnected: Boolean(this.wsClient && this.wsClient.readyState === 1),
                wsRedundantConnected: Boolean(this.wsClientB && this.wsClientB.readyState === 1),
                h2Ready: this.h2Pool.some(c => c && !c.destroyed),
                h2PoolReady: this.h2Pool.filter(c => c && !c.destroyed).length,
                minAmount: this.minAmount,
                maxAmount: this.maxAmount,
                claimsToday: this.token ? this.claimsToday : 0,
                totalFiatClaimed: this.token ? this.totalFiatClaimed : 0,
                dailyQuotaAmount: this.dailyQuotaAmount,
                consecutiveErrors: this.consecutiveErrors,
                maxConsecutiveErrors: this.maxConsecutiveErrors,
                reprobeDelayMs: this.reprobeDelayMs,
                maxDebounceAttempts: this.maxDebounceAttempts,
                humanMicroBreaksEnabled: this.humanMicroBreaksEnabled,
                microBreakActive: Date.now() < this.microBreakUntil,
                minutePaceCooldownEnabled: this.minutePaceCooldownEnabled,
                minutePaceActive: Date.now() < this.minutePaceUntil,
                minutePaceRemainingSec: Date.now() < this.minutePaceUntil ? Math.ceil((this.minutePaceUntil - Date.now()) / 1000) : 0,
                competitorSpeed: this.competitorSpeed || null,
                gatewayPingMs: this.gatewayPingMs || null,
                inFlight: this.inFlight.size,
                acceptLimit: this.acceptLimit,
                activeProcessingCount: this.activeProcessingCount,
                maxProcessingCap: this.maxProcessingCap,
                simultaneousCooldownActive: Date.now() < this.simultaneousCooldownUntil,
                uptimeSec: Math.floor((Date.now() - this.startTime) / 1000)
            }));
        });

        server.on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                this.log('IPC:ERR', `Port ${this.ipcPort} is already in use by another instance.`);
            } else {
                this.log('IPC:ERR', `IPC server error: ${err.message}`);
            }
        });

        const bindHost = process.env.IPC_HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
        server.listen(this.ipcPort, bindHost, () => {
            this.log('IPC', `HFT Daemon IPC channel listening on ${bindHost}:${this.ipcPort}`);
        });
        this.ipcServer = server;
    }

    async start() {
        this.loadPersistentState();
        this.startIpcServer();

        // 1. Direct login if username & password provided
        if (this.username && this.password) {
            this.loginAttempts = (this.loginAttempts || 0) + 1;
            const ok = await this.directLogin();
            if (!ok) {
                if (this.loginAttempts >= 3) {
                    this.log('AUTH:LOCK', '🛑 3 consecutive login failures. Halting auto-login to prevent account lockout. Check credentials.');
                    return;
                }
                this.log('AUTH:WARN', `Direct login failed (attempt ${this.loginAttempts}/3). Retrying in 15 seconds...`);
                setTimeout(() => {
                    if (this.username && this.password) this.start();
                }, 15000);
                return;
            }
            this.loginAttempts = 0;
        } else if (!this.token) {
            this.log('AUTH:WARN', 'Awaiting credentials. Provide P2P_USERNAME/P2P_PASSWORD via env, CLI, or GUI.');
        }

        this.initHttp2Pool();
        this.initWebSocket();
        if (!this.isPaused && this.token) {
            this.startHybridPolling();
        }
    }
}

function parseCliArgs() {
    const args = {};
    for (const arg of process.argv.slice(2)) {
        if (arg.startsWith('--user=')) args.username = arg.slice(7);
        else if (arg.startsWith('--pass=')) args.password = arg.slice(7);
        else if (arg.startsWith('--code=')) args.totpCode = arg.slice(7);
        else if (arg.startsWith('--totp=')) args.totpCode = arg.slice(7);
        else if (arg.startsWith('--2fa=')) args.totpCode = arg.slice(6);
        else if (arg.startsWith('--token=')) args.token = arg.slice(8);
        else if (arg.startsWith('--min=')) args.minAmount = Number(arg.slice(6));
        else if (arg.startsWith('--max=')) args.maxAmount = Number(arg.slice(6));
        else if (arg.startsWith('--quota=')) args.dailyQuotaAmount = Number(arg.slice(8));
        else if (arg.startsWith('--port=')) args.ipcPort = Number(arg.slice(7));
        else if (arg.startsWith('--instance=')) args.instanceId = arg.slice(11);
        else if (arg === '--autonomous' || arg === '--cloud') args.autonomousMode = true;
        else if (arg === '--start' || arg === '--armed') args.isPaused = false;
    }
    return args;
}

// Autonomous CLI launch
if (require.main === module) {
    const cliArgs = parseCliArgs();
    const engine = new HftSniperEngine({
        instanceId: cliArgs.instanceId || process.env.INSTANCE_ID || '1',
        username: cliArgs.username || process.env.P2P_USERNAME || '',
        password: cliArgs.password || process.env.P2P_PASSWORD || '',
        totpCode: cliArgs.totpCode || process.env.P2P_2FA || '',
        token: cliArgs.token || process.env.P2P_TOKEN || '',
        minAmount: cliArgs.minAmount || 10000,
        maxAmount: cliArgs.maxAmount || 100000,
        dailyQuotaAmount: cliArgs.dailyQuotaAmount || 0,
        ipcPort: cliArgs.ipcPort || process.env.PORT || 5174,
        autonomousMode: cliArgs.autonomousMode ?? Boolean(process.env.RENDER || process.env.AUTONOMOUS),
        isPaused: cliArgs.isPaused
    });
    engine.start();
}

// Global process safety handlers: prevent unexpected socket blips from crashing the daemon
process.on('uncaughtException', (err) => {
    console.error(`[${new Date().toLocaleTimeString()}][FATAL:UNCAUGHT]`, err.message || err);
});

process.on('unhandledRejection', (reason) => {
    console.error(`[${new Date().toLocaleTimeString()}][FATAL:UNHANDLED_REJECTION]`, reason);
});

module.exports = { HftSniperEngine };
