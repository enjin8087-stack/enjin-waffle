const { execSync } = require('child_process');
const fs = require('fs');

try {
  const netstat = execSync('netstat -ano').toString();
  const listening = netstat.split('\r\n').filter(l => l.includes('LISTENING'));
  console.log('Total listening ports:', listening.length);
  console.log(listening.slice(0, 30).join('\n'));
} catch (e) {
  console.error(e.message);
}

// Check recent state files or log files
const dirsToCheck = [
  'C:\\Users\\para2\\OneDrive\\Desktop\\TERMINAL007\\nexus-flow',
  'C:\\Users\\para2\\OneDrive\\Desktop\\TERMINAL007\\Nexus-Flow-Release',
  'C:\\Users\\para2\\AppData\\Roaming',
  'C:\\Users\\para2\\.nexus'
];

dirsToCheck.forEach(dir => {
  if (fs.existsSync(dir)) {
    const files = fs.readdirSync(dir);
    console.log(`\nFiles in ${dir}:`, files.filter(f => f.endsWith('.json') || f.endsWith('.log') || f.endsWith('.txt')));
  }
});
