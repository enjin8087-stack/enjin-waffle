'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

function compareVersions(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function computeBundleSha256(filesMap) {
  const sorted = Object.keys(filesMap || {}).sort().map((k) => `${k}:${filesMap[k]}`);
  return crypto.createHash('sha256').update(sorted.join('\n')).digest('hex');
}

function resolveActiveAppPaths({ bundledAppDir, userDataDir }) {
  const pkgPath = path.join(bundledAppDir, 'package.json');
  const bundledPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const bundledVersion = String(bundledPkg.version || '1.0.0');

  if (userDataDir) {
    const liveDir = path.join(userDataDir, 'live-app');
    const liveManifestPath = path.join(liveDir, 'manifest.json');
    const liveEngine = path.join(liveDir, 'engine', 'singularity-engine.mjs');
    const liveHtml = path.join(liveDir, 'dist', 'index.html');
    const liveCfg = path.join(liveDir, 'config.js');
    if (fs.existsSync(liveManifestPath) && fs.existsSync(liveEngine) && fs.existsSync(liveHtml) && fs.existsSync(liveCfg)) {
      try {
        const liveMeta = JSON.parse(fs.readFileSync(liveManifestPath, 'utf8'));
        if (compareVersions(liveMeta.appVersion, bundledVersion) >= 0) {
          return {
            appVersion: String(liveMeta.appVersion),
            exeVersion: bundledVersion,
            appDir: liveDir,
            isLiveOverlay: true
          };
        }
      } catch {}
    }
  }

  return {
    appVersion: bundledVersion,
    exeVersion: bundledVersion,
    appDir: bundledAppDir,
    isLiveOverlay: false
  };
}

function stageBundleFiles({ files, appVersion, bundledAppDir, userDataDir }) {
  if (!files || typeof files !== 'object') {
    throw new Error('Invalid bundle files map');
  }
  const liveDir = path.join(userDataDir, 'live-app');
  const stagingDir = path.join(userDataDir, `live-app-staging-${Date.now()}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  for (const [relRaw, b64] of Object.entries(files)) {
    const rel = String(relRaw).replace(/\\/g, '/');
    if (!rel || rel.startsWith('/') || rel.includes('..')) {
      throw new Error(`Unsafe bundle path: ${rel}`);
    }
    const dest = path.resolve(stagingDir, rel);
    if (!dest.startsWith(path.resolve(stagingDir))) {
      throw new Error(`Escaped bundle path: ${rel}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(String(b64), 'base64'));
  }

  const bundledCfg = path.join(bundledAppDir, 'config.js');
  const stagedCfg = path.join(stagingDir, 'config.js');
  if (!fs.existsSync(stagedCfg) && fs.existsSync(bundledCfg)) {
    fs.copyFileSync(bundledCfg, stagedCfg);
  }

  const stagedEngine = path.join(stagingDir, 'engine', 'singularity-engine.mjs');
  const stagedHtml = path.join(stagingDir, 'dist', 'index.html');
  if (!fs.existsSync(stagedEngine) || !fs.existsSync(stagedHtml)) {
    throw new Error('Staged update missing engine or dist/index.html');
  }

  fs.writeFileSync(
    path.join(stagingDir, 'manifest.json'),
    JSON.stringify({ appVersion, updatedAt: new Date().toISOString() }, null, 2),
    'utf8'
  );

  if (fs.existsSync(liveDir)) {
    fs.rmSync(liveDir, { recursive: true, force: true });
  }
  fs.renameSync(stagingDir, liveDir);
  return liveDir;
}

