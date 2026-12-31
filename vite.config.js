import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import https from 'https';
import fs from 'fs';

// Clean HTTPS agent configured without dead socket reuse to eliminate Cloudflare ECONNRESET drops
const freshAgent = new https.Agent({
  keepAlive: false,
  timeout: 15000,
  noDelay: true // Disables Nagle's algorithm - instant TCP frame delivery
});

export default defineConfig({
  base: './',
  plugins: [
    react(),
    {
      name: 'render-edge-url-serve',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === '/render-edge-url.txt' || req.url === '/api/render-edge-url') {
            try {
              let urlToServe = '';
              if (fs.existsSync('render-edge-url.txt')) {
                urlToServe = fs.readFileSync('render-edge-url.txt', 'utf8').trim();
              } else if (fs.existsSync('public/render-edge-url.txt')) {
                urlToServe = fs.readFileSync('public/render-edge-url.txt', 'utf8').trim();
              }
              res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
              return res.end(urlToServe);
            } catch {}
          }
          next();
        });
      }
    }
  ],
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/trade-proxy': {
        target: 'https://welcome.p2p-expert-traders.com',
        changeOrigin: true,
        secure: true,
        agent: freshAgent,
        rewrite: (path) => path.replace(/^\/trade-proxy/, ''),
        headers: {
          'Origin': 'https://welcome.p2p-expert-traders.com',
          'Referer': 'https://welcome.p2p-expert-traders.com/pwa/app/buy'
        },
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq, req) => {
            const customCookie = req.headers['x-session-cookie'];
            if (customCookie) {
              proxyReq.setHeader('cookie', customCookie);
            } else if (req.headers.cookie) {
              proxyReq.setHeader('cookie', req.headers.cookie);
            }
            // 🛡️ CRITICAL ANTI-BOT: Strip custom internal headers so exchange WAF never detects proxy
            proxyReq.removeHeader('x-session-cookie');
            proxyReq.setHeader('user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
            proxyReq.setHeader('sec-ch-ua', '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"');
            proxyReq.setHeader('sec-ch-ua-mobile', '?0');
            proxyReq.setHeader('sec-ch-ua-platform', '"Windows"');
            proxyReq.setHeader('accept-language', 'en-US,en;q=0.9');

            // Enforce immediate TCP flush on proxy client socket
            if (proxyReq.socket) {
              proxyReq.socket.setNoDelay(true);
            }
          });

          proxy.on('error', (err, req, res) => {
            if (!res.headersSent && typeof res.writeHead === 'function') {
              res.writeHead(502, {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': req.headers.origin || '*',
                'Access-Control-Allow-Credentials': 'true'
              });
              res.end(JSON.stringify({ error: 'Proxy request error', message: err.message }));
            }
          });
        }
      },
      '/sock': {
        target: 'https://welcome.p2p-expert-traders.com',
        changeOrigin: true,
        ws: true,
        headers: {
          'Origin': 'https://welcome.p2p-expert-traders.com'
        }
      }
    }
  },
  build: {
    target: 'esnext',
    outDir: 'dist'
  }
});
