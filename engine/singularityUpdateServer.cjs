'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function collectFilesRecursive(rootDir, subDir, outMap) {
  const fullSub = path.join(rootDir, subDir);
  if (!fs.existsSync(fullSub)) return;
  const entries = fs.readdirSync(fullSub, { withFileTypes: true });
  for (const entry of entries) {
    const rel = path.posix.join(subDir.replace(/\\/g, '/'), entry.name);
    const fullPath = path.join(rootDir, rel);
    if (entry.isDirectory()) {
      collectFilesRecursive(rootDir, rel, outMap);
    } else if (entry.isFile()) {
      outMap[rel] = fs.readFileSync(fullPath).toString('base64');
    }
  }
}

function buildSingularityBundle(singularityDir) {
  const pkgPath = path.join(singularityDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return null;
  }

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const appVersion = String(process.env.SINGULARITY_APP_VERSION || pkg.version || '1.0.0').trim();
  const exeVersion = String(process.env.SINGULARITY_EXE_VERSION || pkg.version || '1.0.0').trim();
  const exeUrl = String(process.env.SINGULARITY_EXE_URL || '').trim();
  const exeSha256 = String(process.env.SINGULARITY_EXE_SHA256 || '').trim();
  const androidVersionCode = Number(process.env.SINGULARITY_ANDROID_VERSION_CODE || 1);
  const androidVersionName = String(process.env.SINGULARITY_ANDROID_VERSION_NAME || '1.0.0').trim();
  const androidApkUrl = String(process.env.SINGULARITY_ANDROID_APK_URL || '').trim();

  const files = {};
  collectFilesRecursive(singularityDir, 'dist', files);
  collectFilesRecursive(singularityDir, 'engine', files);
  files['package.json'] = Buffer.from(JSON.stringify({ name: pkg.name, version: appVersion, type: pkg.type })).toString('base64');

  const sortedEntries = Object.keys(files).sort().map((k) => `${k}:${files[k]}`);
  const bundleSha256 = crypto.createHash('sha256').update(sortedEntries.join('\n')).digest('hex');

  return {
    manifest: {
      ok: true,
      appVersion,
      exeVersion,
      exeUrl: exeUrl || null,
      exeSha256: exeSha256 || null,
      androidVersionCode,
      androidVersionName,
      androidApkUrl: androidApkUrl || null,
      bundleSha256,
      bundlePath: '/singularity/bundle',
      fileCount: Object.keys(files).length
    },
    bundle: {
      ok: true,
      appVersion,
      sha256: bundleSha256,
      files
    }
  };
}

function createSingularityUpdateHandler(options = {}) {
  const singularityDir = options.singularityDir || path.resolve(__dirname, '..', 'singularity');
  let cached = null;

  function getCached() {
    if (!cached) {
      cached = buildSingularityBundle(singularityDir);
    }
    return cached;
  }

  return function handleSingularityUpdateRequest(pathname, req, res) {
    if (req.method !== 'GET') return false;
    if (pathname !== '/singularity/manifest' && pathname !== '/singularity/bundle') {
      return false;
    }

    const payload = getCached();
    if (!payload) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Singularity bundle not available on server' }));
      return true;
    }

    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(pathname === '/singularity/manifest' ? payload.manifest : payload.bundle));
    return true;
  };
}

module.exports = {
  buildSingularityBundle,
  createSingularityUpdateHandler
};
