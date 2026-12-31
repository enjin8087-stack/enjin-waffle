# NEXUS FLOW HFT SNIPER — SYSTEM ARCHITECTURE & OPTIMIZATION MASTER SPEC
> **Confidential & Proprietary — High-Frequency Trading (HFT) Execution Engine Handover Document**  
> *Targeted for AI Model Handover (Claude 3.5 Sonnet, GPT-4o, DeepSeek R1, Gemini Advanced) and Principal HFT Engineers.*

---

## 1. Executive Summary & Purpose

This document provides a comprehensive, ground-truth technical specification of the **Nexus Flow HFT Sniper Engine**. It details the exact software architecture, network transport layers, race condition handlers, exchange interaction protocol, and identified latency bottlenecks.

Use this document to direct any advanced AI or systems engineer to identify remaining performance gaps ("spaces"), eliminate wire/settlement delays, and implement next-generation HFT optimizations.

---

## 2. Platform Architecture Overview

The system operates in a **Hybrid Edge Architecture**:
```
 ┌─────────────────────────────────────────────────────────────┐
 │                    USER BROWSER / GUI                       │
 │  (React 19 + Vite, Lucide Icons, Web Audio API, PWA-Ready)   │
 └──────────────────────────────▲──────────────────────────────┘
                                │ SSE (Server-Sent Events) & REST IPC
                                ▼
 ┌─────────────────────────────────────────────────────────────┐
 │                HYBRID EDGE ENGINE DAEMON                     │
 │      (Node.js 22+ / CJS — engine/hft-sniper-engine.cjs)     │
 │                                                             │
 │  ┌───────────────────────────────────────────────────────┐  │
 │  │ Dual Redundant WebSocket (DRWS: Socket A & Socket B) │  │
 │  │ Sub-microsecond ASCII Raw Byte Splicer (Zero JSON)   │  │
 │  └───────────────────────────┬───────────────────────────┘  │
 │                              │ Instant Trigger (0ms Jitter) │
 │  ┌───────────────────────────▼───────────────────────────┐  │
 │  │ 3-Socket HTTP/2 Pool (TLS 1.3 Multiplexed Streams)    │  │
 │  │ Single-Buffer Coalescing (Headers + Body in 1 segment)│  │
 │  │ 2-Stage Mutex Re-Probe (85ms Stage 1 / 105ms Stage 2) │  │
 │  │ Instant Race Pivot (In-memory recent orders fallback) │  │
 │  └───────────────────────────┬───────────────────────────┘  │
 └──────────────────────────────┼──────────────────────────────┘
                                │ HTTP/2 over TLS 1.3 (TCP_NODELAY)
                                ▼
 ┌─────────────────────────────────────────────────────────────┐
 │             TARGET P2P EXCHANGE BACKEND SERVER              │
 │          (https://welcome.p2p-expert-traders.com)           │
 │                                                             │
 │  • Order Intake: WSS /sock/topic/notification               │
 │  • Claim Endpoint: POST /api/trade-api/trader-cabinet-pwa/  │
 │                    payouts/{orderId}/accept                 │
 │  • Mutex Lock: Redis / Distributed DB row lock             │
 └─────────────────────────────────────────────────────────────┘
```

---

## 3. Core Engine Mechanics & Implementation Details

### 3.1. Ingestion: Dual Redundant WebSocket (DRWS)
- **Sockets**: Two distinct, concurrent WebSocket connections (`wsClient` Socket A and `wsClientB` Socket B) to `/sock/topic/notification?authorization={token}`.
- **Race Condition**: Whichever socket delivers the order frame first triggers the claim dispatch.
- **Deduplication**:
  ```javascript
  if (this.inFlight.has(payoutId) || this.claimedIds.has(payoutId)) return;
  const existing = this.recentOrders.get(payoutId);
  if (existing && Date.now() - existing.timestamp < 2000) return;
  ```
- **Fast-Path ASCII Parsing**: Avoids `JSON.parse` overhead on high-throughput order streams:
  ```javascript
  if (raw.includes('"NEW"')) {
    const idIdx = raw.indexOf('"payoutId":"');
    const altIdIdx = idIdx === -1 ? raw.indexOf('"id":"') : idIdx;
    if (altIdIdx !== -1) {
      const startPos = altIdIdx + (idIdx !== -1 ? 12 : 6);
      payoutId = raw.slice(startPos, startPos + 36);
      const amtIdx = raw.indexOf('"fiatAmount":');
      if (amtIdx !== -1) {
        fiatAmount = parseFloat(raw.slice(amtIdx + 13, amtIdx + 24));
      }
    }
  }
  ```

