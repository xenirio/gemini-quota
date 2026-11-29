#!/usr/bin/env node
'use strict';

// Writes a trimmed Antigravity quota snapshot to ~/.gemini-quota/quota.json so the
// VS Code extension can show it. Must run where ANTIGRAVITY_LS_ADDRESS and
// ANTIGRAVITY_CSRF_TOKEN are set (i.e. from a shell command inside an `agy` session).
//
// Usage:
//   node scripts/snapshot-quota.js           # one snapshot
//   node scripts/snapshot-quota.js --watch   # refresh every 120s (or --interval=SECONDS)

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const OUT_DIR = path.join(os.homedir(), '.gemini-quota');
const OUT_FILE = path.join(OUT_DIR, 'quota.json');
const PATH_GET_USER_STATUS = '/exa.language_server_pb.LanguageServerService/GetUserStatus';

function fetchUserStatus(address, token) {
  return new Promise((resolve, reject) => {
    const [rawHost, port] = address.replace(/^https?:\/\//, '').split(':');
    const host = !rawHost || rawHost === 'localhost' ? '127.0.0.1' : rawHost;
    const body = JSON.stringify({
      metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' },
    });
    const req = http.request(
      {
        host,
        port: Number(port),
        path: PATH_GET_USER_STATUS,
        method: 'POST',
        timeout: 10000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Connect-Protocol-Version': '1',
          'X-Codeium-Csrf-Token': token,
          'x-antigravity-csrf-token': token,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 160)}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

async function snapshotOnce() {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !token) {
    throw new Error('ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN not set. Run this inside an agy session.');
  }

  const payload = await fetchUserStatus(address, token);
  const us = payload.userStatus || {};
  const configs = ((us.cascadeModelConfigData || {}).clientModelConfigs || []).map((c) => ({
    label: c.label,
    modelId: c.modelId,
    quotaInfo: c.quotaInfo,
  }));
  if (configs.length === 0) {
    throw new Error('No model quota data in response.');
  }

  const ps = us.planStatus || {};
  const pi = ps.planInfo || {};
  const planStatus =
    Number.isFinite(ps.availablePromptCredits) || Number.isFinite(ps.availableFlowCredits)
      ? {
          availablePromptCredits: ps.availablePromptCredits,
          availableFlowCredits: ps.availableFlowCredits,
          planInfo: {
            planName: pi.planName,
            monthlyPromptCredits: pi.monthlyPromptCredits,
            monthlyFlowCredits: pi.monthlyFlowCredits,
          },
        }
      : undefined;

  const snapshot = {
    fetchedAt: new Date().toISOString(),
    userStatus: {
      email: us.email || undefined,
      userTier: us.userTier ? { name: us.userTier.name } : undefined,
      planStatus,
      cascadeModelConfigData: { clientModelConfigs: configs },
    },
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tmp = `${OUT_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, OUT_FILE);
  return snapshot;
}

async function main() {
  const args = process.argv.slice(2);
  const watch = args.includes('--watch');
  const intervalArg = args.find((a) => a.startsWith('--interval='));
  const intervalSec = Math.max(30, Number(intervalArg ? intervalArg.split('=')[1] : 120) || 120);

  const run = async () => {
    try {
      const s = await snapshotOnce();
      console.log(`[${s.fetchedAt}] wrote ${OUT_FILE}`);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] snapshot failed: ${err.message}`);
      if (!watch) {
        process.exitCode = 1;
      }
    }
  };

  await run();
  if (watch) {
    setInterval(run, intervalSec * 1000);
  }
}

main();
