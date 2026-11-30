'use strict';

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const {
  buildProgressBar,
  formatResetAbsolute,
  getSourceMeta,
  buildDashboardHtml,
  buildQuickPickItems,
} = require('./detailsView');

let vscode = null;
try {
  vscode = require('vscode');
} catch (_) {
  // Allow standalone Node.js loading for dry-run verification outside VS Code.
}

const CONFIG_SECTION = 'geminiQuota';
const STATUS_BAR_CLICK_COMMAND = 'geminiQuota.onStatusBarClick';
const SHOW_DETAILS_COMMAND = 'geminiQuota.showDetails';
const SHOW_QUICK_PICK_COMMAND = 'geminiQuota.showQuickPick';
const SELECT_MODELS_COMMAND = 'geminiQuota.selectStatusBarModels';
const REFRESH_COMMAND = 'geminiQuota.refresh';
const SIGN_IN_COMMAND = 'geminiQuota.signIn';
const SIGN_OUT_COMMAND = 'geminiQuota.signOut';
const DEFAULT_CLICK_ACTION = 'dashboard';
const SNAPSHOT_WATCH_COMMAND = 'node scripts/snapshot-quota.js --watch';
const SECRET_OAUTH_KEY = 'geminiQuota.oauthTokens';
const DEFAULT_POLL_INTERVAL_SECONDS = 120;
const MIN_POLL_INTERVAL_SECONDS = 30;
const DEFAULT_WARNING_THRESHOLD = 20;
const ERROR_THRESHOLD = 5;
const COMMAND_TIMEOUT_MS = 8000;
const AGY_QUOTA_TIMEOUT_MS = 70000;
const HTTP_TIMEOUT_MS = 4000;
const CLOUD_TIMEOUT_MS = 8000;
const OAUTH_TIMEOUT_MS = 180000;
const RELOAD_SIGNAL_DIR = process.platform === 'win32' ? os.tmpdir() : '/tmp';
const RELOAD_SIGNAL_FILE = path.join(RELOAD_SIGNAL_DIR, 'gemini-quota-statusbar-reload.json');
const RELOAD_ACK_FILE = path.join(RELOAD_SIGNAL_DIR, 'gemini-quota-statusbar-reload-ack.json');
const USER_STATUS_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
const CLOUD_CODE_HOST = 'cloudcode-pa.googleapis.com';
const OAUTH_TOKEN_HOST = 'oauth2.googleapis.com';
const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];
// Open-source Gemini CLI desktop OAuth client credentials (apache-2.0 google-gemini/gemini-cli)
const GEMINI_CLI_OAUTH_CLIENT_ID =
  '681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com';
const GEMINI_CLI_OAUTH_CLIENT_SECRET = [
  'GOCSPX',
  '4uHgMPm',
  '1o7Sk',
  'geV6Cu5clXFsxl',
].join('-');

let statusBarItem = null;
let detailsPanel = null;
let extensionSecrets = null;
let pollTimer = null;
let isFetching = false;
let isSigningIn = false;
let isSignedIn = false;
let lastResult = null;
let lastUpdatedAt = null;
let lastErrorReason = null;
let cachedCloudAuth = null;
let reloadWatcherListener = null;
let lastHandledReloadToken = null;

/**
 * Promisified execFile with safe buffer limits and timeout.
 */
function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        ...options,
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      }
    );
  });
}

/**
 * Strips ANSI escape sequences from CLI output.
 */