### 3.2. Outgoing Wire Transport: 3-Socket HTTP/2 Multiplexing
- **Pool**: 3 pre-warmed, persistent HTTP/2 client sessions (`this.h2Pool = [client0, client1, client2]`).
- **TLS Configuration**:
  - `minVersion: 'TLSv1.3'`, `maxVersion: 'TLSv1.3'`.
  - Ciphers: `TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256...`
  - TCP Flags: `TCP_NODELAY` enabled on underlying sockets to defeat Nagle's algorithm.
- **HPACK Table Pre-warming**: Before any order arrives, headers are sent to index static strings (`:method: POST`, `:path`, `authorization`, `content-type`, `accept`, etc.) so live claims consume minimal wire bytes.
- **Single-Buffer Coalescing**:
  ```javascript
  const req = client.request({
    ':method': 'POST',
    ':path': path,
    'authorization': `Bearer ${this.token}`,
    'content-type': 'application/json',
    'content-length': '2',
    'priority': 'u=0, i'
  }, { endStream: false });
  req.end('{}'); // Immediate body write ensures header and body frames travel in a single TCP segment.
  ```

### 3.3. Mutex Contention Recovery (HTTP 429 `ERROR_DEBOUNCE`)
- When multiple bots arrive simultaneously, the exchange places a distributed mutex lock on the order and returns `HTTP 429 { error: 'ERROR_DEBOUNCE' }`.
- **2-Stage Adaptive Micro-Probe**:
  - **Stage 1 (85ms)**: Fired right when transient locks release (~115ms total wire elapsed time). If the competing bot had insufficient funds or dropped out, we seize the lock ~95ms faster than bots waiting 180ms–450ms.
  - **Stage 2 (105ms)**: If Stage 1 barely hit a rolling-back transaction, Stage 2 catches the lock release.
  - **Abandonment**: If both probes return 429, the competitor successfully committed the claim. The order is abandoned (`Date.now() + 30000` cooldown), and `pivotToNextOrder()` snaps to the next order in memory.

### 3.4. Exchange Account Probation Tier (HTTP 423)
- **Error**: `ERROR_PAYOUT_FIRST_N_AMOUNT_FIAT_EXCEEDED` ("Amount exceeds first payouts limit").
- **Mechanism**: The exchange limits new trader accounts to lower payout sizes for their first N payouts.
- **Handling**:
  - Does **NOT** trip the consecutive error circuit breaker.
  - Does **NOT** block future orders or enforce a global ceiling.
  - Discards the single order (`failedIds.set(orderId, Date.now() + 60000)`).
  - Immediately invokes `pivotToNextOrder(orderId)`.

---

## 4. Current Performance Metrics & Breakdown

| Action | Current Latency | Notes |
| :--- | :--- | :--- |
| **WebSocket Order Ingestion** | `< 0.8ms` | Raw ASCII byte splicing; zero JSON deserialization. |
| **Claim Trigger Delay** | `0.0ms` | Zero Gaussian reflex jitter; direct synchronous invocation. |
| **HTTP/2 Wire Transit Time** | `25ms – 55ms` | Persistent TLS 1.3 multiplexed stream. Dependent on Frankfurt/local vs exchange gateway. |
| **Exchange Mutex Acquisition** | `< 30ms – 60ms` | Time from order broadcast to exchange mutex lock. |
| **Exchange Settlement Latency** | `1,500ms – 2,200ms` | **Exchange Server Internal**: ACID balance deduction, escrow lock, DB commit. |
| **Contention Re-probe Reaction** | `85ms` | Stage 1 re-probe on HTTP 429 mutex locks. |

---

## 5. Identified Bottlenecks & Optimization "Spaces"

This section identifies the remaining technical areas where performance gains can be achieved.

### Space 1: Network Topology & Physical Propagation Delay
- **Current State**:
  - User is running the edge engine on **Render Free Tier (Frankfurt)** or **Local Windows PC (India)**.
  - Local PC to Frankfurt exchange gateway = ~45ms–75ms RTT.
  - Render free tier can suffer from noisy neighbors, CPU throttling, and cold start latency.
- **Potential Upgrade**:
  - Deploy directly to a bare-metal VPS or dedicated container (e.g., Hetzner, AWS, Equinix Metal) physically co-located in the same datacenter/region as `welcome.p2p-expert-traders.com`.
  - Benchmark DNS IP resolution and connect directly via raw IP with TLS SNI to eliminate DNS lookup latency during socket recreation.

### Space 2: Runtime Engine (Node.js vs Compiled Native Binary)
- **Current State**:
  - Node.js runtime running on V8 engine.
  - Subject to V8 garbage collection (GC) minor pauses (1ms–10ms) and libuv event loop queuing.
