# NEXUS FLOW / TERMINAL 007 — RESTORED SESSION STATE & SPECIFICATION
> **Document Purpose:** Complete restore point for Antigravity AI agent. When Antigravity is reinstalled and the user types `"read past session"` or asks to resume, this document immediately restores full operational context, active configurations, bug history, and codebase status without requiring any re-explanation from the user.
> **Last Updated:** 2026-11-19
> **Target Device:** Android Phone (Native Capacitor APK) + Dedicated Cloud Backend (Render Frankfurt VPS)

---

## 1. Executive Project Overview
- **Project:** Nexus Flow / Terminal 007 (High-Frequency Trading & Wire Sniping Terminal for P2P)
- **Target Exchange:** `https://welcome.p2p-expert-traders.com`
- **Architecture Model:** Pure Hybrid Distributed Architecture
  - **Cloud Wire Daemon (`engine/hft-sniper-engine.cjs`):** Runs on a dedicated cloud instance in Frankfurt (e.g. Render VPS). Connects to exchange WebSockets via Dual Redundant WebSocket (DRWS) and Triple HTTP/2 multiplexed socket pool.
  - **Client Application:** Android native application compiled via Capacitor (`release/Nexus-Flow-v2.1-release.apk`) using native HTTP (`CapacitorHttp`) and Server-Sent Events (SSE).
  - **Instance Isolation:** Each device (PC, phone, tablet) connects to its own independent Render service URL. Sessions are never crossed or shared across devices.

---

## 2. Invariants & Strict Rules (Never Violate)
1. **0 REST Intake Polling:** When WebSocket is healthy, HTTP polling to `welcome.p2p-expert-traders.com` is strictly prohibited (`if (isWsHealthy) return;`).
2. **No Cabinet Scraping:** Never make automated polling requests to user balance or transaction history dashboards.
3. **Active Processing Cap:** Synchronously limit concurrent processing orders to `3` (`maxProcessingCap: 3`).
4. **Debounce Cap:** Strictly 1 reprobe attempt per contested order.
5. **Anti-Velocity Pacer Guard:** 60-second cooldown after each claim to prevent exchange velocity bans (with 1-tap UI toggle for continuous sniping).
6. **Target Platform:** Strictly Android APK (`release/Nexus-Flow-v2.1-release.apk`). Do not build for PC unless explicitly requested.

---

## 3. Complete Bug & Fix Audit History

### Bug 1: Blank Screen on App Launch (Android WebView Crash)
- **Root Cause 1:** In `MainActivity.java`, custom `BatteryOptimizationPlugin` was registered before `super.onCreate()`, causing a `NullPointerException` on `this.bridge` during Capacitor initialization, crashing Android WebView startup.
- **Root Cause 2:** In `vite.config.js`, `base` defaulted to `/` (absolute), causing WebView to fail resolving bundled `/assets/...` under `file://` / `https://localhost`.
- **Fix:**
  - Reverted `MainActivity.java` to clean, standard `public class MainActivity extends BridgeActivity {}`.
  - Added `base: './'` to `vite.config.js`.
  - Enabled `"webContentsDebuggingEnabled": true` in `capacitor.config.json`.

### Bug 2: 5-Second Cellular Handover Blind Spot (5G <-> Wi-Fi)
- **Root Cause:** Switching network interfaces previously caused a blind disconnect window of 3.5 to 5 seconds before the SSE stream reconnected.
- **Fix in `src/services/edgeBridge.js`:**
  - Added instant native listeners for `window.addEventListener('online')` and `navigator.connection.addEventListener('change')`.
  - Drops the dead TCP stream immediately upon handover and dispatches a fresh connection within **800ms** (down from 3500ms).
  - Provided a manual **1-Tap Stream Resync** button in the header bar.

