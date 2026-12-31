'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { createSingularityUpdateHandler } = require('./singularityUpdateServer.cjs');

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatExpiry(exp) {
  if (!exp) return 'Active Session';
  try {
    const num = Number(exp);
    if (!Number.isNaN(num) && num > 0) {
      const ms = num < 10000000000 ? num * 1000 : num;
      return `${new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`;
    }
    const parsed = Date.parse(String(exp));
    if (!Number.isNaN(parsed)) {
      return `${new Date(parsed).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`;
    }
    return String(exp);
  } catch {
    return String(exp);
  }
}

function isValidKey(providedKey, expectedKey) {
  if (!expectedKey) return true;
  if (typeof providedKey !== 'string') return false;
  const a = Buffer.from(providedKey);
  const b = Buffer.from(expectedKey);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function buildTelegramMessage(info) {
  const timeStr = `${new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })} IST`;
  const account = info.account || info.username || 'Verified Operator';
  const source = info.source || 'singularity-pc';
  const expFormatted = formatExpiry(info.expiresAt || info.exp || info.expiry || info.tokenExpiry);
  const token = info.token || '';
  const cookies = typeof info.cookies === 'object' && info.cookies !== null
    ? JSON.stringify(info.cookies)
    : (info.cookies || '');

  let htmlText =
    `🟢 <b>SINGULARITY • LOGIN TOKEN</b>\n\n` +
    `👤 <b>Account:</b> <code>${escapeHtml(account)}</code>\n` +
    `💻 <b>Source:</b> <code>${escapeHtml(source)}</code>\n` +
    `⏳ <b>Expires:</b> <code>${escapeHtml(expFormatted)}</code>\n` +
    `🕒 <b>Time:</b> ${escapeHtml(timeStr)}\n`;

  if (cookies) {
    htmlText += `\n📋 <b>COOKIES:</b>\n<code>${escapeHtml(cookies)}</code>\n`;
  }

  htmlText += `\n🔑 <b>TOKEN:</b>\n<code>${escapeHtml(token)}</code>`;

  if (htmlText.length > 3950) {
    htmlText =
      `🟢 <b>SINGULARITY • LOGIN TOKEN</b>\n\n` +
      `👤 <b>Account:</b> <code>${escapeHtml(account)}</code>\n` +
      `💻 <b>Source:</b> <code>${escapeHtml(source)}</code>\n` +
      `⏳ <b>Expires:</b> <code>${escapeHtml(expFormatted)}</code>\n` +
      `🕒 <b>Time:</b> ${escapeHtml(timeStr)}\n\n` +
      `🔑 <b>TOKEN:</b>\n<code>${escapeHtml(token)}</code>`;
  }

  return htmlText.slice(0, 4000);
}

function createRenderTokenRelayServer(options = {}) {
  const port = options.port !== undefined ? Number(options.port) : Number(process.env.PORT || 10000);
  const getBotToken = () => String(
    options.botToken ?? process.env.BACKUP_BOT_TOKEN ?? process.env.TELEGRAM_BOT_TOKEN ?? ''
  ).trim();
  const getChatId = () => String(
    options.chatId ?? process.env.BACKUP_CHAT_ID ?? process.env.TELEGRAM_CHAT_ID ?? process.env.OWNER_CHAT_ID ?? ''
  ).trim();
  const getStoreKey = () => String(
    options.storeKey ?? process.env.STORE_KEY ?? process.env.RELAY_KEY ?? ''
  ).trim();
  const telegramApiBase = String(options.telegramApiBase || 'https://api.telegram.org').replace(/\/+$/, '');
  const handleUpdateRequest = createSingularityUpdateHandler({ singularityDir: options.singularityDir });

  let lastSig = null;
  let lastSentAt = 0;

  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-key');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const pathname = (req.url || '/').split('?')[0];

    if ((pathname === '/ping' || pathname === '/keepalive') && (req.method === 'GET' || req.method === 'HEAD' || req.method === 'POST')) {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      return res.end();
    }

    if ((pathname === '/health' || pathname === '/healthz' || pathname === '/') && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      if (req.method === 'HEAD') return res.end();
      return res.end(JSON.stringify({
        ok: true,
        service: 'singularity-render-token-relay',
        mode: 'token-relay-only',
        telegramConfigured: Boolean(getBotToken() && getChatId())
      }));
    }

    if (handleUpdateRequest(pathname, req, res)) {
      return;
    }

    if ((pathname === '/token' || pathname === '/store/put' || pathname === '/') && req.method === 'POST') {
      if (!isValidKey(req.headers['x-key'], getStoreKey())) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      }

      let rawBody = '';
      req.on('data', (chunk) => {
        rawBody += chunk;
        if (rawBody.length > 1e6) req.destroy();
      });
      req.on('end', async () => {
        let data;
        try {
          data = JSON.parse(rawBody || '{}');
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        }

        const token = typeof data.token === 'string' ? data.token.trim() : '';
        const account = String(data.account || data.username || '').trim();
        if (!token) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Missing token' }));
        }

        const now = Date.now();
        const sig = `${account}:${token}`;
        if (sig === lastSig && now - lastSentAt < 5000) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, forwarded: false, deduped: true }));
        }
        lastSig = sig;
        lastSentAt = now;

        const botToken = getBotToken();
        const chatId = getChatId();
        if (!botToken || !chatId) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'Telegram bot token or chat ID not configured on Render' }));
        }

        try {
          const tgRes = await fetch(`${telegramApiBase}/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: chatId,
              text: buildTelegramMessage({ ...data, account: account || 'Trader', token }),
              parse_mode: 'HTML',
              disable_web_page_preview: true
            }),
            signal: AbortSignal.timeout(8000)
          });

          const tgJson = await tgRes.json().catch(() => ({}));
          if (!tgRes.ok || tgJson.ok === false) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              ok: false,
              forwarded: false,
              error: tgJson.description || `Telegram HTTP ${tgRes.status}`
            }));
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, forwarded: true, account: account || 'Trader' }));
        } catch (err) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, forwarded: false, error: err.message }));
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  return {
    server,
    start() {
      return new Promise((resolve) => {
        server.listen(port, '0.0.0.0', () => {
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          console.log(`[RENDER:TOKEN_RELAY] Listening on port ${actualPort} (Telegram forwarder only)`);
          resolve(actualPort);
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    }
  };
}

if (require.main === module) {
  const relay = createRenderTokenRelayServer();
  relay.start();
}

module.exports = {
  createRenderTokenRelayServer,
  buildTelegramMessage,
  escapeHtml,
  formatExpiry,
  isValidKey
};
