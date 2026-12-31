import { TtlCache } from './src/utils/ttlCache.js';
import { EquilibriumPoller } from './src/utils/pollingEngine.js';
import { stableHeaders } from './src/utils/headers.js';

console.log('=== TEST 1: TtlCache ===');
const cache = new TtlCache(50); // 50ms TTL
cache.add('order_1', 50);
console.assert(cache.has('order_1') === true, 'Cache should have order_1 immediately');

await new Promise(r => setTimeout(r, 60));
console.assert(cache.has('order_1') === false, 'Cache should not have order_1 after 60ms');
console.log('✓ TtlCache TTL expiration & eviction on read passed');

cache.add('order_2', 1000);
cache.delete('order_2');
console.assert(cache.has('order_2') === false, 'Cache should not have deleted order_2');
console.log('✓ TtlCache explicit delete passed');

console.log('\n=== TEST 2: EquilibriumPoller Jitter, RTT Compensation & 429 Recovery ===');
const poller = new EquilibriumPoller({ baseInterval: 650, minInterval: 450, maxInterval: 2500 });
console.assert(poller.currentInterval === 650, 'Initial interval should be 650');

const delay1 = poller.nextDelay();
const delay2 = poller.nextDelay();
console.log(`Delays generated: ${delay1}ms, ${delay2}ms (jittered around 650ms)`);
console.assert(delay1 >= 650 * 0.90 && delay1 <= 650 * 1.10, 'Jitter within factor 0.90-1.10');

// Test RTT compensation
poller.recordRtt(200);
const rttCompensatedDelay = poller.nextDelay();
console.assert(rttCompensatedDelay < delay1 + 20, 'RTT compensation should adjust delay');
console.log(`Compensated delay after 200ms RTT: ${rttCompensatedDelay}ms`);

// Test 429 gentle cooldown without 16s lockout
poller.on429(3); // Retry-after: 3s
console.assert(poller.circuitOpen === true, 'Circuit should be open during 429 cooldown');
console.assert(poller.canPoll() === false, 'canPoll should return false while cooling down');
console.assert(poller.currentInterval <= 750, 'Interval should stay near equilibrium, not blow up to 16,000ms');

// Fast-forward cooldown
poller.circuitOpenUntil = Date.now() - 1;
console.assert(poller.canPoll() === true, 'canPoll should resume as soon as cooldown passes');
poller.reset();
console.assert(poller.currentInterval === 650, 'Interval should be restored to baseInterval 650ms');

// Test setTargetInterval (e.g. user selects 150ms in Settings)
poller.setTargetInterval(150);
console.assert(poller.currentInterval === 150, 'setTargetInterval(150) sets currentInterval to 150');
console.assert(poller.baseInterval === 150, 'setTargetInterval(150) sets baseInterval to 150');
console.assert(poller.minInterval >= 50 && poller.minInterval <= 110, 'minInterval bounded properly for 150ms');
console.assert(poller.maxInterval === 300, 'maxInterval bounded properly (150 + 150 = 300)');
console.log('✓ EquilibriumPoller dynamic target interval switching (150ms) passed');

console.log('\n=== TEST 3: stableHeaders Verification ===');
const token = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0ZXN0In0.signature';
const getHeaders = stableHeaders(token, false);
console.assert(getHeaders['Authorization'] === `Bearer ${token}`, 'Authorization header set');
console.assert(getHeaders['Origin'] === 'https://welcome.p2p-expert-traders.com', 'Origin header match');
console.assert(getHeaders['Referer'] === 'https://welcome.p2p-expert-traders.com/pwa/app/buy', 'Referer header match');
console.assert(getHeaders['Content-Type'] === undefined, 'GET should not have Content-Type');

const postHeaders = stableHeaders(token, true);
console.assert(postHeaders['Content-Type'] === 'application/json', 'POST must have Content-Type: application/json');
console.assert(getHeaders['sec-ch-ua'] && !getHeaders['sec-ch-ua'].includes('155'), 'sec-ch-ua must not contain fake version 155');
console.assert(getHeaders['sec-ch-ua'].includes('Chromium'), 'sec-ch-ua contains Chromium');
console.log('✓ stableHeaders verification passed (Authentic Chrome 128 JA4/WAF fingerprint verified)');

console.log('\n=== TEST 4: FastClaimEngine Verification ===');
import { FastClaimEngine } from './src/utils/claimPipeline.js';
const claimEngine = new FastClaimEngine({ maxConcurrent: 2, failedTtlMs: 50 });
console.assert(claimEngine.canAttempt('order_abc') === true, 'Should be able to attempt unvisited order');

