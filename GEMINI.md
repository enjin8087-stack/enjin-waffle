# NEXUS FLOW / TERMINAL 007 - PROJECT RULES & SPECIFICATIONS

## 1. System Architecture
- **Cloud Wire Daemon (`engine/hft-sniper-engine.cjs`):** Runs on a dedicated cloud instance (e.g. Render / Frankfurt VPS) listening to exchange WebSockets via Dual Redundant WebSocket (DRWS) and Triple HTTP/2 multiplexed socket pool.
- **Client Deployment:**
  - Android Phone: Runs via Capacitor Native APK (`release/Nexus-Flow-v2.1-release.apk`) using native HTTP (`CapacitorHttp`) and SSE.
  - PC Workstation: Runs via dedicated terminal workspace.
- **Instance Isolation:** Each device (PC, phone, tablet) connects to its own independent Render service URL. Never combine or cross sessions between separate devices.

## 2. Strict Zero Server Load Invariants
- **0 REST Intake Polling:** When WebSocket is healthy, HTTP polling to `welcome.p2p-expert-traders.com` is strictly prohibited (`if (isWsHealthy) return;`).
- **No Cabinet Scraping:** Never make automated polling requests to user balance or transaction history dashboards.
- **Anti-Velocity Pacer Guard:** Enforce a 60-second cooldown after each claim to prevent exchange velocity bans.
- **Active Processing Cap:** Synchronously limit concurrent processing orders to `3` (`maxProcessingCap: 3`).
- **Debounce Cap:** Strictly 1 reprobe attempt per contested order.

## 3. Antiban Reflex Jitter
- **Human Reflex Mode (Default):** 15–45ms Gaussian stochastic reflex delay before wire dispatch.
- **Zero-RTT Mode:** 0ms wire dispatch when maximum sub-millisecond racing is required.
- **Safe Mode:** 40–80ms stochastic delay for conservative operations.

## 4. Mobile Ergonomics
- Mobile layout uses dedicated card components (`.mobile-order-card`) instead of cramped desktop tables.
- Full safe-area inset support for modern Android camera cutouts and gesture navigation bars.

## 5. Session Continuity & Instant Restore Protocol
- **Trigger:** Whenever the user types `read past session`, `restore session`, `resume`, `continue`, or asks to recall past conversation/state:
  - IMMEDIATELY read `PAST_SESSION_STATE.md` (and `CHAT_SESSION_HISTORY.md` if deep details are needed).
  - Automatically reload all technical context, active configurations, bug history, APK compilation targets, and user preferences.
  - Confirm to the user that the past session has been fully restored, summarizing the current system status and awaiting their next command without asking them to re-explain anything.

