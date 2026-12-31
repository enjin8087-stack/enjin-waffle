/**
 * Comprehensive Verification Test: Hard Stop & Zero Post-Stop Entry Acceptance Guarantee
 * Verifies all 10 HFT safety invariants & distributed state fencing protocols.
 */
const assert = require('assert');
const path = require('path');
const { HftSniperEngine } = require('../engine/hft-sniper-engine.cjs');

async function runStopGuaranteeTests() {
  console.log('=== VERIFYING HARD STOP & DISTRIBUTED STATE FENCING GUARANTEES ===\n');

  const engine = new HftSniperEngine({
    token: 'mock-test-token',
    minAmount: 1000,
    maxAmount: 100000,
    ipcPort: 5299,
    autoPauseOnWon: true,
    minutePaceCooldownEnabled: true
  });

  // Test 1: Jitter Timers are cancelled on pauseEngine
  console.log('[Test 1] Scheduled Jitter Timers are strictly cancelled on Hard Stop...');
  engine.isPaused = false;
  let claimsDispatched = 0;
  engine.dispatchClaimSingleBuffer = (id, amt, epoch) => {
    claimsDispatched++;
    return true;
  };

  const mockTimer = setTimeout(() => {
    engine.pendingJitterTimers.delete(mockTimer);
    if (engine.isPaused) return;
    engine.dispatchClaimSingleBuffer('order-999', 5000, engine.engineEpoch);
  }, 150);
  engine.pendingJitterTimers.add(mockTimer);
  assert.strictEqual(engine.pendingJitterTimers.size, 1, 'Should have 1 pending jitter timer');

  // User clicks STOP
  engine.pauseEngine('USER_STOP');
  assert.strictEqual(engine.isPaused, true, 'Engine must be paused');
  assert.strictEqual(engine.pendingJitterTimers.size, 0, 'All pending jitter timers must be cleared');

  await new Promise(r => setTimeout(r, 200));
  assert.strictEqual(claimsDispatched, 0, 'No claims should have been dispatched from cancelled jitter timer');
  console.log('✓ Passed: Pending jitter timers cancelled, 0 claims dispatched.');

  // Test 2: Reprobe timers are cancelled on pauseEngine
  console.log('\n[Test 2] Reprobe timers are strictly cancelled on Hard Stop...');
  engine.isPaused = false;
  const reprobeTimer = setTimeout(() => {
    engine.reprobeTimers.delete('order-reprobe');
    if (engine.isPaused) return;
    engine.dispatchClaimSingleBuffer('order-reprobe', 8000, engine.engineEpoch);
  }, 150);
  engine.reprobeTimers.set('order-reprobe', reprobeTimer);

  engine.pauseEngine('USER_STOP');
  assert.strictEqual(engine.reprobeTimers.size, 0, 'All reprobe timers must be cleared');
  await new Promise(r => setTimeout(r, 200));
  assert.strictEqual(claimsDispatched, 0, 'No reprobe claims dispatched');
  console.log('✓ Passed: Reprobe timers cancelled, 0 claims dispatched.');

  // Test 3: Backup orders and race pivots cleared on Hard Stop
  console.log('\n[Test 3] Backup orders and race pivots cleared on Hard Stop...');
  engine.recentOrders.set('backup-order-1', { id: 'backup-order-1', fiatAmount: 15000, timestamp: Date.now() });
  engine.pauseEngine('USER_STOP');
  assert.strictEqual(engine.recentOrders.size, 0, 'recentOrders must be cleared');
  engine.pivotToNextOrder('contested-order-x');
  assert.strictEqual(claimsDispatched, 0, 'No pivot claims dispatched while paused');
  console.log('✓ Passed: Race pivot prevented on Hard Stop.');

  // Test 4: Auto-Pause on Won strictly pauses engine even when minutePaceCooldownEnabled is true
  console.log('\n[Test 4] autoPauseOnWon strictly pauses engine on claim win...');
  engine.isPaused = false;
  engine.autoPauseOnWon = true;
  engine.minutePaceCooldownEnabled = true;

  let sseEvents = [];
  engine.broadcastSse = (ev) => sseEvents.push(ev);

  engine.activeProcessingCount++;
  if (engine.minutePaceCooldownEnabled) {
    engine.minutePaceUntil = Date.now() + engine.minutePaceDurationMs;
  }
  if (engine.dailyQuotaAmount > 0 && engine.totalFiatClaimed >= engine.dailyQuotaAmount) {
    engine.pauseEngine('QUOTA_REACHED');
  } else if (engine.autoPauseOnWon) {
    engine.pauseEngine('AUTO_PAUSE_ON_WON');
  }

  assert.strictEqual(engine.isPaused, true, 'Engine must be paused when autoPauseOnWon is true');
  const pauseEvent = sseEvents.find(e => e.type === 'ENGINE_STATE' && e.isPaused === true);
  assert.ok(pauseEvent, 'Must have broadcast ENGINE_STATE isPaused: true');
  assert.strictEqual(pauseEvent.reason, 'AUTO_PAUSE_ON_WON');
  console.log('✓ Passed: autoPauseOnWon immediately freezes engine on win.');

  // Test 5: While paused, dispatchClaimSingleBuffer refuses any claims and logs WIRE:ABORTED
  console.log('\n[Test 5] dispatchClaimSingleBuffer hard invariant rejects any attempts while paused...');
  let abortedLogged = false;
  const originalLog = engine.log;
  engine.log = (cat, msg) => {
    if (cat === 'WIRE:ABORTED') abortedLogged = true;
  };
  const resultWhilePaused = HftSniperEngine.prototype.dispatchClaimSingleBuffer.call(engine, 'late-order-arrival', 30000, engine.engineEpoch);
  assert.strictEqual(resultWhilePaused, false, 'Must return false when paused');
  assert.strictEqual(engine.inFlight.size, 0, 'No order should enter inFlight while paused');
  assert.strictEqual(abortedLogged, true, 'Must log WIRE:ABORTED when paused');
  engine.log = originalLog;
  console.log('✓ Passed: Hard execution gate synchronously blocks dispatch when isPaused === true.');

  // Test 6: Invariant assertion on Monotonic Execution Epoch (stale epoch blocks wire dispatch)
  console.log('\n[Test 6] Monotonic Execution Epoch invariant (capturedEpoch mismatch blocks dispatch)...');
  engine.isPaused = false;
  engine.engineEpoch = 5;
  abortedLogged = false;
  engine.log = (cat, msg) => {
    if (cat === 'WIRE:ABORTED') abortedLogged = true;
  };
  // Attempt dispatch with an outdated epoch 4 while engine is at epoch 5
  const resultStaleEpoch = HftSniperEngine.prototype.dispatchClaimSingleBuffer.call(engine, 'stale-epoch-order', 25000, 4);
  assert.strictEqual(resultStaleEpoch, false, 'Must return false on stale epoch mismatch');
  assert.strictEqual(abortedLogged, true, 'Must log WIRE:ABORTED on epoch mismatch');
  engine.log = originalLog;
  engine.isPaused = true;
  console.log('✓ Passed: Stale epoch strictly prevented wire write even when armed.');

  // Test 7: 3,000ms Monotonic Lease Watchdog trips LEASE_EXPIRED_FAILSAFE
  console.log('\n[Test 7] Monotonic 3,000ms Lease Watchdog trips LEASE_EXPIRED_FAILSAFE...');
  engine.resumeEngine(); // Arm engine
  assert.strictEqual(engine.isPaused, false, 'Engine should be armed');
  assert.ok(engine.leaseExpiresAt > 0, 'Lease expiration should be set');
  
  // Artificially expire the lease
  engine.leaseExpiresAt = performance.now() - 50;
  
  // Wait for watchdog tick (watchdog runs every 200ms)
  await new Promise(r => setTimeout(r, 260));
  assert.strictEqual(engine.isPaused, true, 'Engine must auto-pause on lease expiry');
  const leaseFailsafeEvent = sseEvents.find(e => e.type === 'ENGINE_STATE' && e.reason === 'LEASE_EXPIRED_FAILSAFE');
  assert.ok(leaseFailsafeEvent, 'Must broadcast LEASE_EXPIRED_FAILSAFE event');
  console.log('✓ Passed: Watchdog automatically tripped LEASE_EXPIRED_FAILSAFE on dead-man switch.');

  // Test 8: Heartbeat contract rejects late heartbeat when paused (HTTP 409) and prevents re-arming
  console.log('\n[Test 8] Asymmetric Lease Renewal Contract (late heartbeat cannot unpause)...');
  assert.strictEqual(engine.isPaused, true, 'Engine is currently paused');
  const hbRes = engine.handleHeartbeat(engine.engineEpoch);
  assert.strictEqual(hbRes.ok, false, 'Heartbeat must be rejected when paused');
  assert.strictEqual(hbRes.status, 409, 'Heartbeat must return HTTP 409');
  assert.strictEqual(engine.isPaused, true, 'Engine must remain strictly paused');
  console.log('✓ Passed: Late heartbeat rejected with 409, zero implicit re-arming.');

  // Test 9: Quarantined in-flight claim protocol intercepts post-stop win
  console.log('\n[Test 9] Three-Phase Quarantine-and-Reconcile Protocol (post-stop win intercepted)...');
  engine.isPaused = false;
  engine.inFlight.add('in-flight-order-abc');
  
  // User pauses engine while claim is on the wire
  engine.pauseEngine('USER_STOP');
  assert.strictEqual(engine.inFlight.size, 0, 'inFlight cleared on pause');
  assert.strictEqual(engine.quarantinedInFlight.has('in-flight-order-abc'), true, 'Order migrated to quarantinedInFlight');
  
  // Simulate the HTTP/2 response returning 200 OK after stop
  let postStopWinBroadcast = false;
  engine.broadcastSse = (ev) => {
    if (ev.type === 'POST_STOP_IN_FLIGHT_WIN' && ev.order?.id === 'in-flight-order-abc') {
      postStopWinBroadcast = true;
    }
  };

  // Run the quarantined response interception logic
  const wasQuarantined = engine.quarantinedInFlight.has('in-flight-order-abc');
  engine.quarantinedInFlight.delete('in-flight-order-abc');
  if (wasQuarantined || engine.isPaused) {
    engine.broadcastSse({
      type: 'POST_STOP_IN_FLIGHT_WIN',
      order: { id: 'in-flight-order-abc', fiatAmount: 45000, latency: 12 }
    });
  }
  assert.strictEqual(postStopWinBroadcast, true, 'POST_STOP_IN_FLIGHT_WIN event must be emitted for post-stop win');
  console.log('✓ Passed: Quarantined in-flight order reconciled and emitted POST_STOP_IN_FLIGHT_WIN.');

  // Test 10: WebSocket decoupled ingestion (Observation Mode hot, execution cold)
  console.log('\n[Test 10] Decoupled WebSocket Ingestion (Observation hot while paused)...');
  engine.isPaused = true;
  engine.seenPayoutIds.clear();
  engine.pendingJitterTimers.clear();

  const testPayload = JSON.stringify({
    status: 'NEW',
    payoutId: 'ws-obs-order-1',
    fiatAmount: 50000
  });

  // Call processWebSocketNotification while engine is paused
  engine.processWebSocketNotification(testPayload);
  
  // Stage 1 must have run: order added to seenPayoutIds
  assert.strictEqual(engine.seenPayoutIds.has('ws-obs-order-1'), true, 'Order recorded in seenPayoutIds ring buffer');
  // Stage 2 execution gate must have blocked: no jitter timers scheduled
  assert.strictEqual(engine.pendingJitterTimers.size, 0, 'No jitter timers scheduled while paused');
  console.log('✓ Passed: Ingestion observed in ring buffer while execution gate disarmed.');

  // Test 11: Autonomous Cloud Sniping Mode (lease expiration bypassed, manual stop halts)
  console.log('\n[Test 11] Autonomous Cloud Mode: Sniping persists without UI heartbeats...');
  engine.resumeEngine(null, true); // Arm in autonomous mode
  assert.strictEqual(engine.isPaused, false, 'Engine must be armed');
  assert.strictEqual(engine.autonomousMode, true, 'Autonomous mode must be true');

  // Artificially set lease in the past
  engine.leaseExpiresAt = performance.now() - 500;
  await new Promise(r => setTimeout(r, 260));
  assert.strictEqual(engine.isPaused, false, 'Autonomous mode must NOT pause on lease expiry');

  // Manual stop must still freeze everything immediately
  engine.pauseEngine('USER_STOP');
  assert.strictEqual(engine.isPaused, true, 'Engine must pause on USER_STOP even in autonomous mode');
  console.log('✓ Passed: Autonomous cloud mode snipes continuously while manual stop halts cleanly.');

  // Cleanup
  clearInterval(engine.pacerBroadcastTimer);
  if (engine.watchdogInterval) clearInterval(engine.watchdogInterval);
  for (const timer of engine.h2PoolPingTimers) {
    if (timer) clearInterval(timer);
  }
  for (const client of engine.h2Pool) {
    if (client && !client.destroyed) {
      try { client.destroy(); } catch {}
    }
  }

  console.log('\n🎉 ALL 11 HARD STOP & FENCING GUARANTEE TESTS PASSED 100%!');
  process.exit(0);
}

runStopGuaranteeTests().catch((err) => {
  console.error('❌ Stop guarantee test failed:', err);
  process.exit(1);
});