### Bug 3: 24/7 Lock-Screen & Background Service Over-Complication
- **Root Cause:** Background services triggered Android 13+ battery optimization warnings, foreground notifications, and Doze mode crashes.
- **Resolution:**
  - Completely stripped out 24/7 foreground service, lockscreen banners, battery optimization popups, and unnecessary permissions.
  - Preserved only essential network permissions in `AndroidManifest.xml` (`INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `VIBRATE`).

### Bug 4: "loginOK is not defined" Crash During Login
- **Root Cause 1:** In `render-hft-sniper-engine.cjs` (and `use-themas-refrance/render-hft-sniper-engine.cjs`), `let loginOk = true;` was declared **inside an inner `else` block** (line 2048), but was referenced outside at line 2082: `const configStatus = loginOk ? 200 : 401;`. Because `let` has block scope in JavaScript, the Render Node.js runtime threw `ReferenceError: loginOk is not defined` and returned HTTP 500.
- **Root Cause 2:** In `TokenInput.jsx`, the direct client login fallback called `login(username, password, code)` with positional arguments instead of object `{ username, password, code }`.
- **Fix:**
  - Moved `let loginOk = true;` to the outer function scope before `isSignOutOrClear` in `engine/hft-sniper-engine.cjs` and `use-themas-refrance/render-hft-sniper-engine.cjs`.
  - Fixed `TokenInput.jsx` line 110 to call `login({ username: username.trim(), password, code: twoFactorCode })`.

### Bug 5: "Android Version is Too Slow Compared to Laptop"
- **Root Causes:**
  1. *Reflex Jitter:* Laptop ran in **Zero-RTT mode (0ms delay)**. Android had hardcoded **15–45ms Gaussian reflex jitter**, intentionally delaying every claim packet.
  2. *60s Pacer Lockout:* Android enforced a 60-second cooldown after every win (`minutePaceCooldownEnabled: true`), holding claims, while laptop claimed continuously.
  3. *Unauthenticated Engine:* Bug 4 crashed Render `/config`, preventing the Android session from arming the engine in active memory.
  4. *WebView CSS Blur Stutter:* CSS `.glass-panel`, `.debug-console-drawer`, and `.mobile-nav-bar` used heavy `backdrop-filter: blur(16px/20px)`, which caused GPU compositor lag on Android.
- **Fixes:**
  1. Defaulted to **⚡ 0ms Zero-RTT Mode (Matches Laptop Speed)** (`humanJitterEnabled: false`, `0ms delay`).
  2. **1-Tap Interactive Speed Selector (4th KPI Card):** Tap anytime to toggle between `⚡ 0ms Zero-RTT (Laptop Match)` and `🛡️ 15–45ms Human Reflex`.
  3. **1-Tap 60s Pacer Toggle:** Added toggle chip beside filters: `⚡ No Cooldown` (continuous rapid sniping) vs `⏳ 60s Pacer ON`.
  4. **Hardware-Accelerated CSS:** Removed `backdrop-filter` in `src/styles/terminal.css` and added `transform: translateZ(0)` GPU composite layer.

---

## 4. Current UI Controls & Layout
- **Hero Arm / Disarm Button:** Green/Amber 1-tap engine toggle.
- **KPI Grid (4 Cards):**
  1. 🏆 **Session Wins:** Shows wins (e.g. `0 / 3`) with a 1-tap **🔄 Reset** button.
  2. 💰 **Today Volume:** Total INR claimed today.
  3. ⚡ **Wire Latency:** Live gateway RTT (ms).
  4. ⚡ **Wire Speed / Reflex (Interactive):** 1-tap toggle between `0ms Zero-RTT (Laptop Match)` and `15–45ms Human Reflex`.
- **Filter Selector:**
  - `🏆 ₹10k–₹100k (Standard)`
  - `⚙️ Custom Filter` (numeric inputs for min & max)
  - `⚡ No Cooldown` / `⏳ 60s Pacer ON` (1-tap toggle chip)
  - *(Wide and ALL filters permanently removed).*
  - *(Test Order button permanently removed).*

---

## 5. Build Artifacts & Compilation Verification
- **APK Target File:** `release/Nexus-Flow-v2.1-release.apk`
- **Size:** ~3.27 MB
- **Signature:** Android APK Signature Scheme v2 (**Verified PASSED** via `apksigner.jar`)
- **Build Commands:**
  - Frontend: `npm run build`
  - Capacitor: `npx cap sync android`
  - Android Gradle: `cd android; .\gradlew.bat assembleRelease`
  - APK Copy: `Copy-Item -Path "android\app\build\outputs\apk\release\app-release.apk" -Destination "release\Nexus-Flow-v2.1-release.apk" -Force`

---

## 6. Integrated Reliability & Lifecycle Management Suite (IRLMS) [Delivered for PC Version]
- **Target Platform for IRLMS:** PC Desktop Terminal workspace only (Android mobile compilation explicitly paused/deferred until requested).
- **Core Pillars Delivered:**
  1. **Token Validation Auditor:**
     - Deep JWT payload and security header inspection at every validation cycle.
     - Computes real-time **Session Vitality Score** (0-100%, ratings: `PRISTINE` 90-100%, `NOMINAL` 75-89%, `DEGRADED` 50-74%, `CRITICAL` <50%, `UNAUTHENTICATED`).
     - Tracks clock skew, token TTL expiration, subject identity, consecutive error breaker, and dispatches vitality alert warnings.
  2. **Transaction Integrity Monitor (OPI):**
     - Moves beyond binary win/fail to compute the **Overall Performance Index (OPI)** (0-100, Grades S/A/B/C/D).
     - Composite calculation: 45% Win Rate + 35% Latency Quality + 20% Volume Efficiency.
     - Rolling 20-trade transaction ledger capturing order ID, fiat amount ₹, outcome status (`WON`, `CONTESTED`, `REJECTED`, `HELD`), wire latency (ms), and diagnostic reason.
  3. **Persistence Vault Agent:**
     - Historical snapshot archive (`engine/hft-vault-archive.json`) preserving session state across restarts, deploy churn, and idle periods.
     - Captures automatic startup & hourly snapshots as well as manual on-demand snapshots.
     - Preserves claims today, total fiat claimed, win counters, active credentials, and system settings.
  4. **Telemetry Aggregator Node (The Central Hub):**
     - Unifies live Vitality, OPI, and Archived state into `IRLMS_UPDATE` broadcast over SSE (`/events`), exposed via `GET /irlms` and `GET /status`.
     - Direct native Telegram Bot API notification integration via HTTPS (zero dependencies).
     - Dispatches real-time alerts for claim wins, vitality drops, hourly digest, and ping tests with strictly sanitized payloads (passwords and raw tokens are never transmitted).
- **Frontend Components & Integration:**
  - `src/components/IrlmsSuite.jsx`: Dedicated desktop dashboard containing Token Auditor gauge, OPI breakdown with 3-factor weights, rolling trade ledger table, Vault snapshot manager, and Telegram configuration/test hub.
  - `src/components/Terminal.jsx`: Added 4th navigation tab (`🛡️ Reliability`), live vitality score badge, and quick-jump assurance chip on the main Sniper view.
  - `src/services/edgeBridge.js`: Added `irlms` telemetry state, `fetchIrlms()`, `takeVaultSnapshot()`, and `sendTelegramTest()` methods.
- **Verification:**
  - `npm run test:spec`: 7/7 test modules passed.
  - `npm run build`: Production client built in 2.16s with 0 errors.
  - `npm test`: 18/18 audit tests, 11/11 hard stop tests, and E2E verification passed 100%.

---

## 7. Unified Session State Management (USSM) & ASIR Protocol [Delivered for PC Version]
- **Protocol Purpose:** Transitions beyond simple token validation into deep contextual profiling and automated self-healing.
- **Component 1: Comprehensive Session Context Harvesting**
  - Acquires complete persistent authentication package: session identifiers (`sessionId`, `jti`, `sub`, `role`, `tenantId`, `activeUsername`) and cryptographic state artifacts (lifespan consumed %, TTL remaining, `RS256` cipher parameters, clock skew drift in ms, authentic Chrome JA4 profile `t13d1516h2...`, and dual-redundant transport bindings).
  - Integrated **State Audit Module** continuously captures dynamic snapshots, computing the real-time **Context Integrity Score** (0-100%) and **Harvest Quality** (`HIGH_FIDELITY`, `NOMINAL`, `DEGRADED`).
- **Component 2: Proactive Recovery & Validation Loop (Automated Session Integrity Remediation - ASIR)**
  - **Integrity Check:** Continuously monitors exchange validation status codes (401, 403, 429, stream timeouts, vitality drops).
  - **Resilience Probe:** Automatically triggers a low-overhead Validation Handshake against primary authentication gateway without forcing manual user re-logins.
  - **Dynamic Refresh:** Upon confirming session viability, executes an immediate micro-sequence re-trigger of Context Harvesting.
  - **Self-Healing Renewal:** Seamlessly executes overlapping dual-token renewal if credentials exist.
  - **Actionable Failure Alerts:** In severe unrecoverable degradation, bypasses standard logging to dispatch high-priority administrative alerts via Telegram (`ASIR_CRITICAL_FAILURE`) and desktop priority SSE banners.
- **IPC Endpoints:**
  - `GET /ussm`: Returns full harvested session context and ASIR resilience telemetry.
  - `POST /ussm/harvest`: On-demand dynamic session context harvest.
  - `POST /asir/probe`: On-demand low-overhead gateway handshake probe.
- **Frontend Integration (`src/components/IrlmsSuite.jsx` & `edgeBridge.js`):**
  - Real-time USSM & ASIR dashboard cards: live context gauges, session ID, cryptographic cipher profile, ASIR metrics (probes, auto-recoveries, handshake latency ms), and on-demand trigger buttons.
  - `edgeBridge.js` methods: `fetchUssmContext()`, `triggerContextHarvest()`, `triggerAsirProbe()`.
- **Verification:**
  - `npm run test:spec`: 8/8 module test specs passed (including TEST 8 for USSM & ASIR).
  - `npm run build`: Production client compiled cleanly in 1.51s with 0 errors.
  - `npm test`: 100% passed across all 18 audit tests, 11 hard stop tests, and E2E verifications.

---

## 8. Android Lean Client (USSM Facade) Architecture & Universal Deployment
- **Architecture Rationale (Facade Pattern):**
  - Solves the convergence problem between PC Node.js engine and Android Kotlin/Java without duplicating complex engine logic on mobile.
  - The Android application does **NOT** run the full engine logic or heavy calculations on mobile.
  - Acts as a dedicated, lean client communicating solely with the PC engine's IPC API endpoints: `GET /ussm`, `POST /ussm/harvest`, and `POST /asir/probe`.
  - The PC engine is the single, authoritative data source.
- **Core Implementation Focus:**
  1. **API Contract Adherence:**
     - Android client strictly adheres to the data structures returned by `GET /ussm`:
       - `context.stateAuditSnapshot.contextIntegrityScore` (0-100) & `harvestQuality`
       - `context.sessionIdentifiers`: `sessionId` / `jti`, `subject`, `role`, `tenantId`, `activeUsername`
       - `context.stateArtifacts`: `cipherSecurity` (`RS256`, JA4 profile, clock skew), `tokenLifespan` (TTL remaining, consumed %), `transportBindings` (WS Twin A/B, HTTP/2 pool, wire latency)
       - `asir`: `status` (`HEALTHY`, `REMEDIATING`, `ALERT`), `probesCount`, `remediationsCount`, `lastHandshakeMs`, `lastOutcome`, `actionableAlertsCount`
     - The Android client does NOT force local calculation of the integrity score; it reads the score authoritatively calculated by the PC engine.
  2. **Minimal UI Integration (`src/components/AndroidUssmClient.jsx` & `src/styles/androidClient.css`):**
     - Mobile-first, OLED dark-mode interface with safe-area insets.
     - High-visibility **Context Integrity Score Radial Gauge** (SVG circular meter, color-coded by health: Emerald >=85%, Cyan 60-84%, Amber 40-59%, Rose <40%).
     - **Session Identifiers & Cipher Specs Card**: Session JTI copy button, RS256 cipher specs, JA4 profile, and TTL lifespan bar.
     - **ASIR Resilience Monitor Status Card**: Status badge, probes count, auto-remediations, and gateway handshake latency (ms).
     - **Actionable Failure Alert Banner**: Displays high-priority warning if ASIR reports critical anomalies.
     - **Host Configuration Drawer**: Quick presets (`🏠 Localhost:5199`, `📱 Emulator:10.0.2.2`, `☁️ Render Cloud`) and latency RTT display.
  3. **Trigger Synchronization:**
     - **⚡ Dynamic Context Harvest Button:** Tapping on mobile triggers `POST /ussm/harvest` on the PC engine, executing heavy dynamic harvesting on the PC host and instantly updating the mobile facade with tactile vibration cues.
     - **🛡️ ASIR Resilience Probe Button:** Tapping triggers `POST /asir/probe` to test gateway viability without full re-login.
  4. **Native Android Platform Integration (`src/App.jsx` & Android Manifest):**
     - In `App.jsx`, automatically defaults to `AndroidUssmClient` when running in native Capacitor on Android (`Capacitor.isNativePlatform()`), while preserving the full workstation `Terminal` on desktop.
     - Includes a 1-tap view switcher in both views for instant toggling.
     - Enabled cleartext traffic permitted in `AndroidManifest.xml` and `network_security_config.xml` to seamlessly connect to local Wi-Fi PC engines (`http://192.168.x.x:5199`) and emulator hosts (`http://10.0.2.2:5199`) as well as HTTPS cloud engines.
- **Verification:**
  - Spec Test: `TEST 9: Android Lean Client (USSM Facade) Verification` passed 100%.
  - `npm run build`: Production client built in 1.30s.
  - `npx cap sync android`: Web assets synced to Android native public assets.
  - `npm test`: 18/18 audit tests, 11/11 hard stop tests, and E2E verifications passed 100%.

---

## 9. How to Resume Work When User Says "read past session"
When the user types `read past session`:
1. Read this file (`PAST_SESSION_STATE.md`) to load all context.
2. Confirm to the user that the session has been restored completely:
   - State of Android APK (`release/Nexus-Flow-v2.1-release.apk` and Android Lean Client facade).
   - USSM Protocol, ASIR resilience loop, and Android trigger synchronization.
   - Speed configuration (0ms Zero-RTT default matching laptop).
   - Invariants (0 REST load, 3-order cap, 1-minute pacer toggleable).
   - All bug fixes (Blank Screen, Handover, loginOk, Android speed optimization).
3. Immediately ask what they would like to do next without asking them to repeat anything.
