import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  SingularityEngine,
  CachedDnsResolver,
  buildRelayUrl,
  normalizeFilterBounds,
  decodeJwtPayload,
  isForbiddenExchangePath,
  selectStableDesktopUserAgent,
  buildSecChUaHeaders,
  parseSetCookieHeader
} from '../engine/singularity-engine.mjs';
import { ENGINE_TUNING_DEFAULTS } from '../engine/default-config.mjs';

const require = createRequire(import.meta.url);
const { checkAndApplyUpdates, computeBundleSha256 } = require('../electron/updater.cjs');

function makeFakeJwt(sub = 'trader_test', expOffsetSec = 3600) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    sub,
    exp: Math.floor(Date.now() / 1000) + expOffsetSec
  })).toString('base64url');
  return `${header}.${payload}.fakesig`;
}

test('buildRelayUrl resolves clean base and explicit paths', () => {
  assert.equal(buildRelayUrl(''), null);
  assert.equal(buildRelayUrl('https://my-app.onrender.com'), 'https://my-app.onrender.com/token');
  assert.equal(buildRelayUrl('https://my-app.onrender.com/'), 'https://my-app.onrender.com/token');
  assert.equal(buildRelayUrl('https://my-app.onrender.com/custom-hook'), 'https://my-app.onrender.com/custom-hook');
});