async function downloadAndTriggerExeReplace({ exeUrl, exeVersion, exeSha256, executablePath }) {
  const res = await fetch(exeUrl, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) {
    throw new Error(`Executable download failed (${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (exeSha256) {
    const actual = crypto.createHash('sha256').update(buf).digest('hex');
    if (actual.toLowerCase() !== String(exeSha256).toLowerCase()) {
      throw new Error('Executable SHA-256 mismatch');
    }
  }

  const tmpExe = path.join(os.tmpdir(), `Singularity-update-${exeVersion}-${Date.now()}.exe`);
  fs.writeFileSync(tmpExe, buf);

  const psScript = path.join(os.tmpdir(), `singularity-swap-${Date.now()}.ps1`);
  const scriptContent = [
    `$pidToWait = ${process.pid}`,
    `while (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 300 }`,
    `Copy-Item -Force -LiteralPath ${JSON.stringify(tmpExe)} -Destination ${JSON.stringify(executablePath)}`,
    `Remove-Item -Force -LiteralPath ${JSON.stringify(tmpExe)} -ErrorAction SilentlyContinue`,
    `Start-Process -FilePath ${JSON.stringify(executablePath)}`,
    `Remove-Item -Force -LiteralPath ${JSON.stringify(psScript)} -ErrorAction SilentlyContinue`
  ].join('\r\n');
  fs.writeFileSync(psScript, scriptContent, 'utf8');

  const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', psScript], {
    detached: true,
    stdio: 'ignore'
  });
  child.unref();
}

async function checkAndApplyUpdates({
  renderUrl,
  bundledAppDir,
  userDataDir,
  executablePath,
  onStatus = () => {},
  isSmokeTest = false
}) {
  const active = resolveActiveAppPaths({ bundledAppDir, userDataDir });
  if (!renderUrl || isSmokeTest) {
    return { ...active, updatedApp: false, relaunchingExe: false };
  }

  let origin;
  try {
    origin = new URL(renderUrl).origin;
  } catch {
    return { ...active, updatedApp: false, relaunchingExe: false };
  }

  try {
    onStatus('Checking for updates...');
    const manifestRes = await fetch(`${origin}/singularity/manifest`, {
      signal: AbortSignal.timeout(12000)
    });
    if (!manifestRes.ok) {
      return { ...active, updatedApp: false, relaunchingExe: false };
    }
    const manifest = await manifestRes.json().catch(() => null);
    if (!manifest || !manifest.ok) {
      return { ...active, updatedApp: false, relaunchingExe: false };
    }

    // Tier 2: Full .exe replacement (only if newer exeVersion + HTTPS URL + packaged exe)
    if (
      manifest.exeVersion &&
      manifest.exeUrl &&
      /^https:\/\//i.test(String(manifest.exeUrl)) &&
      executablePath &&
      /Singularity\.exe$/i.test(executablePath) &&
      compareVersions(manifest.exeVersion, active.exeVersion) > 0
    ) {
      onStatus(`Downloading Singularity v${manifest.exeVersion}...`);
      await downloadAndTriggerExeReplace({
        exeUrl: manifest.exeUrl,
        exeVersion: manifest.exeVersion,
        exeSha256: manifest.exeSha256,
        executablePath
      });
      return { ...active, updatedApp: false, relaunchingExe: true };
    }

    // Tier 1: Fast over-the-air dist + engine update
    if (manifest.appVersion && compareVersions(manifest.appVersion, active.appVersion) > 0) {
      onStatus(`Downloading Singularity v${manifest.appVersion} update...`);
      const bundlePath = manifest.bundlePath || '/singularity/bundle';
      const bundleRes = await fetch(`${origin}${bundlePath}`, {
        signal: AbortSignal.timeout(15000)
      });
      if (!bundleRes.ok) {
        return { ...active, updatedApp: false, relaunchingExe: false };
      }
      const bundle = await bundleRes.json().catch(() => null);
      if (!bundle || !bundle.files) {
        return { ...active, updatedApp: false, relaunchingExe: false };
      }
      const actualSha = computeBundleSha256(bundle.files);
      if (manifest.bundleSha256 && actualSha !== manifest.bundleSha256) {
        throw new Error('Update checksum verification failed');
      }

      onStatus(`Installing Singularity v${manifest.appVersion}...`);
      const liveDir = stageBundleFiles({
        files: bundle.files,
        appVersion: manifest.appVersion,
        bundledAppDir,
        userDataDir
      });
      return {
        appVersion: String(manifest.appVersion),
        exeVersion: active.exeVersion,
        appDir: liveDir,
        isLiveOverlay: true,
        updatedApp: true,
        relaunchingExe: false
      };
    }

    return { ...active, updatedApp: false, relaunchingExe: false };
  } catch {
    return { ...active, updatedApp: false, relaunchingExe: false };
  }
}

module.exports = {
  compareVersions,
  computeBundleSha256,
  resolveActiveAppPaths,
  stageBundleFiles,
  checkAndApplyUpdates
};
