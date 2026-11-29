'use strict';

const crypto = require('crypto');

/**
 * Escapes HTML special characters to prevent XSS in webview rendering.
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Builds a clean Unicode progress bar for QuickPick and Markdown tooltips.
 */
function buildProgressBar(percent, width = 10) {
  const safe = Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : 0;
  const filled = Math.round((safe / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

/**
 * Parses a reset timestamp into epoch ms if valid, or returns null.
 */
function parseResetTimeMs(resetTime) {
  if (resetTime === null || resetTime === undefined || resetTime === '') {
    return null;
  }
  if (typeof resetTime === 'number') {
    const ms = resetTime < 1e12 ? resetTime * 1000 : resetTime;
    return Number.isFinite(ms) ? ms : null;
  }
  if (resetTime instanceof Date) {
    const ms = resetTime.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof resetTime === 'string') {
    const trimmed = resetTime.trim();
    if (!trimmed) {
      return null;
    }
    if (/^\d+\s*[dhms]\b/i.test(trimmed) && !/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return null;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Formats an absolute reset timestamp in user-friendly local time (e.g. "Today, 23:15").
 */
function formatResetAbsolute(resetTime, nowMs = Date.now()) {
  const targetMs = parseResetTimeMs(resetTime);
  if (targetMs === null) {
    return null;
  }
  const target = new Date(targetMs);
  const now = new Date(nowMs);
  const timePart = target.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86400000);

  if (dayDiff === 0) {
    return `Today, ${timePart}`;
  }
  if (dayDiff === 1) {
    return `Tomorrow, ${timePart}`;
  }
  const datePart = target.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${datePart}, ${timePart}`;
}

/**
 * Returns health status metadata for a remaining quota percentage.
 */
function getHealthStatus(percent, warningThreshold = 20, errorThreshold = 5) {
  if (!Number.isFinite(percent)) {
    return { level: 'offline', label: 'Offline', icon: '$(circle-slash)' };
  }
  if (percent <= errorThreshold) {
    return { level: 'critical', label: 'Critical', icon: '$(error)' };
  }
  if (percent < warningThreshold) {
    return { level: 'warning', label: 'Low', icon: '$(warning)' };
  }
  return { level: 'healthy', label: 'Healthy', icon: '$(pass-filled)' };
}

/**
 * Returns human-readable metadata about the active quota data source.
 */
function getSourceMeta(result) {
  if (!result) {
    return {
      label: 'Offline',
      detail: 'No active quota source detected',
    };
  }
  switch (result.source) {
    case 'language-server':
      return {
        label: 'Antigravity Live',
        detail: 'Connected to local Antigravity language server',
      };
    case 'agy-quota':
      return {
        label: 'agy /quota',
        detail: 'Weekly + 5-hour limits from `agy -p /quota`',
      };
    case 'snapshot': {
      const ageMin = result.snapshotAt
        ? Math.max(0, Math.round((Date.now() - result.snapshotAt) / 60000))
        : null;
      return {
        label: ageMin !== null ? `Snapshot (${ageMin}m ago)` : 'Snapshot',
        detail: 'Loaded from ~/.gemini-quota/quota.json (agy session)',
      };
    }
    case 'cloud-code':
      return {
        label: 'Google Cloud Code',
        detail: 'Live quota via Google OAuth API',
      };
    case 'cli-json':
    case 'cli-text':
      return {
        label: 'Custom CLI',
        detail: 'Loaded from geminiQuota.cliCommand',
      };
    default:
      return {
        label: String(result.source || 'Connected'),
        detail: 'Active quota feed',
      };
  }
}

/**
 * Renders the full self-contained HTML for the Quota Details Webview Panel.
 */
function buildDashboardHtml(state) {
  const {
    result,
    updatedAt,
    errorReason,
    isFetching,
    warningThreshold = 20,
    errorThreshold = 5,
    pollIntervalSeconds = 120,
    isSignedIn = false,
    formatResetCountdown,
  } = state;

  const nonce = crypto.randomBytes(16).toString('hex');
  const nowMs = Date.now();
  const sourceMeta = getSourceMeta(result);
  const updatedStr = updatedAt
    ? updatedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'Never';

  const health = result
    ? getHealthStatus(result.primaryPercent, warningThreshold, errorThreshold)
    : getHealthStatus(NaN, warningThreshold, errorThreshold);

  const buckets = result && Array.isArray(result.buckets) ? result.buckets : [];
  const models = result && Array.isArray(result.models) ? result.models : [];

  const primaryPercent = result && Number.isFinite(result.primaryPercent) ? result.primaryPercent : null;
  const primaryCountdown = result ? formatResetCountdown(result.primaryResetTime, nowMs) : null;
  const primaryAbsolute = result ? formatResetAbsolute(result.primaryResetTime, nowMs) : null;
  const primaryResetMs = result ? parseResetTimeMs(result.primaryResetTime) : null;

  // SVG circular gauge geometry
  const radius = 42;
  const circumference = 2 * Math.PI * radius;
  const dashOffset =
    primaryPercent !== null ? circumference * (1 - primaryPercent / 100) : circumference;

  const credits = result && result.credits ? result.credits : null;

  const renderCreditsHtml = () => {
    if (!credits) {
      return '';
    }
    const pills = [];
    if (Number.isFinite(credits.availablePromptCredits)) {
      const cap = Number.isFinite(credits.monthlyPromptCredits)
        ? ` / ${credits.monthlyPromptCredits.toLocaleString()}`
        : '';
      pills.push(
        `<div class="meta-chip"><span class="meta-label">Prompt Credits</span><span class="meta-val">${credits.availablePromptCredits.toLocaleString()}${cap}</span></div>`
      );
    }
    if (Number.isFinite(credits.availableFlowCredits)) {
      const cap = Number.isFinite(credits.monthlyFlowCredits)
        ? ` / ${credits.monthlyFlowCredits.toLocaleString()}`
        : '';
      pills.push(
        `<div class="meta-chip"><span class="meta-label">Flow Credits</span><span class="meta-val">${credits.availableFlowCredits.toLocaleString()}${cap}</span></div>`
      );
    }
    return pills.join('');
  };

  const renderBucketCard = (bucket) => {
    const pct = Number.isFinite(bucket.remainingPercent) ? bucket.remainingPercent : 0;
    const usedPct = Math.max(0, 100 - pct);
    const bHealth = getHealthStatus(pct, warningThreshold, errorThreshold);
    const countdown = formatResetCountdown(bucket.resetTime, nowMs);
    const absolute = formatResetAbsolute(bucket.resetTime, nowMs);
    const resetMs = parseResetTimeMs(bucket.resetTime);
    const familyLabel = bucket.family === 'gemini' ? 'Gemini' : 'Partner';
    const bucketModels =
      Array.isArray(bucket.models) && bucket.models.length > 0 ? bucket.models : [];

    const resetHtml = countdown
      ? `<span class="reset-countdown" ${resetMs ? `data-reset-ms="${resetMs}"` : ''}>${
          countdown === 'now' ? 'Resets now' : `Resets in ${escapeHtml(countdown)}`
        }</span>${absolute ? `<span class="reset-abs">${escapeHtml(absolute)}</span>` : ''}`
      : '<span class="reset-muted">No reset window reported</span>';

    const modelTagsHtml =
      bucketModels.length > 0
        ? `<div class="model-tags">${bucketModels
            .map((m) => `<span class="model-tag">${escapeHtml(m)}</span>`)
            .join('')}</div>`
        : '';

    return `
      <div class="quota-card level-${bHealth.level}">
        <div class="card-top">
          <div class="card-title-wrap">
            <div class="card-title">${escapeHtml(bucket.name)}</div>
            <div class="card-badges">
              <span class="badge badge-family">${escapeHtml(familyLabel)}</span>
              ${
                bucket.modelCount > 1
                  ? `<span class="badge badge-count">${bucket.modelCount} models</span>`
                  : ''
              }
            </div>
          </div>
          <div class="card-percent level-${bHealth.level}">${pct}%</div>
        </div>

        <div class="progress-track" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
          <div class="progress-fill level-${bHealth.level}" style="width: ${pct}%;"></div>
        </div>

        <div class="card-stats">
          <span><strong>${pct}%</strong> remaining</span>
          <span>${usedPct}% used</span>
        </div>

        <div class="card-reset">
          <span class="reset-dot"></span>
          ${resetHtml}
        </div>

        ${modelTagsHtml}
      </div>
    `;
  };

  const renderModelRows = () => {
    const list =
      models.length > 0
        ? models
        : buckets.map((b) => ({
            label: b.name,
            modelId: '',
            family: b.family,
            remainingPercent: b.remainingPercent,
            resetTime: b.resetTime,
          }));

    if (list.length === 0) {
      return '<div class="empty-note">No individual model quota entries available.</div>';
    }

    return `
      <div class="models-table-wrap">
        <table class="models-table">
          <thead>
            <tr>
              <th>Model</th>
              <th>Quota Remaining</th>
              <th>Status</th>
              <th>Resets</th>
            </tr>
          </thead>
          <tbody>
            ${list
              .map((m) => {
                const pct = Number.isFinite(m.remainingPercent) ? m.remainingPercent : 0;
                const mHealth = getHealthStatus(pct, warningThreshold, errorThreshold);
                const countdown = formatResetCountdown(m.resetTime, nowMs);
                const absolute = formatResetAbsolute(m.resetTime, nowMs);
                const resetMs = parseResetTimeMs(m.resetTime);
                const resetText = countdown
                  ? countdown === 'now'
                    ? 'Now'
                    : `in ${countdown}`
                  : '—';
                return `
                  <tr>
                    <td>
                      <div class="model-cell-name">${escapeHtml(m.label || m.name || 'Model')}</div>
                      ${
                        m.modelId
                          ? `<div class="model-cell-id">${escapeHtml(m.modelId)}</div>`
                          : ''
                      }
                    </td>
                    <td>
                      <div class="inline-bar-row">
                        <div class="progress-track compact">
                          <div class="progress-fill level-${mHealth.level}" style="width: ${pct}%;"></div>
                        </div>
                        <span class="inline-pct level-${mHealth.level}">${pct}%</span>
                      </div>
                    </td>
                    <td>
                      <span class="status-pill level-${mHealth.level}">${escapeHtml(mHealth.label)}</span>
                    </td>
                    <td>
                      <div class="table-reset">
                        <span ${resetMs ? `data-reset-ms="${resetMs}" data-short="1"` : ''}>${escapeHtml(resetText)}</span>
                        ${absolute ? `<span class="table-reset-abs">${escapeHtml(absolute)}</span>` : ''}
                      </div>
                    </td>
                  </tr>
                `;
              })
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  };

  const mainContentHtml = result
    ? `
      <section class="hero-card level-${health.level}">
        <div class="hero-gauge">
          <svg viewBox="0 0 100 100" class="gauge-svg" aria-hidden="true">
            <circle class="gauge-bg" cx="50" cy="50" r="${radius}"></circle>
            <circle
              class="gauge-fg level-${health.level}"
              cx="50"
              cy="50"
              r="${radius}"
              stroke-dasharray="${circumference.toFixed(2)}"
              stroke-dashoffset="${dashOffset.toFixed(2)}"
            ></circle>
          </svg>
          <div class="gauge-center">
            <div class="gauge-value">${primaryPercent !== null ? `${primaryPercent}%` : '—'}</div>
            <div class="gauge-sub">Remaining</div>
          </div>
        </div>

        <div class="hero-info">
          <div class="hero-eyebrow">
            <span class="status-pill level-${health.level}">${escapeHtml(health.label)}</span>
            <span class="source-pill">${escapeHtml(sourceMeta.label)}</span>
            ${result.userEmail ? `<span class="email-pill">${escapeHtml(result.userEmail)}</span>` : ''}
          </div>
          <h2 class="hero-title">${escapeHtml(result.planName || 'Google AI Pro')}</h2>
          <p class="hero-desc">${escapeHtml(sourceMeta.detail)}</p>

          <div class="hero-meta-grid">
            <div class="meta-chip">
              <span class="meta-label">Next Reset</span>
              <span class="meta-val">
                ${
                  primaryCountdown
                    ? `<span ${primaryResetMs ? `data-reset-ms="${primaryResetMs}" data-short="1"` : ''}>${
                        primaryCountdown === 'now' ? 'Now' : `in ${escapeHtml(primaryCountdown)}`
                      }</span>${primaryAbsolute ? ` · ${escapeHtml(primaryAbsolute)}` : ''}`
                    : 'Not reported'
                }
              </span>
            </div>
            <div class="meta-chip">
              <span class="meta-label">Quota Pools</span>
              <span class="meta-val">${buckets.length} pool${buckets.length === 1 ? '' : 's'}${
      models.length > 0 ? ` · ${models.length} model${models.length === 1 ? '' : 's'}` : ''
    }</span>
            </div>
            <div class="meta-chip">
              <span class="meta-label">Auto-Refresh</span>
              <span class="meta-val">Every ${pollIntervalSeconds}s</span>
            </div>
            <div class="meta-chip">
              <span class="meta-label">Warning / Critical</span>
              <span class="meta-val">&lt; ${warningThreshold}% / &le; ${errorThreshold}%</span>
            </div>
            ${renderCreditsHtml()}
          </div>
        </div>
      </section>

      ${
        result.source === 'snapshot'
          ? `
        <div class="callout callout-info">
          <div>
            <strong>Snapshot Mode Active:</strong> Reading cached Antigravity quota from <code>~/.gemini-quota/quota.json</code>.
            Run <code>node scripts/snapshot-quota.js --watch</code> inside an <code>agy</code> session to keep it updating live.
          </div>
          <button class="btn btn-secondary btn-sm" data-action="copySnapshotCmd">Copy Command</button>
        </div>
      `
          : ''
      }

      <section class="section-block">
        <div class="section-header">
          <div>
            <h3>Quota Breakdown</h3>
            <p class="section-sub">Pools sorted by lowest remaining quota first (Gemini prioritized)</p>
          </div>
          <div class="segmented" role="tablist" aria-label="View mode">
            <button class="seg-btn active" data-tab="pools" role="tab" aria-selected="true">Pools (${buckets.length})</button>
            <button class="seg-btn" data-tab="models" role="tab" aria-selected="false">All Models (${
              models.length || buckets.length
            })</button>
          </div>
        </div>

        <div id="view-pools" class="cards-grid">
          ${buckets.map(renderBucketCard).join('')}
        </div>

        <div id="view-models" class="hidden">
          ${renderModelRows()}
        </div>
      </section>
    `
    : `
      <section class="offline-card">
        <div class="offline-icon">⚡</div>
        <h2>Gemini Quota is Offline</h2>
        <p class="offline-reason">${escapeHtml(
          errorReason ||
            'No running local Antigravity language server, recent snapshot, or Google OAuth session was found.'
        )}</p>
        <div class="offline-actions">
          <button class="btn btn-primary" data-action="refresh">Retry Now</button>
          <button class="btn btn-secondary" data-action="signIn">Sign In with Google</button>
          <button class="btn btn-secondary" data-action="copySnapshotCmd">Copy agy Snapshot Command</button>
          <button class="btn btn-secondary" data-action="openSettings">Open Settings</button>
        </div>
        <div class="offline-tips">
          <div class="tip-title">Supported Quota Sources (checked in order):</div>
          <ol>
            <li><strong>Local Antigravity Server:</strong> Open Antigravity IDE or launch VS Code from an <code>agy</code> session.</li>
            <li><strong>Snapshot File:</strong> Run <code>node scripts/snapshot-quota.js --watch</code> inside an <code>agy</code> session.</li>
            <li><strong>Google Cloud Code OAuth:</strong> Click <em>Sign In with Google</em> above (uses VS Code SecretStorage).</li>
            <li><strong>Custom CLI Command:</strong> Configure <code>geminiQuota.cliCommand</code> in VS Code Settings.</li>
          </ol>
        </div>
      </section>
    `;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>Gemini Quota Details</title>
  <style nonce="${nonce}">
    :root {
      --q-bg: var(--vscode-editor-background);
      --q-fg: var(--vscode-editor-foreground);
      --q-muted: var(--vscode-descriptionForeground);
      --q-surface: var(--vscode-sideBar-background, var(--vscode-editorWidget-background));
      --q-surface-alt: var(--vscode-editorWidget-background, var(--vscode-sideBar-background));
      --q-border: var(--vscode-panel-border, var(--vscode-widget-border, rgba(128,128,128,0.25)));
      --q-healthy: var(--vscode-charts-green, #3fb950);
      --q-warning: var(--vscode-charts-yellow, #d29922);
      --q-critical: var(--vscode-charts-red, #f85149);
      --q-offline: var(--vscode-descriptionForeground, #8b949e);
      --q-accent: var(--vscode-button-background, #007acc);
      --q-accent-hover: var(--vscode-button-hoverBackground, #0062a3);
      --q-accent-fg: var(--vscode-button-foreground, #ffffff);
      --q-sec-bg: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.18));
      --q-sec-hover: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.28));
      --q-sec-fg: var(--vscode-button-secondaryForeground, var(--q-fg));
      --q-badge-bg: var(--vscode-badge-background, rgba(128,128,128,0.2));
      --q-badge-fg: var(--vscode-badge-foreground, var(--q-fg));
      --q-radius: 10px;
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      padding: 20px 24px 36px;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size, 13px);
      color: var(--q-fg);
      background: var(--q-bg);
      line-height: 1.5;
    }

    .container {
      max-width: 960px;
      margin: 0 auto;
    }

    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 18px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--q-border);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .brand-icon {
      width: 32px;
      height: 32px;
      border-radius: 8px;
      display: grid;
      place-items: center;
      background: var(--q-surface);
      border: 1px solid var(--q-border);
      font-size: 16px;
    }

    .brand h1 {
      margin: 0;
      font-size: 17px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }

    .brand-sub {
      font-size: 12px;
      color: var(--q-muted);
    }

    .actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .btn {
      appearance: none;
      border: 1px solid transparent;
      border-radius: 6px;
      padding: 6px 12px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: opacity 0.15s ease, background 0.15s ease;
    }

    .btn:disabled {
      opacity: 0.6;
      cursor: default;
    }

    .btn-primary {
      background: var(--q-accent);
      color: var(--q-accent-fg);
    }

    .btn-primary:hover:not(:disabled) {
      background: var(--q-accent-hover);
    }

    .btn-secondary {
      background: var(--q-sec-bg);
      color: var(--q-sec-fg);
      border-color: var(--q-border);
    }

    .btn-secondary:hover:not(:disabled) {
      background: var(--q-sec-hover);
    }

    .btn-sm {
      padding: 4px 10px;
      font-size: 11px;
    }

    .hero-card {
      display: grid;
      grid-template-columns: 120px 1fr;
      gap: 20px;
      align-items: center;
      background: var(--q-surface);
      border: 1px solid var(--q-border);
      border-radius: var(--q-radius);
      padding: 20px;
      margin-bottom: 18px;
    }

    @media (max-width: 620px) {
      .hero-card {
        grid-template-columns: 1fr;
        justify-items: center;
        text-align: center;
      }
      .hero-eyebrow {
        justify-content: center;
      }
    }

    .hero-gauge {
      position: relative;
      width: 112px;
      height: 112px;
    }

    .gauge-svg {
      width: 100%;
      height: 100%;
      transform: rotate(-90deg);
    }

    .gauge-bg {
      fill: none;
      stroke: var(--q-border);
      stroke-width: 8;
    }

    .gauge-fg {
      fill: none;
      stroke-width: 8;
      stroke-linecap: round;
      transition: stroke-dashoffset 0.35s ease;
    }

    .gauge-fg.level-healthy { stroke: var(--q-healthy); }
    .gauge-fg.level-warning { stroke: var(--q-warning); }
    .gauge-fg.level-critical { stroke: var(--q-critical); }
    .gauge-fg.level-offline { stroke: var(--q-offline); }

    .gauge-center {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
    }

    .gauge-value {
      font-size: 22px;
      font-weight: 700;
      line-height: 1.1;
    }

    .gauge-sub {
      font-size: 11px;
      color: var(--q-muted);
    }

    .hero-eyebrow {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 6px;
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid currentColor;
    }

    .status-pill.level-healthy { color: var(--q-healthy); }
    .status-pill.level-warning { color: var(--q-warning); }
    .status-pill.level-critical { color: var(--q-critical); }
    .status-pill.level-offline { color: var(--q-offline); }

    .source-pill,
    .email-pill {
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      background: var(--q-surface-alt);
      border: 1px solid var(--q-border);
      color: var(--q-muted);
    }

    .hero-title {
      margin: 0 0 2px;
      font-size: 18px;
      font-weight: 600;
    }

    .hero-desc {
      margin: 0 0 14px;
      font-size: 12px;
      color: var(--q-muted);
    }

    .hero-meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 8px;
    }

    .meta-chip {
      background: var(--q-bg);
      border: 1px solid var(--q-border);
      border-radius: 7px;
      padding: 7px 10px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .meta-label {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--q-muted);
    }

    .meta-val {
      font-size: 12px;
      font-weight: 600;
    }

    .callout {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      padding: 10px 14px;
      border-radius: 8px;
      border: 1px solid var(--q-border);
      background: var(--q-surface);
      margin-bottom: 18px;
      font-size: 12px;
    }

    .callout code {
      font-family: var(--vscode-editor-font-family, monospace);
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--q-bg);
      border: 1px solid var(--q-border);
    }

    .section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }

    .section-header h3 {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
    }

    .section-sub {
      margin: 2px 0 0;
      font-size: 12px;
      color: var(--q-muted);
    }

    .segmented {
      display: inline-flex;
      background: var(--q-surface);
      border: 1px solid var(--q-border);
      border-radius: 7px;
      padding: 2px;
      gap: 2px;
    }

    .seg-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--q-muted);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      padding: 4px 10px;
      border-radius: 5px;
      cursor: pointer;
    }

    .seg-btn.active {
      background: var(--q-accent);
      color: var(--q-accent-fg);
    }

    .cards-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 12px;
    }

    .quota-card {
      background: var(--q-surface);
      border: 1px solid var(--q-border);
      border-left-width: 3px;
      border-radius: var(--q-radius);
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .quota-card.level-healthy { border-left-color: var(--q-healthy); }
    .quota-card.level-warning { border-left-color: var(--q-warning); }
    .quota-card.level-critical { border-left-color: var(--q-critical); }

    .card-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }

    .card-title {
      font-size: 14px;
      font-weight: 600;
      margin-bottom: 4px;
    }

    .card-badges {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }

    .badge {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--q-bg);
      border: 1px solid var(--q-border);
      color: var(--q-muted);
    }

    .card-percent {
      font-size: 20px;
      font-weight: 700;
      line-height: 1;
      white-space: nowrap;
    }

    .card-percent.level-healthy,
    .inline-pct.level-healthy { color: var(--q-healthy); }
    .card-percent.level-warning,
    .inline-pct.level-warning { color: var(--q-warning); }
    .card-percent.level-critical,
    .inline-pct.level-critical { color: var(--q-critical); }

    .progress-track {
      width: 100%;
      height: 8px;
      border-radius: 999px;
      background: var(--q-bg);
      border: 1px solid var(--q-border);
      overflow: hidden;
    }

    .progress-track.compact {
      height: 7px;
      min-width: 90px;
      flex: 1;
    }

    .progress-fill {
      height: 100%;
      border-radius: 999px;
      transition: width 0.3s ease;
    }

    .progress-fill.level-healthy { background: var(--q-healthy); }
    .progress-fill.level-warning { background: var(--q-warning); }
    .progress-fill.level-critical { background: var(--q-critical); }

    .card-stats {
      display: flex;
      justify-content: space-between;
      font-size: 11.5px;
      color: var(--q-muted);
    }

    .card-stats strong {
      color: var(--q-fg);
    }

    .card-reset {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      font-size: 12px;
      padding-top: 6px;
      border-top: 1px solid var(--q-border);
    }

    .reset-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--q-muted);
      flex-shrink: 0;
    }

    .reset-countdown {
      font-weight: 500;
    }

    .reset-abs,
    .reset-muted {
      color: var(--q-muted);
      font-size: 11.5px;
    }

    .reset-abs::before {
      content: '· ';
    }

    .model-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }

    .model-tag {
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 5px;
      background: var(--q-bg);
      border: 1px solid var(--q-border);
      color: var(--q-fg);
    }

    .models-table-wrap {
      background: var(--q-surface);
      border: 1px solid var(--q-border);
      border-radius: var(--q-radius);
      overflow-x: auto;
    }

    .models-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }

    .models-table th,
    .models-table td {
      text-align: left;
      padding: 10px 14px;
      border-bottom: 1px solid var(--q-border);
    }

    .models-table tr:last-child td {
      border-bottom: none;
    }

    .models-table th {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--q-muted);
      background: var(--q-bg);
    }

    .model-cell-name {
      font-weight: 600;
    }

    .model-cell-id {
      font-size: 11px;
      font-family: var(--vscode-editor-font-family, monospace);
      color: var(--q-muted);
    }

    .inline-bar-row {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 140px;
    }

    .inline-pct {
      font-weight: 700;
      width: 36px;
      text-align: right;
    }

    .table-reset {
      display: flex;
      flex-direction: column;
    }

    .table-reset-abs {
      font-size: 11px;
      color: var(--q-muted);
    }

    .offline-card {
      background: var(--q-surface);
      border: 1px solid var(--q-border);
      border-radius: var(--q-radius);
      padding: 28px 24px;
      text-align: center;
    }

    .offline-icon {
      font-size: 32px;
      margin-bottom: 8px;
    }

    .offline-card h2 {
      margin: 0 0 8px;
      font-size: 18px;
    }

    .offline-reason {
      margin: 0 auto 18px;
      max-width: 560px;
      color: var(--q-muted);
    }

    .offline-actions {
      display: flex;
      justify-content: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 22px;
    }

    .offline-tips {
      text-align: left;
      max-width: 620px;
      margin: 0 auto;
      padding: 14px 16px;
      border-radius: 8px;
      background: var(--q-bg);
      border: 1px solid var(--q-border);
      font-size: 12px;
    }

    .tip-title {
      font-weight: 600;
      margin-bottom: 6px;
    }

    .offline-tips ol {
      margin: 0;
      padding-left: 18px;
      color: var(--q-muted);
    }

    .offline-tips li {
      margin-bottom: 4px;
    }

    .offline-tips code {
      font-family: var(--vscode-editor-font-family, monospace);
      color: var(--q-fg);
    }

    .footer {
      margin-top: 20px;
      padding-top: 12px;
      border-top: 1px solid var(--q-border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      font-size: 11.5px;
      color: var(--q-muted);
    }

    .hidden {
      display: none !important;
    }

    .empty-note {
      padding: 16px;
      text-align: center;
      color: var(--q-muted);
      background: var(--q-surface);
      border: 1px solid var(--q-border);
      border-radius: var(--q-radius);
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="brand">
        <div class="brand-icon">✦</div>
        <div>
          <h1>Gemini Quota Monitor</h1>
          <div class="brand-sub">Last updated: ${escapeHtml(updatedStr)}${
    isFetching ? ' · Refreshing…' : ''
  }</div>
        </div>
      </div>
      <div class="actions">
        <button class="btn btn-primary" data-action="refresh" ${isFetching ? 'disabled' : ''}>
          ${isFetching ? 'Refreshing…' : '↻ Refresh Now'}
        </button>
        ${
          isSignedIn
            ? '<button class="btn btn-secondary" data-action="signOut">Sign Out</button>'
            : '<button class="btn btn-secondary" data-action="signIn">Sign In</button>'
        }
        <button class="btn btn-secondary" data-action="openQuickPick">Quick Menu</button>
        <button class="btn btn-secondary" data-action="openSettings">Settings</button>
      </div>
    </header>

    ${mainContentHtml}

    <footer class="footer">
      <span>Tip: Customize click behavior via <code>geminiQuota.clickAction</code> (Dashboard / Quick Pick / Refresh).</span>
      <span>Polling every ${pollIntervalSeconds}s</span>
    </footer>
  </div>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();

      document.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-action]');
        if (btn) {
          vscode.postMessage({ type: btn.getAttribute('data-action') });
          return;
        }

        const tabBtn = event.target.closest('[data-tab]');
        if (tabBtn) {
          const targetTab = tabBtn.getAttribute('data-tab');
          document.querySelectorAll('[data-tab]').forEach((el) => {
            const isActive = el.getAttribute('data-tab') === targetTab;
            el.classList.toggle('active', isActive);
            el.setAttribute('aria-selected', isActive ? 'true' : 'false');
          });
          const poolsEl = document.getElementById('view-pools');
          const modelsEl = document.getElementById('view-models');
          if (poolsEl && modelsEl) {
            poolsEl.classList.toggle('hidden', targetTab !== 'pools');
            modelsEl.classList.toggle('hidden', targetTab !== 'models');
          }
        }
      });

      function formatCountdown(targetMs) {
        const diffMs = targetMs - Date.now();
        if (diffMs <= 0) return 'now';
        const totalMin = Math.floor(diffMs / 60000);
        if (totalMin < 1) return '<1m';
        const d = Math.floor(totalMin / 1440);
        const h = Math.floor((totalMin % 1440) / 60);
        const m = totalMin % 60;
        if (d > 0) return h > 0 ? d + 'd ' + h + 'h' : d + 'd';
        if (h > 0) return m > 0 ? h + 'h ' + m + 'm' : h + 'h';
        return m + 'm';
      }

      function tickCountdowns() {
        document.querySelectorAll('[data-reset-ms]').forEach((el) => {
          const ms = Number(el.getAttribute('data-reset-ms'));
          if (!Number.isFinite(ms)) return;
          const short = el.getAttribute('data-short') === '1';
          const text = formatCountdown(ms);
          if (short) {
            el.textContent = text === 'now' ? 'Now' : 'in ' + text;
          } else {
            el.textContent = text === 'now' ? 'Resets now' : 'Resets in ' + text;
          }
        });
      }

      setInterval(tickCountdowns, 30000);
    })();
  </script>
