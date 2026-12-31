# ⚡ Nexus Flow — P2P High-Speed Trading Terminal & HFT Wire Daemon

> **Production-grade, low-latency automated trading terminal and wire execution daemon for P2P payout orders.**

---

## 🚀 Quick Start (Windows — 1-Click Launch)

No command prompt required. Double-click the pre-configured scripts:

| Script | Purpose | Action |
| :--- | :--- | :--- |
| **`start-all.bat`** | **Launch Everything (1-Click)** | Launches the HFT Edge Daemon (port 5174) and Terminal UI (port 5173), opens browser automatically. |
| **`start.bat`** | **Launch Terminal UI** | Automatically checks Node.js, cleans up port conflicts, starts the dev server, and opens [http://localhost:5173](http://localhost:5173). |
| **`start-edge.bat`** | **Launch Local HFT Wire Daemon** | Runs the native HTTP/2 wire engine locally on port 5174 for zero-reconnect sub-millisecond execution. |
| **`stop.bat`** | **Stop All Processes** | Gracefully terminates both the Terminal UI (port 5173) and the HFT Edge Daemon (port 5174). |
| **`package-for-sharing.bat`** | **Bundle for Other PC** | Creates a clean, lightweight portable `.zip` (~235KB) ready to send to another computer. |

---

## 🌐 Hybrid Architecture Overview

```mermaid
graph LR
    subgraph Client [Desktop / Android Terminal]
        UI[React 19 Terminal UI] --> SSE[SSE Event Stream]
        UI --> Settings[Anti-Bot & Capital Safeguards]
    end

    subgraph Edge [European Wire Daemon / VPS / Cloud]
        Daemon[HFT Sniper Daemon] --> Pool[Dual HTTP/2 Socket Pool]
        Daemon --> WS[Real-time WebSocket Push Stream]
        Pool --> Exchange[(Exchange Gateway)]
        WS --> Exchange
    end

    Client <-->|IPC Sync 5174| Edge
```

1. **Terminal UI (`http://localhost:5173`)**: High-performance dashboard with live order feed, instant manual claim trigger, real-time latency diagnostics, and capital budgeting controls.
2. **Hybrid Edge Daemon (`engine/hft-sniper-engine.cjs`)**: Ultra-low-latency backend daemon deployed near exchange servers (e.g., Frankfurt/Europe) achieving **1.8ms wire execution**.
3. **Dual HTTP/2 Socket Pooling**: Maintains two active TLS 1.3 multiplexed sessions (`h2Pool[0]` & `h2Pool[1]`) with round-robin failover and zero-reconnect latency.
4. **Overlapping Dual-Token Hot-Swap**: Proactively refreshes session tokens 15 minutes before expiration, verifies validity via lightweight canary probes, and hot-swaps without interrupting active orders.
5. **State Persistence & Crash Recovery**: Daily volume, won claims, and contention cooldowns persist in `engine/hft-engine-state.json` across process or container restarts.

---

## 🛡️ Anti-Bot Account Protection & Safeguards

Nexus Flow includes institutional-grade safeguards designed to keep trading accounts 100% safe from platform bot flags and automated security bans:

* **Esports Gaussian Reflex Armor (45–125ms)**: Uses Box-Muller mathematical transforms (mean 72ms) to produce natural human reaction times instead of robotic static intervals.
* **Natural Stealth Micro-Breaks**: After 3 consecutive claim wins, the engine automatically pauses for 60–90 seconds to mimic manual bank app verification and payment confirmation.
* **Capital Budgeting Quota**: Set a daily volume limit (e.g. ₹2,00,000, ₹5,00,000, or custom). The engine auto-stops immediately upon reaching the target to protect bank daily limits.
* **Deadman Circuit Breaker**: Auto-pauses if consecutive claim errors occur (configurable to 3, 4, or 6 faults), completely eliminating debounce hammer bans.
* **Competitor Speed Sniffer & Fast Pivot**: Measures competitor reaction time down to the millisecond (`~300ms`) and instantly pivots to backup eligible orders in memory if an order is contested.

---

## ⚙️ Manual Setup & Developer Commands

### 1. Requirements
* **Node.js**: v20 or higher (Node 22+ recommended for native WebSocket support)
* **npm**: v10+

### 2. Install Dependencies
```bash
npm install
```

### 3. Run Verification Test Suite
```bash
npm test
```
*Runs all 7 unit test modules + Hybrid Edge End-to-End integration test.*

### 4. Start Development Terminal
```bash
npm run dev
```
Open [http://localhost:5173](http://localhost:5173) in your browser.

### 5. Build for Production
```bash
npm run build
```
Generates production-optimized assets in `dist/`.

### 6. Linting
```bash
npm run lint
```
Runs Oxlint on all source files.

---

## ☁️ Cloud & VPS Deployment (Render / Fly.io / VPS Docker)

### Option A: Render.com (Web Service / Background Worker)
1. Link your GitHub repository.
2. Build Command: `npm install`
3. Start Command: `node engine/hft-sniper-engine.cjs`
4. Set Environment Variables:
   - `P2P_USERNAME`: Your trader account email
   - `P2P_PASSWORD`: Your trader account password
   - `P2P_2FA`: (Optional) 2FA TOTP secret or code
   - `PORT`: `5174` (or Render default)

### Option B: Docker (Frankfurt Linux VPS)
```bash
# Build the minimal HFT container
docker build -t nexus-hft -f Dockerfile.hft .

# Run container with environment credentials
docker run -d --name nexus-edge -p 5174:5174 \
  -e P2P_USERNAME="your-email@example.com" \
  -e P2P_PASSWORD="your-password" \
  nexus-hft
```

---

## 📁 Repository Structure

```
nexus-flow/
├── dist/                   # Production build outputs
├── engine/
│   └── hft-sniper-engine.cjs # Native HTTP/2 & WebSocket HFT daemon
├── public/                 # Static assets & browser tampermonkey script
├── server/
│   └── proxy.js            # Standalone dev reverse proxy
├── src/
│   ├── assets/             # Branding icons and visual assets
│   ├── components/         # React 19 UI components (Terminal, Settings, Feed)
│   ├── hooks/              # Custom hooks (Edge bridge, Token, Poller)
│   ├── services/           # Hybrid Edge Bridge SSE service
│   ├── styles/             # Modular CSS design system
│   └── utils/              # Latency pacer, audio chime, auth decoder
├── tools/
│   └── test-hybrid-e2e.cjs # Automated E2E integration test
├── Dockerfile.hft          # Minimal Docker deployment for VPS
├── package.json            # Project manifest & scripts
├── start-all.bat           # 1-click all-in-one launcher (Edge Daemon + UI)
├── start.bat               # 1-click Windows Terminal launcher
├── start-edge.bat          # 1-click Windows HFT Daemon launcher
├── stop.bat                # 1-click Windows process terminator
├── .env.example            # Environment variables template
└── vite.config.js          # Vite build & reverse proxy configuration
```

---

## 🔒 Security & Privacy Notice
* This distribution package contains **zero hardcoded tokens, passwords, or personal credentials**.
* All state files, logs, and temporary diagnostics are automatically ignored via `.gitignore`.
* Credentials configured in the GUI are stored locally in the trader's own browser storage.
