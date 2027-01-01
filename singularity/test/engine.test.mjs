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
  selectStableDesktopUserAgent
} from '../engine/singularity-engine.mjs';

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
    await new Promise((r) => setTimeout(r, 80));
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
    await new Promise((r) => setTimeout(r, 80));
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

test('Anti-collision defaults: single WS, single H2, stochastic jitter, stable UAs, and forbidden-path guard', () => {
  const engine = new SingularityEngine({ port: 0, renderUrl: '', sessionFile: null });
  assert.equal(engine.dualWebSocketEnabled, false);
  assert.equal(engine.h2PoolSize, 1);
  assert.equal(engine.humanJitterEnabled, true);
  assert.ok(engine.minClaimSpacingMs >= 250);
  assert.ok(engine.maxClaimsPerMinute <= 12);

  for (let i = 0; i < 30; i += 1) {
    const delay = engine.generateReflexDelay();
    assert.ok(delay >= 18 && delay <= 55, `Expected jitter in [18, 55], got ${delay}`);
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

  // 424 simultaneous -> INFO notice only, does NOT block next order for 15s
  engine.handleClaimResponse('order-simul001', 25000, 424, JSON.stringify({ message: 'simultaneous order' }), 10, false);
  assert.equal(engine.isPaused, false);
  assert.equal(engine.consecutiveErrors, 0);
  assert.equal(notices[notices.length - 1].health, 'INFO');
  assert.equal(engine.dispatchClaimSingleBuffer('order-next0002', 25000, engine.engineEpoch), true);
  engine.inFlight.clear();

  // Non-debounce 429 & 503 & 423 -> INFO notice only, never pause engine
  engine.handleClaimResponse('order-rate0001', 25000, 429, JSON.stringify({ error: 'TOO_MANY_REQUESTS' }), 10, false);
  engine.handleClaimResponse('order-srv00001', 25000, 503, 'Service Unavailable', 10, false);
  engine.handleClaimResponse('order-lim00001', 25000, 423, JSON.stringify({ error: 'ERROR_PAYOUT_FIRST_N_AMOUNT_FIAT_EXCEEDED' }), 10, false);
  assert.equal(engine.isPaused, false);
  assert.equal(engine.consecutiveErrors, 0);
  assert.ok(engine.failedIds.has('order-lim00001'));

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

    // Explicit logout MUST clear session file
    engine2.logout();
    assert.equal(fs.existsSync(sessionFile), false);
    assert.equal(engine2.getStatusSnapshot().authenticated, false);
  } finally {
    await engine2.stopServer();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
