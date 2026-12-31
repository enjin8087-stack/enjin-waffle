const https = require('https');

const data = JSON.stringify({ seq: 8 });
const req = https.request({
  hostname: 'nexus-bot-gn85.onrender.com',
  port: 443,
  path: '/pause',
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data)
  }
}, (res) => {
  let resp = '';
  res.on('data', chunk => resp += chunk);
  res.on('end', () => console.log('Paused:', resp));
});
req.write(data);
req.end();