test('normalizeFilterBounds enforces non-negative ordered INR bounds', () => {
  assert.deepEqual(normalizeFilterBounds(10000, 100000), { minAmount: 10000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds(90000, 20000), { minAmount: 20000, maxAmount: 90000 });
  assert.deepEqual(normalizeFilterBounds(5000, 0), { minAmount: 5000, maxAmount: 0 });
  assert.deepEqual(normalizeFilterBounds('40k', ''), { minAmount: 40000, maxAmount: 0 });
  assert.deepEqual(normalizeFilterBounds('40000', 'max'), { minAmount: 40000, maxAmount: 0 });
  assert.deepEqual(normalizeFilterBounds('40000', undefined, 10000, 100000), { minAmount: 40000, maxAmount: 100000 });
  // fallbackMax = 0 must NOT snap back to 100000 on null/undefined/invalid max
  assert.deepEqual(normalizeFilterBounds('40000', null, 10000, 0), { minAmount: 40000, maxAmount: 0 });
  assert.deepEqual(normalizeFilterBounds('40000', undefined, 10000, 0), { minAmount: 40000, maxAmount: 0 });
  assert.deepEqual(normalizeFilterBounds('40000', 'abc', 10000, 0), { minAmount: 40000, maxAmount: 0 });
  // Trailing '+', scientific notation, decimals, currency/commas, and negatives must never silently invert
  assert.deepEqual(normalizeFilterBounds('40k+', '100k'), { minAmount: 40000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('40k+', ''), { minAmount: 40000, maxAmount: 0 });
  assert.deepEqual(normalizeFilterBounds('40000', '50k+', 10000, 100000), { minAmount: 40000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('10000', '1e5'), { minAmount: 10000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('1.5e4', '1.15e5'), { minAmount: 15000, maxAmount: 115000 });
  assert.deepEqual(normalizeFilterBounds('₹10,000.90', '40.5k'), { minAmount: 10000, maxAmount: 40500 });
  assert.deepEqual(normalizeFilterBounds('10000', '-500', 10000, 100000), { minAmount: 10000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('-500', '100000', 20000, 100000), { minAmount: 20000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('1.2.3', '10 20', 10000, 100000), { minAmount: 10000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('1e999', '1e999', 10000, 100000), { minAmount: 10000, maxAmount: 100000 });
  // null/empty/negative fallbackMax must not coerce to 0 (unlimited) via Number(null) === 0
  assert.deepEqual(normalizeFilterBounds('40000', 'abc', 10000, null), { minAmount: 40000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('40000', 'abc', 10000, ''), { minAmount: 40000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('40000', 'abc', 10000, -100), { minAmount: 40000, maxAmount: 100000 });
  // Sub-rupee positive max and negative zero must not silently turn into unlimited (0)
  assert.deepEqual(normalizeFilterBounds('10000', '0.5', 10000, 100000), { minAmount: 10000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('10000', '1e-2', 10000, 100000), { minAmount: 10000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('10000', 0.5, 10000, 100000), { minAmount: 10000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('10000', '-0', 10000, 100000), { minAmount: 10000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('-0', '100000', 20000, 100000), { minAmount: 20000, maxAmount: 100000 });
  assert.deepEqual(normalizeFilterBounds('10000', -0, 10000, 100000), { minAmount: 10000, maxAmount: 100000 });
});

test('SingularityEngine relays ONLY token/account to Render and handles full PC lifecycle', async () => {
  const renderRequests = [];
  const mockRender = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      renderRequests.push({
        method: req.method,
        url: req.url,
        body: body ? JSON.parse(body) : null
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => mockRender.listen(0, '127.0.0.1', resolve));
  const renderPort = mockRender.address().port;

  const engine = new SingularityEngine({
    port: 0,
    targetOrigin: 'https://127.0.0.1:1', // Never hit real exchange in unit test
    renderUrl: `http://127.0.0.1:${renderPort}`,
    renderEndpoint: '/token',
    sessionFile: null
  });

  // Stub network socket openers so unit test stays offline
  engine.initHttp2Pool = () => {};
  engine.initWebSocket = () => {};

  await engine.startServer();
  const baseUrl = `http://127.0.0.1:${engine.port}`;
  const jwt = makeFakeJwt('alice_pc');

  try {
    assert.deepEqual(decodeJwtPayload(jwt).sub, 'alice_pc');

    // 1. Login with token
    const loginRes = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: jwt })
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    assert.equal(loginData.ok, true);
    assert.equal(loginData.snapshot.authenticated, true);
    assert.equal(loginData.snapshot.username, 'alice_pc');
    assert.equal(loginData.snapshot.isPaused, true);

    // Wait briefly for non-blocking Render relay + startup keepalive ping
    for (let i = 0; i < 40; i += 1) {
      if (renderRequests.some((r) => r.url === '/token') && renderRequests.some((r) => r.url === '/ping')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const tokenReqs = renderRequests.filter((r) => r.url === '/token');
    const pingReqs = renderRequests.filter((r) => r.url === '/ping');
    assert.equal(tokenReqs.length, 1);
    assert.ok(pingReqs.length >= 1);
    assert.equal(tokenReqs[0].body.account, 'alice_pc');
    assert.equal(tokenReqs[0].body.token, jwt);
    assert.equal(tokenReqs[0].body.status, 'ACTIVE');

    // 2. Start engine
    const startRes = await fetch(`${baseUrl}/start`, { method: 'POST', body: '{}' });
    assert.equal(startRes.status, 200);
    const startData = await startRes.json();
    assert.equal(startData.status.isPaused, false);

    // 3. Filter update
    const filterRes = await fetch(`${baseUrl}/filter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ minAmount: 25000, maxAmount: 75000, minutePaceCooldownEnabled: false })
    });
    assert.equal(filterRes.status, 200);
    const filterData = await filterRes.json();
    assert.equal(filterData.status.minAmount, 25000);
    assert.equal(filterData.status.maxAmount, 75000);
    assert.equal(filterData.status.minutePaceCooldownEnabled, false);
    assert.equal(engine.isAmountInFilter(50000), true);
    assert.equal(engine.isAmountInFilter(15000), false);

    // 4. Stop & Logout
    const stopRes = await fetch(`${baseUrl}/stop`, { method: 'POST', body: '{}' });
    assert.equal(stopRes.status, 200);
    const logoutRes = await fetch(`${baseUrl}/logout`, { method: 'POST', body: '{}' });
    assert.equal(logoutRes.status, 200);
    const logoutData = await logoutRes.json();
    assert.equal(logoutData.status.authenticated, false);
    assert.equal(logoutData.status.isPaused, true);

    // Confirm Render received ONLY the single token relay + silent /ping keepalive (never start/stop/payouts)
    assert.equal(renderRequests.filter((r) => r.url !== '/ping').length, 1);
    assert.equal(engine.maxProcessingCap, 3);
    assert.equal(engine.maxDebounceAttempts, 1);
    assert.equal(typeof engine.pollNewPayoutsOnce, 'undefined');
  } finally {
    await engine.stopServer();
    await new Promise((resolve) => mockRender.close(resolve));
  }
});

test('SingularityEngine falls back to legacy /admin/users/vault/save when old Render catches /token', async () => {
  const seenUrls = [];
  const mockLegacyRender = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seenUrls.push({ url: req.url, body: body ? JSON.parse(body) : null });
      if (req.url === '/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'OK', engine: 'HFT-Sniper-Hybrid-v2' }));
      }
      if (req.url === '/admin/users/vault/save') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, dispatchResult: { dispatched: true } }));
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => mockLegacyRender.listen(0, '127.0.0.1', resolve));
  const port = mockLegacyRender.address().port;
  const engine = new SingularityEngine({
    port: 0,
    renderUrl: `http://127.0.0.1:${port}`,
    renderEndpoint: '/token',
    sessionFile: null
  });
  engine.initHttp2Pool = () => {};
  engine.initWebSocket = () => {};

  try {
    const jwt = makeFakeJwt('legacy_user');
    await engine.activateSession(jwt);
    for (let i = 0; i < 40 && seenUrls.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(seenUrls.length, 2);
    assert.equal(seenUrls[0].url, '/token');
    assert.equal(seenUrls[1].url, '/admin/users/vault/save');
    assert.equal(seenUrls[1].body.username, 'legacy_user');
    assert.equal(seenUrls[1].body.sendActiveNotification, true);
  } finally {
    engine.logout();
    await new Promise((resolve) => mockLegacyRender.close(resolve));
  }
});

test('Singularity OTA updater downloads, verifies SHA-256, and stages newer app bundle', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-ota-'));
  const bundledAppDir = path.join(tempRoot, 'bundled');
  const userDataDir = path.join(tempRoot, 'userdata');
  fs.mkdirSync(path.join(bundledAppDir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(bundledAppDir, 'engine'), { recursive: true });
  fs.writeFileSync(path.join(bundledAppDir, 'package.json'), JSON.stringify({ name: 'singularity-pc', version: '1.0.0' }));
  fs.writeFileSync(path.join(bundledAppDir, 'config.js'), 'export const RENDER_TOKEN_RELAY_URL = "";\n');
  fs.writeFileSync(path.join(bundledAppDir, 'dist', 'index.html'), '<html>v1</html>');
  fs.writeFileSync(path.join(bundledAppDir, 'engine', 'singularity-engine.mjs'), '// v1');

  const files = {
    'dist/index.html': Buffer.from('<html>v1.0.1</html>').toString('base64'),
    'engine/singularity-engine.mjs': Buffer.from('// v1.0.1').toString('base64')
  };
  const sha = computeBundleSha256(files);

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/singularity/manifest') {
      return res.end(JSON.stringify({
        ok: true,
        appVersion: '1.0.1',
        exeVersion: '1.0.0',
        bundleSha256: sha,
        bundlePath: '/singularity/bundle'
      }));
    }
    if (req.url === '/singularity/bundle') {
      return res.end(JSON.stringify({ ok: true, appVersion: '1.0.1', sha256: sha, files }));
    }
    res.end('{}');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const result = await checkAndApplyUpdates({
      renderUrl: `http://127.0.0.1:${port}`,
      bundledAppDir,
      userDataDir,
      executablePath: path.join(tempRoot, 'Singularity.exe'),
      isSmokeTest: false
    });

    assert.equal(result.updatedApp, true);
    assert.equal(result.appVersion, '1.0.1');
    assert.equal(result.isLiveOverlay, true);
    assert.equal(fs.readFileSync(path.join(result.appDir, 'dist', 'index.html'), 'utf8'), '<html>v1.0.1</html>');
    assert.ok(fs.existsSync(path.join(result.appDir, 'config.js')));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Anti-collision defaults: single WS, dual H2, 15-45ms reflex jitter, 100ms spacing, 45/min cap, stable UAs, and forbidden-path guard', () => {
  const engine = new SingularityEngine({ port: 0, renderUrl: '', sessionFile: null });
  assert.equal(engine.dualWebSocketEnabled, false);
  assert.equal(engine.h2PoolSize, 2);
  assert.equal(engine.humanJitterEnabled, true);
  assert.equal(engine.minClaimSpacingMs, 100);
  assert.equal(engine.maxClaimsPerMinute, 45);
  assert.equal(engine.reprobeDelayMs, 145);
  assert.equal(engine.reprobeJitterMaxMs, 16);

  for (let i = 0; i < 30; i += 1) {
    const delay = engine.generateReflexDelay();
    assert.ok(delay >= 15 && delay <= 45, `Expected jitter in [15, 45], got ${delay}`);
  }

  // Distinct machine seeds naturally get distributed realistic desktop UAs
  const uas = new Set();
  for (let i = 0; i < 20; i += 1) {
    uas.add(selectStableDesktopUserAgent(`pc-host-${i}`));
  }
  assert.ok(uas.size >= 2);
  assert.equal(selectStableDesktopUserAgent('pc-alpha'), selectStableDesktopUserAgent('pc-alpha'));

  // Zero REST polling / cabinet scraping path guard
  assert.equal(isForbiddenExchangePath('/api/trade-api/trader-cabinet-pwa/payouts'), true);
  assert.equal(isForbiddenExchangePath('/api/trade-api/trader-cabinet-pwa/balance'), true);
  assert.equal(isForbiddenExchangePath('/api/trade-api/trader-cabinet-pwa/transactions'), true);
  assert.equal(isForbiddenExchangePath('/api/trade-api/trader-cabinet-pwa/payouts/ord-12345678/accept'), false);
  assert.equal(isForbiddenExchangePath('/api/login'), false);
});

test('CachedDnsResolver caches IPv4 records, avoids repeated lookups, and invalidates on error', async () => {
  let sysCalls = 0;
  const resolver = new CachedDnsResolver({
    ttlMs: 60000,
    systemLookup: (_host, opts, cb) => {
      sysCalls += 1;
      const callback = typeof opts === 'function' ? opts : cb;
      if (typeof opts === 'object' && opts?.all) {
        return callback(null, [{ address: '203.0.113.10', family: 4 }]);
      }
      return callback(null, '203.0.113.10', 4);
    }
  });

  const first = await resolver.resolve('exchange.example');
  const second = await resolver.resolve('exchange.example');
  assert.deepEqual(first.addresses, ['203.0.113.10']);
  assert.equal(second, first);
  assert.equal(sysCalls, 1);

  resolver.invalidate('exchange.example');
  await resolver.resolve('exchange.example');
  assert.equal(sysCalls, 2);
});

test('Non-fatal payout rejections emit INFO notifications and keep running without blocking', () => {
  const engine = new SingularityEngine({ port: 0, renderUrl: '', sessionFile: null });
  engine.initHttp2Pool = () => {};
  engine.initWebSocket = () => {};
  engine.h2Pool = [{ destroyed: false, closed: false, request: () => { throw new Error('stub'); } }];
  engine.token = makeFakeJwt('rate_guard_user');
  engine.isPaused = false;
  engine.maxClaimsPerMinute = 5;
  engine.minClaimSpacingMs = 0;

  const notices = [];
  engine.sseClients.add({
    write(chunk) {
      if (chunk.startsWith('data: ')) {
        try {
          const parsed = JSON.parse(chunk.slice(6).trim());
          if (parsed.type === 'ENGINE_NOTICE') notices.push(parsed);
        } catch {}
      }
    }
  });

  // Accepted by another trader (409 / body message) -> INFO notice, no pause, next order allowed
  engine.handleClaimResponse('order-taken001', 25000, 409, JSON.stringify({ error: 'ERROR_PAYOUT_ALREADY_ACCEPTED' }), 10, false);
  assert.equal(engine.isPaused, false);
  assert.equal(engine.consecutiveErrors, 0);
  assert.equal(notices[notices.length - 1].health, 'INFO');
  assert.match(notices[notices.length - 1].message, /accepted by another/i);
  assert.equal(engine.dispatchClaimSingleBuffer('order-next0001', 25000, engine.engineEpoch), true);
  engine.inFlight.clear();

  // 424 ERROR_COMMON ("Can't load search request with lock") -> clear notice, NO global simultaneous cooldown, respects spacing on pivot
  engine.recentOrders.set('ord-pivot-lock', { id: 'ord-pivot-lock', fiatAmount: 25000, timestamp: Date.now() });
  engine.minClaimSpacingMs = 100;
  engine.lastClaimDispatchTime = Date.now();
  engine.handleClaimResponse(
    'order-lock0001',
    25000,
    424,
    JSON.stringify({ status: 424, error: 'ERROR_COMMON', message: "Can't load search request with lock" }),
    10,
    false
  );
  assert.equal(engine.isPaused, false);
  assert.equal(engine.consecutiveErrors, 0);
  assert.equal(engine.simultaneousCooldownUntil, 0);
  assert.equal(notices[notices.length - 1].health, 'INFO');
  assert.equal(notices[notices.length - 1].message, 'Order locked (DB contention) — skipping.');
  assert.equal(engine.inFlight.size, 0); // NOT bypassed past 100ms spacing
  assert.equal(engine.queuedSpacingIds.has('ord-pivot-lock'), true);
  engine.queuedSpacingIds.clear();
  for (const t of engine.pendingJitterTimers) clearTimeout(t);
  engine.pendingJitterTimers.clear();
  engine.recentOrders.delete('ord-pivot-lock');
  engine.minClaimSpacingMs = 0;

  // 424 ERROR_PAYOUT_ALREADY_PROCESSED -> clear notice, NO global simultaneous cooldown
  engine.handleClaimResponse(
    'order-proc0001',
    25000,
    424,
    JSON.stringify({ status: 424, error: 'ERROR_PAYOUT_ALREADY_PROCESSED', message: null }),
    10,
    false
  );
  assert.equal(engine.isPaused, false);
  assert.equal(engine.consecutiveErrors, 0);
  assert.equal(engine.simultaneousCooldownUntil, 0);
  assert.equal(notices[notices.length - 1].message, 'Payout already processed — moving to next.');
  assert.equal(engine.dispatchClaimSingleBuffer('order-next0002', 25000, engine.engineEpoch), true);
  engine.inFlight.clear();

  // 424 ERROR_COMMON with non-lock message stays generic 424
  engine.handleClaimResponse(
    'order-common02',
    25000,
    424,
    JSON.stringify({ status: 424, error: 'ERROR_COMMON', message: 'Temporary dependency failure' }),
    10,
    false
  );
  assert.equal(engine.simultaneousCooldownUntil, 0);
  assert.equal(notices[notices.length - 1].message, 'Payout not accepted (424: ERROR_COMMON) — moving to next.');

  // Unknown 424 -> safe notice, NO global simultaneous cooldown
  engine.handleClaimResponse('order-unk42401', 25000, 424, JSON.stringify({ status: 424, error: 'ERROR_OTHER_424' }), 10, false);
  assert.equal(engine.simultaneousCooldownUntil, 0);
  assert.equal(notices[notices.length - 1].message, 'Payout not accepted (424: ERROR_OTHER_424) — moving to next.');

  // 424 ERROR_PAYOUT_MAX_SIMULTANEOUS_COUNT_IS_REACHED -> clear notice, engages temporary cooldown, does NOT pivot
  engine.recentOrders.set('ord-no-pivot', { id: 'ord-no-pivot', fiatAmount: 25000, timestamp: Date.now() });
  const beforeSim = Date.now();
  engine.handleClaimResponse(
    'order-simul001',
    25000,
    424,
    JSON.stringify({ status: 424, error: 'ERROR_PAYOUT_MAX_SIMULTANEOUS_COUNT_IS_REACHED', message: 'Maximum simultaneous payouts reached' }),
    10,
    false
  );
  assert.equal(engine.isPaused, false);
  assert.equal(engine.consecutiveErrors, 0);
  assert.equal(notices[notices.length - 1].health, 'INFO');
  assert.equal(notices[notices.length - 1].message, 'Max simultaneous payouts reached — finish active payout first.');
  assert.ok(engine.simultaneousCooldownUntil >= beforeSim + 14000);
  assert.equal(engine.inFlight.size, 0);
  assert.equal(engine.dispatchClaimSingleBuffer('order-next0003', 25000, engine.engineEpoch), false);
  engine.recentOrders.delete('ord-no-pivot');

  // Settlement clears simultaneousCooldownUntil
  engine.processWebSocketNotification(JSON.stringify({
    type: 'PAYOUT_CONFIRMED',
    data: JSON.stringify({ payoutId: 'ord-active001' })
  }), 'A');
  assert.equal(engine.simultaneousCooldownUntil, 0);

  // 60s Pacer emits a throttled INFO notice when dropping incoming orders
  const pacerCountBefore = notices.length;
  engine.lastPacerNoticeAt = 0;
  engine.minutePaceCooldownEnabled = true;
  engine.minutePaceUntil = Date.now() + 45000;
  engine.enqueueIncomingOrder('ord-pacer-1', 25000);
  engine.enqueueIncomingOrder('ord-pacer-2', 25000);
  const pacerNotices = notices.slice(pacerCountBefore).filter((n) => n.message.includes('60s Pacer active'));
  assert.equal(pacerNotices.length, 1);
  engine.minutePaceUntil = 0;
  engine.minutePaceCooldownEnabled = false;

  // Non-debounce 429 & 503 & 423 & unrecognized 400 -> INFO notice with safe reason, never pause engine
  engine.handleClaimResponse('order-rate0001', 25000, 429, JSON.stringify({ error: 'TOO_MANY_REQUESTS' }), 10, false);
  engine.handleClaimResponse('order-srv00001', 25000, 503, 'Service Unavailable', 10, false);
  engine.handleClaimResponse('order-lim00001', 45000, 423, JSON.stringify({ error: 'ERROR_PAYOUT_FIRST_N_AMOUNT_FIAT_EXCEEDED' }), 10, false);
  assert.match(notices[notices.length - 1].message, /outside account limit.*ERROR_PAYOUT_FIRST_N_AMOUNT_FIAT_EXCEEDED/i);
  engine.handleClaimResponse('order-unk00001', 45000, 400, JSON.stringify({ error: 'CUSTOM_RULE' }), 10, false);
  assert.match(notices[notices.length - 1].message, /400: CUSTOM_RULE/);
  assert.equal(engine.isPaused, false);
  assert.equal(engine.consecutiveErrors, 0);
  assert.ok(engine.failedIds.has('order-lim00001'));
  assert.ok(engine.failedIds.has('order-unk00001'));

  // Sliding 60s budget caps dispatches once maxClaimsPerMinute (5) is reached
  const now = Date.now();
  engine.recentClaimTimestamps = [now - 1000, now - 800, now - 600, now - 400, now - 200];
  assert.equal(engine.dispatchClaimSingleBuffer('order-dddddddd', 25000, engine.engineEpoch), false);
});

test('Session persists across stopServer/restart and clears ONLY on explicit logout', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-session-'));
  const sessionFile = path.join(tempDir, 'session.json');
  const jwt = makeFakeJwt('persistent_pc_user');

  const engine1 = new SingularityEngine({ port: 0, renderUrl: '', sessionFile });
  engine1.initHttp2Pool = () => {};
  engine1.initWebSocket = () => {};
  await engine1.startServer();

  try {
    await engine1.activateSession(jwt, 'sid=abc');
    engine1.updateFilter({ minAmount: 15000, maxAmount: 65000, minutePaceCooldownEnabled: false });
    engine1.handleClaimResponse('ord-persist-win', 25000, 200, '{}', 12, false);
    assert.ok(fs.existsSync(sessionFile));
  } finally {
    await engine1.stopServer();
  }

  // Session file MUST still exist after stopServer (app close)
  assert.ok(fs.existsSync(sessionFile));

  const engine2 = new SingularityEngine({ port: 0, renderUrl: '', sessionFile });
  engine2.initHttp2Pool = () => {};
  engine2.initWebSocket = () => {};
  await engine2.startServer();

  try {
    const snap = engine2.getStatusSnapshot();
    assert.equal(snap.authenticated, true);
    assert.equal(snap.username, 'persistent_pc_user');
    assert.equal(snap.minAmount, 15000);
    assert.equal(snap.maxAmount, 65000);
    assert.equal(snap.minutePaceCooldownEnabled, false);
    assert.equal(snap.sessionWinsCount, 1);
    assert.equal(snap.claimsToday, 1);

    // Explicit logout MUST clear session file
    engine2.logout();
    assert.equal(fs.existsSync(sessionFile), false);
    assert.equal(engine2.getStatusSnapshot().authenticated, false);
  } finally {
    await engine2.stopServer();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('WS parser handles escaped JSON data, JSON ping, PROCESSING transitions, settlements, and taken events', () => {
  const engine = new SingularityEngine({
    port: 0,
    renderUrl: '',
    sessionFile: null,
    humanJitterEnabled: false,
    jitterMinMs: 0,
    jitterMaxMs: 0
  });
  engine.token = makeFakeJwt('ws_parser_user');
  engine.isPaused = false;
  engine.minAmount = 1000;
  engine.maxAmount = 100000;

  const dispatched = [];
  engine.dispatchClaimSingleBuffer = (orderId, fiatAmount) => {
    dispatched.push({ orderId, fiatAmount });
    return true;
  };

  // 1. JSON ping heartbeat updates wsLastMessage without dispatching
  engine.wsLastMessage = 0;
  engine.processWebSocketNotification(JSON.stringify({ type: 'ping', userId: '846b1baf-test' }), 'A');
  assert.ok(engine.wsLastMessage > 0);
  assert.equal(dispatched.length, 0);

  // 2. Live escaped JSON PAYOUT NEW frame
  const newOrderFrame = JSON.stringify({
    type: 'PAYOUT',
    data: JSON.stringify({
      payout: {
        id: '60ea48b4-dcad-44a6-920c-2f9b62c5abea',
        status: 'NEW',
        buyAmount: 4038,
        fiatAmount: 4038
      }
    })
  });
  engine.processWebSocketNotification(newOrderFrame, 'A');
  assert.deepEqual(dispatched, [{ orderId: '60ea48b4-dcad-44a6-920c-2f9b62c5abea', fiatAmount: 4038 }]);
  engine.claimedIds.add('60ea48b4-dcad-44a6-920c-2f9b62c5abea');

  // 3. Live status=PROCESSING frame must NOT dispatch and must NOT decrement activeProcessingCount
  engine.activeProcessingCount = 2;
  const processingFrame = JSON.stringify({
    type: 'PAYOUT',
    data: JSON.stringify({
      reason: null,
      status: 'PROCESSING',
      payoutId: '60ea48b4-dcad-44a6-920c-2f9b62c5abea',
      deadlineSeconds: 1800,
      fiatAmount: 4038
    })
  });
  engine.processWebSocketNotification(processingFrame, 'A');
  assert.equal(dispatched.length, 1);
  assert.equal(engine.activeProcessingCount, 2);

  // 4. Settlement status=COMPLETED decrements activeProcessingCount without dispatching
  const completedFrame = JSON.stringify({
    type: 'PAYOUT',
    data: JSON.stringify({
      status: 'COMPLETED',
      payoutId: '60ea48b4-dcad-44a6-920c-2f9b62c5abea',
      fiatAmount: 4038
    })
  });
  engine.processWebSocketNotification(completedFrame, 'A');
  assert.equal(engine.activeProcessingCount, 1);
  assert.equal(dispatched.length, 1);

  // 5. PAYOUT_LIMIT_CHANGED is ignored
  engine.processWebSocketNotification(JSON.stringify({
    type: 'PAYOUT_LIMIT_CHANGED',
    data: JSON.stringify({ limit: 4000, current: 1041.15 })
  }), 'A');
  assert.equal(dispatched.length, 1);

  // 6. PAYOUT_ACCEPTED_BY_ANOTHER_TRADER marks failedIds & pivots even if fiatAmount is present
  engine.recentOrders.set('ord-backup001', { id: 'ord-backup001', fiatAmount: 15000, timestamp: Date.now() });
  const takenFrame = JSON.stringify({
    type: 'PAYOUT_ACCEPTED_BY_ANOTHER_TRADER',
    data: JSON.stringify({
      payout: null,
      status: 'PROCESSING',
      payoutId: 'ord-taken9999',
      fiatAmount: 15000
    })
  });
  engine.processWebSocketNotification(takenFrame, 'A');
  assert.ok(engine.failedIds.has('ord-taken9999'));
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1].orderId, 'ord-backup001');

  // 7. JSON fallback with "NEW" and no "payout"/"order" keyword + Buffer input
  const genericNewFrame = Buffer.from(JSON.stringify({
    type: 'EVENT',
    status: 'NEW',
    id: 'ord-generic01',
    amount: 22000
  }), 'utf8');
  engine.processWebSocketNotification(genericNewFrame, 'A');
  assert.equal(dispatched.length, 3);
  assert.equal(dispatched[2].orderId, 'ord-generic01');
  assert.equal(dispatched[2].fiatAmount, 22000);
});

test('Reprobe (145-160ms) and pivotToNextOrder are never dropped by minClaimSpacingMs and respect failedIds expiry', async () => {
  const engine = new SingularityEngine({
    port: 0,
    renderUrl: '',
    sessionFile: null,
    reprobeDelayMs: 145,
    reprobeJitterMaxMs: 1,
    minClaimSpacingMs: 100
  });
  const capturedRequests = [];
  engine.h2Pool = [{
    destroyed: false,
    closed: false,
    request: (headers) => {
      capturedRequests.push(headers);
      const handlers = {};
      return {
        setTimeout: () => {},
        end: () => {},
        on: (ev, cb) => { handlers[ev] = cb; }
      };
    }
  }];
  engine.token = makeFakeJwt('timing_user');
  engine.cookies = 'sid=clean123';
  engine.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
  engine.isPaused = false;

  // Initial dispatch succeeds and stamps Chrome 133 Client Hints + Fetch Metadata + priority + cookie
  assert.equal(engine.dispatchClaimSingleBuffer('ord-reprobe01', 25000, engine.engineEpoch), true);
  assert.equal(capturedRequests.length, 1);
  assert.equal(capturedRequests[0]['sec-ch-ua'], '"Google Chrome";v="133", "Chromium";v="133", "Not_A Brand";v="24"');
  assert.equal(capturedRequests[0]['sec-ch-ua-mobile'], '?0');
  assert.equal(capturedRequests[0]['sec-ch-ua-platform'], '"Windows"');
  assert.equal(capturedRequests[0]['sec-fetch-dest'], 'empty');
  assert.equal(capturedRequests[0]['sec-fetch-mode'], 'cors');
  assert.equal(capturedRequests[0]['sec-fetch-site'], 'same-origin');
  assert.equal(capturedRequests[0].priority, 'u=1, i');
  assert.equal(capturedRequests[0].cookie, 'sid=clean123');
  engine.inFlight.clear();

  // Simulate immediate 429 ERROR_DEBOUNCE (lastClaimDispatchTime is < 100ms ago)
  engine.handleClaimResponse('ord-reprobe01', 25000, 429, JSON.stringify({ error: 'ERROR_DEBOUNCE' }), 25, false);
  assert.equal(engine.debounceAttempts.get('ord-reprobe01'), 1);

  // Even if lastClaimDispatchTime is refreshed just before reprobe fires, bypassSpacing ensures reprobe is NOT dropped
  engine.lastClaimDispatchTime = Date.now();
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(capturedRequests.length, 2);
  engine.inFlight.clear();

  // 2nd ERROR_DEBOUNCE does NOT reprobe again (strictly max 1 attempt)
  engine.handleClaimResponse('ord-reprobe01', 25000, 429, JSON.stringify({ error: 'ERROR_DEBOUNCE' }), 25, false);
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(capturedRequests.length, 2);

  // pivotToNextOrder skips active failedIds, dispatches expired failedIds, and is not dropped by minClaimSpacingMs
  engine.recentOrders.set('ord-activefail', { id: 'ord-activefail', fiatAmount: 25000, timestamp: Date.now() });
  engine.failedIds.set('ord-activefail', Date.now() + 10000);
  engine.recentOrders.set('ord-expiredfail', { id: 'ord-expiredfail', fiatAmount: 25000, timestamp: Date.now() });
  engine.failedIds.set('ord-expiredfail', Date.now() - 10);
  engine.lastClaimDispatchTime = Date.now();
  engine.pivotToNextOrder('ord-reprobe01');
  assert.equal(capturedRequests.length, 3);
  assert.match(capturedRequests[2][':path'], /ord-expiredfail\/accept$/);
});

test('parseSetCookieHeader strips cookie attributes and auth pauses only after 4 consecutive failures', () => {
  const headers = {
    getSetCookie: () => [
      'JSESSIONID=abc123; Path=/; HttpOnly; Secure; SameSite=Lax',
      'cf_clearance=xyz987; Expires=Fri, 01 Jan 2027 12:00:00 GMT; Path=/; HttpOnly'
    ]
  };
  assert.equal(parseSetCookieHeader(headers), 'JSESSIONID=abc123; cf_clearance=xyz987');

  const fallbackHeaders = {
    get: () => 'sid=one111; Expires=Fri, 01 Jan 2027 12:00:00 GMT; Path=/, csrf=two222; HttpOnly'
  };
  assert.equal(parseSetCookieHeader(fallbackHeaders), 'sid=one111; csrf=two222');

  assert.equal(buildSecChUaHeaders('Chrome/131.0.0.0')['sec-ch-ua'], '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"');

  const engine = new SingularityEngine({ port: 0, renderUrl: '', sessionFile: null });
  engine.token = makeFakeJwt('token_only_user');
  engine.isPaused = false;

  // 424 ERROR_PAYOUT_ALREADY_PROCESSED with message: null stays active and non-blocking
  engine.handleClaimResponse('ord-424test01', 5000, 424, JSON.stringify({
    status: 424,
    statusName: 'FAILED_DEPENDENCY',
    error: 'ERROR_PAYOUT_ALREADY_PROCESSED',
    message: null,
    payload: {}
  }), 411, false);
  assert.equal(engine.isPaused, false);
  assert.equal(engine.consecutiveErrors, 0);

  // Token-only 401/403 must NOT pause on errors 1..3, and MUST pause on 4th consecutive failure
  for (let i = 1; i <= 3; i += 1) {
    engine.handleClaimResponse(`ord-auth000${i}`, 25000, 401, JSON.stringify({ error: 'unauthorized' }), 15, false);
    assert.equal(engine.isPaused, false);
    assert.equal(engine.consecutiveErrors, i);
  }
  engine.handleClaimResponse('ord-auth0004', 25000, 401, JSON.stringify({ error: 'unauthorized' }), 15, false);
  assert.equal(engine.isPaused, true);
  assert.equal(engine.consecutiveErrors, 4);
});

test('Auto-expiring 30-min processing slots unblock cap after TTL, settle oldest, and clear on logout', () => {
  const engine = new SingularityEngine({
    port: 0,
    renderUrl: '',
    sessionFile: null,
    minClaimSpacingMs: 0
  });
  engine.h2Pool = [{
    destroyed: false,
    closed: false,
    request: () => ({ setTimeout: () => {}, end: () => {}, on: () => {} })
  }];
  engine.token = makeFakeJwt('ttl_slot_user');
  engine.isPaused = false;
  engine.maxSessionWins = 10;
  engine.minutePaceCooldownEnabled = false;

  // Win 3 orders -> fills maxProcessingCap (3) with 30-min (1800_000ms) deadlines
  const tBefore = Date.now();
  for (let i = 1; i <= 3; i += 1) {
    engine.handleClaimResponse(`ord-win0000${i}`, 15000, 200, '{}', 12, false);
  }
  assert.equal(engine.activeProcessingDeadlines.length, 3);
  assert.equal(engine.activeProcessingCount, 3);
  for (const slot of engine.activeProcessingDeadlines) {
    assert.ok(slot.expiresAt >= tBefore + 1800_000 - 100);
    assert.ok(slot.expiresAt <= Date.now() + 1800_000 + 100);
  }

  // Cap of 3 blocks a 4th dispatch
  assert.equal(engine.dispatchClaimSingleBuffer('ord-blocked01', 15000, engine.engineEpoch), false);

  // Settlement event removes matching/oldest slot without leaving permanent lock
  engine.processWebSocketNotification(JSON.stringify({
    type: 'PAYOUT_COMPLETED',
    data: JSON.stringify({ status: 'COMPLETED', payoutId: 'ord-unknown99' })
  }), 'A');
  assert.equal(engine.activeProcessingCount, 2);
  assert.deepEqual(
    engine.activeProcessingDeadlines.map((s) => s.orderId),
    ['ord-win00002', 'ord-win00003']
  );

  // Expiring a slot past 30-min TTL automatically frees capacity via pruneExpiredProcessingSlots
  engine.activeProcessingDeadlines[0].expiresAt = Date.now() - 1;
  assert.equal(engine.pruneExpiredProcessingSlots(), 1);
  assert.equal(engine.activeProcessingCount, 1);
  assert.equal(engine.dispatchClaimSingleBuffer('ord-unblocked1', 15000, engine.engineEpoch), true);
  engine.inFlight.clear();

  // Logout clears all active processing deadlines
  engine.logout();
  assert.equal(engine.activeProcessingDeadlines.length, 0);
  assert.equal(engine.activeProcessingCount, 0);
});

test('OTA default-config.mjs ships canonical tuning and restoreSessionFromDisk keeps humanJitterEnabled active', () => {
  assert.deepEqual(ENGINE_TUNING_DEFAULTS, {
    reprobeDelayMs: 145,
    reprobeJitterMaxMs: 16,
    humanJitterEnabled: true,
    jitterMinMs: 15,
    jitterMaxMs: 45,
    dualWebSocketEnabled: false,
    h2PoolSize: 2,
    minClaimSpacingMs: 100,
    maxClaimsPerMinute: 45
  });

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singularity-ota-restore-'));
  const sessionFile = path.join(tempDir, 'session.json');
  fs.writeFileSync(sessionFile, JSON.stringify({
    token: makeFakeJwt('legacy_jitter_user'),
    username: 'legacy_jitter_user',
    tokenExpiry: Date.now() + 3600_000,
    minAmount: 10000,
    maxAmount: 100000,
    humanJitterEnabled: false
  }), 'utf8');

  const engine = new SingularityEngine({ port: 0, renderUrl: '', sessionFile });
  engine.initHttp2Pool = () => {};
  engine.initWebSocket = () => {};

  try {
    assert.equal(engine.restoreSessionFromDisk(), true);
    assert.equal(engine.humanJitterEnabled, true);
    assert.equal(engine.jitterMinMs, 15);
    assert.equal(engine.jitterMaxMs, 45);
    const delay = engine.generateReflexDelay();
    assert.ok(delay >= 15 && delay <= 45, `Expected restored reflex delay in [15, 45], got ${delay}`);
  } finally {
    engine.logout();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Fast 25s stale-WS detection and zero-load one-shot snapshot ONLY when WS is down', async () => {
  const snapshotCalls = [];
  const mockExchange = http.createServer((req, res) => {
    snapshotCalls.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      data: [
        { id: 'ord-snap00001', status: 'NEW', fiatAmount: 25000 },
        { id: 'ord-snap00002', status: 'PROCESSING', fiatAmount: 25000 }
      ]
    }));
  });
  await new Promise((resolve) => mockExchange.listen(0, '127.0.0.1', resolve));
  const exchangePort = mockExchange.address().port;

  // Path guard remains strict when WS is healthy, and only allows /payouts/new when !isWsHealthy
  assert.equal(isForbiddenExchangePath('/api/trade-api/trader-cabinet-pwa/payouts/new?limit=20&offset=0'), true);
  assert.equal(isForbiddenExchangePath('/api/trade-api/trader-cabinet-pwa/payouts/new?limit=20&offset=0', { isWsHealthy: true }), true);
  assert.equal(isForbiddenExchangePath('/api/trade-api/trader-cabinet-pwa/payouts/new?limit=20&offset=0', { isWsHealthy: false }), false);
  assert.equal(isForbiddenExchangePath('/api/trade-api/trader-cabinet-pwa/balance', { isWsHealthy: false }), true);

  const engine = new SingularityEngine({
    port: 0,
    targetOrigin: `http://127.0.0.1:${exchangePort}`,
    renderUrl: '',
    sessionFile: null,
    humanJitterEnabled: false,
    jitterMinMs: 0,
    jitterMaxMs: 0,
    wsHealthCheckIntervalMs: 25
  });
  engine.initHttp2Pool = () => {};
  engine.token = makeFakeJwt('ws_stale_user');

  const dispatched = [];
  engine.dispatchClaimSingleBuffer = (orderId, fiatAmount) => {
    dispatched.push({ orderId, fiatAmount });
    return true;
  };

  try {
    assert.equal(engine.wsHealthCheckIntervalMs, 25);
    assert.equal(engine.wsStaleThresholdMs, 25000);
    assert.equal(new SingularityEngine({ port: 0, renderUrl: '', sessionFile: null }).wsHealthCheckIntervalMs, 10000);

    // 1. Healthy WS: 0 REST calls on startEngine() or direct fetchInitialMarketSnapshot()
    engine.wsClient = { readyState: 1, close: () => {} };
    engine.wsLastMessage = Date.now();
    assert.equal(engine.isWsHealthy(), true);
    engine.startEngine();
    const healthySkip = await engine.fetchInitialMarketSnapshot();
    assert.equal(healthySkip.skipped, 'ws_healthy');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(snapshotCalls.length, 0);

    // 2. Stale WS (>25s silent) is detected as unhealthy and wsHealthTimer triggers reconnect
    engine.wsLastMessage = Date.now() - 26000;
    assert.equal(engine.isWsHealthy(), false);

    let reconnectTriggered = 0;
    const origInitWs = engine.initWebSocket.bind(engine);
    engine.connectSocketSlot = () => {};
    origInitWs();
    engine.initWebSocket = () => {
      reconnectTriggered += 1;
      clearInterval(engine.wsHealthTimer);
    };
    engine.wsLastMessage = Date.now() - 26000;
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(reconnectTriggered >= 1, 'Expected 25s stale threshold to trigger WS reconnect');

    // 3. WS down: startEngine() performs exactly 1 one-shot snapshot & debounces subsequent starts
    engine.wsClient = null;
    engine.lastSnapshotFetchAt = 0;
    engine.startEngine();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(snapshotCalls.length, 1);
    assert.equal(snapshotCalls[0].url, '/api/trade-api/trader-cabinet-pwa/payouts/new?limit=20&offset=0');
    assert.deepEqual(dispatched, [{ orderId: 'ord-snap00001', fiatAmount: 25000 }]);

    // Debounced on immediate second startEngine() -> still 1 total REST call
    engine.startEngine();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(snapshotCalls.length, 1);
  } finally {
    engine.logout();
    await new Promise((resolve) => mockExchange.close(resolve));
  }
});

test('Close-order bursts queue with spacing delay, deduplicate via queuedSpacingIds, and re-check guards', async () => {
  const engine = new SingularityEngine({
    port: 0,
    renderUrl: '',
    sessionFile: null,
    minClaimSpacingMs: 100
  });
  const sentPaths = [];
  engine.h2Pool = [{
    destroyed: false,
    closed: false,
    request: (headers) => {
      sentPaths.push(headers[':path']);
      return { setTimeout: () => {}, end: () => {}, on: () => {} };
    }
  }];
  engine.token = makeFakeJwt('burst_queue_user');
  engine.isPaused = false;

  try {
    // 1. Order A dispatches immediately; Orders B (duplicate twice) and C arrive within <100ms
    assert.equal(engine.dispatchClaimSingleBuffer('ord-burst0001', 20000, engine.engineEpoch), true);
    assert.equal(engine.dispatchClaimSingleBuffer('ord-burst0002', 20000, engine.engineEpoch), false);
    assert.equal(engine.dispatchClaimSingleBuffer('ord-burst0002', 20000, engine.engineEpoch), false);
    assert.equal(engine.dispatchClaimSingleBuffer('ord-burst0003', 20000, engine.engineEpoch), false);

    assert.equal(sentPaths.length, 1);
    assert.equal(engine.queuedSpacingIds.has('ord-burst0002'), true);
    assert.equal(engine.queuedSpacingIds.has('ord-burst0003'), true);
    assert.equal(engine.pendingJitterTimers.size, 2); // Deduplicated ord-burst0002

    // Wait for B (after ~105ms) and C (re-queued for ~105ms later) to drain cleanly
    for (let i = 0; i < 20 && sentPaths.length < 3; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(sentPaths.length, 3);
    assert.equal(engine.queuedSpacingIds.size, 0);
    engine.inFlight.clear();

    // 2. Guards: pauseEngine clears queuedSpacingIds & pendingJitterTimers; failed/claimed orders do not fire
    engine.lastClaimDispatchTime = 0;
    assert.equal(engine.dispatchClaimSingleBuffer('ord-burst0004', 20000, engine.engineEpoch), true);
    assert.equal(engine.dispatchClaimSingleBuffer('ord-burst0005', 20000, engine.engineEpoch), false);
    assert.equal(engine.dispatchClaimSingleBuffer('ord-burst0006', 20000, engine.engineEpoch), false);
    engine.claimedIds.add('ord-burst0005');
    engine.failedIds.set('ord-burst0006', Date.now() + 10000);
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(sentPaths.length, 4); // Neither claimed nor failed queued order fired

    // pauseEngine cancels pending spacing queue
    engine.lastClaimDispatchTime = Date.now();
    assert.equal(engine.dispatchClaimSingleBuffer('ord-burst0007', 20000, engine.engineEpoch), false);
    assert.equal(engine.queuedSpacingIds.has('ord-burst0007'), true);
    engine.pauseEngine('USER_STOP');
    assert.equal(engine.queuedSpacingIds.size, 0);
    assert.equal(engine.pendingJitterTimers.size, 0);
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(sentPaths.length, 4);
  } finally {
    engine.logout();
  }
});

test('Low-latency transport pre-refreshes expiring DNS cache and heals empty H2 pool on startEngine', async () => {
  let sysCalls = 0;
  const resolver = new CachedDnsResolver({
    ttlMs: 5000,
    systemLookup: (_host, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      sysCalls += 1;
      callback(null, [{ address: '203.0.113.10', family: 4 }]);
    }
  });

  await resolver.resolve('exchange.example');
  assert.equal(sysCalls, 1);
  // Not within 100ms of expiring -> skips redundant DNS lookup
  assert.equal(await resolver.refreshIfExpiringSoon('exchange.example', 100), false);
  assert.equal(sysCalls, 1);
  // Within 10000ms -> pre-refreshes proactively
  assert.equal(await resolver.refreshIfExpiringSoon('exchange.example', 10000), true);
  assert.equal(sysCalls, 2);

  // Verify startEngine triggers initHttp2Pool only when H2 pool has 0 live clients
  const engine = new SingularityEngine({ port: 0, renderUrl: '', sessionFile: null });
  let poolInits = 0;
  engine.initHttp2Pool = () => {
    poolInits += 1;
    engine.h2Pool = [{ destroyed: false, closed: false }, { destroyed: false, closed: false }];
  };
  engine.wsClient = { readyState: 1 };
  engine.wsLastMessage = Date.now();
  engine.token = makeFakeJwt('h2_heal_user');
  try {
    engine.h2Pool = [{ destroyed: true, closed: true }, null];
    engine.startEngine();
    assert.equal(poolInits, 1);
    engine.startEngine();
    assert.equal(poolInits, 1); // Already healthy -> no churn
  } finally {
    engine.logout();
  }
});

test('Overlapping token renewal keeps engine LIVE, preserves counters, handles short JWTs and transient errors, and ignores post-logout races', async () => {
  let loginMode = 'ok';
  let loginCalls = 0;
  let renewedJwt = makeFakeJwt('renew_pc_user', 7200);
  const mockAuth = http.createServer((req, res) => {
    if (req.url === '/api/login') {
      loginCalls += 1;
      if (loginMode === 'network_drop') {
        res.socket.destroy();
        return;
      }
      if (loginMode === '401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid credentials' }));
      }
      if (loginMode === '403') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Forbidden' }));
      }
      if (loginMode === '408') {
        res.writeHead(408, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Request Timeout' }));
      }
      if (loginMode === '2fa') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ require2fa: true, error: '2FA required' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ token: renewedJwt }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockAuth.listen(0, '127.0.0.1', resolve));
  const authPort = mockAuth.address().port;

  const engine = new SingularityEngine({
    port: 0,
    targetOrigin: `http://127.0.0.1:${authPort}`,
    renderUrl: '',
    sessionFile: null,
    renewalCooldownMs: 60000
  });
  engine.initHttp2Pool = () => {};
  engine.initWebSocket = () => {};
  engine.h2Pool = [{ destroyed: false, closed: false, request: () => ({ setTimeout: () => {}, end: () => {}, on: () => {} }) }];

  const events = [];
  engine.sseClients.add({
    write(chunk) {
      if (chunk.startsWith('data: ')) {
        try { events.push(JSON.parse(chunk.slice(6).trim())); } catch {}
      }
    }
  });

  try {
    // 1. Renewal delay avoids 10s spin on short-lived JWTs
    assert.equal(engine.computeTokenRenewalDelayMs(60 * 60 * 1000), 45 * 60 * 1000);
    assert.equal(engine.computeTokenRenewalDelayMs(10 * 60 * 1000), 450_000);
    assert.equal(engine.computeTokenRenewalDelayMs(30 * 1000), 60_000);
    assert.equal(engine.computeTokenRenewalDelayMs(-5000), 60_000);

    // 2. Manual login starts paused and resets counters
    const initialJwt = makeFakeJwt('renew_pc_user', 3600);
    engine.username = 'renew_pc_user';
    engine.password = 'secret-pass';
    await engine.activateSession(initialJwt, 'sid=old_pc');
    engine.startEngine();
    engine.handleClaimResponse('ord-win-ren01', 20000, 200, '{}', 10, false);
    engine.consecutiveErrors = 2;
    assert.equal(engine.isPaused, false);
    assert.equal(engine.sessionWinsCount, 1);
    assert.equal(engine.activeProcessingCount, 1);

    // 3. Successful overlapping renewal keeps engine LIVE and preserves counters/slots/cookies
    const renewed = await engine.renewTokenOverlapping();
    assert.equal(renewed, true);
    assert.equal(engine.token, renewedJwt);
    assert.equal(engine.cookies, 'sid=old_pc');
    assert.equal(engine.isPaused, false);
    assert.equal(engine.sessionWinsCount, 1);
    assert.equal(engine.claimsToday, 1);
    assert.equal(engine.totalFiatClaimed, 20000);
    assert.equal(engine.activeProcessingCount, 1);
    assert.equal(engine.consecutiveErrors, 0);
    assert.ok(engine.minutePaceUntil > Date.now());
    assert.ok(events.some((e) => e.type === 'TOKEN_RENEWED'));

    // 4. Fresh manual activateSession (isRenewal=false) still pauses, resets, and clears cookies when null
    await engine.activateSession(initialJwt, null, { isRenewal: false });
    assert.equal(engine.cookies, null);
    assert.equal(engine.isPaused, true);
    assert.equal(engine.sessionWinsCount, 0);
    assert.equal(engine.activeProcessingCount, 0);

    // 5. Transient network error during renewal keeps running and does NOT emit AUTH_EXPIRED
    engine.startEngine();
    events.length = 0;
    loginMode = 'network_drop';
    const netFail = await engine.renewTokenOverlapping();
    assert.equal(netFail, false);
    assert.equal(engine.isPaused, false);
    assert.equal(events.some((e) => e.type === 'AUTH_EXPIRED'), false);
    assert.equal(events.some((e) => e.type === 'ENGINE_NOTICE' && e.health === 'INFO'), true);

    // 6. Non-transient 401/403/408/2FA while token is still valid MUST keep running without AUTH_EXPIRED
    for (const mode of ['401', '403', '408', '2fa']) {
      engine.renewalBlockedByAuth = false;
      events.length = 0;
      loginMode = mode;
      const res = await engine.renewTokenOverlapping();
      assert.equal(res, false);
      assert.equal(engine.isPaused, false);
      assert.equal(events.some((e) => e.type === 'AUTH_EXPIRED'), false);
      assert.equal(events.some((e) => e.type === 'ENGINE_NOTICE' && e.health === 'INFO'), true);
      if (mode === '2fa') {
        assert.equal(engine.renewalBlockedByAuth, true);
      }
    }

    // 7. Transient network error when token IS expired keeps retrying without AUTH_EXPIRED
    engine.renewalBlockedByAuth = false;
    engine.tokenExpiry = Date.now() - 1000;
    events.length = 0;
    loginMode = 'network_drop';
    assert.equal(await engine.renewTokenOverlapping(), false);
    assert.equal(engine.isPaused, false);
    assert.equal(events.some((e) => e.type === 'AUTH_EXPIRED'), false);

    // 8. Real 401 when token IS expired emits AUTH_EXPIRED and pauses cleanly
    events.length = 0;
    loginMode = '401';
    const authFail = await engine.renewTokenOverlapping();
    assert.equal(authFail, false);
    assert.equal(engine.isPaused, true);
    assert.equal(events.some((e) => e.type === 'AUTH_EXPIRED'), true);

    // 9. Renewal racing with logout MUST NOT resurrect session
    const staleGen = engine.sessionGen;
    engine.logout();
    const raceRes = await engine.activateSession(renewedJwt, null, { isRenewal: true, expectedSessionGen: staleGen });
    assert.equal(raceRes.ok, false);
    assert.equal(engine.token, null);
    assert.equal(engine.getStatusSnapshot().authenticated, false);
    assert.equal(engine.isPaused, true);
    assert.ok(loginCalls >= 3);
  } finally {
    engine.logout();
    await new Promise((resolve) => mockAuth.close(resolve));
  }
});

test('Scattered 401s reset on authenticated 424/409/423 responses and H2 stream errors do not pause engine on 424', async () => {
  const engine = new SingularityEngine({
    port: 0,
    renderUrl: '',
    sessionFile: null,
    minClaimSpacingMs: 0
  });
  engine.initHttp2Pool = () => {};
  engine.initWebSocket = () => {};
  engine.token = makeFakeJwt('resilience_pc_user');
  engine.isPaused = false;

  try {
    // 1. 3 transient 401s followed by 424 ERROR_PAYOUT_ALREADY_PROCESSED resets consecutiveErrors to 0
    for (let i = 1; i <= 3; i += 1) {
      engine.handleClaimResponse(`ord-auth-pre-${i}`, 20000, 401, JSON.stringify({ error: 'unauthorized' }), 10, false);
    }
    assert.equal(engine.consecutiveErrors, 3);
    assert.equal(engine.isPaused, false);

    engine.handleClaimResponse('ord-424-reset1', 20000, 424, JSON.stringify({ error: 'ERROR_PAYOUT_ALREADY_PROCESSED' }), 10, false);
    assert.equal(engine.consecutiveErrors, 0);
    assert.equal(engine.isPaused, false);

    // A later single 401 must NOT trigger FATAL pause (count is 1, not 4)
    engine.handleClaimResponse('ord-auth-post1', 20000, 401, JSON.stringify({ error: 'unauthorized' }), 10, false);
    assert.equal(engine.consecutiveErrors, 1);
    assert.equal(engine.isPaused, false);

    // 409, 423, debounce 429, and non-auth 400 also reset consecutiveErrors (and "jwt"/"unauthorized" in 409/423/424 body is ignored)
    engine.handleClaimResponse('ord-409-reset1', 20000, 409, JSON.stringify({ error: 'ERROR_PAYOUT_ALREADY_ACCEPTED', message: 'unauthorized' }), 10, false);
    assert.equal(engine.consecutiveErrors, 0);
    engine.handleClaimResponse('ord-auth-post2', 20000, 401, JSON.stringify({ error: 'unauthorized' }), 10, false);
    engine.handleClaimResponse('ord-423-reset1', 20000, 423, JSON.stringify({ error: 'LIMIT', message: 'jwt' }), 10, false);
    assert.equal(engine.consecutiveErrors, 0);
    engine.handleClaimResponse('ord-auth-post3', 20000, 401, JSON.stringify({ error: 'unauthorized' }), 10, false);
    engine.handleClaimResponse('ord-deb-reset1', 20000, 429, JSON.stringify({ error: 'ERROR_DEBOUNCE' }), 10, false);
    if (engine.reprobeTimers.has('ord-deb-reset1')) {
      clearTimeout(engine.reprobeTimers.get('ord-deb-reset1'));
      engine.reprobeTimers.delete('ord-deb-reset1');
    }
    assert.equal(engine.consecutiveErrors, 0);
    engine.handleClaimResponse('ord-auth-post4', 20000, 401, JSON.stringify({ error: 'unauthorized' }), 10, false);
    engine.handleClaimResponse('ord-400-reset1', 20000, 400, JSON.stringify({ error: 'CUSTOM_RULE' }), 10, false);
    assert.equal(engine.consecutiveErrors, 0);

    // 2. 4 transient H2 req.on('error') events followed by 424 must NOT pause engine
    let errorCb = null;
    engine.h2Pool = [{
      destroyed: false,
      closed: false,
      request: () => ({
        setTimeout: () => {},
        end: () => {},
        on: (ev, cb) => {
          if (ev === 'error') errorCb = cb;
        }
      })
    }];
    for (let i = 1; i <= 4; i += 1) {
      errorCb = null;
      assert.equal(engine.dispatchClaimSingleBuffer(`ord-h2err-000${i}`, 20000, engine.engineEpoch), true);
      assert.equal(typeof errorCb, 'function');
      errorCb(new Error('stream reset'));
    }
    assert.equal(engine.consecutiveErrors, 0);
    engine.handleClaimResponse('ord-424-afterh2', 20000, 424, JSON.stringify({ error: 'ERROR_PAYOUT_ALREADY_PROCESSED' }), 10, false);
    assert.equal(engine.isPaused, false);
  } finally {
    engine.logout();
  }
});

test('WS handshake failures trigger overlapping renewal and fall back to reconnect without stranding WS', async () => {
  const origWebSocket = globalThis.WebSocket;
  const createdSockets = [];

  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.handlers = {};
      createdSockets.push(this);
    }
    addEventListener(ev, cb) {
      (this.handlers[ev] ||= []).push(cb);
    }
    emit(ev, payload = {}) {
      for (const cb of this.handlers[ev] || []) cb(payload);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }

  globalThis.WebSocket = MockWebSocket;
  const engine = new SingularityEngine({ port: 0, renderUrl: '', sessionFile: null, renewalCooldownMs: 5000 });
  let renewCalls = 0;
  let renewShouldSucceed = false;
  engine.username = 'ws_pc_user';
  engine.password = 'pw';
  engine.token = makeFakeJwt('ws_pc_user', 3600);
  engine.isPaused = false;
  engine.lastRenewalAttemptAt = 0;
  engine.renewTokenOverlapping = async () => {
    renewCalls += 1;
    if (renewShouldSucceed) {
      engine.token = makeFakeJwt('ws_pc_user', 7200);
      engine.connectSocketSlot('A');
      return true;
    }
    return false;
  };

  try {
    // 1. Failing renewal on 2nd WS failure preserves failure count and schedules fallback reconnect
    engine.connectSocketSlot('A');
    assert.equal(createdSockets.length, 1);
    createdSockets[0].emit('error');
    createdSockets[0].emit('close');
    assert.equal(engine.wsHandshakeFailures, 1);
    assert.ok(engine.wsReconnectTimer);
    clearTimeout(engine.wsReconnectTimer);

    engine.connectSocketSlot('A');
    createdSockets[1].emit('error');
    createdSockets[1].emit('close');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(renewCalls, 1);
    assert.equal(engine.wsHandshakeFailures, 2);
    assert.ok(engine.wsReconnectTimer, 'Expected fallback reconnect timer after failed WS-triggered renewal');
    clearTimeout(engine.wsReconnectTimer);

    // 2. Successful renewal reconnects immediately and resets wsHandshakeFailures
    renewShouldSucceed = true;
    engine.lastRenewalAttemptAt = 0;
    engine.connectSocketSlot('A');
    createdSockets[2].emit('error');
    createdSockets[2].emit('close');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(renewCalls, 2);
    assert.equal(engine.wsHandshakeFailures, 0);
    assert.equal(createdSockets.length, 4);
    assert.equal(engine.isPaused, false);

    // 3. Auth close code 1008 without 'error' event (even with intervening 'open') triggers renewal on 2nd close
    engine.lastRenewalAttemptAt = 0;
    createdSockets[3].emit('open');
    createdSockets[3].emit('close', { code: 1008 });
    assert.equal(engine.wsHandshakeFailures, 1);
    clearTimeout(engine.wsReconnectTimer);
    engine.connectSocketSlot('A');
    createdSockets[4].emit('open');
    createdSockets[4].emit('close', { code: 4401 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(renewCalls, 3);
    assert.equal(engine.wsHandshakeFailures, 0);
    assert.equal(engine.isPaused, false);
  } finally {
    globalThis.WebSocket = origWebSocket;
    engine.logout();
  }
});

test('4-order 401 burst during in-flight renewal keeps engine LIVE and completes with renewed token', async () => {
  let resolveLogin;
  const loginGate = new Promise((r) => { resolveLogin = r; });
  const renewedJwt = makeFakeJwt('burst_renew_pc', 7200);
  const mockAuth = http.createServer(async (req, res) => {
    if (req.url === '/api/login') {
      await loginGate;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ token: renewedJwt }));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockAuth.listen(0, '127.0.0.1', resolve));
  const authPort = mockAuth.address().port;

  const engine = new SingularityEngine({
    port: 0,
    targetOrigin: `http://127.0.0.1:${authPort}`,
    renderUrl: '',
    sessionFile: null
  });
  engine.initHttp2Pool = () => {};
  engine.initWebSocket = () => {};
  const events = [];
  engine.sseClients.add({
    write(chunk) {
      if (chunk.startsWith('data: ')) {
        try { events.push(JSON.parse(chunk.slice(6).trim())); } catch {}
      }
    }
  });

  try {
    engine.username = 'burst_renew_pc';
    engine.password = 'secret';
    await engine.activateSession(makeFakeJwt('burst_renew_pc', 3600), 'sid=keep_pc');
    engine.startEngine();

    for (let i = 1; i <= 4; i += 1) {
      engine.handleClaimResponse(`ord-burst-401-${i}`, 20000, 401, JSON.stringify({ error: 'unauthorized' }), 10, false);
    }
    assert.equal(engine.isRenewingToken, true);
    assert.equal(engine.isPaused, false);
    assert.equal(events.some((e) => e.health === 'FATAL'), false);

    resolveLogin();
    for (let i = 0; i < 40 && engine.isRenewingToken; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(engine.isPaused, false);
    assert.equal(engine.consecutiveErrors, 0);
    assert.equal(engine.token, renewedJwt);
    assert.equal(engine.cookies, 'sid=keep_pc');
  } finally {
    resolveLogin();
    engine.logout();
    await new Promise((resolve) => mockAuth.close(resolve));
  }
});

test('PC claim timeout is 3000ms, preserves healthy H2 session, and ignores post-timeout error events', () => {
  const engine = new SingularityEngine({ port: 0, targetOrigin: 'https://exchange.example', renderUrl: '', sessionFile: null });
  assert.equal(engine.claimTimeoutMs, 3000);

  let poolInits = 0;
  let dnsInvalidations = 0;
  let recordedTimeoutMs = 0;
  let timeoutCb = null;
  let reqHandlers = {};
  engine.initHttp2Session = () => { poolInits += 1; };
  engine.dnsResolver.invalidate = () => { dnsInvalidations += 1; };
  engine.h2Pool = [{
    destroyed: false,
    closed: false,
    request: () => ({
      setTimeout: (ms, cb) => {
        recordedTimeoutMs = ms;
        timeoutCb = cb;
      },
      close: () => {
        // Simulate NGHTTP2_CANCEL firing stream error immediately after timeout closes stream
        reqHandlers.error?.(new Error('stream cancelled'));
      },
      end: () => {},
      on: (ev, cb) => { reqHandlers[ev] = cb; }
    })
  }];
  engine.token = makeFakeJwt('timeout_pc_user');
  engine.isPaused = false;

  const notices = [];
  engine.sseClients.add({
    write(chunk) {
      if (chunk.startsWith('data: ')) {
        try {
          const parsed = JSON.parse(chunk.slice(6).trim());
          if (parsed.type === 'ENGINE_NOTICE') notices.push(parsed);
        } catch {}
      }
    }
  });

  try {
    const before = Date.now();
    assert.equal(engine.dispatchClaimSingleBuffer('ord-timeout-01', 25000, engine.engineEpoch), true);
    assert.equal(recordedTimeoutMs, 3000);
    assert.equal(typeof timeoutCb, 'function');

    timeoutCb();
    assert.equal(poolInits, 0, 'Healthy H2 session must NOT be recycled on single read timeout');
    assert.equal(dnsInvalidations, 0, 'Post-timeout cancelled error must NOT invalidate DNS');
    assert.ok(engine.failedIds.get('ord-timeout-01') >= before + 55000, 'Post-timeout error must NOT overwrite 60s failedIds down to 5s');
    assert.equal(engine.inFlight.size, 0);
    assert.match(notices[notices.length - 1].message, /timed out/i);

    // Late timeout firing after a successful end() must be ignored (no failedIds entry, no timeout notice)
    const noticeCountBeforeWin = notices.length;
    engine.lastClaimDispatchTime = 0;
    reqHandlers = {};
    assert.equal(engine.dispatchClaimSingleBuffer('ord-won-race01', 25000, engine.engineEpoch), true);
    reqHandlers.response({ ':status': 200 });
    reqHandlers.end();
    assert.equal(engine.claimedIds.has('ord-won-race01'), true);
    timeoutCb();
    assert.equal(engine.failedIds.has('ord-won-race01'), false, 'Late timeout after 200 end must NOT mark won order failed');
    assert.equal(notices.length, noticeCountBeforeWin, 'Late timeout after 200 end must NOT emit timeout notice');

    // Top-level payoutId on PAYOUT_CONFIRMED matches specific slot instead of evicting oldest
    engine.activeProcessingDeadlines = [
      { orderId: 'ord-slot-1', expiresAt: Date.now() + 60000 },
      { orderId: 'ord-slot-2', expiresAt: Date.now() + 60000 },
      { orderId: 'ord-slot-3', expiresAt: Date.now() + 60000 }
    ];
    engine.processWebSocketNotification(JSON.stringify({ type: 'PAYOUT_CONFIRMED', payoutId: 'ord-slot-2' }), 'A');
    assert.deepEqual(engine.activeProcessingDeadlines.map((s) => s.orderId), ['ord-slot-1', 'ord-slot-3']);
  } finally {
    engine.logout();
  }
});