</body>
</html>`;
}

/**
 * Builds QuickPick items for a fast, keyboard-first quota overview menu.
 */
function buildQuickPickItems(state, vscode) {
  const {
    result,
    updatedAt,
    errorReason,
    warningThreshold = 20,
    errorThreshold = 5,
    isSignedIn = false,
    formatResetCountdown,
  } = state;

  const items = [];
  const separatorKind = vscode && vscode.QuickPickItemKind ? vscode.QuickPickItemKind.Separator : -1;
  const nowMs = Date.now();
  const sourceMeta = getSourceMeta(result);
  const updatedStr = updatedAt
    ? updatedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : 'Never';

  if (result) {
    items.push({
      label: `${result.planName || 'Google AI Pro'} · ${sourceMeta.label}`,
      kind: separatorKind,
    });

    const buckets = Array.isArray(result.buckets) ? result.buckets : [];
    for (const bucket of buckets) {
      const pct = Number.isFinite(bucket.remainingPercent) ? bucket.remainingPercent : 0;
      const health = getHealthStatus(pct, warningThreshold, errorThreshold);
      const bar = buildProgressBar(pct, 10);
      const countdown = formatResetCountdown(bucket.resetTime, nowMs);
      const abs = formatResetAbsolute(bucket.resetTime, nowMs);
      const resetPart = countdown
        ? countdown === 'now'
          ? 'Resets now'
          : `Resets in ${countdown}${abs ? ` (${abs})` : ''}`
        : 'No reset window';
      const modelsList =
        Array.isArray(bucket.models) && bucket.models.length > 0
          ? `Models: ${bucket.models.join(', ')}`
          : null;

      items.push({
        label: `${health.icon} ${bucket.name}`,
        description: `${bar}  ${pct}% remaining`,
        detail: modelsList ? `${resetPart}  ·  ${modelsList}` : resetPart,
        action: 'openDashboard',
      });
    }

    items.push({
      label: `Updated ${updatedStr}`,
      kind: separatorKind,
    });
  } else {
    items.push({
      label: 'Status',
      kind: separatorKind,
    });
    items.push({
      label: '$(circle-slash) Gemini Quota is Offline',
      description: `Checked ${updatedStr}`,
      detail: errorReason || 'No local Antigravity server or Google sign-in detected.',
      action: 'openDashboard',
    });
    items.push({
      label: 'Actions',
      kind: separatorKind,
    });
  }

  items.push(
    {
      label: '$(dashboard) Open Full Quota Dashboard',
      description: 'Visual cards, progress gauges & all models',
      action: 'openDashboard',
    },
    {
      label: '$(refresh) Refresh Quota Now',
      description: 'Fetch latest quota immediately',
      action: 'refresh',
    },
    isSignedIn
      ? {
          label: '$(sign-out) Sign Out of Google',
          description: 'Remove stored Google OAuth credentials',
          action: 'signOut',
        }
      : {
          label: '$(sign-in) Sign In with Google',
          description: 'Connect via Google Cloud Code OAuth',
          action: 'signIn',
        },
    {
      label: '$(gear) Configure Extension Settings',
      description: 'Poll interval, warning threshold & click action',
      action: 'openSettings',
    }
  );

  return items;
}

module.exports = {
  escapeHtml,
  buildProgressBar,
  parseResetTimeMs,
  formatResetAbsolute,
  getHealthStatus,
  getSourceMeta,
  buildDashboardHtml,
  buildQuickPickItems,
};