function stripAnsi(text) {
  return String(text || '').replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/**
 * Formats a reset timestamp (ISO string / epoch / relative string) into a compact countdown.
 */
function formatResetCountdown(resetTime, nowMs = Date.now()) {
  if (resetTime === null || resetTime === undefined || resetTime === '') {
    return null;
  }

  if (typeof resetTime === 'string') {
    const trimmed = resetTime.trim();
    if (!trimmed) {
      return null;
    }
    // If it already looks like a relative duration (e.g., "2h 15m", "45m"), keep it.
    if (/^\d+\s*[dhms]\b/i.test(trimmed) && !/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed;
    }
  }

  let targetMs = NaN;
  if (typeof resetTime === 'number') {
    targetMs = resetTime < 1e12 ? resetTime * 1000 : resetTime;
  } else if (resetTime instanceof Date) {
    targetMs = resetTime.getTime();
  } else {
    targetMs = Date.parse(String(resetTime));
  }

  if (!Number.isFinite(targetMs)) {
    return typeof resetTime === 'string' ? resetTime.trim() : null;
  }

  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    return 'now';
  }

  const totalMinutes = Math.floor(diffMs / 60000);
  if (totalMinutes < 1) {
    return '<1m';
  }

  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${minutes}m`;
}

/**
 * Clamps a numeric percentage to an integer between 0 and 100.
 */
function clampPercent(value) {
  if (!Number.isFinite(value)) {
    return null;
  }
  return Math.round(Math.max(0, Math.min(100, value)));
}

/**
 * Classifies a model config from Antigravity GetUserStatus into a readable family.
 */
function classifyModelConfig(config) {
  const label = String(config.label || config.modelId || 'Model');
  const id = String(config.modelId || '');
  const combined = `${label} ${id}`;

  const isGemini = /gemini|orchestrator/i.test(combined);
  if (isGemini) {
    if (/flash/i.test(combined)) {
      return { family: 'gemini', subGroup: 'Gemini Flash', label };
    }
    return { family: 'gemini', subGroup: 'Gemini Pro / 4', label };
  }
  if (/claude/i.test(combined)) {
    return { family: 'partner', subGroup: 'Claude', label };
  }
  if (/gpt/i.test(combined)) {
    return { family: 'partner', subGroup: 'GPT', label };
  }
  return { family: 'partner', subGroup: label, label };
}

/**
 * Parses the JSON payload returned by LanguageServerService/GetUserStatus.
 */
function parseUserStatusPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const userStatus = payload.userStatus || payload;
  const planName =
    (userStatus.userTier && userStatus.userTier.name) ||
    (userStatus.planStatus &&
      userStatus.planStatus.planInfo &&
      userStatus.planStatus.planInfo.planName) ||
    'Google AI Pro';
  const userEmail = userStatus.email || userStatus.userEmail || null;

  const planStatus = userStatus.planStatus || null;
  const planInfo = (planStatus && planStatus.planInfo) || null;
  const credits =
    planStatus &&
    (Number.isFinite(planStatus.availablePromptCredits) ||
      Number.isFinite(planStatus.availableFlowCredits))
      ? {
          availablePromptCredits: Number.isFinite(planStatus.availablePromptCredits)
            ? planStatus.availablePromptCredits
            : null,
          monthlyPromptCredits:
            planInfo && Number.isFinite(planInfo.monthlyPromptCredits)
              ? planInfo.monthlyPromptCredits
              : null,
          availableFlowCredits: Number.isFinite(planStatus.availableFlowCredits)
            ? planStatus.availableFlowCredits
            : null,
          monthlyFlowCredits:
            planInfo && Number.isFinite(planInfo.monthlyFlowCredits)
              ? planInfo.monthlyFlowCredits
              : null,
        }
      : null;

  const configs =
    (userStatus.cascadeModelConfigData &&
      Array.isArray(userStatus.cascadeModelConfigData.clientModelConfigs) &&
      userStatus.cascadeModelConfigData.clientModelConfigs) ||
    [];

  if (configs.length === 0) {
    return null;
  }

  const bucketMap = new Map();
  const models = [];
  for (const config of configs) {
    const quotaInfo = config && config.quotaInfo;
    if (!quotaInfo || typeof quotaInfo.remainingFraction !== 'number') {
      continue;
    }

    const percent = clampPercent(quotaInfo.remainingFraction * 100);
    if (percent === null) {
      continue;
    }

    const resetTime = quotaInfo.resetTime || null;
    const { family, subGroup, label } = classifyModelConfig(config);
    const modelId = String(config.modelId || '');
    models.push({
      label,
      modelId,
      family,
      subGroup,
      remainingPercent: percent,
      resetTime,
    });

    const key = `${family}|${percent}|${resetTime || ''}`;

    if (!bucketMap.has(key)) {
      bucketMap.set(key, {
        family,
        subGroups: new Set([subGroup]),
        models: [label],
        remainingPercent: percent,
        resetTime,
      });
    } else {
      const entry = bucketMap.get(key);
      entry.subGroups.add(subGroup);
      entry.models.push(label);
    }
  }

  if (bucketMap.size === 0) {
    return null;
  }

  const buckets = Array.from(bucketMap.values()).map((entry) => {
    const groups = Array.from(entry.subGroups);
    const uniqueModels = Array.from(new Set(entry.models));
    let name;
    if (entry.family === 'gemini') {
      name = groups.length > 1 ? 'Gemini Models' : groups[0];
    } else {
      name = groups.join(' / ');
    }
    return {
      name,
      family: entry.family,
      remainingPercent: entry.remainingPercent,
      resetTime: entry.resetTime,
      modelCount: uniqueModels.length,
      models: uniqueModels,
    };
  });

  // Sort Gemini buckets first, then lowest remaining percentage first.
  buckets.sort((a, b) => {
    if (a.family !== b.family) {
      return a.family === 'gemini' ? -1 : 1;
    }
    return a.remainingPercent - b.remainingPercent;
  });

  models.sort((a, b) => {
    if (a.family !== b.family) {
      return a.family === 'gemini' ? -1 : 1;
    }
    if (a.remainingPercent !== b.remainingPercent) {
      return a.remainingPercent - b.remainingPercent;
    }
    return a.label.localeCompare(b.label);
  });

  const geminiBuckets = buckets.filter((b) => b.family === 'gemini');
  const primaryPool = geminiBuckets.length > 0 ? geminiBuckets : buckets;
  const primary = primaryPool[0];

  return {
    source: 'language-server',
    planName,
    userEmail,
    credits,
    primaryPercent: primary.remainingPercent,
    primaryResetTime: primary.resetTime,
    fiveHourPercent: null,
    fiveHourResetTime: null,
    weeklyPercent: null,
    weeklyResetTime: null,
    buckets,
    models,
  };
}

/**
 * Normalizes a numeric fraction (0..1) or percentage (0..100) from generic JSON output.
 */
function normalizePercentField(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  if (value > 0 && value <= 1) {
    return clampPercent(value * 100);
  }
  return clampPercent(value);
}

/**
 * Parses either structured JSON or plain-text quota output.
 */
function parseQuotaOutput(rawText) {
  const cleaned = stripAnsi(rawText).trim();
  if (!cleaned) {
    return null;
  }

  // 1. Attempt JSON parsing (either full string or embedded JSON object)
  const jsonStart = cleaned.indexOf('{');
  const jsonEnd = cleaned.lastIndexOf('}');
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(cleaned.slice(jsonStart, jsonEnd + 1));

      if (parsed.userStatus || parsed.cascadeModelConfigData) {
        return parseUserStatusPayload(parsed);
      }

      // Generic structured JSON schema (e.g., future `agy usage --json` or custom wrapper)
      const fiveHourObj = parsed.fiveHour || parsed['5h'] || parsed.rolling5h || null;
      const weeklyObj = parsed.weekly || parsed['7d'] || parsed.rolling7d || null;

      const fiveHourPercent =
        fiveHourObj && typeof fiveHourObj === 'object'
          ? normalizePercentField(
              fiveHourObj.remainingPercent ?? fiveHourObj.remaining ?? fiveHourObj.remainingFraction
            )
          : normalizePercentField(parsed.fiveHourPercent ?? parsed.fiveHourRemaining);

      const weeklyPercent =
        weeklyObj && typeof weeklyObj === 'object'
          ? normalizePercentField(
              weeklyObj.remainingPercent ?? weeklyObj.remaining ?? weeklyObj.remainingFraction
            )
          : normalizePercentField(parsed.weeklyPercent ?? parsed.weeklyRemaining);

      const genericPercent = normalizePercentField(
        parsed.remainingPercent ??
          parsed.remaining ??
          parsed.remainingFraction ??
          (parsed.quota && (parsed.quota.remainingPercent ?? parsed.quota.remainingFraction))
      );

      const fiveHourResetTime =
        (fiveHourObj && (fiveHourObj.resetTime || fiveHourObj.resetsAt)) ||
        parsed.fiveHourResetTime ||
        null;
      const weeklyResetTime =
        (weeklyObj && (weeklyObj.resetTime || weeklyObj.resetsAt)) ||
        parsed.weeklyResetTime ||
        null;
      const genericResetTime =
        parsed.resetTime || parsed.resetsAt || (parsed.quota && parsed.quota.resetTime) || null;

      if (fiveHourPercent !== null || weeklyPercent !== null || genericPercent !== null) {
        const candidates = [fiveHourPercent, weeklyPercent, genericPercent].filter(
          (v) => v !== null
        );
        const primaryPercent = Math.min(...candidates);
        const buckets = [];
        if (fiveHourPercent !== null) {
          buckets.push({
            name: '5-Hour Window',
            family: 'gemini',
            window: 'fiveHour',
            remainingPercent: fiveHourPercent,
            resetTime: fiveHourResetTime || genericResetTime,
            modelCount: 1,
          });
        }
        if (weeklyPercent !== null) {
          buckets.push({
            name: 'Weekly Window',
            family: 'gemini',
            window: 'weekly',
            remainingPercent: weeklyPercent,
            resetTime: weeklyResetTime,
            modelCount: 1,
          });
        }
        if (buckets.length === 0 && genericPercent !== null) {
          buckets.push({
            name: 'Gemini Quota',
            family: 'gemini',
            remainingPercent: genericPercent,
            resetTime: genericResetTime,
            modelCount: 1,
          });
        }

        return {
          source: 'cli-json',
          planName: parsed.planName || parsed.tier || 'Google AI Pro',
          primaryPercent,
          primaryResetTime: fiveHourResetTime || genericResetTime || weeklyResetTime,
          fiveHourPercent,
          fiveHourResetTime,
          weeklyPercent,
          weeklyResetTime,
          buckets,
        };
      }
    } catch (_) {
      // Fall through to plain-text regex parser.
    }
  }

  // 2. Plain-text / regex fallback
  const extractWindow = (pattern) => {
    const match = cleaned.match(pattern);
    if (!match) {
      return null;
    }
    const rawNum = parseFloat(match[1]);
    if (!Number.isFinite(rawNum)) {
      return null;
    }
    const snippet = match[0];
    const isUsed = /\bused\b/i.test(snippet) && !/\b(?:remaining|left)\b/i.test(snippet);
    return clampPercent(isUsed ? 100 - rawNum : rawNum);
  };

  const fiveHourPercent = extractWindow(
    /(?:5[\s-]?h(?:our)?s?|session)[^\n%]*?(\d{1,3}(?:\.\d+)?)\s*%(?:\s*(?:used|remaining|left))?/i
  );
  const weeklyPercent = extractWindow(
    /(?:7[\s-]?d(?:ay)?s?|weekly)[^\n%]*?(\d{1,3}(?:\.\d+)?)\s*%(?:\s*(?:used|remaining|left))?/i
  );
  const genericPercent =
    extractWindow(/(\d{1,3}(?:\.\d+)?)\s*%\s*(?:remaining|left|available)/i) ??
    extractWindow(/(?:remaining|quota|gemini)[^\n%]*?(\d{1,3}(?:\.\d+)?)\s*%/i);

  const resetMatch = cleaned.match(
    /reset(?:s|ting)?\s*(?:in|at|:)?\s*([0-9]{4}-[0-9]{2}-[0-9]{2}T[^\s,)]+|\d+\s*[dhms](?:\s*\d+\s*[hms])?)/i
  );
  const resetTime = resetMatch ? resetMatch[1].trim() : null;

  const candidates = [fiveHourPercent, weeklyPercent, genericPercent].filter((v) => v !== null);
  if (candidates.length === 0) {
    return null;
  }

  const buckets = [];
  if (fiveHourPercent !== null) {
    buckets.push({
      name: '5-Hour Window',
      family: 'gemini',
      window: 'fiveHour',
      remainingPercent: fiveHourPercent,
      resetTime,
      modelCount: 1,
    });
  }
  if (weeklyPercent !== null) {
    buckets.push({
      name: 'Weekly Window',
      family: 'gemini',
      window: 'weekly',
      remainingPercent: weeklyPercent,
      resetTime: null,
      modelCount: 1,
    });
  }
  if (buckets.length === 0 && genericPercent !== null) {
    buckets.push({
      name: 'Gemini Quota',
      family: 'gemini',
      remainingPercent: genericPercent,
      resetTime,
      modelCount: 1,
    });
  }

  return {
    source: 'cli-text',
    planName: 'Google AI Pro',
    primaryPercent: Math.min(...candidates),
    primaryResetTime: resetTime,
    fiveHourPercent,
    fiveHourResetTime: fiveHourPercent !== null ? resetTime : null,
    weeklyPercent,
    weeklyResetTime: null,
    buckets,
  };
}

/**
 * Performs an HTTP/HTTPS POST request to a local Antigravity language server endpoint.
 */
function postJsonLocal({ protocol, host, port, path, headers, body, timeoutMs = HTTP_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const transport = protocol === 'https' ? https : http;
    const payload = JSON.stringify(body);
    const req = transport.request(
      {
        hostname: host,
        port,
        path,
        method: 'POST',
        timeout: timeoutMs,
        rejectUnauthorized: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'Connect-Protocol-Version': '1',
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(text));
            } catch (err) {
              reject(new Error(`Invalid JSON from language server: ${err.message}`));
            }
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 160)}`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/**
 * Queries GetUserStatus on a candidate local language server endpoint (HTTP first, then HTTPS).
 */
async function queryGetUserStatus({ host, port, csrfToken }) {
  const headers = {};
  if (csrfToken) {
    headers['X-Codeium-Csrf-Token'] = csrfToken;
    headers['x-antigravity-csrf-token'] = csrfToken;
  }

  const body = {
    metadata: {
      ideName: 'antigravity',
      extensionName: 'antigravity',
      locale: 'en',
    },
  };

  for (const protocol of ['http', 'https']) {
    try {
      const json = await postJsonLocal({
        protocol,
        host,
        port,
        path: USER_STATUS_PATH,
        headers,
        body,
      });
      const parsed = parseUserStatusPayload(json);
      if (parsed) {
        return parsed;
      }
    } catch (_) {
      // Try next protocol or next candidate port.
    }
  }
  return null;
}

/**
 * Discovers local Antigravity language server endpoints from environment variables
 * and running language_server processes (e.g., language_server_macos_arm).
 */
async function discoverLanguageServers() {
  const candidates = [];
  const seen = new Set();

  const addCandidate = (host, port, csrfToken) => {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) {
      return;
    }
    const cleanHost = !host || host === 'localhost' ? '127.0.0.1' : host;
    const key = `${cleanHost}:${portNum}:${csrfToken || ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push({ host: cleanHost, port: portNum, csrfToken: csrfToken || '' });
    }
  };

  // 1. Direct environment variables (e.g., VS Code launched from an Antigravity / agy environment)
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS.replace(/^https?:\/\//i, '');
    const lastColon = addr.lastIndexOf(':');
    if (lastColon !== -1) {
      const host = addr.slice(0, lastColon) || '127.0.0.1';
      const port = addr.slice(lastColon + 1);
      addCandidate(host, port, process.env.ANTIGRAVITY_CSRF_TOKEN);
    }
  }

  // 2. Inspect running language_server processes (Antigravity IDE / App / VS Code extension)
  try {
    const { stdout: psOut } = await execFileAsync('ps', ['-ax', '-o', 'pid=,command=']);
    const lines = psOut.split('\n');

    for (const line of lines) {
      if (!/language_server/i.test(line)) {
        continue;
      }
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!match) {
        continue;
      }

      const pid = match[1];
      const cmd = match[2];
      const csrfMatch = cmd.match(/--csrf[_-]token(?:=|\s+)([^\s]+)/i);
      const csrfToken = csrfMatch ? csrfMatch[1] : '';
      if (!csrfToken) {
        continue;
      }

      // Include any explicitly passed port flags
      const flagPorts = [
        ...cmd.matchAll(/--(?:http_port|extension_server_port|port)(?:=|\s+)(\d+)/gi),
      ].map((m) => Number(m[1]));

      // Discover listening TCP ports via lsof
      try {
        const { stdout: lsofOut } = await execFileAsync('lsof', [
          '-nP',
          '-a',
          '-iTCP',
          '-sTCP:LISTEN',
          '-p',
          pid,
        ]);
        for (const lsofLine of lsofOut.split('\n')) {
          const portMatch = lsofLine.match(/(?:127\.0\.0\.1|localhost|\*|\[::1\]):(\d+)\s+\(LISTEN\)/);
          if (portMatch) {
            addCandidate('127.0.0.1', Number(portMatch[1]), csrfToken);
          }
        }
      } catch (_) {
        // Ignore lsof failures and still try any flag ports below.
      }

      for (const port of flagPorts) {
        addCandidate('127.0.0.1', port, csrfToken);
      }
    }
  } catch (_) {
    // Process discovery unavailable or no language_server running.
  }

  return candidates;
}

/**
 * Sends a standard HTTPS request with strict TLS validation (for Google OAuth / Cloud Code APIs).
 */
function httpsRequest({ hostname, path: reqPath, method = 'POST', headers = {}, body = '', timeoutMs = CLOUD_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const req = https.request(
      {
        hostname,
        port: 443,
        path: reqPath,
        method,
        timeout: timeoutMs,
        headers: {
          ...headers,
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(text));
            } catch (err) {
              reject(new Error(`Invalid JSON from ${hostname}: ${err.message}`));
            }
          } else {
            const err = new Error(`HTTP ${res.statusCode} from ${hostname}${reqPath}: ${text.slice(0, 180)}`);
            err.statusCode = res.statusCode;
            reject(err);
          }
        });
      }
    );

    req.on('timeout', () => req.destroy(new Error(`Request to ${hostname} timed out`)));
    req.on('error', reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

/**
 * Formats a Gemini model ID (e.g., gemini-2.5-pro) into a clean display label.
 */
function formatModelIdLabel(modelId) {
  const cleaned = String(modelId || 'Gemini').replace(/_vertex$/i, '');
  return cleaned
    .split('-')
    .map((part) => {
      if (/^\d/.test(part)) {
        return part;
      }
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

/**
 * Parses a Cloud Code retrieveUserQuota payload into the normalized quota model.
 */
function parseCloudCodeQuotaPayload(quotaPayload, planName = 'Google AI Pro') {
  if (!quotaPayload || !Array.isArray(quotaPayload.buckets) || quotaPayload.buckets.length === 0) {
    return null;
  }

  const byModel = new Map();
  for (const raw of quotaPayload.buckets) {
    if (!raw || typeof raw.remainingFraction !== 'number' || !Number.isFinite(raw.remainingFraction)) {
      continue;
    }
    const rawId = String(raw.modelId || 'gemini');
    // Skip redundant _vertex mirror entries when standard entry exists
    const baseId = rawId.replace(/_vertex$/i, '');
    const isVertex = /_vertex$/i.test(rawId);
    const percent = clampPercent(raw.remainingFraction * 100);
    if (percent === null) {
      continue;
    }

    const existing = byModel.get(baseId);
    if (!existing) {
      byModel.set(baseId, {
        modelId: baseId,
        isVertex,
        remainingPercent: percent,
        resetTime: raw.resetTime || null,
      });
    } else if (existing.isVertex && !isVertex) {
      byModel.set(baseId, {
        modelId: baseId,
        isVertex: false,
        remainingPercent: percent,
        resetTime: raw.resetTime || existing.resetTime || null,
      });
    } else if (existing.isVertex === isVertex && percent < existing.remainingPercent) {
      existing.remainingPercent = percent;
      if (raw.resetTime) {
        existing.resetTime = raw.resetTime;
      }
    }
  }

  if (byModel.size === 0) {
    return null;
  }

  const buckets = Array.from(byModel.values()).map((entry) => {
    const label = formatModelIdLabel(entry.modelId);
    return {
      name: label,
      modelId: entry.modelId,
      family: 'gemini',
      remainingPercent: entry.remainingPercent,
      resetTime: entry.resetTime,
      modelCount: 1,
      models: [label],
    };
  });

  // Sort lowest remaining percentage first, then Pro models before Flash
  buckets.sort((a, b) => {
    if (a.remainingPercent !== b.remainingPercent) {
      return a.remainingPercent - b.remainingPercent;
    }
    const aPro = /pro/i.test(a.name) ? 0 : 1;
    const bPro = /pro/i.test(b.name) ? 0 : 1;
    if (aPro !== bPro) {
      return aPro - bPro;
    }
    return a.name.localeCompare(b.name);
  });

  const models = buckets.map((b) => ({
    label: b.name,
    modelId: b.modelId,
    family: b.family,
    subGroup: b.name,
    remainingPercent: b.remainingPercent,
    resetTime: b.resetTime,
  }));

  const primary = buckets[0];
  return {
    source: 'cloud-code',
    planName: planName || 'Google AI Pro',
    userEmail: null,
    credits: null,
    primaryPercent: primary.remainingPercent,
    primaryResetTime: primary.resetTime,
    fiveHourPercent: null,
    fiveHourResetTime: null,
    weeklyPercent: null,
    weeklyResetTime: null,
    buckets,
    models,
  };
}

/**
 * Reads stored OAuth credentials from VS Code SecretStorage first, then ~/.gemini/oauth_creds.json.
 */
async function loadStoredOAuthCreds() {
  if (extensionSecrets) {
    try {
      const rawSecret = await extensionSecrets.get(SECRET_OAUTH_KEY);
      if (rawSecret) {
        const parsed = JSON.parse(rawSecret);
        if (parsed && (parsed.refresh_token || parsed.access_token)) {
          return { source: 'secret-storage', creds: parsed };
        }
      }
    } catch (_) {
      // Fall through to file-based credentials.
    }
  }

  const credsPath = path.join(os.homedir(), '.gemini', 'oauth_creds.json');
  if (fs.existsSync(credsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      if (parsed && (parsed.refresh_token || parsed.access_token)) {
        return { source: 'gemini-cli-file', creds: parsed };
      }
    } catch (_) {
      // Ignore unreadable file.
    }
  }

  return null;
}

/**
 * Loads or refreshes an OAuth access token from SecretStorage or ~/.gemini/oauth_creds.json.
 */
async function getCloudCodeAuth(forceRefresh = false) {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedCloudAuth &&
    cachedCloudAuth.accessToken &&
    cachedCloudAuth.expiryDate > now + 60000
  ) {
    return cachedCloudAuth;
  }

  const stored = await loadStoredOAuthCreds();
  if (!stored) {
    return null;
  }
  if (!stored.creds.refresh_token && !stored.creds.access_token) {
    throw new Error('Stored Google credentials contain no tokens. Sign in again.');
  }

  const { source, creds } = stored;
  let accessToken = creds.access_token || '';
  let expiryDate = Number(creds.expiry_date) || 0;

  if (forceRefresh || !accessToken || expiryDate <= now + 60000) {
    if (!creds.refresh_token) {
      return null;
    }
    const form = new URLSearchParams({
      client_id: GEMINI_CLI_OAUTH_CLIENT_ID,
      client_secret: GEMINI_CLI_OAUTH_CLIENT_SECRET,
      refresh_token: creds.refresh_token,
      grant_type: 'refresh_token',
    }).toString();

    let tokenRes;
    try {
      tokenRes = await httpsRequest({
        hostname: OAUTH_TOKEN_HOST,
        path: '/token',
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form,
      });
    } catch (err) {
      if (err && /invalid_grant/i.test(err.message)) {
        const authErr = new Error(
          source === 'secret-storage'
            ? 'Google session expired. Run "Gemini Quota: Sign In with Google" to reconnect.'
            : 'Gemini CLI OAuth token expired. Run "Gemini Quota: Sign In with Google" (or run `gemini` in terminal).'
        );
        authErr.needsSignIn = true;
        throw authErr;
      }
      throw err;
    }

    if (!tokenRes || !tokenRes.access_token) {
      return null;
    }

    accessToken = tokenRes.access_token;
    expiryDate = now + (Number(tokenRes.expires_in) || 3500) * 1000;

    if (source === 'secret-storage' && extensionSecrets) {
      try {
        await extensionSecrets.store(
          SECRET_OAUTH_KEY,
          JSON.stringify({
            ...creds,
            access_token: accessToken,
            expiry_date: expiryDate,
          })
        );
      } catch (_) {
        // Non-fatal; token remains cached in memory.
      }
    }
  }

  let projectId = cachedCloudAuth ? cachedCloudAuth.projectId : null;
  let planName = cachedCloudAuth ? cachedCloudAuth.planName : 'Google AI Pro';

  if (!projectId) {
    const loadRes = await httpsRequest({
      hostname: CLOUD_CODE_HOST,
      path: '/v1internal:loadCodeAssist',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: {
        metadata: {
          ideType: 'IDE_UNSPECIFIED',
          platform: 'PLATFORM_UNSPECIFIED',
          pluginType: 'GEMINI',
        },
      },
    });

    const rawProject = loadRes.cloudaicompanionProject;
    projectId =
      (rawProject && typeof rawProject === 'object' ? rawProject.id : rawProject) ||
      process.env.GOOGLE_CLOUD_PROJECT ||
      null;
    planName =
      (loadRes.paidTier && loadRes.paidTier.name) ||
      (loadRes.currentTier && loadRes.currentTier.name) ||
      'Google AI Pro';
  }

  cachedCloudAuth = { accessToken, expiryDate, projectId, planName };
  return cachedCloudAuth;
}

/**
 * Runs an interactive Google OAuth loopback flow and stores tokens in VS Code SecretStorage.
 */
async function signInWithGoogle() {
  if (!vscode || !extensionSecrets) {
    return;
  }
  if (isSigningIn) {
    vscode.window.showInformationMessage('Gemini Quota sign-in is already in progress in your browser.');
    return;
  }

  isSigningIn = true;
  const state = crypto.randomBytes(24).toString('hex');

  let server = null;
  let timeoutId = null;

  try {
    const tokens = await new Promise((resolve, reject) => {
      server = http.createServer(async (req, res) => {
        try {
          const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
          if (parsedUrl.pathname !== '/oauth2callback') {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not found');
            return;
          }

          const errParam = parsedUrl.searchParams.get('error');
          if (errParam) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<h2>Sign-in cancelled or failed.</h2><p>You may close this tab and return to VS Code.</p>');
            reject(new Error(`Google OAuth error: ${errParam}`));
            return;
          }

          if (parsedUrl.searchParams.get('state') !== state) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('State mismatch');
            reject(new Error('OAuth state mismatch. Please try signing in again.'));
            return;
          }

          const code = parsedUrl.searchParams.get('code');
          if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Missing authorization code');
            reject(new Error('Missing authorization code from Google OAuth callback.'));
            return;
          }

          const addr = server.address();
          const redirectUri = `http://127.0.0.1:${addr.port}/oauth2callback`;
          const form = new URLSearchParams({
            client_id: GEMINI_CLI_OAUTH_CLIENT_ID,
            client_secret: GEMINI_CLI_OAUTH_CLIENT_SECRET,
            code,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
          }).toString();

          const tokenRes = await httpsRequest({
            hostname: OAUTH_TOKEN_HOST,
            path: '/token',
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: form,
          });

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            '<h2>Gemini Quota Status Bar Connected</h2><p>Signed in successfully. You can close this tab and return to VS Code.</p>'
          );
          resolve(tokenRes);
        } catch (err) {
          try {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end('Authentication failed. Please return to VS Code.');
          } catch (_) {
            // Ignore response write errors.
          }
          reject(err);
        }
      });

      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const redirectUri = `http://127.0.0.1:${addr.port}/oauth2callback`;
        const authParams = new URLSearchParams({
          client_id: GEMINI_CLI_OAUTH_CLIENT_ID,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: OAUTH_SCOPES.join(' '),
          access_type: 'offline',
          prompt: 'consent',
          state,
        });

        const authUri = vscode.Uri.parse(`${OAUTH_AUTH_URL}?${authParams.toString()}`);
        vscode.env.openExternal(authUri);
        vscode.window.showInformationMessage(
          'Complete Google sign-in in your browser to connect Gemini Quota Status Bar.'
        );
      });

      timeoutId = setTimeout(() => {
        reject(new Error('Sign-in timed out after 3 minutes.'));
      }, OAUTH_TIMEOUT_MS);
    });

    const expiryDate = Date.now() + (Number(tokens.expires_in) || 3500) * 1000;
    await extensionSecrets.store(
      SECRET_OAUTH_KEY,
      JSON.stringify({
        access_token: tokens.access_token || '',
        refresh_token: tokens.refresh_token || '',
        expiry_date: expiryDate,
      })
    );
    cachedCloudAuth = null;
    vscode.window.showInformationMessage('Gemini Quota Status Bar signed in! Fetching quota...');
    await updateQuota(true);
  } catch (err) {
    vscode.window.showErrorMessage(
      `Gemini Quota sign-in failed: ${err && err.message ? err.message : String(err)}`
    );
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
    if (server) {
      try {
        server.close();
      } catch (_) {
        // Ignore close errors.
      }
    }
    isSigningIn = false;
  }
}

