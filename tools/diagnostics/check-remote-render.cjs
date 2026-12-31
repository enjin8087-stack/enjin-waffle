const https = require('https');

function checkRender() {
  const url = 'https://nexus-bot-gn85.onrender.com/status';
  console.log('Querying:', url);
  https.get(url, (res) => {
    let data = '';
    res.on('data', chunk => data += chunk);
    res.on('end', () => {
      console.log('Status code:', res.statusCode);
      try {
        console.log('Response:', JSON.parse(data));
      } catch (e) {
        console.log('Raw data:', data);
      }
    });
  }).on('error', (err) => {
    console.error('Error:', err.message);
  });
}

checkRender();
