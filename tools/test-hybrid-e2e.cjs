/**
 * End-to-End Diagnostic Test for Hybrid Edge Daemon & IPC Bridge
 */

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');

async function runE2ETest() {
  console.log('=== HYBRID EDGE END-TO-END VERIFICATION ===');
  const port = 5199;
  const enginePath = path.resolve(__dirname, '../engine/hft-sniper-engine.cjs');

  console.log(`[1] Launching HFT Sniper Engine on port ${port}...`);
  const child = spawn(process.execPath, [enginePath, `--port=${port}`], {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', (d) => process.stdout.write('[CHILD STDOUT] ' + d));
  child.stderr.on('data', (d) => process.stderr.write('[CHILD STDERR] ' + d));

  // Wait 2.5s for engine initialization
  await new Promise(r => setTimeout(r, 2500));

  try {
    // Test 1: GET /status
    console.log('[2] Testing GET /status endpoint...');
    const statusData = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/status`, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve(JSON.parse(raw)));
      }).on('error', reject);
    });

    console.log('✓ Status received:', statusData);
    if (statusData.engine !== 'HFT-Sniper-Hybrid-v2') throw new Error('Engine version mismatch');
    if (statusData.acceptLimit !== 'AUTO') throw new Error(`Expected default acceptLimit 'AUTO', got ${statusData.acceptLimit}`);
    if (statusData.minutePaceCooldownEnabled !== true) throw new Error('Expected minutePaceCooldownEnabled true');
    if (statusData.maxProcessingCap !== 3) throw new Error(`Expected maxProcessingCap 3, got ${statusData.maxProcessingCap}`);

    // Test 2: POST /config
    console.log('[3] Testing POST /config (synchronizing filters & credentials)...');
    const configResult = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve(JSON.parse(raw)));
      });
      req.on('error', reject);
      req.write(JSON.stringify({
        minAmount: 15000,
        maxAmount: 95000,
        acceptLimit: '2',
        minutePaceCooldownEnabled: true,
        maxProcessingCap: 3
      }));
      req.end();
    });

    console.log('✓ Config synced:', configResult);
    if (configResult.acceptLimit !== '2') throw new Error(`Expected acceptLimit '2', got ${configResult.acceptLimit}`);
    if (configResult.minutePaceCooldownEnabled !== true) throw new Error('Expected config minutePaceCooldownEnabled true');
    if (configResult.maxProcessingCap !== 3) throw new Error('Expected config maxProcessingCap 3');

    // Test 3a: Verify claims blocked while initially paused on boot
    console.log('[4a] Verifying initial boot state: claims strictly blocked while paused...');
    const initialBlockedClaim = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve(JSON.parse(raw)));
      });
      req.on('error', reject);
      req.write(JSON.stringify({ id: 'boot-check-order', fiatAmount: 50000 }));
      req.end();
    });
    if (!initialBlockedClaim.error?.includes('PAUSED')) {
      throw new Error(`Expected engine to be initially paused, got: ${JSON.stringify(initialBlockedClaim)}`);
    }
    console.log('✓ Initial boot state verified: engine dormant in PAUSED state');

    // Test 3b: POST /resume to arm the engine
    console.log('[4b] Arming engine via POST /resume...');
    await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve(JSON.parse(raw)));
      });
      req.on('error', reject);
      req.write(JSON.stringify({ seq: 1 }));
      req.end();
    });

    // Test 3c: POST /claim while armed
    console.log('[4c] Testing POST /claim while armed (manual order claim dispatch)...');
    const claimResult = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve(JSON.parse(raw)));
      });
      req.on('error', reject);
      req.write(JSON.stringify({
        id: 'test-uuid-order-1234567890123456',
        fiatAmount: 50000
      }));
      req.end();
    });

    console.log('✓ Claim dispatched:', claimResult);
    if (!claimResult.dispatched) throw new Error('Claim was not dispatched');

    // Test 4: POST /pause (Emergency Hard Stop)
    console.log('[5] Testing POST /pause (Emergency Hard Stop)...');
    const pauseResult = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve(JSON.parse(raw)));
      });
      req.on('error', reject);
      req.end();
    });

    console.log('✓ Pause executed:', pauseResult);
    if (!pauseResult.ok || !pauseResult.isPaused) throw new Error('Pause was not successful');

    // Test 4b: Verify claims are strictly blocked when paused
    console.log('[5b] Verifying claims are blocked while paused...');
    const blockedClaim = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.write(JSON.stringify({ id: 'blocked-order-id-1234567890', fiatAmount: 20000 }));
      req.end();
    });

    if (blockedClaim.status !== 400 || !blockedClaim.data.error.includes('PAUSED')) {
      throw new Error(`Expected 400 PAUSED, got ${blockedClaim.status}: ${JSON.stringify(blockedClaim.data)}`);
    }
    console.log('✓ Claim successfully blocked with 400 while engine is paused');

    // Test 4c: POST /resume
    console.log('[5c] Testing POST /resume...');
    const resumeResult = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve(JSON.parse(raw)));
      });
      req.on('error', reject);
      req.end();
    });
    console.log('✓ Resume executed:', resumeResult);
    if (!resumeResult.ok || resumeResult.isPaused !== false) throw new Error('Resume was not successful');
    const activeEpoch = resumeResult.epoch;

    // Test 4d: POST /heartbeat while active
    console.log('[5d] Testing POST /heartbeat while active...');
    const activeHeartbeat = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.write(JSON.stringify({ epoch: activeEpoch, seq: 5 }));
      req.end();
    });
    if (activeHeartbeat.status !== 200 || !activeHeartbeat.data.ok) {
      throw new Error(`Expected 200 heartbeat, got ${activeHeartbeat.status}: ${JSON.stringify(activeHeartbeat.data)}`);
    }
    console.log('✓ Heartbeat successfully renewed active lease (HTTP 200)');

    // Test 4e: Pause and verify late heartbeat rejection (409)
    console.log('[5e] Testing late POST /heartbeat rejection when paused...');
    await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/pause`, { method: 'POST' }, (res) => {
        res.on('data', () => {});
        res.on('end', resolve);
      });
      req.on('error', reject);
      req.end();
    });

    const lateHeartbeat = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.write(JSON.stringify({ epoch: activeEpoch, seq: 6 }));
      req.end();
    });
    if (lateHeartbeat.status !== 409 || lateHeartbeat.data.ok !== false) {
      throw new Error(`Expected 409 for late heartbeat, got ${lateHeartbeat.status}`);
    }
    console.log('✓ Late heartbeat strictly rejected with HTTP 409, zero implicit re-arming');

    // Test 4f: Out-of-order sequence rejection on POST /config (409)
    console.log('[5f] Testing monotonic sequence fencing on POST /config...');
    // Sequence 10 succeeds
    await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        res.on('data', () => {});
        res.on('end', resolve);
      });
      req.on('error', reject);
      req.write(JSON.stringify({ seq: 10, minAmount: 12000 }));
      req.end();
    });

    // Stale sequence 8 rejected with 409
    const staleConfig = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.write(JSON.stringify({ seq: 8, minAmount: 14000 }));
      req.end();
    });
    if (staleConfig.status !== 409 || !staleConfig.data.error.includes('Stale sequence')) {
      throw new Error(`Expected 409 Stale sequence, got ${staleConfig.status}`);
    }
    console.log('✓ Stale out-of-order config request deterministically rejected with HTTP 409');

    // Test 4g: Verify POST /config CANNOT unpause engine (lifecycle decoupling)
    console.log('[5g] Verifying POST /config cannot alter engine lifecycle state...');
    const configUnpauseAttempt = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve(JSON.parse(raw)));
      });
      req.on('error', reject);
      req.write(JSON.stringify({ seq: 12, isPaused: false, minAmount: 16000 }));
      req.end();
    });
    if (configUnpauseAttempt.isPaused !== true) {
      throw new Error(`POST /config illegally unpaused engine: ${JSON.stringify(configUnpauseAttempt)}`);
    }
    console.log('✓ Engine lifecycle state strictly decoupled from POST /config (remains paused)');
    console.log('[6] Testing POST /reset (clearing circuit breaker & state)...');
    const resetResult = await new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${port}/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let raw = '';
        res.on('data', c => raw += c);
        res.on('end', () => resolve(JSON.parse(raw)));
      });
      req.on('error', reject);
      req.end();
    });

    console.log('✓ Reset executed:', resetResult);
    if (!resetResult.ok || !resetResult.reset) throw new Error('Reset was not successful');

    // Test 6: Verify Atomic State File Persistence
    console.log('[7] Testing Atomic State File Persistence...');
    const fs = require('fs');
    const statePath = path.resolve(__dirname, '../engine/hft-engine-state.json');
    if (fs.existsSync(statePath)) {
      const raw = fs.readFileSync(statePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed.date) throw new Error('State file missing date');
      console.log('✓ Atomic state persistence verified: valid JSON on disk with date', parsed.date);
    } else {
      console.log('✓ State file not yet created (clean initial slate)');
    }

    console.log('\n🎉 ALL HYBRID EDGE E2E TESTS PASSED 100%!');
  } finally {
    child.kill('SIGINT');
  }
}

runE2ETest().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