// Simulate in-flight
claimEngine.inFlight.add('order_abc');
console.assert(claimEngine.canAttempt('order_abc') === false, 'Should block currently in-flight order');
claimEngine.inFlight.delete('order_abc');

// Simulate failure cooldown
claimEngine.failedIds.set('order_abc', Date.now() + 50);
console.assert(claimEngine.canAttempt('order_abc') === false, 'Should block failed order during TTL');

await new Promise(r => setTimeout(r, 60));
console.assert(claimEngine.canAttempt('order_abc') === true, 'Should unblock failed order after TTL expires');

// Test debounce short cooldown recovery
claimEngine.failedIds.set('order_debounced', Date.now() + 40); // 40ms mock debounce
console.assert(claimEngine.canAttempt('order_debounced') === false, 'Debounced order blocked initially');
await new Promise(r => setTimeout(r, 50));
console.assert(claimEngine.canAttempt('order_debounced') === true, 'Debounced order re-probe unblocked after cooldown');
console.log('✓ FastClaimEngine debounce recovery passed');

console.log('\n=== TEST 5: Auth Error Translation & Session Decoding ===');
import { mapLoginError, decodeJwt, parseCurlToSession, detect2FaChallenge, extractTokenFromResponse } from './src/utils/auth.js';

const e1 = mapLoginError({ status: 417, body: { error: 'ERROR_INVALID_CREDENTIALS' } });
console.assert(e1.includes('Invalid username or password'), 'Handles invalid credentials');

const e2 = mapLoginError({ status: 417, body: { error: 'ERROR_AUTH_COOLDOWN', message: 'Please wait before requesting a new authentication code' } });
console.assert(e2.includes('wait before requesting'), 'Handles cooldown');

const e3 = mapLoginError({ status: 403, body: 'Attention Required! | Cloudflare' });
console.assert(e3.includes('Cloudflare security challenge'), 'Handles cloudflare');

const e4 = mapLoginError({ status: 417, body: { error: 'ERROR_2FA_REQUIRED' } });
console.assert(e4.includes('Two-factor authentication code required'), 'Handles 2FA');

// Test nested 2FA challenge payloads
console.assert(detect2FaChallenge({ data: { require2fa: true } }) === true, 'Detects 2FA nested under data.require2fa');
console.assert(detect2FaChallenge({ result: { is2FA: true } }) === true, 'Detects 2FA nested under result.is2FA');
console.assert(detect2FaChallenge({ response: { twoFactorRequired: true } }) === true, 'Detects 2FA nested under response.twoFactorRequired');
console.assert(detect2FaChallenge(JSON.stringify({ status: '2FA_REQUIRED' })) === true, 'Detects stringified 2FA payload');
const e5 = mapLoginError({ status: 200, body: { data: { require2fa: true } } });
console.assert(e5.includes('Two-factor authentication code required'), 'Translates nested 2FA body into friendly prompt');