- **Potential Upgrade**:
  - Rewrite the wire sniper core in **Rust** or **Go**:
    - Uses Linux `io_uring` or raw `epoll` for zero-syscall, zero-copy network I/O.
    - Zero GC pauses (Rust has deterministic memory deallocation).
    - Memory layout for HTTP/2 frames directly mapped to kernel socket buffers (`SO_ZEROCOPY`).

### Space 3: Linux Kernel & TCP Stack Tuning
- **Current State**: Standard OS network defaults on Render / Windows.
- **Potential Upgrade** (on dedicated Linux/Docker host):
  ```bash
  # Enable BBR congestion control (replaces CUBIC, prevents bufferbloat)
  net.core.default_qdisc = fq
  net.ipv4.tcp_congestion_control = bbr

  # Enable TCP Fast Open (RFC 7413)
  net.ipv4.tcp_fastopen = 3

  # Enable TCP low latency & quick ACK
  net.ipv4.tcp_low_latency = 1
  net.ipv4.tcp_slow_start_after_idle = 0

  # Optimize socket buffers
  net.core.rmem_max = 16777216
  net.core.wmem_max = 16777216
  ```

### Space 4: Multi-Region Geo-Distributed Racing Mesh
- **Concept**: If the exchange backend uses Anycast or multiple regional gateways (e.g., Cloudflare/AWS Edge), a single node might not have the lowest latency to the active database primary.
- **Architecture**:
  - Run 3 micro-sniper nodes concurrently:
    - Node 1: Frankfurt (`eu-central-1`)
    - Node 2: London / Ireland (`eu-west-1`)
    - Node 3: Singapore / Mumbai (`ap-south-1`)
  - All nodes listen to the WebSocket stream and race to dispatch the claim.
  - Whichever node arrives at the exchange first wins; the other nodes receive 429/409 and safely back off.

### Space 5: HTTP/2 Pre-Baked Binary Frames
- **Current State**: Node's `http2` module constructs HEADERS and DATA frames dynamically per request.
- **Potential Upgrade**:
  - For a known `orderId` (36-character UUID), pre-bake the binary HTTP/2 frame template into memory:
    `POST /api/trade-api/trader-cabinet-pwa/payouts/{36-char-id}/accept`
  - When the ID arrives from the WebSocket, slice the 36 bytes directly into the pre-allocated byte buffer and write directly to the raw TLS socket (`tlsSocket.write(prebakedBuffer)`).
  - Eliminates all JS object allocations, HTTP/2 state machine transitions, and stream abstraction overhead.

---

## 6. How to Direct Another AI with This Document

When providing this document to Claude, GPT-4, DeepSeek, or other models, instruct them with the following prompt:

```text
"Review the attached NEXUS FLOW HFT SNIPER ARCHITECTURE SPECIFICATION.
I want to explore advanced optimizations for the remaining execution gaps while STRICTLY SAFEGUARDING THE TRADER ACCOUNT AGAINST BANS.

Specifically address:
1. Low-level TCP socket and HTTP/2 framing optimizations that can be applied in Node.js or via a native Rust sidecar.
2. The optimal mathematical tuning for mutex contention re-probe intervals based on exchange DB lock mechanics.
3. Multi-socket connection pooling strategies to ensure zero contention on outbound TLS connections.
4. CRITICAL ANTI-BOT & BAN MITIGATION: How to balance microsecond wire speed with anti-detection techniques (JA4/TLS fingerprint parity, humanized dispersion, and avoiding WAF rate-limit triggers so the exchange does not freeze merchant collateral or ban the account)."
```

---

## 7. Configuration Reference Table

| Environment Variable / Config Key | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `minAmount` | `number` | `10000` | Minimum order amount filter (INR). |
| `maxAmount` | `number` | `100000` | Maximum order amount filter (INR). |
| `reprobeDelayMs` | `number` | `85` | Delay in ms before Stage 1 mutex re-probe. |
| `maxDebounceAttempts` | `number` | `2` | Max re-probe attempts on HTTP 429 before pivoting. |
| `humanJitterEnabled` | `boolean` | `true` | Allows reflex jitter (forced to 0ms for ultra HFT). |
| `dailyQuotaAmount` | `number` | `0` | Daily target profit quota (0 = disabled/unlimited). |
| `maxConsecutiveErrors` | `number` | `4` | Circuit breaker threshold for genuine API/network errors. |
| `autoPauseOnWon` | `boolean` | `true` | Auto-pauses engine after win for safe payment verification. |
| `humanMicroBreaksEnabled` | `boolean` | `true` | Natural stealth rest periods after consecutive wins. |

---

## 8. Critical Account Ban Risks & Anti-Bot Detection Vulnerabilities

> [!WARNING]
> **HIGH RISK NOTICE FOR AI DEVELOPERS & TRADERS:**  
> P2P exchanges (Gate, Bitget, OKX, Bybit, Binance PWA cabinets) enforce automated surveillance to detect robotic snipers. If an account is flagged for robotic automation, the exchange may **permanently revoke merchant badges, freeze collateral deposits, or terminate the account**.  
> **Any AI optimizing this bot must NEVER optimize for pure speed while ignoring account safety.**