async function signOut() {
  cachedCloudAuth = null;
  if (extensionSecrets) {
    await extensionSecrets.delete(SECRET_OAUTH_KEY);
  }
  if (vscode) {
    vscode.window.showInformationMessage('Signed out of Gemini Quota Status Bar.');
  }
  await updateQuota(false);
}

/**
 * Fetches live quota from Google Cloud Code API using ~/.gemini/oauth_creds.json.
 */
async function fetchQuotaFromCloudCode() {
  for (let attempt = 0; attempt < 2; attempt++) {
    const forceRefresh = attempt === 1;
    const auth = await getCloudCodeAuth(forceRefresh);
    if (!auth || !auth.accessToken) {
      return null;
    }

    try {
      // projectId may be absent for some accounts; retry quota without it before giving up.
      const quotaBody = auth.projectId ? { project: auth.projectId } : {};
      const quotaRes = await httpsRequest({
        hostname: CLOUD_CODE_HOST,
        path: '/v1internal:retrieveUserQuota',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.accessToken}`,
        },
        body: quotaBody,
      });
      const parsedQuota = parseCloudCodeQuotaPayload(quotaRes, auth.planName);
      if (!parsedQuota) {
        throw new Error(
          `Cloud Code returned no quota buckets (project: ${auth.projectId || 'none'}): ${JSON.stringify(quotaRes).slice(0, 160)}`
        );
      }
      return parsedQuota;
    } catch (err) {
      if (err && err.statusCode === 401 && attempt === 0) {
        cachedCloudAuth = null;
        continue;
      }
      throw err;
    }
  }
  return null;
}

/**
 * Executes an optional CLI command via /bin/zsh -lc (preserving Homebrew/local PATH).
 */
async function fetchQuotaFromCli(cliCommand) {
  if (!cliCommand || !cliCommand.trim()) {
    return null;
  }
  const { stdout, stderr } = await execFileAsync('/bin/zsh', ['-lc', cliCommand.trim()], {
    timeout: COMMAND_TIMEOUT_MS,
  });
  return parseQuotaOutput(`${stdout}\n${stderr}`);
}

/**
 * Parses the text printed by `agy -p /quota`, e.g.
 *   Gemini Models          Weekly Limit Remaining     80%  2026-12-04 21:30 +07
 * Returns the normalized quota model (with real weekly + five-hour windows) or null.
 */
function parseAgyQuotaOutput(rawText) {
  const rows = [];
  const re =
    /^\s*(Gemini Models|Claude and GPT models)\s+(Weekly|Five Hour) Limit Remaining\s+(\d+(?:\.\d+)?)%\s+(\S+(?:[ ]\d{2}:\d{2}[ ][+-]\d{2}(?::?\d{2})?)?)/gim;
  let m;
  const text = stripAnsi(rawText);
  while ((m = re.exec(text)) !== null) {
    // Piped output prints ISO-8601 UTC; the interactive form is "YYYY-MM-DD HH:mm +07".
    let timeStr = m[4];
    const local = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([+-]\d{2})(?::?(\d{2}))?$/.exec(timeStr);
    if (local) {
      timeStr = `${local[1]}T${local[2]}:00${local[3]}:${local[4] || '00'}`;
    }
    const resetTime = Date.parse(timeStr);
    rows.push({
      group: m[1].toLowerCase().startsWith('gemini') ? 'gemini' : 'partner',
      window: m[2].toLowerCase() === 'weekly' ? 'weekly' : 'fiveHour',
      percent: clampPercent(Number(m[3])),
      resetTime: Number.isFinite(resetTime) ? new Date(resetTime).toISOString() : null,
    });
  }
  if (rows.length === 0) {
    return null;
  }

  const buckets = rows.map((r) => ({
    name: `${r.group === 'gemini' ? 'Gemini Models' : 'Claude / GPT'} · ${
      r.window === 'weekly' ? 'Weekly' : '5-hour'
    }`,
    family: r.group,
    window: r.window,
    remainingPercent: r.percent,
    resetTime: r.resetTime,
    modelCount: 1,
  }));
  const find = (group, window) => rows.find((r) => r.group === group && r.window === window) || null;
  const gFive = find('gemini', 'fiveHour');
  const gWeek = find('gemini', 'weekly');
  const primary = [gFive, gWeek].filter(Boolean).sort((a, b) => a.percent - b.percent)[0] || rows[0];

  return {
    source: 'agy-quota',
    planName: 'Google AI Pro',
    primaryPercent: primary.percent,
    primaryResetTime: primary.resetTime,
    fiveHourPercent: gFive ? gFive.percent : null,
    fiveHourResetTime: gFive ? gFive.resetTime : null,
    weeklyPercent: gWeek ? gWeek.percent : null,
    weeklyResetTime: gWeek ? gWeek.resetTime : null,
    buckets,
  };
}

/**
 * Runs `agy -p /quota` (same data as the /quota screen in agy, including weekly limits).
 * Takes ~20s, so it uses a long timeout and a short-lived cache.
 */
let agyQuotaCache = null;
async function fetchQuotaFromAgy() {
  const now = Date.now();
  if (agyQuotaCache && now - agyQuotaCache.at < 60 * 1000) {
    return agyQuotaCache.result;
  }
  const { stdout, stderr } = await execFileAsync(
    '/bin/zsh',
    ['-lc', 'agy -p /quota --print-timeout 60s'],
    { timeout: AGY_QUOTA_TIMEOUT_MS }
  );
  const result = parseAgyQuotaOutput(`${stdout}\n${stderr}`);
  if (result) {
    result.fetchedAt = Date.now();
    agyQuotaCache = { at: Date.now(), result };
  }
  return result;
}

/**
 * Reads ~/.gemini-quota/quota.json (written by scripts/snapshot-quota.js). Ignores snapshots older than 24h.
 */
function readSnapshotFile() {
  const file = path.join(os.homedir(), '.gemini-quota', 'quota.json');
  try {
    const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
    const fetchedAtMs = Date.parse(snap.fetchedAt);
    if (!Number.isFinite(fetchedAtMs) || Date.now() - fetchedAtMs > 24 * 3600 * 1000) {
      return null;
    }
    const parsed = parseUserStatusPayload(snap);
    if (!parsed) {
      return null;
    }
    parsed.source = 'snapshot';
    parsed.snapshotAt = fetchedAtMs;
    return parsed;
  } catch (_) {
    return null;
  }
}

/**
 * Fetches current quota from:
 * 1. Local Antigravity language server (env vars or running language_server_macos_arm)
 * 2. Google Cloud Code API via ~/.gemini/oauth_creds.json (works without Antigravity IDE open)
 * 3. Optional user-configured CLI command
 */
async function fetchQuota(options = {}) {
  const cliCommand = options.cliCommand || '';

  // 0. Ask agy directly: the only source that includes weekly limits
  try {
    const agyResult = await fetchQuotaFromAgy();
    if (agyResult) {
      return agyResult;
    }
  } catch (_) {
    // agy missing / failed: fall through to the other sources (5-hour only).
  }

  // 1. Try local Antigravity language server endpoints
  const candidates = await discoverLanguageServers();
  for (const candidate of candidates) {
    const result = await queryGetUserStatus(candidate);
    if (result) {
      return result;
    }
  }

  // 2. Try snapshot file written by scripts/snapshot-quota.js (from an agy session)
  const snapshot = readSnapshotFile();
  if (snapshot) {
    return snapshot;
  }

  // 3. Try Google Cloud Code API via stored Google sign-in
  let cloudErr = null;
  try {
    const cloudResult = await fetchQuotaFromCloudCode();
    if (cloudResult) {
      return cloudResult;
    }
  } catch (err) {
    cloudErr = err;
  }

  // 3. Fallback to optional user-configured CLI command
  if (cliCommand.trim()) {
    try {
      const cliResult = await fetchQuotaFromCli(cliCommand);
      if (cliResult) {
        return cliResult;
      }
    } catch (err) {
      throw new Error(`CLI quota command failed: ${err.message}`);
    }
  }

  if (cloudErr) {
    throw cloudErr;
  }

  return null;
}

/**
 * Normalizes a list of hidden model identifiers into a lowercase Set.
 */
function normalizeHiddenModels(hiddenModels) {
  const set = new Set();
  if (!hiddenModels) {
    return set;
  }
  const iterable = hiddenModels instanceof Set ? hiddenModels : Array.isArray(hiddenModels) ? hiddenModels : [];
  for (const item of iterable) {
    const normalized = String(item || '').trim().toLowerCase();
    if (normalized) {
      set.add(normalized);
    }
  }
  return set;
}

/**
 * Checks whether a status bar model/pool entry is hidden by user configuration.
 */
function isModelHidden(entry, hiddenModels) {
  if (!entry) {
    return false;
  }
  const hiddenSet = hiddenModels instanceof Set ? hiddenModels : normalizeHiddenModels(hiddenModels);
  if (hiddenSet.size === 0) {
    return false;
  }
  const candidates = [entry.key, entry.label, entry.name, entry.modelId];
  for (const candidate of candidates) {
    const normalized = String(candidate || '').trim().toLowerCase();
    if (normalized && hiddenSet.has(normalized)) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts the deduplicated list of status bar entries from a quota result.
 */
function getStatusBarEntries(result, nowMs = Date.now()) {
  if (!result || typeof result.primaryPercent !== 'number') {
    return [];
  }

  const rawEntries =
    Array.isArray(result.models) && result.models.length > 0
      ? result.models
      : Array.isArray(result.buckets) && result.buckets.length > 0
      ? result.buckets
      : [];

  const seen = new Set();
  const entries = [];
  for (const entry of rawEntries) {
    if (!entry || !Number.isFinite(entry.remainingPercent)) {
      continue;
    }
    const name = String(entry.label || entry.name || entry.modelId || 'Model').trim();
    if (!name) {
      continue;
    }
    const modelId = entry.modelId ? String(entry.modelId).trim() : '';
    const isFiveHour =
      entry.window === 'fiveHour' || /\b5[\s-]?hour(?:s|\s+window)?\b/i.test(name);
    const countdown = isFiveHour ? formatResetCountdown(entry.resetTime, nowMs) : null;
    if (countdown) {
      const resetLabel = countdown;
      const baseName = name
        .replace(/(?:\s*[·•:\-–—]\s*)?\b5[\s-]?hour(?:s|\s+window)?\b(?:\s*[·•:\-–—]\s*)?/i, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const dedupKey = baseName ? `${baseName} · ${resetLabel}` : resetLabel;
      if (seen.has(dedupKey)) {
        continue;
      }
      seen.add(dedupKey);
      entries.push({
        key: name,
        label: name,
        modelId,
        remainingPercent: entry.remainingPercent,
        resetTime: entry.resetTime || null,
        displayText: baseName
          ? `${baseName}: ${entry.remainingPercent}% · ${resetLabel}`
          : `${entry.remainingPercent}% · ${resetLabel}`,
      });
      continue;
    }
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    entries.push({
      key: name,
      label: name,
      modelId,
      remainingPercent: entry.remainingPercent,
      resetTime: entry.resetTime || null,
      displayText: `${name}: ${entry.remainingPercent}%`,
    });
  }

  return entries;
}

/**
 * Returns the lowest remaining percentage among visible status bar models (or primaryPercent).
 */
function getEffectiveStatusBarPercent(result, hiddenModels = []) {
  if (!result || typeof result.primaryPercent !== 'number') {
    return null;
  }
  const entries = getStatusBarEntries(result);
  if (entries.length === 0) {
    return result.primaryPercent;
  }
  const hiddenSet = normalizeHiddenModels(hiddenModels);
  const visible = entries.filter((entry) => !isModelHidden(entry, hiddenSet));
  if (visible.length === 0) {
    return result.primaryPercent;
  }
  return Math.min(...visible.map((entry) => entry.remainingPercent));
}

/**
 * Formats the status bar text to display visible models (or model buckets) and their remaining quota %.
 */
function formatStatusBarText(result, nowMs = Date.now(), hiddenModels = []) {
  if (!result || typeof result.primaryPercent !== 'number') {
    return '$(sparkle) Gemini: Offline';
  }

  const entries = getStatusBarEntries(result, nowMs);
  if (entries.length > 0) {
    const hiddenSet = normalizeHiddenModels(hiddenModels);
    const visible = entries.filter((entry) => !isModelHidden(entry, hiddenSet));
    if (visible.length > 0) {
      return `$(sparkle) ${visible.map((entry) => entry.displayText).join(' | ')}`;
    }
    return '$(sparkle) Gemini';
  }

  return `$(sparkle) Gemini: ${result.primaryPercent}%`;
}

/**
 * Builds the rich Markdown tooltip content for the status bar item.
 */
function buildTooltipMarkdown(result, updatedAt, errorReason, clickAction = DEFAULT_CLICK_ACTION) {
  const lines = [];
  const timeStr = updatedAt
    ? updatedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'Never';
  const clickHint =
    clickAction === 'refresh'
      ? '_Click to refresh_'
      : clickAction === 'quickPick'
      ? '_Click for quick quota menu_'
      : '_Click to open full quota dashboard_';

  if (!result) {
    lines.push('**Gemini / Antigravity Quota: Offline**');
    lines.push('');
    lines.push(
      errorReason ||
        'No running Antigravity language server was found locally. Open Antigravity IDE/App, launch VS Code from an `agy` session, or set `geminiQuota.cliCommand`.'
    );
    lines.push('');
    lines.push(`Last checked: ${timeStr}`);
    lines.push('');
    lines.push(clickHint);
    return lines.join('\n');
  }

  const sourceMeta = getSourceMeta(result);
  lines.push(`**${result.planName || 'Google AI Pro'} Quota** · _${sourceMeta.label}_`);
  lines.push('');

  if (Array.isArray(result.buckets) && result.buckets.length > 0) {
    for (const bucket of result.buckets) {
      const bar = buildProgressBar(bucket.remainingPercent, 8);
      const countdown = formatResetCountdown(bucket.resetTime);
      const abs = formatResetAbsolute(bucket.resetTime);
      const resetSuffix = countdown
        ? ` _(resets ${countdown === 'now' ? 'now' : `in ${countdown}`}${abs ? ` · ${abs}` : ''})_`
        : '';
      lines.push(`- **${bucket.name}:** \`${bar}\` **${bucket.remainingPercent}%**${resetSuffix}`);
    }
  } else {
    const bar = buildProgressBar(result.primaryPercent, 8);
    const countdown = formatResetCountdown(result.primaryResetTime);
    const abs = formatResetAbsolute(result.primaryResetTime);
    const resetSuffix = countdown
      ? ` _(resets ${countdown === 'now' ? 'now' : `in ${countdown}`}${abs ? ` · ${abs}` : ''})_`
      : '';
    lines.push(`- **Remaining:** \`${bar}\` **${result.primaryPercent}%**${resetSuffix}`);
  }

  lines.push('');
  lines.push(`Last updated: ${timeStr}`);
  if (result.source === 'snapshot' && result.snapshotAt) {
    const ageMin = Math.max(0, Math.round((Date.now() - result.snapshotAt) / 60000));
    lines.push('');
    lines.push(
      `_Snapshot from agy session, ${ageMin}m old. Run \`${SNAPSHOT_WATCH_COMMAND}\` inside agy to keep it fresh._`
    );
  }
  lines.push('');
  lines.push(clickHint);
  return lines.join('\n');
}

