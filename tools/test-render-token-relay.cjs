'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createRenderTokenRelayServer } = require('../engine/render-token-relay.cjs');

test('Render token relay forwards token payloads ONLY to Telegram and enforces optional key', async () => {
  const tgCalls = [];
  const mockTg = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      tgCalls.push({ url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    });
  });

  await new Promise((resolve) => mockTg.listen(0, '127.0.0.1', resolve));
  const tgPort = mockTg.address().port;

  const relay = createRenderTokenRelayServer({
    port: 0,
    botToken: 'test-bot-token',
    chatId: '999888777',
    storeKey: 'secret-relay-key',
    telegramApiBase: `http://127.0.0.1:${tgPort}`
  });

  const relayPort = await relay.start();
  const baseUrl = `http://127.0.0.1:${relayPort}`;

  try {
    // 1. Health check confirms token-relay-only mode
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.mode, 'token-relay-only');
    assert.equal(health.telegramConfigured, true);

    // 2. Rejects unauthorized requests when STORE_KEY is configured
    const unauthRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'alice', token: 'aaa.bbb.ccc' })
    });
    assert.equal(unauthRes.status, 401);

    // 3. Forwards token to Telegram when authorized
    const okRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-key': 'secret-relay-key' },
      body: JSON.stringify({
        account: 'alice_pc',
        token: 'hdr.payload.sig',
        source: 'singularity-pc'
      })
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.forwarded, true);
    assert.equal(tgCalls.length, 1);
    assert.equal(tgCalls[0].url, '/bottest-bot-token/sendMessage');
    assert.equal(tgCalls[0].body.chat_id, '999888777');
    assert.ok(tgCalls[0].body.text.includes('alice_pc'));
    assert.ok(tgCalls[0].body.text.includes('hdr.payload.sig'));
  } finally {
    await relay.stop();
    await new Promise((resolve) => mockTg.close(resolve));
  }
});

test('HftSniperEngine supports /token relay and TOKEN_RELAY_ONLY without WS or payout polls', async () => {
  const { HftSniperEngine } = require('../engine/hft-sniper-engine.cjs');
  const engine = new HftSniperEngine({
    ipcPort: 0,
    tokenRelayOnly: true
  });
  engine.startIpcServer();
  await new Promise((resolve) => engine.ipcServer.once('listening', resolve));
  const port = engine.ipcServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.tokenRelayOnly, true);

    const pingRes = await fetch(`${baseUrl}/ping`);
    assert.equal(pingRes.status, 204);

    assert.equal(engine.resumeEngine(), false);
    assert.equal(engine.isPaused, true);
    assert.equal(engine.dispatchClaimSingleBuffer('order_12345678', 25000), false);

    const tokenRes = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'bob_pc', token: 'hdr.payload.sig2' })
    });
    assert.equal(tokenRes.status, 200);
    const tokenJson = await tokenRes.json();
    assert.equal(tokenJson.ok, true);
    assert.equal(tokenJson.forwarded, true);
    assert.equal(tokenJson.mode, 'token-relay');
    assert.equal(engine.token, '');

    const manifest = await fetch(`${baseUrl}/singularity/manifest`).then((r) => r.json());
    assert.equal(manifest.ok, true);
    assert.ok(manifest.appVersion);
    assert.ok(manifest.bundleSha256);

    const bundle = await fetch(`${baseUrl}/singularity/bundle`).then((r) => r.json());
    assert.equal(bundle.ok, true);
    assert.equal(bundle.sha256, manifest.bundleSha256);
    assert.ok(bundle.files['dist/index.html']);
    assert.ok(bundle.files['engine/singularity-engine.mjs']);
  } finally {
    await new Promise((resolve) => engine.ipcServer.close(resolve));
  }
});