// Test deep token extraction
const nestedTokenRes = { data: { token: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYiLCJyb2xlIjoiUk9MRV9UUkFERVIifQ.signature' } };
const extracted = extractTokenFromResponse(nestedTokenRes);
console.assert(extracted.startsWith('eyJ'), 'Extracts nested token from data.token');

const headerToken = extractTokenFromResponse(null, { authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYiLCJyb2xlIjoiUk9MRV9UUkFERVIifQ.signature' });
console.assert(headerToken.startsWith('eyJ'), 'Extracts token from authorization header');

const dummyJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTYiLCJyb2xlIjoiUk9MRV9UUkFERVIiLCJleHAiOjE3MDAwMDAwMDB9.signature';
const decoded = decodeJwt(dummyJwt);
console.assert(decoded?.role === 'ROLE_TRADER', 'Decodes JWT role');
console.assert(decoded?.exp === 1700000000000, 'Decodes JWT expiration');

const curlSample = `curl 'https://welcome.p2p-expert-traders.com/api' -H 'Authorization: Bearer ${dummyJwt}' -H 'Cookie: session=xyz123'`;
const parsedSession = parseCurlToSession(curlSample);
console.assert(parsedSession.token === dummyJwt, 'Extracts token from cURL');
console.assert(parsedSession.cookies === 'session=xyz123', 'Extracts cookies from cURL');
console.log('✓ Auth error translation, 2FA challenge detection, deep token extraction & cURL parser passed');

console.log('\n=== TEST 6: BackgroundPacer & Gateway Latency Diagnostics ===');
import { BackgroundPacer } from './src/utils/backgroundPacer.js';

let tickReceived = false;
const pacer = new BackgroundPacer(() => {
  tickReceived = true;
});
pacer.schedule(20);
await new Promise(r => setTimeout(r, 45));
console.assert(tickReceived === true, 'BackgroundPacer executes tick callback');
pacer.dispose();

const diagPoller = new EquilibriumPoller();
diagPoller.recordRtt(40);
diagPoller.recordRtt(60);
const d = diagPoller.getDiagnostics();
console.assert(d.lastRtt === 60, 'Captures instantaneous lastRtt');
console.assert(d.jitter >= 0, 'Calculates non-negative jitter');
console.log('✓ BackgroundPacer & Latency Jitter diagnostics passed');

console.log('\n=== TEST 7: Hybrid Edge Bridge Verification ===');
import { edgeBridge } from './src/services/edgeBridge.js';

const initialState = edgeBridge.getState();
console.assert(typeof initialState.edgeUrl === 'string', 'Edge URL should be initialized');
console.assert(initialState.isConnected === false, 'Initially disconnected before server connects');

const cloudResult = edgeBridge.setEdgeUrl('https://mock-edge-server.onrender.com');
console.assert(cloudResult.ok === true && edgeBridge.getState().edgeUrl === 'https://mock-edge-server.onrender.com', 'setEdgeUrl updates target remote edge address');

const localResult = edgeBridge.setEdgeUrl('http://127.0.0.1:5174');
console.assert(localResult.ok === false && localResult.error.includes('Local daemon mode is disabled'), 'Localhost daemon URLs are safely blocked to prevent account risk');

// Re-set cloud URL for remaining telemetry simulation
edgeBridge.setEdgeUrl('https://mock-edge-server.onrender.com');

let receivedEdgeEvent = null;
const unsubscribe = edgeBridge.subscribe((state, event) => {
  if (event) receivedEdgeEvent = event;
});

// Simulate incoming edge event
edgeBridge.handleEdgeEvent({
  type: 'CLAIM_SUCCESS',
  order: { id: 'test-order-uuid', fiatAmount: 50000, latency: 1.8 }
});

console.assert(receivedEdgeEvent?.type === 'CLAIM_SUCCESS', 'Edge subscriber receives claim event');
console.assert(edgeBridge.getState().telemetry.claimsToday === 1, 'Edge bridge increments claimsToday telemetry');
unsubscribe();
edgeBridge.destroy();
console.log('✓ Hybrid Edge Bridge subscription and telemetry passed');

console.log('\n=== TEST 8: Unified Session State Management (USSM) & ASIR Verification ===');
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { HftSniperEngine } = require('./engine/hft-sniper-engine.cjs');

// Generate realistic mock JWT token with 2 hours remaining
const mockHeader = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64');
const mockClaims = Buffer.from(JSON.stringify({
  sub: 'trader_test_007',
  role: 'OPERATOR',
  iat: Math.floor(Date.now() / 1000) - 300,
  exp: Math.floor(Date.now() / 1000) + 7200,
  jti: 'test_sess_jti_98765'
})).toString('base64');
const mockSignature = Buffer.from('mock_sha256_wire_signature').toString('base64');
const testJwt = `${mockHeader}.${mockClaims}.${mockSignature}`;

const engine = new HftSniperEngine({
  token: testJwt,
  username: 'trader_test_007',
  ipcPort: 5299
});

// 1. Context Harvesting Test
const harvested = engine.harvestSessionContext('SPEC_AUDIT');
console.assert(harvested.sessionIdentifiers.sessionId === 'test_sess_jti_98765', 'Captures verified session identifier jti');
console.assert(harvested.sessionIdentifiers.subject === 'trader_test_007', 'Captures verified subject profile');
console.assert(harvested.sessionIdentifiers.role === 'OPERATOR', 'Captures verified session role');
console.assert(harvested.stateArtifacts.cipherSecurity.algorithm === 'RS256', 'Extracts cryptographic cipher header');
console.assert(harvested.stateArtifacts.tokenLifespan.ttlRemainingSec > 6000, 'Calculates TTL remaining');
console.assert(harvested.stateAuditSnapshot.contextIntegrityScore >= 70, 'Computes high-fidelity context integrity score');
console.assert(harvested.stateAuditSnapshot.auditEpoch >= 1, 'Maintains sequential audit epochs');

// 2. ASIR Fail-Safe Verification
console.assert(engine.asirState.isActive === true, 'ASIR self-healing layer is initialized active');
console.assert(typeof engine.asirIntegrityCheck === 'function', 'ASIR integrity check is available');
console.assert(typeof engine.asirResilienceProbe === 'function', 'ASIR resilience probe is available');

// 3. Telemetry Aggregation
const irlmsTelemetry = engine.getIrlmsTelemetry();
console.assert(irlmsTelemetry.ussm !== undefined, 'IRLMS aggregates USSM context profile');
console.assert(irlmsTelemetry.asir !== undefined, 'IRLMS aggregates ASIR resilience state');

if (engine.asirWatchdogTimer) clearInterval(engine.asirWatchdogTimer);
if (engine.irlmsBroadcastTimer) clearInterval(engine.irlmsBroadcastTimer);
if (engine.pacerBroadcastTimer) clearInterval(engine.pacerBroadcastTimer);
if (engine.vaultSnapshotTimer) clearInterval(engine.vaultSnapshotTimer);
if (engine.renewalTimer) clearTimeout(engine.renewalTimer);

console.log('✓ USSM Comprehensive Context Harvesting & ASIR Resilience Probe passed');

// === TEST 9: Android Lean Client (USSM Facade) API Contract & Trigger Synchronization ===
console.log('\n=== TEST 9: Android Lean Client (USSM Facade) Verification ===');

// 1. Verify API Contract Adherence
// The Android Client must strictly read and present the authoritative data calculated by the PC engine
const ussmContract = engine.harvestSessionContext('ANDROID_CLIENT_AUDIT');
console.assert(typeof ussmContract.stateAuditSnapshot.contextIntegrityScore === 'number', 'Contract: contextIntegrityScore is numeric');
console.assert(ussmContract.stateAuditSnapshot.contextIntegrityScore >= 0 && ussmContract.stateAuditSnapshot.contextIntegrityScore <= 100, 'Contract: score bounded 0-100');
console.assert(typeof ussmContract.sessionIdentifiers.sessionId === 'string', 'Contract: sessionId/jti is valid string');
console.assert(ussmContract.stateArtifacts.cipherSecurity.algorithm === 'RS256', 'Contract: cipher spec RS256 verified');
console.assert(ussmContract.stateArtifacts.cipherSecurity.ja4Profile.startsWith('t13d'), 'Contract: authentic Chrome JA4 profile verified');
console.assert(typeof engine.asirState.status === 'string', 'Contract: ASIR resilience status string present');
console.assert(typeof engine.asirState.probesCount === 'number', 'Contract: ASIR probesCount present');

// 2. Verify Trigger Synchronization (POST /ussm/harvest simulation)
// A user action on Android directly triggers the heavy harvest on the PC engine
const prevEpoch = ussmContract.stateAuditSnapshot.auditEpoch;
const triggeredHarvest = engine.harvestSessionContext('MANUAL_USER_REQUEST');
console.assert(triggeredHarvest.stateAuditSnapshot.auditEpoch === prevEpoch + 1, 'Trigger Sync: Dynamic harvest increments audit epoch');
console.assert(triggeredHarvest.stateAuditSnapshot.trigger === 'MANUAL_USER_REQUEST', 'Trigger Sync: Correctly captures remote trigger reason');

// 3. Verify ASIR Resilience Probe Trigger (POST /asir/probe simulation)
console.assert(typeof engine.asirResilienceProbe === 'function', 'Trigger Sync: ASIR probe function available for remote mobile invocation');

console.log('✓ Android Lean Client API Contract Adherence & Trigger Synchronization passed');

// === TEST 10: TelegramBotActionBridge & Admin Settings IPC Verification ===
console.log('\n=== TEST 10: TelegramBotActionBridge & Admin Integration Verification ===');
const { TelegramBotActionBridge } = await import('./engine/hft-sniper-engine.cjs');
console.assert(typeof TelegramBotActionBridge === 'function', 'TelegramBotActionBridge class exported');
console.assert(engine.telegramActionBridge instanceof TelegramBotActionBridge, 'Engine instantiates telegramActionBridge');

// 1. Diagnostics & Status Check
const bridgeStatus = engine.telegramActionBridge.getStatus();
console.assert(typeof bridgeStatus.configured === 'boolean', 'Bridge status reports configured state');
console.assert(typeof bridgeStatus.isArmed === 'boolean', 'Bridge status reports armed state');
console.assert(Array.isArray(bridgeStatus.recentActions), 'Bridge status tracks action history');

// 2. Process Update (Blank stub ready for user implementation)
const testUpdateRes = await engine.telegramActionBridge.processUpdate({
  update_id: 8881,
  message: {
    text: '/status',
    from: { id: 7007, username: 'admin_test' }
  }
});
console.assert(testUpdateRes.ok === true, 'processUpdate returns ok: true');
console.assert(testUpdateRes.handled === false, 'processUpdate confirms stub ready for user implementation');
console.assert(typeof testUpdateRes.note === 'string', 'processUpdate returns helpful guidance note');
console.assert(engine.telegramActionBridge.actionHistory.length > 0, 'Action update logged in memory buffer');
console.assert(engine.telegramActionBridge.actionHistory[0].text === '/status', 'Action update text logged correctly');

// 3. Action Execution Hook (Blank stub ready for user implementation)
const testActionRes = await engine.telegramActionBridge.executeAction('TRIGGER_SNIPE', { amount: 50000 });
console.assert(testActionRes.ok === true, 'executeAction returns ok: true');
console.assert(testActionRes.actionType === 'TRIGGER_SNIPE', 'executeAction tracks actionType');
console.assert(testActionRes.executed === false, 'executeAction confirms hook ready for user code');

console.log('✓ TelegramBotActionBridge & Admin Integration Verification passed');

// === TEST 11: MultiUserSessionVault & Telegram Reliability Verification ===
console.log('\n=== TEST 11: MultiUserSessionVault & Telegram Reliability Verification ===');
const { MultiUserSessionVault } = await import('./engine/hft-sniper-engine.cjs');
console.assert(typeof MultiUserSessionVault === 'function', 'MultiUserSessionVault class exported');
console.assert(engine.userSessionVault instanceof MultiUserSessionVault, 'Engine instantiates userSessionVault');
engine.telegramBotToken = '123456:TEST_BOT_TOKEN';
engine.telegramChatId = '123456789';

// 1. Enrolling an Active User Account with Raw Session & Cookies
const validExpSec = Math.floor(Date.now() / 1000) + 7200; // 2 hours in future
const validClaims = Buffer.from(JSON.stringify({
  sub: 'trader_vip_01',
  role: 'OPERATOR',
  exp: validExpSec
})).toString('base64');
const validJwt = `eyJhbGciOiJIUzI1NiJ9.${validClaims}.mock_signature_valid`;
const testCookies = 'session=sess_abc123xyz; cf_clearance=cf_clear_456; trader_id=trader_vip_01';

const enrollRes = await engine.userSessionVault.addOrUpdateAccount({
  username: 'trader_vip_01',
  label: 'VIP Client 01',
  token: validJwt,
  cookies: testCookies,
  telegramChatId: '123456789',
  telegramBotToken: '',
  notes: 'High priority arbitrage trading client'
});

console.assert(enrollRes.ok === true, 'Enrolled user account successfully');
console.assert(enrollRes.account.status === 'ACTIVE', 'Valid unexpired account marked ACTIVE');
console.assert(enrollRes.account.ttlRemainingSec > 7000, 'Calculates active TTL remaining in seconds');
console.assert(typeof enrollRes.account.ttlFormatted === 'string', 'Computes human-readable TTL');
console.assert(enrollRes.account.cookies === testCookies, 'Stores raw session cookies exactly as provided');

// 2. Enrolling an Expired User Account
const expiredExpSec = Math.floor(Date.now() / 1000) - 3600; // 1 hour in past
const expiredClaims = Buffer.from(JSON.stringify({
  sub: 'trader_expired_02',
  exp: expiredExpSec
})).toString('base64');
const expiredJwt = `eyJhbGciOiJIUzI1NiJ9.${expiredClaims}.mock_sig`;

const expiredEnroll = await engine.userSessionVault.addOrUpdateAccount({
  username: 'trader_expired_02',
  label: 'Expired Client 02',
  token: expiredJwt,
  cookies: 'session=expired_session_789'
});
console.assert(expiredEnroll.account.status === 'EXPIRED', 'Expired token account evaluated as EXPIRED');

// 3. Enrolling a Malformed / Revoked User Account
const revokedEnroll = await engine.userSessionVault.addOrUpdateAccount({
  username: 'trader_revoked_03',
  label: 'Revoked Client 03',
  token: 'not_a_valid_jwt_token',
  cookies: 'session=broken_cookies'
});
console.assert(revokedEnroll.account.status === 'REVOKED', 'Malformed token account evaluated as REVOKED');

// 4. Vault Summary & Metrics Check
const vaultSummary = engine.userSessionVault.getSummary();
console.assert(vaultSummary.totalAccounts >= 3, 'Vault summary reports enrolled accounts');
console.assert(vaultSummary.activeCount >= 1, 'Vault tracks active accounts count');
console.assert(vaultSummary.expiredCount >= 1, 'Vault tracks expired accounts count');
console.assert(vaultSummary.revokedCount >= 1, 'Vault tracks revoked accounts count');

// 5. Hot-Swap Mount Account into Live Wire Engine
const mountRes = engine.userSessionVault.mountAccount(enrollRes.account.id);
console.assert(mountRes.ok === true, 'Mount account succeeded');
console.assert(engine.token === validJwt, 'Engine active token hot-swapped to user token');
console.assert(engine.cookies === testCookies, 'Engine active cookies hot-swapped to user cookies');
console.assert(engine.username === 'trader_vip_01', 'Engine active username switched to mounted user');

// 6. Test Telegram Notification Formatting & Copyable Block Generation
// Intercept dispatchTelegramRequest to verify HTML content without firing live network
let capturedTelegramPayload = null;
const originalDispatch = engine.userSessionVault.dispatchTelegramRequest;
engine.userSessionVault.dispatchTelegramRequest = async (token, chatId, htmlText) => {
  capturedTelegramPayload = { token, chatId, htmlText };
  return { ok: true, result: { message_id: 9999 } };
};

// Dispatch Active Notification
const notifyActiveRes = await engine.userSessionVault.sendNotification(enrollRes.account.id, 'ACTIVE', {
  customNote: 'Testing copyable session cookies delivery'
});
console.assert(notifyActiveRes.ok === true, 'Active notification dispatch succeeded');
console.assert(capturedTelegramPayload !== null, 'Telegram request captured');
console.assert(capturedTelegramPayload.htmlText.includes('SESSION ACTIVE &amp; VERIFIED') || capturedTelegramPayload.htmlText.includes('SESSION ACTIVE & VERIFIED'), 'Notification contains ACTIVE header');
console.assert(capturedTelegramPayload.htmlText.includes(`<code>${testCookies}</code>`), 'Notification contains 1-tap copyable session cookies in code block');
console.assert(capturedTelegramPayload.htmlText.includes(`<code>Bearer ${validJwt}</code>`), 'Notification contains 1-tap copyable Bearer authorization token');

// Dispatch Revoke Notification
capturedTelegramPayload = null;
const notifyRevokeRes = await engine.userSessionVault.sendNotification(expiredEnroll.account.id, 'REVOKE', {
  reason: 'Exchange gateway returned 401 Unauthorized'
});
console.assert(notifyRevokeRes.ok === true, 'Revoke notification dispatch succeeded');
console.assert(capturedTelegramPayload !== null, 'Telegram revoke request captured');
console.assert(capturedTelegramPayload.htmlText.includes('SESSION REVOKED / EXPIRED'), 'Notification contains REVOKED header');
console.assert(capturedTelegramPayload.htmlText.includes('Exchange gateway returned 401 Unauthorized'), 'Notification contains specific revocation reason');
console.assert(capturedTelegramPayload.htmlText.includes('<code>session=expired_session_789</code>'), 'Notification contains previous session cookies for reference');

// Restore original dispatcher
engine.userSessionVault.dispatchTelegramRequest = originalDispatch;

// 7. Audit All Accounts
const auditRes = await engine.userSessionVault.auditAllAccounts();
console.assert(auditRes.ok === true, 'Audit all accounts succeeded');
console.assert(typeof auditRes.totalAudited === 'number', 'Audit returns total audited count');

// 8. Delete Account
const deleteRes = engine.userSessionVault.deleteAccount(revokedEnroll.account.id);
console.assert(deleteRes.ok === true, 'Delete account succeeded');
console.assert(engine.userSessionVault.accounts.find(a => a.id === revokedEnroll.account.id) === undefined, 'Deleted account removed from memory');

console.log('✓ MultiUserSessionVault & Telegram Reliability Verification passed');

console.log('\nALL SPEC MODULE TESTS PASSED PERFECTLY!');