function getConfig() {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const rawPoll = Number(cfg.get('pollIntervalSeconds', DEFAULT_POLL_INTERVAL_SECONDS));
  const pollIntervalSeconds = Number.isFinite(rawPoll)
    ? Math.max(MIN_POLL_INTERVAL_SECONDS, rawPoll)
    : DEFAULT_POLL_INTERVAL_SECONDS;

  const rawThreshold = Number(cfg.get('warningThreshold', DEFAULT_WARNING_THRESHOLD));
  const warningThreshold = Number.isFinite(rawThreshold)
    ? Math.max(1, Math.min(100, rawThreshold))
    : DEFAULT_WARNING_THRESHOLD;

  const cliCommand = String(cfg.get('cliCommand', '') || '');
  const rawClickAction = String(cfg.get('clickAction', DEFAULT_CLICK_ACTION) || DEFAULT_CLICK_ACTION);
  const clickAction = ['dashboard', 'quickPick', 'refresh'].includes(rawClickAction)
    ? rawClickAction
    : DEFAULT_CLICK_ACTION;
  const rawHidden = cfg.get('hiddenModels', []);
  const hiddenModels = Array.isArray(rawHidden)
    ? rawHidden.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  return { pollIntervalSeconds, warningThreshold, cliCommand, clickAction, hiddenModels };
}