### 8.1. Detection Vectors Used by Exchange Security Systems

1. **Sub-Human Reaction Times (Static 0ms Dispersion)**:
   - A real human viewing an order on a smartphone or browser takes **350ms–700ms** to visually recognize the order and tap "Accept".
   - If an account consistently claims orders within **15ms–35ms** of the WebSocket broadcast with near-zero standard deviation, the exchange's statistical anomaly models flag the user as an automated script.
2. **TLS / JA3 / JA4 & HTTP/2 Fingerprint Mismatch**:
   - Modern enterprise WAFs (Cloudflare, AWS WAF, Akamai, Datadome) inspect the TLS `ClientHello` packet:
     - Exact cipher suite ordering.
     - Elliptic curve extension parameters (`supported_groups`, `ec_point_formats`).
     - ALPN protocol negotiation (`h2`, `http/1.1`).
     - Initial HTTP/2 `SETTINGS` frame parameter ordering and initial window sizes.
   - If the HTTP headers declare `User-Agent: Mozilla/5.0 ... Chrome/128`, but the underlying TLS socket uses Node.js OpenSSL defaults or generic Go/Python fingerprints, the connection is instantly flagged or rate-limited.
3. **HTTP 429 Hammering & Mutex Probing**:
   - When an order is debounced, firing multiple rapid re-probes under 50ms acts as an abusive denial-of-service against the exchange's lock manager.
   - Exchanges use sliding-window token buckets per IP and per authorization token. Repeatedly hitting a locked mutex triggers automated temporary suspensions.
4. **Simultaneous Order Violations (HTTP 424)**:
   - Claiming a second order while a previously claimed order is in `PROCESSING` state violates exchange merchant rules. Exchanges will issue HTTP 424 or ban accounts that hoard orders without confirming fiat transfer receipts.
5. **24/7 Inhuman Activity Patterns**:
   - Real merchants sleep, step away, check bank mobile apps, and interact with the UI. An account that monitors and fires on orders non-stop 24 hours a day with zero idle intervals is trivial to identify via behavioral analytics.

---

### 8.2. Mandatory Anti-Bot Safeguards Embedded in Nexus Flow

Any AI or developer modifying this engine **must preserve these core defense mechanisms**:

1. **Authentic Browser Fingerprinting**:
   - The engine pre-configures Chrome 128 JA4-compliant cipher suites (`TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384...`) and authentic Chrome headers (`sec-ch-ua`, `sec-ch-ua-mobile`, `sec-ch-ua-platform`, `sec-fetch-dest: empty`, `sec-fetch-mode: cors`).
2. **Circuit Breaker Protection (`maxConsecutiveErrors = 4`)**:
   - If 4 consecutive fatal API/auth errors occur (e.g. 401 token expired, 403 forbidden, 417 cooldown), the engine **immediately pauses** execution to avoid ban escalation.
3. **Stealth Micro-Breaks (`humanMicroBreaksEnabled`)**:
   - After 3 rapid consecutive wins, the engine automatically pauses claims for **60–90 seconds**.
   - This simulates a human merchant opening their mobile banking application (IMPS / UPI / NEFT), verifying sender requisites, and confirming the payment proof.
4. **Auto-Pause on Won (`autoPauseOnWon = true`) & Non-Blocking 424 Cabinet Protection**:
   - Gives the merchant dedicated time to fulfill the trade when desired, or continuous non-stop operation when disabled.
   - **Passive 424 Protection & Zero-Load Cabinet Handling**: When HTTP 424 is encountered, the engine applies an isolated 8s transient safety cooldown on new claims and pivots to other orders. To strictly prevent exchange "automated tool placing significant load" flags, the engine **never spams recurring REST probes** to `/payouts/counts`. Order settlement is tracked passively via WebSocket notifications, keeping server load at absolute zero.
5. **Anti-Ban Reflex Rate & Jitter Architecture (Strictly 50ms – 100ms)**:
   - **Gaussian Human Reflex Jitter**: Box-Muller Gaussian distribution centered at 75ms (mean: 75ms, stdDev: 8ms) strictly clamped between **50ms and 100ms**.
   - **0ms Robotic Fingerprint Elimination**: Disables raw 0ms wire execution to ensure claims never trigger exchange WAF heuristics or automated tool load alerts. All claims blend in seamlessly with ultra-fast human reactions on low-latency connections.
   - **Single-Probe Debounce Guard**: Mutex contention retries capped at 1 attempt with a 150ms–200ms human-like retry delay, preventing burst collisions and server load spikes.

