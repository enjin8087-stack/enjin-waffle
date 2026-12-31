const https = require('https');

function testCall(path, method, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const req = https.request({
      hostname: 'nexus-bot-gn85.onrender.com',
      port: 443,
      path: path,
      method: method,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data)
      }
    }, (res) => {
      let resp = '';
      res.on('data', chunk => resp += chunk);
      res.on('end', () => {
        resolve({ status: res.statusCode, data: resp });
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function run() {
  console.log('Testing /resume...');
  const resume = await testCall('/resume', 'POST', { seq: 7 });
  console.log('Resume result:', resume);

  console.log('Testing /status...');
  const status = await testCall('/status', 'GET');
  console.log('Status result:', status);
}

run();