async function saveHiddenModels(nextHidden) {
  if (!vscode) {
    return;
  }
  const seen = new Set();
  const cleaned = [];
  for (const item of Array.isArray(nextHidden) ? nextHidden : []) {
    const trimmed = String(item || '').trim();
    const key = trimmed.toLowerCase();
    if (trimmed && !seen.has(key)) {
      seen.add(key);
      cleaned.push(trimmed);
    }
  }
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  await cfg.update('hiddenModels', cleaned, vscode.ConfigurationTarget.Global);
}

async function setModelsVisibility(modelKeys, show, modelIds = []) {
  if (!vscode || !Array.isArray(modelKeys) || modelKeys.length === 0) {
    return;
  }
  const { hiddenModels } = getConfig();
  const keys = modelKeys.map((v) => String(v || '').trim()).filter(Boolean);
  if (keys.length === 0) {
    return;
  }
  const targets = new Set(
    [...keys, ...(Array.isArray(modelIds) ? modelIds : [])]
      .map((v) => String(v || '').trim().toLowerCase())
      .filter(Boolean)
  );
  let nextHidden;
  if (show) {
    nextHidden = hiddenModels.filter((item) => !targets.has(item.toLowerCase()));
  } else {
    nextHidden = [...hiddenModels, ...keys];
  }
  await saveHiddenModels(nextHidden);
  renderStatusBar();
}

