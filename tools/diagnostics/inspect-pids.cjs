const { execSync } = require('child_process');

try {
  const pids = [2760, 8008, 13860, 14476];
  for (const pid of pids) {
    try {
      const out = execSync(`powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine"`).toString().trim();
      console.log(`PID ${pid}: ${out}`);
    } catch (e) {
      console.log(`PID ${pid}: error ${e.message}`);
    }
  }
} catch (err) {
  console.error(err);
}
