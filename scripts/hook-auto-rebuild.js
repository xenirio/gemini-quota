#!/usr/bin/env node
'use strict';

/**
 * Project hook & helper script to auto-rebuild, reinstall, and restart the extension
 * in VS Code (without closing VS Code) whenever application files are modified.
 *
 * Modes:
 *   node scripts/hook-auto-rebuild.js mark     # PostToolUse hook: flags pending rebuild
 *   node scripts/hook-auto-rebuild.js run      # Stop hook: rebuilds, installs VSIX & restarts extension if pending
 *   node scripts/hook-auto-rebuild.js --force  # Manual CLI invocation: always rebuild, install & restart extension
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const AGENTS_DIR = path.join(ROOT_DIR, '.agents');
const PENDING_FILE = path.join(AGENTS_DIR, '.rebuild-pending');
const LOG_FILE = path.join(AGENTS_DIR, 'rebuild.log');
const RELOAD_SIGNAL_DIR = process.platform === 'win32' ? os.tmpdir() : '/tmp';
const RELOAD_SIGNAL_FILE = path.join(RELOAD_SIGNAL_DIR, 'gemini-quota-statusbar-reload.json');
const RELOAD_ACK_FILE = path.join(RELOAD_SIGNAL_DIR, 'gemini-quota-statusbar-reload-ack.json');

const WATCHED_FILES = new Set([
  'extension.js',
  'detailsView.js',
  'package.json',
  'assets/icon.png',
  'scripts/package-vsix.js',
]);

function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch (_) {
    return {};
  }
}

function appendLog(message, alsoStderr = false) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.mkdirSync(AGENTS_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch (_) {
    // Ignore log write errors.
  }
  if (alsoStderr) {
    process.stderr.write(line);
  }
}

function isWatchedAppFile(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return false;
  }
  const resolved = path.resolve(ROOT_DIR, filePath);
  const rel = path.relative(ROOT_DIR, resolved).split(path.sep).join('/');
  return WATCHED_FILES.has(rel);
}

function findCodeCli() {
  const candidates = [
    '/usr/local/bin/code',
    '/opt/homebrew/bin/code',
    '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const which = spawnSync('which', ['code'], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) {
    return which.stdout.trim();
  }
  return null;
}

function isVsCodeRunning() {
  if (process.platform !== 'darwin') {
    return false;
  }
  const res = spawnSync('osascript', ['-e', 'application "Visual Studio Code" is running'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  return res.status === 0 && res.stdout.trim() === 'true';
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Brief synchronous wait for graceful app exit.
  }
}

function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function restartExtension(pkg, verbose) {
  if (process.platform === 'darwin' && !isVsCodeRunning()) {
    appendLog('VS Code is not currently running; skipping extension restart.', verbose);
    return;
  }

  const token = `${Date.now()}-${process.pid}`;
  const payload = {
    token,
    timestamp: Date.now(),
    version: pkg.version,
  };

  try {
    fs.writeFileSync(RELOAD_SIGNAL_FILE, JSON.stringify(payload), 'utf8');
  } catch (err) {
    appendLog(
      `Warning: Failed to write extension reload signal: ${err && err.message ? err.message : String(err)}`,
      verbose
    );
    return;
  }

  // Wait briefly (up to ~2.5s) for the running extension watcher to acknowledge and restart the extension host.
  let acknowledged = false;
  for (let i = 0; i < 16; i++) {
    sleepSync(150);
    const ack = readJsonFileSafe(RELOAD_ACK_FILE);
    if (ack && ack.token === token) {
      acknowledged = true;
      break;
    }
  }

  if (acknowledged) {
    appendLog('Triggered in-place VS Code extension host restart (VS Code kept open).', verbose);
  } else {
    appendLog(
      'Reload signal written (no active extension watcher ack). If an older version is loaded, run "Developer: Restart Extension Host" once in VS Code.',
      verbose
    );
  }
}

function handleMark() {
  const payload = readStdinJson();
  if (payload && payload.error) {
    process.stdout.write('{}\n');
    return;
  }

  const args = (payload && payload.toolCall && payload.toolCall.args) || {};
  const modifiedPath = args.Path || args.TargetFile || args.path || '';

  if (isWatchedAppFile(modifiedPath)) {
    fs.mkdirSync(AGENTS_DIR, { recursive: true });
    const rel = path.relative(ROOT_DIR, path.resolve(ROOT_DIR, modifiedPath));
    fs.appendFileSync(PENDING_FILE, `${new Date().toISOString()} ${rel}\n`, 'utf8');
  }

  process.stdout.write('{}\n');
}

function runRebuildAndRestart(verbose) {
  // 1. Validate syntax & manifest before packaging
  const pkgPath = path.join(ROOT_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

  for (const jsFile of ['extension.js', 'detailsView.js']) {
    execFileSync(process.execPath, ['--check', path.join(ROOT_DIR, jsFile)], {
      cwd: ROOT_DIR,
      stdio: 'pipe',
    });
  }

  // 2. Rebuild VSIX package
  const buildOut = execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'package-vsix.js')], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
  appendLog(`Rebuild succeeded: ${buildOut || 'package built'}`, verbose);

  // 3. Install latest VSIX into VS Code
  const vsixPath = path.join(ROOT_DIR, 'dist', `${pkg.name}-${pkg.version}.vsix`);
  const codeCli = findCodeCli();
  let installed = false;
  if (codeCli && fs.existsSync(vsixPath)) {
    const installRes = spawnSync(codeCli, ['--install-extension', vsixPath, '--force'], {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      timeout: 25000,
    });
    if (installRes.status === 0) {
      installed = true;
      appendLog(`Installed ${path.basename(vsixPath)} via ${codeCli}`, verbose);
    } else {
      const errMsg = (installRes.stderr || installRes.stdout || '').trim();
      appendLog(`Warning: VSIX install returned exit ${installRes.status}: ${errMsg}`, verbose);
    }
  } else {
    appendLog('VS Code CLI (`code`) not found or VSIX missing; skipped auto-install.', verbose);
  }

  // 4. Restart the extension in-place (without closing VS Code)
  if (installed) {
    restartExtension(pkg, verbose);
  }
}

function handleRun(force) {
  if (!force) {
    readStdinJson();
    if (!fs.existsSync(PENDING_FILE)) {
      process.stdout.write('{}\n');
      return;
    }
  }

  try {
    if (fs.existsSync(PENDING_FILE)) {
      fs.unlinkSync(PENDING_FILE);
    }
  } catch (_) {
    // Ignore cleanup errors.
  }

  try {
    runRebuildAndRestart(force);
  } catch (err) {
    appendLog(`Auto-rebuild failed: ${err && err.message ? err.message : String(err)}`, force);
    if (force) {
      process.exitCode = 1;
    }
  }

  if (!force) {
    process.stdout.write('{}\n');
  }
}

const mode = process.argv[2] || '';
if (mode === 'mark') {
  handleMark();
} else if (mode === 'run') {
  handleRun(false);
} else if (mode === '--force' || mode === 'force') {
  handleRun(true);
} else {
  process.stderr.write('Usage: node scripts/hook-auto-rebuild.js <mark|run|--force>\n');
  process.exit(1);
}