async function toggleModelVisibility(modelKey, modelId = '') {
  if (!vscode || !modelKey) {
    return;
  }
  const { hiddenModels } = getConfig();
  const entry = { key: modelKey, label: modelKey, modelId };
  const currentlyHidden = isModelHidden(entry, hiddenModels);
  await setModelsVisibility([modelKey], currentlyHidden, modelId ? [modelId] : []);
}

async function selectStatusBarModels() {
  if (!vscode) {
    return;
  }

  const { hiddenModels } = getConfig();
  const entries = getStatusBarEntries(lastResult);

  if (entries.length === 0) {
    if (hiddenModels.length > 0) {
      const choice = await vscode.window.showInformationMessage(
        `No quota models are currently loaded, but ${hiddenModels.length} model(s) are hidden in settings.`,
        'Show All Models',
        'Refresh Now'
      );
      if (choice === 'Show All Models') {
        await saveHiddenModels([]);
        renderStatusBar();
      } else if (choice === 'Refresh Now') {
        await updateQuota(true);
      }
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      'No quota models are loaded yet. Refresh quota first to choose which models appear in the status bar.',
      'Refresh Now'
    );
    if (choice === 'Refresh Now') {
      await updateQuota(true);
    }
    return;
  }

  const hiddenSet = normalizeHiddenModels(hiddenModels);
  const quickPick = vscode.window.createQuickPick();
  quickPick.canSelectMany = true;
  quickPick.title = 'Select Status Bar Models';
  quickPick.placeholder = 'Check models to show in the status bar (unchecked models are hidden)';
  quickPick.matchOnDescription = true;
  quickPick.matchOnDetail = true;

  const items = entries.map((entry) => ({
    label: entry.label,
    description: `${buildProgressBar(entry.remainingPercent, 8)}  ${entry.remainingPercent}%`,
    detail: entry.modelId && entry.modelId !== entry.label ? entry.modelId : undefined,
    entry,
  }));

  quickPick.items = items;
  quickPick.selectedItems = items.filter((item) => !isModelHidden(item.entry, hiddenSet));

  quickPick.onDidAccept(async () => {
    const selectedKeys = new Set(quickPick.selectedItems.map((item) => item.entry.key.toLowerCase()));
    const currentEntryIds = new Set();
    for (const entry of entries) {
      currentEntryIds.add(entry.key.toLowerCase());
      if (entry.modelId) {
        currentEntryIds.add(entry.modelId.toLowerCase());
      }
    }

    // Preserve hidden entries from other quota sources, then add unchecked current entries.
    const preserved = hiddenModels.filter((item) => !currentEntryIds.has(item.toLowerCase()));
    const newlyHidden = entries
      .filter((entry) => !selectedKeys.has(entry.key.toLowerCase()))
      .map((entry) => entry.key);

    quickPick.hide();
    await saveHiddenModels([...preserved, ...newlyHidden]);
    renderStatusBar();
  });

  quickPick.onDidHide(() => {
    quickPick.dispose();
  });

  quickPick.show();
}

