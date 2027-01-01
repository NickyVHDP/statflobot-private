'use strict';

/**
 * src/run-reporter.js
 *
 * Fire-and-forget uploader for sanitized run summaries → cloud /api/runs endpoint.
 *
 * Rules:
 *  - Never throws, never blocks the bot process.
 *  - Reads env vars RUFLO_ACCESS_TOKEN and RUFLO_CLOUD_URL (set by ui/server).
 *  - Sanitizes the log file: strips debug lines, credential-adjacent lines,
 *    and absolute paths; caps at MAX_LOG_CHARS.
 *  - Times out after 8 s so a slow network doesn't delay process.exit().
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { readRunVersion } = require('./run-version');
const { OutcomeTrace } = require('./outcome-trace');
const { isPrivateDiagnostic, redactDiagnosticText } = require('./diagnostic-privacy');

// ── Sanitization ──────────────────────────────────────────────────────────────

const MAX_LOG_LINES = 100;
const MAX_LOG_CHARS = 8_000;

// Safe log levels to include in the sanitized output
const SAFE_LEVELS = new Set(['info', 'warn', 'error', 'success', 'summary', 'banner']);

// Patterns in msg/data that indicate sensitive content — skip these lines
const SENSITIVE_PATTERNS = [
  /\bcookie\b/i,
  /\bbearer\b/i,
  /\bpassword\b/i,
  /\bsecret\b/i,
  /\bapi[_\s-]?key\b/i,
  /RUFLO-[A-Z0-9]{4,}/,        // license key format
  /access_?token/i,
  /refresh_?token/i,
  /supabase.*key/i,
];

// These diagnostic markers may be derived from live Statflo page content.
// Even though the runtime logger no longer includes that content, exclude old
// and future variants defensively so customer conversations never reach cloud
// history or support email attachments.
const CUSTOMER_CONTENT_MARKERS = [
  /\bDEBUG_VISIBLE_TEXT\b/i,
  /\bDEBUG_COMPOSER_STATE\b/i,
  /\bDEBUG_CLICKABLE_SMS_LINES\b/i,
  /\b(?:SESSION_MEMORY_COOLDOWN_CLIENT_SKIPPED|SMS_LINE_KEYS|CLIENT_CARD_SKIPPED_ALREADY_SEEN|SESSION_CLIENT_ALREADY_SEEN|SESSION_CLIENT_REMEMBERED|CLIENT_CARD_SELECTED|CLIENT_CARD_CLICK_STALE)\b/i,
];

// Count observations across the entire run BEFORE selecting the support tail.
// Only fixed keys and integers leave this collector. Never retain DOM text,
// line identities, user-provided labels or a prebuilt diagnostic header.
const OBSERVATIONS = new Set([
  'sms_missing', 'sms_hidden', 'sms_disabled', 'sms_ready', 'sms_recovered',
  'session_transition', 'sign_in_required', 'transition_timeout', 'composer_timeout',
  'composer_late', 'send_late', 'send_lookup_timeout', 'composer_extended', 'send_target_changed',
  'composer_missing', 'composer_hidden', 'composer_disabled', 'composer_ready',
  'send_missing', 'send_hidden', 'send_disabled', 'send_ready', 'send_ambiguous',
  'hold_hidden', 'hold_unscoped', 'hold_notice', 'line_uncertain', 'profile_unavailable',
]);
const MARKERS = new Map(Object.entries({
  CLIENT_ALL_VISIBLE_ALREADY_PROCESSED: 'visible_seen',
  SMARTLIST_EXHAUSTION_UNVERIFIED: 'end_unverified',
  STATUS_LIST_RETURN_DEFERRED: 'return_deferred',
  SMS_LINE_KEYS_AMBIGUOUS: 'sms_ambiguous',
  SMS_COOLDOWN_DETECTED: 'cooldown_signal',
  SMS_LINE_DNC_DETECTED: 'dnc_signal',
  DNC_WITHHELD_UNVERIFIED: 'dnc_unverified',
  CLIENT_PROFILE_UNAVAILABLE_NO_DNC: 'profile_unavailable',
  NEXT_ACTION_ACCOUNT_VIEW_UNAVAILABLE: 'profile_unavailable',
  SMS_LINE_NOT_CONFIRMED_OPEN: 'line_not_opened',
  SMS_LINE_CLICK_ERROR: 'line_not_opened',
  EVERYONE_NEXTACTION_LINE_CLICK_ERROR: 'line_not_opened',
  EVERYONE_NEXTACTION_FILL_ERROR: 'composer_mismatch',
  NEXT_ACTION_ACCOUNT_VIEW_RESTORE_FAILED: 'recovery_failed',
  SMS_SEND_BLOCKED_SELECTOR_UNCERTAIN: 'line_uncertain',
  SEND_CONFIRMATION_TIMEOUT: 'line_uncertain',
  COMPOSER_SIGNAL_REFRESH_MISMATCH: 'composer_mismatch',
  STATFLO_IDENTITY_UNKNOWN_BLOCKED: 'identity_block',
  STATFLO_IDENTITY_MISMATCH_BLOCKED: 'identity_block',
  EVERYONE_LINE_WALK_RESTRICTED: 'identity_block',
  LINE_IDENTITY_CHANGED: 'identity_block',
  SMS_LINE_FULL_RECOVERY_FAILED: 'recovery_failed',
  SMS_LINE_PROFILE_RESTORE_FAILED: 'recovery_failed',
  RUN_ABORT_NAVIGATION_RECOVERY_FAILED: 'recovery_failed',
  DUPLICATE_PROTECTION: 'duplicate_block',
}));

// Replace absolute paths with just the last segment to avoid leaking filesystem layout
function sanitizePaths(str) {
  return str
    .replace(/(?:\/[^\s"'\\]+){3,}\/([^/\s"'\\]+)/g,   '[.../$1]')
    .replace(/(?:[A-Z]:\\[^\s"'\\]+\\){2,}([^\\\s"']+)/g, '[...\\$1]');
}

function sanitizeCustomerData(str) {
  return str
    // These older events interpolate an unquoted display name and sometimes
    // a profile URL. Keep the machine evidence, never guess a name's alphabet.
    .replace(/(\[(?:DUPLICATE_PROTECTION|DUPLICATE_VISIBLE_CLIENT_SKIPPED_THIS_RUN|SEND_NOT_CONFIRMED|CLIENT_SUCCESS_TRACKED|CLIENT_HANDLED_TRACKED)\])\s+.*/g, '$1 [REDACTED]')
    .replace(/^(\[[A-Z]+\]\s+).+:(?= (?:\d+ enabled SMS|trying SMS line|SMS line \d+ failed|reloading client profile|Message SENT|.{1,64} complete — Send button confirmed enabled))/, '$1[REDACTED]:')
    .replace(/\bkey=(?:label|tel|pos):[^\r\n]*/gi, 'key=[REDACTED]')
    .replace(/\bclient=(['"])[\s\S]*?\1/gi, 'client="[REDACTED]"')
    .replace(/\bclient=[^\s].*?\s+key=\S+/gi, 'client=[REDACTED] key=[REDACTED]')
    .replace(/\bname=(['"])[\s\S]*?\1/gi, 'name="[REDACTED]"')
    .replace(/\b(ctx=(?:client|everyone))-.*?-line\d+\b/gi, '$1-[REDACTED]-line')
    .replace(/(Opening client:\s*)[^\n]+/gi, '$1[REDACTED]')
    .replace(/(\[[A-Z]+\]\s+)[A-Z][A-Za-z'-]+(?:\s+[A-Z][A-Za-z'-]+)+:/g, '$1[REDACTED]:')
    .replace(/([?&]client=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED_EMAIL]')
    .replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, '[REDACTED_PHONE]')
    .replace(/(?<!\d)(?:\+?1)?\d{10}(?!\d)/g, '[REDACTED_PHONE]');
}

function isSafe(line) {
  if (!SAFE_LEVELS.has(line.level)) return false;
  const haystack = [line.msg, JSON.stringify(line.data ?? '')].join(' ');
  return !isPrivateDiagnostic(haystack) && !SENSITIVE_PATTERNS.some(re => re.test(haystack)) &&
    !CUSTOMER_CONTENT_MARKERS.some(re => re.test(haystack));
}

// A long successful tail must not erase the earlier client error that made the
// run incomplete. Select only already-sanitized entries, leaving most of the
// existing size budget for the final run state. This never changes bot actions.
function logExcerpt(entries, header) {
  const bodyLimit = MAX_LOG_CHARS - header.length;
  const lineLimit = MAX_LOG_LINES - (header.match(/\n/g) || []).length;
  const full = entries.map(entry => entry.text).join('\n');
  if (entries.length <= lineLimit && full.length <= bodyLimit) return header + full;

  // Bound individual entries so one verbose error cannot crowd out the tail.
  const texts = entries.map(({ text }) => text.length > 1_000
    ? text.slice(0, 1_000) + ' …[entry truncated]'
    : text);
  const selected = new Set();
  function render(indices) {
    const output = [];
    let previous = -1;
    for (const index of [...indices].sort((a, b) => a - b)) {
      const omitted = index - previous - 1;
      if (omitted) output.push(`[INFO] [LOG_EXCERPT] ${omitted} sanitized entries omitted`);
      output.push(texts[index]);
      previous = index;
    }
    return output;
  }
  function add(index, chars = bodyLimit, lines = lineLimit) {
    if (selected.has(index)) return true;
    const candidate = new Set(selected).add(index);
    const output = render(candidate);
    if (output.length > lines || output.join('\n').length > chars) return false;
    selected.add(index);
    return true;
  }

  const failures = entries.flatMap((entry, index) => entry.failure ? [index] : []);
  // Keep the first failure and recent failures before nearby informational
  // context. Routine recovered warnings do not displace the actual error.
  const anchors = [...new Set([failures[0], ...failures.slice(-15).reverse()])]
    .filter(index => index !== undefined);
  for (const index of anchors) add(index, 3_000, 35);
  for (const index of anchors.filter(index => selected.has(index))) {
    for (const offset of [-1, 1, -2, 2]) {
      const nearby = index + offset;
      if (nearby >= 0 && nearby < entries.length) add(nearby, 3_000, 35);
    }
  }
  for (let index = entries.length - 1; index >= 0; index--) {
    if (!add(index)) break;
  }
  return header + render(selected).join('\n');
}

/**
 * Read the run log file and sanitize it. History is capped here; an explicit
 * support attachment keeps its larger existing server-side delivery budget.
 * Returns null if the file is missing or unreadable.
 */
function sanitizeLog(logFilePath, { supportAttachment = false } = {}) {
  if (!logFilePath) return null;
  try {
    const raw   = fs.readFileSync(logFilePath, 'utf8');
    const lines = raw.trim().split('\n');
    const safe  = [];
    const counts = Object.create(null);
    const trace = new OutcomeTrace();
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (!isSafe(parsed)) continue;
        const msg = String(parsed.msg ?? '');
        if (msg.includes('[RUN_DIAGNOSTICS]')) continue;
        trace.record(msg);
        const probe = msg.match(/^\[CONTROL_OBSERVATION\] ([a-z_]+)$/)?.[1];
        const key = OBSERVATIONS.has(probe) ? probe : MARKERS.get(msg.match(/^\[([A-Z_]+)\]/)?.[1]);
        if (key) counts[key] = Math.min(999999, (counts[key] ?? 0) + 1);
        if (msg.includes('[CONTROL_OBSERVATION]')) continue;
        const text = sanitizeCustomerData(sanitizePaths(`[${parsed.level.toUpperCase()}] ${parsed.msg}`).replace(/[\r\n]+/g, ' '));
        const failure = parsed.level === 'error' ||
          /\[(?:RUN_FAIL|RUN_ABORT[^\]]*|CLIENT_FAILURE_SUMMARY)\]/.test(text) ||
          (/\[CLIENT_FINAL_DECISION\]/.test(text) && /\bresult=failed\b/.test(text));
        safe.push({ text, failure });
      } catch {
        // skip malformed JSON lines
      }
    }
    const outcomes = trace.snapshot();
    const diagnostics = outcomes || Object.keys(counts).length
      ? '[INFO] [RUN_DIAGNOSTICS] ' + JSON.stringify({ v: 1, counts, outcomes }) + '\n' : '';
    if (!safe.length && !diagnostics) return null;
    // Keep the version outside the capped excerpt. Preserve earlier failures
    // as well as the tail so support can identify what went wrong in busy runs.
    const header = `[INFO] [RUN_VERSION] appVersion=${readRunVersion(raw) || 'unknown'}\n`;
    return supportAttachment
      ? header + diagnostics + safe.map(entry => entry.text).join('\n')
      : logExcerpt(safe, header + diagnostics);
  } catch {
    return null;
  }
}

// ── Upload ────────────────────────────────────────────────────────────────────

/**
 * Upload a sanitized run summary to the cloud dashboard.
 *
 * @param {object} stats
 *   { list, mode, messaged, dnc, skipped, failed, processed }
 * @param {object} [opts]
 *   { logFilePath?: string, status?: 'completed'|'completed_with_errors'|'failed'|'stopped' }
 */
async function report(stats, opts = {}) {
  const cloudUrl = (process.env.RUFLO_CLOUD_URL ?? '').replace(/\/$/, '');
  const token    = process.env.RUFLO_ACCESS_TOKEN;
  const dashboardPort = process.env.RUFLO_DASHBOARD_PORT;
  const reportToken = process.env.RUFLO_REPORT_TOKEN;

  console.log(
    `[RUN_REPORT_START] list=${redactDiagnosticText(stats.list ?? 'none')} mode=${redactDiagnosticText(stats.mode ?? 'none')} ` +
    `status=${opts.status ?? 'auto'} messaged=${stats.messaged ?? 0} ` +
    `skipped=${(stats.skipped ?? 0) + (stats.dnc ?? 0)} failed=${stats.failed ?? 0}`
  );

  const canUseLocal = Boolean(dashboardPort && reportToken);
  const canUseCloud = Boolean(cloudUrl && token);
  if (!canUseLocal && !canUseCloud) {
    console.log(
      `[RUN_REPORT_ENV_MISSING] RUFLO_CLOUD_URL=${cloudUrl ? 'set' : 'MISSING'} ` +
      `RUFLO_ACCESS_TOKEN=${token ? `set(len=${token.length})` : 'MISSING'} ` +
      `RUFLO_DASHBOARD_PORT=${dashboardPort ? 'set' : 'MISSING'} ` +
      `RUFLO_REPORT_TOKEN=${reportToken ? `set(len=${reportToken.length})` : 'MISSING'} — upload skipped`
    );
    return;
  }

  const totalSkipped = Math.max(0, (stats.skipped ?? 0) + (stats.dnc ?? 0));
  const status = opts.status ?? (stats.failed > 0
    ? 'completed_with_errors'
    : ((stats.messaged ?? 0) === 0 && totalSkipped > 0 ? 'completed_no_sends' : 'completed'));

  const skipReasons = {};
  for (const [reason, value] of Object.entries(stats.skipReasons ?? {}).slice(0, 50)) {
    if (!/^SKIPPED_[A-Z0-9_]{1,80}$/.test(reason)) continue;
    const count = Math.max(0, Math.floor(Number(value) || 0));
    if (count > 0) skipReasons[reason] = count;
  }

  // Electron app.getVersion() is injected through server-manager -> local
  // server -> bot subprocess. Package files are build inputs and may be stale;
  // they are used only for an unpackaged developer run.
  let appVersion = String(process.env.STATFLOBOT_APP_VERSION ?? '').trim() || null;
  if (!appVersion) {
    try { appVersion = require('../desktop/package.json').version; } catch { /* development fallback */ }
  }

  const payload = {
    list_name:         stats.list ? redactDiagnosticText(stats.list) : null,
    mode:              stats.mode ? redactDiagnosticText(stats.mode) : null,
    status,
    sent_count:        Math.max(0, stats.messaged  ?? 0),
    skipped_count:     totalSkipped,
    failed_count:      Math.max(0, stats.failed    ?? 0),
    dnc_count:         Math.max(0, stats.dnc ?? 0),
    duplicate_skipped_count: Math.max(0, stats.duplicateSkipped ?? 0),
    skip_reasons:      skipReasons,
    raw_log_sanitized: sanitizeLog(opts.logFilePath ?? null),
    app_version:       appVersion,
    platform:          os.platform(),
  };

  console.log(`[RUN_REPORT_POSTING] route=${canUseLocal ? 'local-refresh-proxy' : 'direct-cloud'} sent=${payload.sent_count} skipped=${payload.skipped_count} failed=${payload.failed_count}`);

  async function post(endpoint, headers) {
    const controller = new AbortController();
    const timeout    = setTimeout(() => controller.abort(), 8_000);
    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  try {
    let res = null;
    if (canUseLocal) {
      try {
        res = await post(`http://127.0.0.1:${dashboardPort}/api/internal/run-report`, {
          'X-Ruflo-Report-Token': reportToken,
        });
      } catch (localErr) {
        // Fall back only when the local server cannot be reached. Retrying an
        // HTTP failure could duplicate a row if the cloud insert succeeded but
        // its response was interrupted.
        if (localErr?.name === 'AbortError') throw localErr;
        if (!canUseCloud) throw localErr;
        console.log(`[RUN_REPORT_LOCAL_UNREACHABLE] ${redactDiagnosticText(localErr.message)} — trying direct cloud`);
        res = await post(`${cloudUrl}/api/runs`, {
          Authorization: `Bearer ${token}`,
          'X-StatfloBot-Version': appVersion || 'unknown',
        });
      }
    } else if (canUseCloud) {
      res = await post(`${cloudUrl}/api/runs`, {
        Authorization: `Bearer ${token}`,
        'X-StatfloBot-Version': appVersion || 'unknown',
      });
    }
    if (res?.ok) return console.log(`[RUN_REPORT_SUCCESS] status=${res.status} run summary saved`);
    let body = '';
    try { body = res ? redactDiagnosticText(await res.text()).slice(0, 300) : 'no available route'; } catch { /* ignore */ }
    console.log(`[RUN_REPORT_FAILED] status=${res?.status ?? 'none'} body=${body}`);
  } catch (err) {
    console.log(`[RUN_REPORT_FAILED] err=${redactDiagnosticText(err.message)}`);
  }
}

module.exports = { report, sanitizeLog };