async function syncSignedInState() {
  try {
    const stored = await loadStoredOAuthCreds();
    isSignedIn = Boolean(stored && stored.source === 'secret-storage');
  } catch (_) {
    isSignedIn = false;
  }
}

function getViewState() {
  const { pollIntervalSeconds, warningThreshold, hiddenModels } = vscode
    ? getConfig()
    : {
        pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
        warningThreshold: DEFAULT_WARNING_THRESHOLD,
        hiddenModels: [],
      };
  return {
    result: lastResult,
    updatedAt: lastUpdatedAt,
    errorReason: lastErrorReason,
    isFetching,
    warningThreshold,
    errorThreshold: ERROR_THRESHOLD,
    pollIntervalSeconds,
    isSignedIn,
    hiddenModels,
    formatResetCountdown,
  };
}

function renderDetailsPanel() {
  if (!detailsPanel) {
    return;
  }
  detailsPanel.webview.html = buildDashboardHtml(getViewState());
}

async function handleViewAction(action, payload = null) {
  if (!vscode) {
    return;
  }
  switch (action) {
    case 'refresh':
      await updateQuota(true, { suppressOfflinePrompt: Boolean(detailsPanel) });
      break;
    case 'signIn':
      await signInWithGoogle();
      break;
    case 'signOut':
      await signOut();
      break;
    case 'openSettings':
      await vscode.commands.executeCommand('workbench.action.openSettings', CONFIG_SECTION);
      break;
    case 'openDashboard':
      await showDetailsPanel();
      break;
    case 'openQuickPick':
      await showQuickPickMenu();
      break;
    case 'selectStatusBarModels':
      await selectStatusBarModels();
      break;
    case 'toggleModelVisibility':
      if (payload && payload.modelKey) {
        await toggleModelVisibility(payload.modelKey, payload.modelId || '');
      }
      break;
    case 'setModelsVisibility':
      if (payload && Array.isArray(payload.modelKeys)) {
        await setModelsVisibility(
          payload.modelKeys,
          Boolean(payload.show),
          Array.isArray(payload.modelIds) ? payload.modelIds : []
        );
      }
      break;
    case 'showAllModels':
      await saveHiddenModels([]);
      renderStatusBar();
      break;
    case 'copySnapshotCmd':
      await vscode.env.clipboard.writeText(SNAPSHOT_WATCH_COMMAND);
      vscode.window.showInformationMessage(`Copied to clipboard: ${SNAPSHOT_WATCH_COMMAND}`);
      break;
    default:
      break;
  }
}

async function showDetailsPanel() {
  if (!vscode) {
    return;
  }
  await syncSignedInState();

  if (detailsPanel) {
    detailsPanel.reveal(vscode.ViewColumn.Active);
    renderDetailsPanel();
    return;
  }

  detailsPanel = vscode.window.createWebviewPanel(
    'geminiQuotaDetails',
    'Gemini Quota Details',
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    }
  );

  detailsPanel.onDidDispose(() => {
    detailsPanel = null;
  });

  detailsPanel.webview.onDidReceiveMessage((msg) => {
    if (msg && typeof msg.type === 'string') {
      handleViewAction(msg.type, msg);
    }
  });

  renderDetailsPanel();

  // Trigger a fresh background fetch if data is stale (>30s) or absent
  const isStale = !lastUpdatedAt || Date.now() - lastUpdatedAt.getTime() > 30000;
  if (!isFetching && (!lastResult || isStale)) {
    updateQuota(false);
  }
}

async function showQuickPickMenu() {
  if (!vscode) {
    return;
  }
  await syncSignedInState();

  const quickPick = vscode.window.createQuickPick();
  quickPick.title = 'Gemini / Antigravity Quota Details';
  quickPick.placeholder = 'Select a pool to open full dashboard or choose an action';
  quickPick.matchOnDescription = true;
  quickPick.matchOnDetail = true;

  const refreshBtn = {
    iconPath: new vscode.ThemeIcon('refresh'),
    tooltip: 'Refresh Quota Now',
  };
  const dashboardBtn = {
    iconPath: new vscode.ThemeIcon('dashboard'),
    tooltip: 'Open Full Quota Dashboard',
  };
  const settingsBtn = {
    iconPath: new vscode.ThemeIcon('gear'),
    tooltip: 'Open Extension Settings',
  };
  quickPick.buttons = [refreshBtn, dashboardBtn, settingsBtn];

  const syncItems = () => {
    quickPick.items = buildQuickPickItems(getViewState(), vscode);
    quickPick.busy = isFetching;
  };
  syncItems();

  quickPick.onDidTriggerButton(async (btn) => {
    if (btn === refreshBtn) {
      quickPick.busy = true;
      await updateQuota(true, { suppressOfflinePrompt: true });
      await syncSignedInState();
      syncItems();
    } else if (btn === dashboardBtn) {
      quickPick.hide();
      await showDetailsPanel();
    } else if (btn === settingsBtn) {
      quickPick.hide();
      await handleViewAction('openSettings');
    }
  });

  quickPick.onDidAccept(async () => {
    const selected = quickPick.selectedItems[0];
    quickPick.hide();
    if (selected && selected.action) {
      await handleViewAction(selected.action);
    }
  });

  quickPick.onDidHide(() => {
    quickPick.dispose();
  });

  quickPick.show();
}

async function handleStatusBarClick() {
  if (!vscode) {
    return;
  }
  const { clickAction } = getConfig();
  if (clickAction === 'quickPick') {
    await showQuickPickMenu();
  } else if (clickAction === 'refresh') {
    await updateQuota(true);
  } else {
    await showDetailsPanel();
  }
}

function renderStatusBar() {
  if (!statusBarItem || !vscode) {
    return;
  }

  const { warningThreshold, clickAction, hiddenModels } = getConfig();
  statusBarItem.text = formatStatusBarText(lastResult, Date.now(), hiddenModels);

  const effectivePercent = getEffectiveStatusBarPercent(lastResult, hiddenModels);
  if (effectivePercent === null) {
    statusBarItem.backgroundColor = undefined;
  } else if (effectivePercent <= ERROR_THRESHOLD) {
    statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
  } else if (effectivePercent < warningThreshold) {
    statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  } else {
    statusBarItem.backgroundColor = undefined;
  }

  const md = new vscode.MarkdownString(
    buildTooltipMarkdown(lastResult, lastUpdatedAt, lastErrorReason, clickAction)
  );
  md.isTrusted = false;
  statusBarItem.tooltip = md;
  renderDetailsPanel();
}

async function updateQuota(isManual = false, options = {}) {
  if (isFetching || !statusBarItem) {
    return;
  }

  isFetching = true;
  if (isManual) {
    statusBarItem.text = '$(sync~spin) Gemini: ...';
  }
  renderDetailsPanel();

  try {
    const { cliCommand } = getConfig();
    const result = await fetchQuota({ cliCommand });
    lastUpdatedAt = new Date();
    if (result) {
      lastResult = result;
      lastErrorReason = null;
    } else {
      lastResult = null;
      lastErrorReason =
        'No local Antigravity server or active Google sign-in found. Click to view options or sign in with Google.';
    }
  } catch (err) {
    lastUpdatedAt = new Date();
    lastResult = null;
    lastErrorReason = err && err.message ? err.message : 'Unable to fetch quota.';
  } finally {
    isFetching = false;
    await syncSignedInState();
    renderStatusBar();
  }

  // If the user manually refreshed while offline (and not inside details UI), offer 1-click Google sign-in.
  if (isManual && !options.suppressOfflinePrompt && !lastResult && vscode) {
    const choice = await vscode.window.showInformationMessage(
      `Gemini Quota is offline (${lastErrorReason || 'not signed in'}).`,
      'Open Details',
      'Sign In with Google',
      'Retry'
    );
    if (choice === 'Open Details') {
      await showDetailsPanel();
    } else if (choice === 'Sign In with Google') {
      await signInWithGoogle();
    } else if (choice === 'Retry') {
      await updateQuota(false);
    }
  }
}

function restartPollingTimer() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  const { pollIntervalSeconds } = getConfig();
  pollTimer = setInterval(() => {
    updateQuota(false);
  }, pollIntervalSeconds * 1000);
}

function readReloadSignal() {
  try {
    if (!fs.existsSync(RELOAD_SIGNAL_FILE)) {
      return null;
    }
    const raw = fs.readFileSync(RELOAD_SIGNAL_FILE, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function stopReloadWatcher() {
  if (reloadWatcherListener) {
    try {
      fs.unwatchFile(RELOAD_SIGNAL_FILE, reloadWatcherListener);
    } catch (_) {
      // Ignore cleanup errors.
    }
    reloadWatcherListener = null;
  }
}

function startReloadWatcher() {
  stopReloadWatcher();
  if (!vscode) {
    return;
  }

  const activatedAt = Date.now();
  const initialSignal = readReloadSignal();
  if (initialSignal && initialSignal.token) {
    lastHandledReloadToken = initialSignal.token;
  }

  reloadWatcherListener = (curr, prev) => {
    if (!curr || curr.mtimeMs <= 0 || curr.mtimeMs === prev.mtimeMs) {
      return;
    }

    const signal = readReloadSignal();
    if (!signal || !signal.token || signal.token === lastHandledReloadToken) {
      return;
    }
    if (typeof signal.timestamp === 'number' && signal.timestamp < activatedAt) {
      lastHandledReloadToken = signal.token;
      return;
    }

    lastHandledReloadToken = signal.token;
    try {
      fs.writeFileSync(
        RELOAD_ACK_FILE,
        JSON.stringify({
          token: signal.token,
          acknowledgedAt: Date.now(),
          pid: process.pid,
        }),
        'utf8'
      );
    } catch (_) {
      // Ignore ack write errors.
    }

    vscode.commands.executeCommand('workbench.action.restartExtensionHost');
  };

  fs.watchFile(RELOAD_SIGNAL_FILE, { interval: 1000, persistent: false }, reloadWatcherListener);
}

function activate(context) {
  extensionSecrets = context.secrets || null;
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = STATUS_BAR_CLICK_COMMAND;
  statusBarItem.text = '$(sparkle) Gemini: ...';
  statusBarItem.tooltip = 'Fetching Google AI Pro quota...';
  statusBarItem.show();

  const clickDisposable = vscode.commands.registerCommand(STATUS_BAR_CLICK_COMMAND, () =>
    handleStatusBarClick()
  );

  const showDetailsDisposable = vscode.commands.registerCommand(SHOW_DETAILS_COMMAND, () =>
    showDetailsPanel()
  );

  const showQuickPickDisposable = vscode.commands.registerCommand(SHOW_QUICK_PICK_COMMAND, () =>
    showQuickPickMenu()
  );

  const selectModelsDisposable = vscode.commands.registerCommand(SELECT_MODELS_COMMAND, () =>
    selectStatusBarModels()
  );

  const refreshDisposable = vscode.commands.registerCommand(REFRESH_COMMAND, () =>
    updateQuota(true)
  );

  const signInDisposable = vscode.commands.registerCommand(SIGN_IN_COMMAND, () =>
    signInWithGoogle()
  );

  const signOutDisposable = vscode.commands.registerCommand(SIGN_OUT_COMMAND, () =>
    signOut()
  );

  const configDisposable = vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration(CONFIG_SECTION)) {
      return;
    }
    if (event.affectsConfiguration(`${CONFIG_SECTION}.pollIntervalSeconds`)) {
      restartPollingTimer();
      renderDetailsPanel();
    }
    if (
      event.affectsConfiguration(`${CONFIG_SECTION}.warningThreshold`) ||
      event.affectsConfiguration(`${CONFIG_SECTION}.clickAction`) ||
      event.affectsConfiguration(`${CONFIG_SECTION}.hiddenModels`)
    ) {
      renderStatusBar();
    }
    if (event.affectsConfiguration(`${CONFIG_SECTION}.cliCommand`)) {
      updateQuota(false);
    }
  });

  context.subscriptions.push(
    statusBarItem,
    clickDisposable,
    showDetailsDisposable,
    showQuickPickDisposable,
    selectModelsDisposable,
    refreshDisposable,
    signInDisposable,
    signOutDisposable,
    configDisposable,
    { dispose: stopReloadWatcher }
  );

  startReloadWatcher();
  syncSignedInState();
  restartPollingTimer();
  updateQuota(false);
}

function deactivate() {
  stopReloadWatcher();
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (detailsPanel) {
    detailsPanel.dispose();
    detailsPanel = null;
  }
  if (statusBarItem) {
    statusBarItem.dispose();
    statusBarItem = null;
  }
  isFetching = false;
}

module.exports = {
  activate,
  deactivate,
  // Exported for standalone verification and unit testing
  parseUserStatusPayload,
  parseCloudCodeQuotaPayload,
  parseQuotaOutput,
  parseAgyQuotaOutput,
  fetchQuotaFromAgy,
  formatResetCountdown,
  getStatusBarEntries,
  isModelHidden,
  getEffectiveStatusBarPercent,
  formatStatusBarText,
  buildTooltipMarkdown,
  buildDashboardHtml,
  buildQuickPickItems,
  discoverLanguageServers,
  fetchQuotaFromCloudCode,
  fetchQuota,
};
