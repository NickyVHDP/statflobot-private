const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
console.log('[ENV_CHECK] SUPPORT_EMAIL_TO=' + (process.env.SUPPORT_EMAIL_TO || 'missing'));
console.log('[ENV_CHECK] RESEND_API_KEY=' + (process.env.RESEND_API_KEY ? 'present' : 'missing'));
console.log('[ENV_CHECK] SUPPORT_EMAIL_FROM=' + (process.env.SUPPORT_EMAIL_FROM || 'missing'));

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { spawn } = require('child_process');
const fs = require('fs');
const crypto = require('crypto');
const { sanitizeLog } = require('../../src/run-reporter');
const { createInterface } = require('node:readline');
const { redactDiagnosticText, redactDiagnosticLine, redactDiagnosticField, boundedDiagnostics } = require('../../src/diagnostic-privacy');
const { normalizeAppVersion, readRunVersion } = require('../../src/run-version');
const { prepareCapture, importHandler } = require('./selector-inbox');

// ── Cloud verification setup ──────────────────────────────────────────────────

// Resolve CLOUD_API_URL — priority order:
//   1. CLOUD_API_URL env var (highest — set by deployment/CI)
//   2. ui/server/.env  → CLOUD_API_URL
//   3. ui/client/.env  → VITE_CLOUD_API_URL (legacy fallback)
function _loadCloudUrlFromEnvFile() {
  const readKey = (file, key) => {
    try {
      const contents = fs.readFileSync(file, 'utf8');
      const match = contents.match(new RegExp(`^${key}\\s*=\\s*(.+)$`, 'm'));
      return match ? match[1].trim().replace(/^["']|["']$/g, '') : null;
    } catch { return null; }
  };

  return (
    readKey(path.join(__dirname, '.env'), 'CLOUD_API_URL') ||
    readKey(path.join(__dirname, '..', 'client', '.env'), 'VITE_CLOUD_API_URL') ||
    ''
  );
}

// Packaged builds no longer ship ui/server/.env (it would have carried secrets),
// so the production cloud URL is baked in as the final fallback. This is a
// public URL, not a credential — the provider key stays in Vercel env.
const DEFAULT_CLOUD_API_URL = 'https://statflobot.store';

const CLOUD_API_URL   = process.env.CLOUD_API_URL || _loadCloudUrlFromEnvFile() || DEFAULT_CLOUD_API_URL;
// StatfloBot is paid-only. 'trialing' is deliberately absent: a Stripe
// subscription still inside a trial period has not been paid for, and no
// checkout route sets trial_period_days, so this status should never grant
// access. It stays valid in the DB CHECK constraint only so an inbound webhook
// carrying it can still be recorded.
const ACTIVE_STATUSES = new Set(['active', 'lifetime']);

/**
 * Verify that the bearer token represents a user with active paid access.
 *
 * Returns:
 *   { allowed: true }                          — subscription active
 *   { allowed: false, reason, status, sub }    — subscription inactive/missing
 *   { allowed: null,  reason: 'backend-down' } — cloud unreachable (graceful degrade)
 */
async function verifyAccess(token, { privateCheck = false } = {}) {
  const log = privateCheck ? null : console;
  if (!CLOUD_API_URL) {
    log?.warn('[verify] CLOUD_API_URL not set — skipping cloud check');
    return { allowed: null, reason: 'no-cloud-url' };
  }
  if (!token) {
    return { allowed: false, reason: 'no-token', status: 'unauthenticated' };
  }
  try {
    const res = await fetch(`${CLOUD_API_URL}/api/account`, {
      ...(privateCheck ? { cache: 'no-store', redirect: 'error' } : {}),
      headers: {
        Authorization: `Bearer ${token}`,
        'X-StatfloBot-Version': SERVER_VERSION,
      },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 401) {
      return { allowed: false, reason: 'token-invalid', status: 'unauthenticated' };
    }
    if (res.status === 426) {
      const update = await res.json().catch(() => ({}));
      return {
        allowed: false,
        reason: 'update-required',
        status: 'update-required',
        publicAppVersion: update.publicAppVersion ?? null,
        accessIssue: {
          code: 'update-required',
          repairable: true,
          message: update.error ?? 'A required StatfloBot update must be installed before starting another run.',
        },
      };
    }
    if (!res.ok) {
      log?.warn('[verify] cloud returned', res.status);
      return { allowed: null, reason: 'backend-error' };
    }
    const data = await res.json();
    // cloudEmail is the authenticated email as verified by the cloud (via Supabase JWT).
    // Returned on every path so the caller can use it for the local admin bypass even when
    // the cloud denies access (e.g. subscription lapsed but user is the admin owner).
    const cloudEmail = (data?.profile?.email ?? '').trim().toLowerCase() || null;
    // Admin flag is set server-side by isAdminEmail() — never trust a DB field directly.
    if (data?.profile?.is_admin === true) {
      log?.log(`[ADMIN_BYPASS_ACTIVE] user=${cloudEmail ?? 'unknown'} — cloud confirmed admin`);
      return { allowed: true, reason: 'admin', status: 'lifetime', email: cloudEmail, isOwner: data.isOwner === true };
    }
    // Prefer the server's authoritative hasAccess field (computed with Stripe sync +
    // current_period_end check). Fall back to raw field inspection for older server
    // deployments that may not yet return hasAccess.
    const subStatus = data?.subscription?.status ?? 'none';
    const licStatus = data?.license?.status ?? 'none';
    if (typeof data?.hasAccess === 'boolean') {
      // Server computed access with full Stripe sync — use it directly.
      if (data.hasAccess) {
        const plan = data.isAdmin ? 'lifetime' : (data.license?.plan ?? subStatus);
        log?.log(`[VERIFY_ACCESS_GRANTED] hasAccess=true plan=${plan} subStatus=${subStatus} licStatus=${licStatus}`);
        return { allowed: true, reason: 'hasAccess', status: subStatus, email: cloudEmail };
      }
      // accessIssue explains a repairable denial (e.g. the subscription record
      // failed to persist for a customer who did pay). Forwarded verbatim so the
      // desktop UI can show that instead of a bare "you have no subscription".
      const accessIssue = data?.accessIssue ?? null;
      log?.log(`[VERIFY_ACCESS_DENIED] hasAccess=false subStatus=${subStatus} licStatus=${licStatus} periodEnd=${data.subscription?.current_period_end ?? 'none'} accessIssue=${accessIssue?.code ?? 'none'}`);
      return { allowed: false, reason: 'inactive', status: subStatus, sub: data?.subscription ?? null, email: cloudEmail, accessIssue };
    }
    // Legacy fallback: server doesn't return hasAccess — check raw fields.
    if (ACTIVE_STATUSES.has(subStatus)) {
      return { allowed: true, reason: 'ok', status: subStatus, email: cloudEmail };
    }
    if (licStatus === 'active') {
      return { allowed: true, reason: 'license-active', status: licStatus, email: cloudEmail };
    }
    return { allowed: false, reason: 'inactive', status: subStatus, sub: data?.subscription ?? null, email: cloudEmail };
  } catch (err) {
    log?.warn('[verify] cloud unreachable:', err.message);
    return { allowed: null, reason: 'backend-down' };
  }
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

// Local file, not a cloud proxy. Authenticate before parsing. Keep this
// endpoint outside the general CORS, JSON-body and request-logging middleware.
app.post('/api/admin/selector-inspector/import', importHandler({
  desktop: process.env.STATFLOBOT_DESKTOP === 'true',
  verifyAccess: token => verifyAccess(token, { privateCheck: true }),
  raw: express.raw,
}));

app.use(cors());
// Support reports embed the latest run log in the JSON body. Run logs routinely
// exceed body-parser's 100 kb default, which made express throw
// PayloadTooLargeError; with no JSON error handler that surfaced as express's
// default *HTML* error page and the client died on `Unexpected token '<'`.
app.use(express.json({ limit: '25mb' }));

// Body-parser failures (malformed JSON, payload too large) must stay JSON —
// this runs before the routes so a bad body never reaches express's HTML handler.
app.use((err, req, res, next) => {
  if (!err) return next();
  const tooLarge = err.type === 'entity.too.large' || err.status === 413;
  const badJson  = err.type === 'entity.parse.failed' || err instanceof SyntaxError;
  if (!tooLarge && !badJson) return next(err);
  const status = tooLarge ? 413 : 400;
  console.warn(`[REQUEST_BODY_REJECTED] path=${req.path} status=${status} type=${err.type ?? 'syntax'} limit=25mb`);
  res.status(status).json({
    ok:    false,
    error: tooLarge
      ? 'Request body too large — the attached log exceeds the 25 MB upload limit.'
      : 'Request body was not valid JSON.',
    reason:   tooLarge ? 'payload-too-large' : 'invalid-json',
    endpoint: req.path,
  });
});

// ── Runtime path resolution ───────────────────────────────────────────────
// In packaged mode, RESOURCES_PATH is set by server-manager.js (Electron
// passes it via env before forking this process).
// In dev mode (no RESOURCES_PATH), walk up two levels: ui/server → ui → repo.
const BOT_WORKING_DIR = process.env.RESOURCES_PATH
  ? process.env.RESOURCES_PATH
  : path.join(__dirname, '..', '..');

// Writable location for server-side runtime logs.
//
// BOT_WORKING_DIR is StatfloBot.app/Contents/Resources in packaged builds, and
// writing anything there mutates the signed bundle: `codesign --verify` then
// reports "a sealed resource is missing or invalid", which can break Gatekeeper,
// notarization and auto-update verification. Runtime state therefore goes to the
// per-user data directory (USER_DATA_DIR, i.e.
// ~/Library/Application Support/StatfloBot on macOS).
//
// In dev there is no USER_DATA_DIR and BOT_WORKING_DIR is the repo checkout,
// which is not signed, so ./logs stays the dev location.
const RUNTIME_LOG_DIR = process.env.USER_DATA_DIR
  ? path.join(process.env.USER_DATA_DIR, 'logs')
  : path.join(BOT_WORKING_DIR, 'logs');

const BOOT_LAST_LOG_PATH = path.join(RUNTIME_LOG_DIR, 'boot-last.log');

// Node binary: resolved by server-manager at startup (handles nvm, Homebrew,
// official installer). Falls back to bare 'node' for dev / terminal use.
const NODE_BIN = process.env.NODE_BINARY || 'node';

// When no system Node.js is found on the customer machine (Windows packaged app),
// server-manager sets USE_ELECTRON_AS_NODE=1.  We then launch the bot subprocess
// with ELECTRON_RUN_AS_NODE=1, making the Electron binary act as a Node runtime.
// This makes the packaged app fully self-contained — no Node.js install required.
const USE_ELECTRON_AS_NODE = process.env.USE_ELECTRON_AS_NODE === '1';

const os = require('os');

const BUILD_TIME        = new Date().toISOString();
const BUILD_COMMIT      = (process.env.VERCEL_GIT_COMMIT_SHA ?? 'local').slice(0, 8);
const SERVER_VERSION    = process.env.STATFLOBOT_APP_VERSION || 'unknown';
const SERVER_INSTANCE_ID = crypto.randomBytes(8).toString('hex');

const _serverIsDesktop = !!(
  process.env.STATFLOBOT_DESKTOP === 'true' ||
  process.env.EMBEDDED_BROWSER_WS_ENDPOINT  ||
  process.parentPort                          ||
  process.env.USER_DATA_DIR
);

// ── Recent log ring buffer ────────────────────────────────────────────────────
// Captures last 500 lines from this process (server + child output).
// Exposed via /api/diagnostics/recent-server-log for in-app failure diagnosis.
const _ringLog = [];
const _RING_MAX = 500;
function _ringPush(line) {
  _ringLog.push(line);
  if (_ringLog.length > _RING_MAX) _ringLog.shift();
}
const terminalLog = console.log.bind(console);
const terminalError = console.error.bind(console);
const terminalWarn = console.warn.bind(console);
const _orig_console_log = text => terminalLog(redactDiagnosticText(text));
const _orig_console_error = text => terminalError(redactDiagnosticText(text));
function logSafely(write, prefix, args) {
  const text = redactDiagnosticText(args.map(String).join(' '));
  _ringPush(prefix + text);
  write(text);
}
console.log = (...args) => logSafely(terminalLog, '', args);
console.error = (...args) => logSafely(terminalError, '[ERROR] ', args);
console.warn = (...args) => logSafely(terminalWarn, '[WARN] ', args);

// Per-run subprocess output buffers — cleared at each spawn, captured during run.
let _spawnStderr = [];
let _spawnStdout = [];

console.log('[server] ── startup ─────────────────────────────────────────');
console.log(`[SERVER_INSTANCE_ID] id=${SERVER_INSTANCE_ID} pid=${process.pid} port=${process.env.PORT || 3001} startedAt=${BUILD_TIME}`);
console.log(`[SERVER_CODE_VERSION] version=${SERVER_VERSION} commit=${BUILD_COMMIT} pid=${process.pid}`);
console.log(`[SERVER_ENV_DESKTOP] isDesktop=${_serverIsDesktop} STATFLOBOT_DESKTOP=${process.env.STATFLOBOT_DESKTOP || '(not set)'} EMBEDDED_BROWSER_WS_ENDPOINT=${process.env.EMBEDDED_BROWSER_WS_ENDPOINT || '(not set)'} USER_DATA_DIR=${process.env.USER_DATA_DIR || '(not set)'} parentPort=${process.parentPort ? 'present' : 'null'}`);
console.log(`[server] BOT_WORKING_DIR      : ${BOT_WORKING_DIR}`);
console.log(`[server] NODE_BIN             : ${NODE_BIN}`);
console.log(`[server] NODE_BIN_EXISTS      : ${fs.existsSync(NODE_BIN)}`);
console.log(`[server] USE_ELECTRON_AS_NODE : ${USE_ELECTRON_AS_NODE}`);
console.log(`[server] USER_DATA_DIR        : ${process.env.USER_DATA_DIR || '(not set — dev mode)'}`);
console.log(`[server] BOT_DATA_DIR         : ${process.env.BOT_DATA_DIR  || '(not set — set per spawn)'}`);
console.log(`[server] CLOUD_API_URL        : ${CLOUD_API_URL             || '(not set)'}`);
console.log(`[server] STATFLOBOT_DESKTOP   : ${process.env.STATFLOBOT_DESKTOP   || '(not set)'}`);
console.log(`[server] EMBEDDED_BROWSER_WS_ENDPOINT: ${process.env.EMBEDDED_BROWSER_WS_ENDPOINT || '(not set)'}`);
console.log(`[server] process.parentPort   : ${process.parentPort ? 'present' : 'null'}`);
console.log(`[server] platform             : ${process.platform}`);
console.log(`[server] hostname             : ${os.hostname()}`);
console.log(`[DEBUG_ENV] build commit=${BUILD_COMMIT} started=${BUILD_TIME}`);
console.log('[DEBUG_ENV] startup environment logged above');
console.log('[server] ────────────────────────────────────────────────────');

// ── Local admin allowlist — mirrors monetization/web/lib/admin.ts ────────────
// Must match exactly (lowercase). Hardcoded fallback survives missing env vars.
const LOCAL_HARDCODED_ADMINS = new Set(['nickymccracken159@gmail.com']);

function isLocalAdminEmail(email) {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  if (LOCAL_HARDCODED_ADMINS.has(normalized)) return true;
  const envAdmins = (process.env.ADMIN_EMAILS ?? '')
    .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
  return envAdmins.includes(normalized);
}

// Raw logs and diagnostic bundles reveal implementation details and customer
// activity. Require the cloud to validate the bearer token and confirm the
// authenticated email is an allowlisted admin before returning any of them.
async function requireVerifiedAdmin(req, res, next) {
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const access = await verifyAccess(token);
  const verifiedAdmin = access?.reason === 'admin'
    || (access?.email && isLocalAdminEmail(access.email));
  if (!verifiedAdmin) {
    return res.status(access?.status === 'unauthenticated' ? 401 : 403).json({
      ok: false,
      error: 'Admin diagnostics access required',
      reason: 'admin-only',
    });
  }
  next();
}

// ── Per-user isolation ────────────────────────────────────────────────────
// Decode the JWT payload to extract the Supabase user ID (sub claim).
// Used ONLY for per-user path namespacing — NOT for auth decisions.
// The token is validated against the cloud API separately in verifyAccess().
function decodeJwtSub(token) {
  try {
    if (!token) return null;
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString('utf8')
    );
    // Sanitize: keep only URL-safe alphanumeric characters
    const sub = String(payload.sub || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return sub.length >= 8 ? sub : null;
  } catch {
    return null;
  }
}

// Extract the email claim from a Supabase JWT (payload.email).
// Only used for the local admin bypass — NOT for auth decisions.
// Tries multiple claim paths in case the JWT structure varies.
function decodeJwtEmail(token) {
  try {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length < 2) return null;
    // Normalize base64url → base64 for compatibility with all Node versions.
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - b64.length % 4) % 4);
    const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    // Supabase embeds email directly; older versions nested it in user_metadata.
    const raw =
      payload.email ||
      payload.user_metadata?.email ||
      payload.app_metadata?.email ||
      '';
    const email = String(raw).trim().toLowerCase();
    return email.includes('@') ? email : null;
  } catch {
    return null;
  }
}

// Returns the per-user data directory.
// In packaged mode: ~/Library/Application Support/StatfloBot/users/<userId>/
// In dev mode (no USER_DATA_DIR): ui/server/data/users/<userId or _dev>
function getUserScopedDir(userId) {
  if (process.env.USER_DATA_DIR) {
    if (!userId) return null;
    return path.join(process.env.USER_DATA_DIR, 'users', userId);
  }
  // Dev fallback — always return a stable local dir so identity can persist
  const segment = userId || '_dev';
  const devDir = path.join(__dirname, 'data', 'users', segment);
  console.log(`[USER_DATA_DIR_FALLBACK_DEV] no USER_DATA_DIR — using ${devDir}`);
  return devDir;
}

const DEFAULT_MESSAGES = {
  secondAttemptMessage: '',
  thirdAttemptMessage: '',
};

function getMessagesFile(userId) {
  const userDir = getUserScopedDir(userId);
  if (userDir) return path.join(userDir, 'messages.json');
  // Dev fallback: flat file alongside server (historic location)
  return path.join(__dirname, 'data', 'messages.json');
}

function readMessages(userId) {
  const file = getMessagesFile(userId);
  console.log(`[DEBUG_MESSAGES_LOAD_PATH] reading from: ${file}`);
  try {
    const raw  = fs.readFileSync(file, 'utf8');
    const data = { ...DEFAULT_MESSAGES, ...JSON.parse(raw) };
    const has2 = !!(data.secondAttemptMessage || '').trim();
    const has3 = !!(data.thirdAttemptMessage  || '').trim();
    console.log(`[DEBUG_MESSAGES_CONTENT] 2nd=${has2 ? 'YES' : 'EMPTY'} 3rd=${has3 ? 'YES' : 'EMPTY'}`);
    return data;
  } catch {
    console.log(`[DEBUG_MESSAGES_CONTENT] file not found — returning empty defaults`);
    return { ...DEFAULT_MESSAGES };
  }
}

function writeMessages(userId, data) {
  const file = getMessagesFile(userId);
  console.log(`[DEBUG_MESSAGES_SAVE_PATH] writing to: ${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  const has2 = !!(data.secondAttemptMessage || '').trim();
  const has3 = !!(data.thirdAttemptMessage  || '').trim();
  console.log(`[DEBUG_MESSAGES_SAVE_PATH] write complete — 2nd=${has2 ? 'YES' : 'EMPTY'} 3rd=${has3 ? 'YES' : 'EMPTY'}`);
}

// ── Device fingerprint ────────────────────────────────────────────────────────
// A stable per-machine identifier stored in USER_DATA_DIR/device.json.
// Generated once on first run and reused forever.
function getOrCreateDeviceFingerprint() {
  const dir  = process.env.USER_DATA_DIR || os.tmpdir();
  const file = path.join(dir, 'device.json');
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.fingerprint && typeof saved.fingerprint === 'string') {
      return saved.fingerprint;
    }
  } catch { /* will create below */ }
  const fingerprint = crypto.randomBytes(16).toString('hex');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      fingerprint,
      hostname: os.hostname(),
      platform: process.platform,
      createdAt: new Date().toISOString(),
    }, null, 2), 'utf8');
    console.log(`[DEBUG_DEVICE_REGISTER_STORAGE] new fingerprint created: ${fingerprint.slice(0, 8)}… stored at ${file}`);
  } catch (err) {
    console.warn(`[DEBUG_DEVICE_REGISTER_STORAGE] could not persist fingerprint: ${err.message}`);
  }
  return fingerprint;
}

// Register this device with the cloud. Returns a result object — callers may
// await it (endpoint) or fire-and-forget (start path).
async function registerDeviceAsync(token) {
  if (!CLOUD_API_URL || !token) return null;
  const fingerprint = getOrCreateDeviceFingerprint();
  const deviceName  = `${os.hostname()} (${process.platform})`;
  const userId      = decodeJwtSub(token);
  console.log(`[DEVICE_REGISTER_START] userId=${userId ?? '?'} fingerprint=${fingerprint.slice(0, 8)}… name="${deviceName}"`);
  try {
    const res = await fetch(`${CLOUD_API_URL}/api/devices/upsert`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body:    JSON.stringify({ deviceFingerprint: fingerprint, deviceName }),
      signal:  AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      console.log(`[DEVICE_REGISTER_SUCCESS] action=${data.action ?? 'ok'} userId=${userId ?? '?'}`);
      return { ok: true, action: data.action ?? 'ok', fingerprintPrefix: fingerprint.slice(0, 8), deviceName, userId };
    }
    console.warn(`[DEVICE_REGISTER_FAILED] cloud returned ${res.status}: ${data.error ?? '(no error field)'}`);
    return { ok: false, status: res.status, error: data.error ?? `HTTP ${res.status}`, fingerprintPrefix: fingerprint.slice(0, 8), deviceName, userId };
  } catch (err) {
    console.warn(`[DEVICE_REGISTER_FAILED] registration call failed: ${err.message}`);
    return { ok: false, error: err.message, fingerprintPrefix: fingerprint.slice(0, 8), deviceName, userId };
  }
}

let state = {
  runState: 'idle', // idle | running | login_required | complete
  loginState: null, // null | 'required' | 'detected'
  stats: {
    processed: 0,
    messaged: 0,
    smsSent: 0,
    dnc: 0,
    skipped: 0,
    duplicateSkipped: 0,
    failed: 0,
    skipReasons: {},
  },
  activeProcess: null,
  selectorCapture: null, // current worker only, never part of stats or socket payloads
  pendingLaunchToken: null,
  activeReportToken: null,
  lastDeviceReg: null,   // result of most recent registerDeviceAsync call
  lastRunLogsDir:  null, // logsDir used by the most recent bot spawn
  lastRunLogFile:  null, // exact log file path captured from bot stdout
  stopRequested:   false, // true only for /api/stop, not any 'stopped' status
  lastRunStatus:   null, // 'complete' | 'stopped' | 'error' | 'incomplete' | 'sign_in_required'
  lastRunToken:       null, // JWT from most recent /api/start — used for identity lock
  lastRunUserId:      null, // authenticated account owning the active run
  lastRunBotDataDir:  null, // botDataRoot from most recent /api/start — used for identity file
  lastIdentityBlock:  null, // { reason, locked, current } — preserved for re-emit on exit code 2
  smsSentSeen:        new Set(), // dedup keys for smsSent counting
  lastRunList:        null, // list arg from most recent /api/start (1st/2nd/3rd)
  lastFailureBundle:  null, // most recently written failure bundle
};

function safeTokenEqual(received, expected) {
  if (!received || !expected) return false;
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function normalizeRunReportPayload(input = {}) {
  const count = value => Math.max(0, Number(value) || 0);
  const requestedStatus = String(input.status ?? 'completed');
  const safeStatus = /^[a-z][a-z0-9_-]{0,49}$/.test(requestedStatus) ? requestedStatus : 'recorded';
  const skipReasons = {};
  for (const [reason, value] of Object.entries(input.skip_reasons ?? {}).slice(0, 50)) {
    if (!/^SKIPPED_[A-Z0-9_]{1,80}$/.test(reason)) continue;
    const reasonCount = Math.floor(count(value));
    if (reasonCount > 0) skipReasons[reason] = reasonCount;
  }
  return {
    list_name: input.list_name ? redactDiagnosticText(input.list_name, { freeText: true }).slice(0, 200) : null,
    mode: input.mode ? redactDiagnosticText(input.mode, { freeText: true }).slice(0, 50) : null,
    status: safeStatus,
    sent_count: count(input.sent_count),
    skipped_count: count(input.skipped_count),
    failed_count: count(input.failed_count),
    dnc_count: count(input.dnc_count),
    duplicate_skipped_count: count(input.duplicate_skipped_count),
    skip_reasons: skipReasons,
    raw_log_sanitized: input.raw_log_sanitized ? redactDiagnosticText(input.raw_log_sanitized).slice(0, 10_000) : null,
    // The server was launched by Electron with app.getVersion(). Never accept a
    // package-derived version from the bot subprocess over that runtime truth.
    app_version: SERVER_VERSION !== 'unknown'
      ? SERVER_VERSION
      : (input.app_version ? String(input.app_version).slice(0, 50) : null),
    platform: input.platform ? String(input.platform).slice(0, 50) : process.platform,
  };
}

async function forwardRunReport(payload, token = state.lastRunToken, capture = null) {
  if (!CLOUD_API_URL || !token) {
    capture?.discard();
    return { ok: false, status: 503, error: 'report-auth-unavailable' };
  }
  try {
    const normalizedPayload = normalizeRunReportPayload(payload);
    if (capture) {
      // Only attach observations from the launch-bound pipe, not a
      // selector_evidence field supplied in an HTTP request.
      try {
        const details = await capture.forReport(decodeJwtSub(token));
        if (details) normalizedPayload.selector_evidence = details;
      } catch { /* preserve the original summary */ }
      finally { capture.discard(); }
    }
    const cloudRes = await fetch(`${CLOUD_API_URL}/api/runs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'X-StatfloBot-Version': normalizedPayload.app_version || SERVER_VERSION,
      },
      body: JSON.stringify(normalizedPayload),
      signal: AbortSignal.timeout(8000),
    });
    const data = await cloudRes.json().catch(() => ({}));
    return { ok: cloudRes.ok, status: cloudRes.status, data };
  } catch (err) {
    return { ok: false, status: 503, error: err.message };
  }
}

// Patterns whose matching lines must never be served via the log API.
// Protects tokens, keys, and credentials while leaving bot behaviour visible.
const LOG_REDACT_PATTERNS = [
  /authorization/i,
  /bearer\s+[a-z0-9._-]{10,}/i,
  /stripe.*key/i,
  /supabase.*key/i,
  /access.?token/i,
  /refresh.?token/i,
  /secret/i,
  /password/i,
  /ADMIN_EMAILS/i,
  /CLOUD_API_URL/i,
];

function sanitizeLogLine(line) {
  for (const re of LOG_REDACT_PATTERNS) {
    if (re.test(line)) return '[REDACTED]';
  }
  return redactDiagnosticLine(line);
}

// A callback URL can straddle arbitrary pipe chunks. Only publish complete,
// scrubbed lines, including the last unterminated line at process exit.
function onDiagnosticLine(stream, consume) {
  const output = createInterface({ input: stream, crlfDelay: Infinity });
  output.on('line', line => {
    if (line) consume(redactDiagnosticLine(line));
  });
}

// The bot can log a lock refusal on stderr or stdout. Surface the same
// explanation either way, without copying login identifiers into the event.
function notifyIdentityBlock(line) {
  if (state.lastIdentityBlock) return;
  const stop = line.includes('[BOT_FLOW_STOP_AFTER_LOGIN_REASON]');
  const mismatch = line.includes('[STATFLO_IDENTITY_MISMATCH_BLOCKED]') ||
    (stop && line.includes('identity=mismatch'));
  if (!mismatch && !line.includes('[STATFLO_IDENTITY_UNKNOWN_BLOCKED]') &&
      !(stop && line.includes('identity=unknown'))) return;
  state.lastIdentityBlock = { reason: mismatch ? 'mismatch' : 'unknown', locked: null, current: null };
  io.emit('run:identity_blocked', state.lastIdentityBlock);
}

function readLogFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw
      .split('\n')
      .map(sanitizeLogLine)
      .join('\n');
  } catch {
    return null;
  }
}

function listLogFiles(logsDir) {
  if (!logsDir || !fs.existsSync(logsDir)) return [];
  try {
    return fs.readdirSync(logsDir)
      .filter(f => f.startsWith('run-') && f.endsWith('.log'))
      .sort()
      .reverse() // most recent first
      .slice(0, 50)
      .map(f => ({
        filename: f,
        path:     path.join(logsDir, f),
        // Extract timestamp from filename: run-2026-05-03T12-34-56-789Z.log
        timestamp: f.replace(/^run-/, '').replace(/\.log$/, '').replace(/-/g, ':').replace(/T(\d{2}):(\d{2}):(\d{2})/, 'T$1:$2:$3'),
      }));
  } catch {
    return [];
  }
}

function latestLogFile(logsDir) {
  const files = listLogFiles(logsDir);
  return files.length > 0 ? files[0] : null;
}

function parseLogLevel(line) {
  const upper = line.toUpperCase();
  if (upper.includes('SUCCESS')) return 'success';
  if (upper.includes('ERROR')) return 'error';
  if (upper.includes('WARN')) return 'warn';
  return 'info';
}

function parseStats(line, stats = state.stats) {
  // Trust individual run records, never matching words inside client names,
  // page text or the uploader's "skipped" total (which already includes DNC).
  const text = line.replace(/\x1b\[[0-9;]*m/g, '').trim()
    .replace(/^\[(?:INFO|WARN)\]\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\s+/, '');
  const result = text.match(/^\[RUN_RESULT\] status=(completed|completed_with_errors|completed_no_sends|failed|stopped|browser_closed|incomplete|sign_in_required) reason=([a-z][a-z-]{0,79})$/);
  if (result) {
    if (stats.status) return false;
    stats.status = result[1];
    // Only expose known, customer-safe reason codes to the renderer.
    if (['failed', 'incomplete', 'sign_in_required'].includes(result[1]) && [
      'statflo-sign-in-required',
      'smartlist-visible-already-processed',
      'smartlist-exhaustion-unverified',
      'smartlist-recovery-failed-before-exhaustion',
      'smartlist-recovery-failed-after-outcome',
      'statflo-transition-unresolved',
      'statuslist-recovery-failed-after-outcome',
      'statuslist-recovery-failed-before-exhaustion',
    ].includes(result[2])) stats._runError = result[2];
    return true;
  }
  if (text === '[CONTROL_OBSERVATION] line_uncertain') {
    stats.lineReview = true;
    return true;
  }
  const reasonMatch = text.match(/^\[RUN_SKIP_REASON\]\s+reason=(SKIPPED_[A-Z0-9_]{1,80})\s+total=(\d+)$/);
  if (reasonMatch) {
    stats.skipReasons ??= {};
    stats.skipReasons[reasonMatch[1]] = Number(reasonMatch[2]);
    return true;
  }

  // Normal and next-action loops both publish the full client counters.
  if (!/^\[(?:RUN_LOOP|RUN_CLIENT_DONE|RUN_SUMMARY|DUPLICATE_SKIP_TRACKED_SEPARATELY)\] /.test(text)) return false;
  const keys = {
    processed: 'processed', sent: 'messaged', dnc: 'dnc', skip: 'skipped',
    skipped: 'skipped', duplicateSkipped: 'duplicateSkipped', dupSkip: 'duplicateSkipped', fail: 'failed',
  };
  for (const [, key, value] of text.matchAll(/\s(processed|sent|dnc|skip|skipped|duplicateSkipped|dupSkip|fail)=(\d+)\b/g)) {
    stats[keys[key]] = Number(value);
  }
  return true;
}

function killActiveProcess() {
  if (!state.activeProcess) return;
  const proc = state.activeProcess;
  const pid  = proc.pid;
  state.activeProcess = null;

  try {
    if (process.platform === 'win32' && pid) {
      // On Windows, SIGTERM is not reliably forwarded to child processes.
      // Use taskkill /F /T to force-terminate the bot AND any subprocesses it spawned.
      const { execFileSync } = require('child_process');
      try { execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' }); }
      catch { /* process already gone */ }
    } else {
      proc.kill('SIGTERM');
    }
  } catch { /* already dead */ }
}

// Poll the embedded CDP proxy until it responds 200, or timeout expires.
// Returns true on success, false after totalMs has elapsed without a response.
// Embedded mode is the PRIMARY expected path — retry aggressively before falling back.
async function waitForEmbeddedProxy(endpoint, cancelled = () => false, totalMs = 7000, intervalMs = 400) {
  const httpUrl = endpoint.replace(/^ws:\/\//, 'http://').replace(/^wss:\/\//, 'https://');
  const deadline = Date.now() + totalMs;
  let attempt = 0;

  async function probe() {
    // POST /api/embedded/cookies/clear first — the exact first operation the bot runs.
    // Proves the full request/session stack is usable, not just TCP connectivity.
    const clearOk = await new Promise((resolve) => {
      const body = '{}';
      const req = http.request(`${httpUrl}/api/embedded/cookies/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, (res) => {
        res.resume();
        if (res.statusCode !== 200) console.log(`[EMBEDDED_PROXY_PROBE] cookies/clear HTTP ${res.statusCode}`);
        resolve(res.statusCode === 200);
      });
      req.on('error', (e) => {
        console.log(`[EMBEDDED_PROXY_PROBE_ERR] cookies/clear: ${e.code ?? e.message}`);
        resolve(false);
      });
      req.setTimeout(1000, () => { req.destroy(); resolve(false); });
      req.write(body);
      req.end();
    });
    if (!clearOk || cancelled()) return false;

    // GET /api/embedded/url — second bot operation
    return new Promise((resolve) => {
      const req = http.get(`${httpUrl}/api/embedded/url`, (res) => {
        const ok = res.statusCode === 200;
        if (!ok) console.log(`[EMBEDDED_PROXY_PROBE] url HTTP ${res.statusCode}`);
        res.resume();
        resolve(ok);
      });
      req.on('error', (e) => {
        console.log(`[EMBEDDED_PROXY_PROBE_ERR] url: ${e.code ?? e.message}`);
        resolve(false);
      });
      req.setTimeout(1000, () => { req.destroy(); resolve(false); });
    });
  }

  while (Date.now() < deadline) {
    if (cancelled()) return false;
    attempt++;
    if (await probe()) {
      console.log(`[EMBEDDED_ENDPOINT_READY] attempt=${attempt} endpoint=${endpoint}`);
      return true;
    }
    console.log(`[EMBEDDED_ENDPOINT_POLL] attempt=${attempt} — proxy not ready yet, retrying`);
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise(r => setTimeout(r, Math.min(intervalMs, remaining)));
  }

  console.log(`[EMBEDDED_ENDPOINT_TIMEOUT] proxy unreachable after ${attempt} attempts (${totalMs}ms)`);
  return false;
}

// Map dashboard list picker values to the CLI tokens main.js expects.
// main.js LIST_ALIASES accepts '1st'/'2nd'/'3rd' directly.
const LIST_MAP = { '1st': '1st', '2nd': '2nd', '3rd': '3rd' };

// Valid delay profiles accepted by main.js
const VALID_DELAYS = ['safe', 'normal', 'fast', 'turbo'];

app.post('/api/start', async (req, res) => {
  if (state.runState === 'running' || state.runState === 'login_required') {
    return res.status(409).json({ error: 'A run is already in progress' });
  }

  // ── Embedded-server gate — MUST be first, before any state mutation ──────────
  // Rejects immediately when this server process lacks the desktop vars injected
  // by server-manager.  A manual dev server (started separately in a terminal)
  // will always fail this check.  Set ALLOW_POPUP_BROWSER=1 only for CLI testing.
  if (!_serverIsDesktop && !process.env.ALLOW_POPUP_BROWSER) {
    const _missing = [
      !process.env.STATFLOBOT_DESKTOP        && 'STATFLOBOT_DESKTOP',
      !process.env.USER_DATA_DIR             && 'USER_DATA_DIR',
      !process.env.EMBEDDED_BROWSER_WS_ENDPOINT && 'EMBEDDED_BROWSER_WS_ENDPOINT',
      !process.parentPort                    && 'parentPort',
    ].filter(Boolean);
    const _reason = `[RUN_START_BLOCKED_EMBEDDED_ENV_MISSING] missing=[${_missing.join(',')}] pid=${process.pid} instanceId=${SERVER_INSTANCE_ID}`;
    console.error('[RUN_START_BLOCKED_EMBEDDED_ENV_MISSING] This server was not started by the Electron desktop app.');
    console.error(`[RUN_START_BLOCKED_REASON] ${_missing.join(', ')} are not set`);
    io.emit('log', { timestamp: new Date().toISOString(), level: 'error', text: _reason });
    return res.status(500).json({
      code:    'EMBEDDED_SERVER_ENV_MISSING',
      error:   'This server cannot launch embedded runs. It was not started by the Electron desktop app. Quit any manual dev server on port 3001 and restart StatfloBot.',
      missing: _missing,
      instanceId: SERVER_INSTANCE_ID,
    });
  }

  // ── Backend verification — enforce on every run ──────────────────────────
  const token    = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const userId   = decodeJwtSub(token);
  const jwtEmail = decodeJwtEmail(token);
  console.log(`[LOCAL_LICENSE_CHECK_START] jwtEmail=${jwtEmail ?? '(none)'} token=${token ? 'present' : 'MISSING'} userId=${userId ?? '(unknown)'}`);

  const access = await verifyAccess(token);

  // Only the cloud-verified email may drive an access decision.
  //
  // decodeJwtEmail() reads the JWT payload WITHOUT verifying its signature, so
  // anyone can hand this endpoint a hand-written token carrying the owner's
  // email. Using that as a fallback made the admin bypass below forgeable:
  // /api/account would reject the token (401, no email returned), the decoded
  // email would still match the hardcoded admin list, and the run would be
  // authorised. access.email is only ever set when /api/account answered 200 for
  // this token, so it cannot be spoofed.
  //
  // Trade-off: the admin bypass no longer fires while the cloud is unreachable.
  // That path granted nothing anyway — the `access.allowed === null` branch
  // below already blocks every run when the backend is down.
  const effectiveEmail = access.email ?? null;
  console.log(`[LOCAL_LICENSE_CHECK_START] effectiveEmail=${effectiveEmail ?? '(unknown)'} jwtEmailUnverified=${jwtEmail ?? '(none)'} cloudAllowed=${access.allowed}`);

  // ── Local admin bypass — runs after cloud check.
  //    Fires when the cloud authenticated the user but did not grant access
  //    (e.g. the owner's own subscription lapsed, or is_admin was not set).
  if (access.allowed !== true && isLocalAdminEmail(effectiveEmail)) {
    console.log(`[LOCAL_ADMIN_EMAIL_DETECTED] email=${effectiveEmail}`);
    console.log(`[ADMIN_BYPASS_ACTIVE][LOCAL] email=${effectiveEmail} — local hardcoded admin, overriding access`);
    access.allowed = true;
    access.plan    = 'lifetime';
    access.source  = 'local-admin';
    access.reason  = 'admin';
    access.status  = 'lifetime';
  }

  console.log(`[LOCAL_LICENSE_CHECK_RESULT] allowed=${access.allowed} plan=${access.plan ?? 'n/a'} source=${access.source ?? access.reason ?? 'cloud'}`);

  if (access.allowed === false) {
    console.warn('[start] access denied —', access.reason, access.status);
    return res.status(403).json({
      // Prefer the cloud's specific explanation when it has one — a customer
      // whose subscription record failed to save needs "contact support to
      // restore access", not "buy a subscription".
      error:       access.accessIssue?.message
                   ?? 'Access denied — active subscription required to run the bot.',
      reason:      access.reason,
      status:      access.status,
      sub:         access.sub ?? null,
      accessIssue: access.accessIssue ?? null,
    });
  }

  // Backend unreachable and not an admin: block all runs.
  if (access.allowed === null) {
    console.warn('[start] backend unreachable — blocking run');
    return res.status(403).json({
      error:  'Cannot verify subscription — run is disabled while the backend is unreachable.',
      reason: access.reason,
      status: 'unknown',
    });
  }
  // ── End verification ─────────────────────────────────────────────────────

  // Another request can finish its access check while this one awaits the
  // cloud. Do not start a second worker or replace the first launch token.
  if (state.runState === 'running' || state.runState === 'login_required') {
    return res.status(409).json({ error: 'A run is already in progress' });
  }

  // Register / update this device in the cloud (fire-and-forget — never blocks the run)
  if (access.allowed === true) {
    registerDeviceAsync(token).then(r => { if (r) state.lastDeviceReg = { ...r, registeredAt: new Date().toISOString() }; }).catch(() => {});
  }

  const { list, mode, delay, everyoneMode } = req.body;

  if (!list || !mode) {
    return res.status(400).json({ error: 'list and mode are required' });
  }

  // ── Map and validate list ────────────────────────────────────────────────
  const mappedList = LIST_MAP[list];
  if (!mappedList) {
    return res.status(400).json({ error: `Unknown list value: "${list}". Expected: 1st, 2nd, 3rd` });
  }

  // ── Validate mode ────────────────────────────────────────────────────────
  if (mode !== 'live') {
    return res.status(400).json({ error: `Unknown mode: "${mode}". Expected: live` });
  }

  // ── Build args explicitly ────────────────────────────────────────────────
  const args = [
    path.join('src', 'main.js'),
    `--list=${mappedList}`,
    `--mode=${mode}`,
  ];

  // Always process all clients
  args.push('--max=all');

  // Automatic only for verified desktop launches. An older UI's explicit
  // "off" still wins. The worker must prove every line opted out before logging.
  const { logAllChannelsDnc = true } = req.body;
  if (access.allowed === true && process.env.STATFLOBOT_DESKTOP === 'true' &&
      process.env.EMBEDDED_BROWSER_MODE === 'true' && !process.env.DEBUG_BYPASS_LICENSE &&
      !process.env.LICENSE_SKIP && logAllChannelsDnc === true) {
    args.push('--log-all-channels-dnc');
  }

  // Everyone Mode — pass flag when enabled for the selected list type
  if (everyoneMode) {
    const isFst = list === '1st';
    const modeActive = isFst ? everyoneMode.first : everyoneMode.next;
    if (modeActive) {
      args.push(`--everyone-mode=${isFst ? 'first' : 'next'}`);
    }
  }

  // --delay: only pass known profiles
  if (delay && VALID_DELAYS.includes(delay)) {
    args.push(`--delay=${delay}`);
  }

  // Dashboard already confirmed via ConfirmModal — skip interactive prompt
  if (mode === 'live') {
    args.push('--skip-confirm');
  }

  // ── Pre-spawn: runtime + file diagnostics ────────────────────────────────
  const mainScriptAbs    = path.join(BOT_WORKING_DIR, 'src', 'main.js');
  const sessionScriptAbs = path.join(BOT_WORKING_DIR, 'src', 'session.js');
  const nodeModulesAbs   = path.join(BOT_WORKING_DIR, 'node_modules');
  const minimistAbs      = path.join(nodeModulesAbs, 'minimist');
  const playwrightAbs    = path.join(nodeModulesAbs, 'playwright');
  const playwrightCoreAbs= path.join(nodeModulesAbs, 'playwright-core');
  const dotenvAbs        = path.join(nodeModulesAbs, 'dotenv');

  console.log(`[spawn] ── pre-spawn diagnostics ─────────────────────────`);
  console.log(`[spawn] platform             : ${process.platform}`);
  console.log(`[spawn] BOT_WORKING_DIR      : ${BOT_WORKING_DIR}`);
  console.log(`[spawn] NODE_BIN             : ${NODE_BIN}`);
  console.log(`[spawn] NODE_BIN_exists      : ${fs.existsSync(NODE_BIN)}`);
  console.log(`[spawn] USE_ELECTRON_AS_NODE : ${USE_ELECTRON_AS_NODE}`);
  console.log(`[spawn] src/main.js          : ${fs.existsSync(mainScriptAbs)}  (${mainScriptAbs})`);
  console.log(`[spawn] src/session.js       : ${fs.existsSync(sessionScriptAbs)}`);
  console.log(`[spawn] node_modules         : ${fs.existsSync(nodeModulesAbs)}`);
  console.log(`[spawn] minimist             : ${fs.existsSync(minimistAbs)}`);
  console.log(`[spawn] playwright           : ${fs.existsSync(playwrightAbs)}`);
  console.log(`[spawn] playwright-core      : ${fs.existsSync(playwrightCoreAbs)}`);
  console.log(`[spawn] dotenv               : ${fs.existsSync(dotenvAbs)}`);

  // Never attach a previous run's counters or cloud id to a failed launch.
  state.selectorCapture?.discard();
  state.selectorCapture = null;
  state.stats = { processed: 0, messaged: 0, smsSent: 0, dnc: 0, skipped: 0, duplicateSkipped: 0, failed: 0, skipReasons: {} };
  // Hard stops — surface packaging failures before spawning so the error is clear
  if (!fs.existsSync(mainScriptAbs)) {
    const msg = `FATAL: src/main.js not found at "${mainScriptAbs}" — packaging is broken`;
    console.error(`[spawn] ${msg}`);
    io.emit('log', { timestamp: new Date().toISOString(), level: 'error', text: msg });
    state.runState = 'complete'; state.lastRunStatus = 'error';
    io.emit('run:complete', { stats: state.stats, exitCode: -1, error: msg });
    return res.status(500).json({ error: msg });
  }
  if (!fs.existsSync(minimistAbs)) {
    const msg = `FATAL: node_modules/minimist missing from "${nodeModulesAbs}" — run npm ci at root before packaging`;
    console.error(`[spawn] ${msg}`);
    io.emit('log', { timestamp: new Date().toISOString(), level: 'error', text: msg });
    state.runState = 'complete'; state.lastRunStatus = 'error';
    io.emit('run:complete', { stats: state.stats, exitCode: -1, error: msg });
    return res.status(500).json({ error: msg });
  }

  // Node binary guard: if not using ELECTRON_RUN_AS_NODE and the binary path
  // doesn't exist on disk, fail fast with a clear message instead of ENOENT.
  const nodeBinIsAbsolute = NODE_BIN !== 'node' && path.isAbsolute(NODE_BIN);
  if (nodeBinIsAbsolute && !fs.existsSync(NODE_BIN) && !USE_ELECTRON_AS_NODE) {
    const msg = `FATAL: Node.js binary not found at "${NODE_BIN}" and ELECTRON_RUN_AS_NODE not set — Windows packaged app runtime is broken`;
    console.error(`[spawn] ${msg}`);
    io.emit('log', { timestamp: new Date().toISOString(), level: 'error', text: msg });
    state.runState = 'complete'; state.lastRunStatus = 'error';
    io.emit('run:complete', { stats: state.stats, exitCode: -1, error: msg });
    return res.status(500).json({ error: msg });
  }

  // ── Log the exact launch command ─────────────────────────────────────────
  const launchLine = `${NODE_BIN}${USE_ELECTRON_AS_NODE ? ' [ELECTRON_RUN_AS_NODE=1]' : ''} ${args.join(' ')}`;
  console.log(`[spawn] ── bot launch ────────────────────────────────────`);
  console.log(`[spawn] cwd : ${BOT_WORKING_DIR}`);
  console.log(`[spawn] bin : ${NODE_BIN}`);
  console.log(`[spawn] args: ${JSON.stringify(args)}`);
  console.log(`[spawn] full: ${launchLine}`);

  // ── Build writable env paths for bot (per-user isolation) ────────────────
  // Scope all writable paths under users/<userId>/ so each app account gets
  // its own Statflo browser session and its own saved messages.
  const userScopedDir = getUserScopedDir(userId);
  // Fallback for dev mode or unauthenticated spawns: use USER_DATA_DIR root.
  const botDataRoot = userScopedDir || process.env.USER_DATA_DIR || null;

  // ── One-time launch token ─────────────────────────────────────────────────
  const launchToken = crypto.randomBytes(32).toString('hex');
  const reportToken = crypto.randomBytes(32).toString('hex');
  state.pendingLaunchToken = launchToken;
  state.activeReportToken = reportToken;
  // Stop can happen while Electron is restoring the browser. Do not let a
  // delayed launch replace another run's worker, counters or diagnostics.
  const superseded = () => state.activeReportToken !== reportToken || state.stopRequested;
  const cancelled = () => res.status(409).json({ error: 'Run cancelled before launch' });

  // ── Reset state ──────────────────────────────────────────────────────────
  state.smsSentSeen = new Set();
  state.loginState        = null;
  state.runState          = 'running';
  state.lastRunStatus     = null;
  state.lastRunLogFile    = null;
  state.stopRequested     = false;
  state.lastRunToken      = token;
  state.lastRunUserId     = userId;
  state.lastRunBotDataDir = botDataRoot;
  state.lastRunList       = list;

  console.log('[RUN_START_SERVER_STILL_ALIVE] server alive — spawning bot subprocess');

  const sessionProfileDir = botDataRoot ? path.join(botDataRoot, 'playwright-profile') : null;
  const logsDir           = botDataRoot ? path.join(botDataRoot, 'logs')               : null;
  const messagesFile      = botDataRoot ? path.join(botDataRoot, 'messages.json')      : null;
  state.lastRunLogsDir = logsDir || path.join(BOT_WORKING_DIR, 'logs');

  // NODE_PATH tells Node.js where to find modules for the bot subprocess.
  // In packaged mode BOT_WORKING_DIR is Contents/Resources and node_modules lives
  // there as an extraResource — this makes the lookup explicit and immune to cwd
  // changes or symlink issues that can confuse relative require() resolution.
  const nodePath = path.join(BOT_WORKING_DIR, 'node_modules');

  const savedIdentity = botDataRoot ? readLocalStatfloIdentity(botDataRoot) : null;

  const botEnv = {
    ...process.env,
    NODE_PATH:            nodePath,
    RUFLO_LAUNCH_TOKEN:   launchToken,
    RUFLO_REPORT_TOKEN:   reportToken,
    RUFLO_DASHBOARD_PORT: String(PORT),
    // User credentials forwarded to the bot so run-reporter.js can upload
    // a sanitized run summary to /api/runs after each run.
    // The access token is the user's Supabase JWT — same one used to verify
    // access above.  RUFLO_CLOUD_URL is the base URL of the cloud dashboard.
    RUFLO_ACCESS_TOKEN:   token,
    RUFLO_CLOUD_URL:      CLOUD_API_URL,
    // The bot reporter uses this value rather than reading any package.json.
    // It originates from Electron app.getVersion() via server-manager.
    STATFLOBOT_APP_VERSION: SERVER_VERSION,
    // When no system Node is available, the bot is launched via the Electron binary
    // with ELECTRON_RUN_AS_NODE=1.  This makes the app self-contained on Windows —
    // customers do not need Node.js installed.
    ...(USE_ELECTRON_AS_NODE ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    ...(botDataRoot ? {
      SESSION_PROFILE_DIR: sessionProfileDir,
      LOGS_DIR:            logsDir,
      BOT_DATA_DIR:        botDataRoot,
    } : {}),
    ...(savedIdentity ? { STATFLO_IDENTITY: savedIdentity } : {}),
    // Server has already verified the user has access (local license + cloud account
    // check) before reaching this spawn. Signal the bot to skip its own authGate call
    // so it never hits the dead Vercel license API endpoint.
    DASHBOARD_ACCESS_VERIFIED: '1',
    // Debug bypass: set DEBUG_BYPASS_LICENSE=1 on the server to also skip the launch
    // token check in the bot. Use only for embedded-mode diagnosis.
    ...(process.env.DEBUG_BYPASS_LICENSE ? { LICENSE_SKIP: '1' } : {}),
  };

  // ── Desktop embedded-mode enforcement ────────────────────────────────────────
  // Desktop runtime is detected when any of these signals is present:
  //   1. STATFLOBOT_DESKTOP=true  — explicit marker injected by server-manager.js (v1.5.6+)
  //   2. EMBEDDED_BROWSER_WS_ENDPOINT — set by server-manager.js for all desktop forks
  //   3. process.parentPort      — Electron utilityProcess IPC channel
  //   4. USER_DATA_DIR           — always set by server-manager for packaged/dev Electron runs
  // All four are checked so detection is robust even if one signal is missing.
  const _isDesktop = !!(
    process.env.STATFLOBOT_DESKTOP === 'true' ||
    process.env.EMBEDDED_BROWSER_WS_ENDPOINT  ||
    process.parentPort                          ||
    process.env.USER_DATA_DIR
  );

  // Helper: log to both boot log (console) AND dashboard log panel (io.emit)
  const _dashLog = (level, text) => {
    console.log(text);
    io.emit('log', { timestamp: new Date().toISOString(), level, text: redactDiagnosticText(text) });
  };

  if (_isDesktop) {
    _dashLog('info', '[EMBEDDED_READY_CHECK_START] desktop runtime — ensuring embedded automation is ready');

    // Ask the Electron main process to recreate the BrowserView/bridge if they
    // were torn down after the previous run. Only possible via utilityProcess IPC.
    // Declared in outer scope so _confirmedEndpoint can use .endpoint below.
    let embeddedReadyResult = null;
    if (process.parentPort) {
      _dashLog('info', '[EMBEDDED_READY_IPC_SENT] sending embedded:ensure-ready to main process');
      embeddedReadyResult = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          process.parentPort.removeListener('message', onReady);
          resolve({ ok: false, reason: 'timeout' });
        }, 10000);
        function onReady(event) {
          if (event.data?.type === 'embedded:ready') {
            clearTimeout(timer);
            process.parentPort.removeListener('message', onReady);
            resolve(event.data);
          }
        }
        process.parentPort.addListener('message', onReady);
        process.parentPort.postMessage({ type: 'embedded:ensure-ready' });
      });
      if (superseded()) return cancelled();
      _dashLog(embeddedReadyResult.ok ? 'info' : 'warn', `[EMBEDDED_READY_IPC_RESULT] ok=${embeddedReadyResult.ok} reason=${embeddedReadyResult.reason ?? 'none'} endpoint=${embeddedReadyResult.endpoint ?? '(none)'}`);
      if (!embeddedReadyResult.ok) {
        const _failReason = embeddedReadyResult.reason ?? 'unknown';
        _dashLog('error', `[BOT_START_ABORTED_REASON] embedded browser not ready — reason=${_failReason} — stop and restart the run`);
        state.runState = 'complete'; state.lastRunStatus = 'error';
        state.activeProcess = null; state.pendingLaunchToken = null;
        io.emit('run:complete', { stats: state.stats, exitCode: -1, error: `Embedded browser not ready (${_failReason}) — please try again.` });
        return res.status(503).json({ error: `Embedded browser not ready (${_failReason}) — please try again.` });
      }
    } else {
      _dashLog('warn', '[EMBEDDED_READY_IPC_SKIPPED] process.parentPort is null — skipping IPC, relying on existing bridge');
    }

    // Use the IPC-confirmed endpoint when parentPort is present; otherwise use
    // what server-manager injected via process.env. Never invent a fallback value —
    // if the endpoint is missing here the bridge was not confirmed ready.
    const _confirmedEndpoint = (embeddedReadyResult?.endpoint)
      ? embeddedReadyResult.endpoint
      : process.env.EMBEDDED_BROWSER_WS_ENDPOINT || null;

    if (!_confirmedEndpoint) {
      _dashLog('error', '[EMBEDDED_ENDPOINT_UNAVAILABLE] no endpoint from IPC or process.env — aborting run to prevent popup browser');
      state.runState = 'idle'; state.pendingLaunchToken = null; state.activeProcess = null;
      state.lastRunStatus = 'error';
      writeFailureBundle(buildFailureBundle({ exitCode: -1, error: 'EMBEDDED_ENDPOINT_UNAVAILABLE' }));
      io.emit('run:complete', { stats: state.stats, exitCode: -1, error: 'Embedded bridge endpoint unavailable. Restart StatfloBot.' });
      return res.status(503).json({ code: 'EMBEDDED_ENDPOINT_UNAVAILABLE', error: 'Embedded bridge endpoint unavailable. Restart StatfloBot.' });
    }

    // Force embedded env vars on every desktop spawn — non-negotiable.
    botEnv.STATFLOBOT_DESKTOP           = process.env.STATFLOBOT_DESKTOP || 'true';
    botEnv.EMBEDDED_BROWSER_MODE        = 'true';
    botEnv.EMBEDDED_BROWSER_WS_ENDPOINT = _confirmedEndpoint;
    _dashLog('info', `[EMBEDDED_MODE_FORCED_FOR_DESKTOP] forced STATFLOBOT_DESKTOP=${botEnv.STATFLOBOT_DESKTOP} EMBEDDED_BROWSER_MODE=true endpoint=${_confirmedEndpoint}`);

    // Probe bridge — hard-fail in desktop mode; no external-Chromium fallback ever.
    const _desktopEndpoint = botEnv.EMBEDDED_BROWSER_WS_ENDPOINT;
    _dashLog('info', `[EMBEDDED_PROXY_PROBE_START] probing bridge at ${_desktopEndpoint}`);
    const _bridgeAlive = await waitForEmbeddedProxy(_desktopEndpoint, superseded);
    if (superseded()) return cancelled();
    if (!_bridgeAlive) {
      _dashLog('error', `[EMBEDDED_PROXY_PROBE_FAILED] bridge unreachable at ${_desktopEndpoint} — aborting run`);
      _dashLog('error', '[BOT_START_ABORTED_REASON] embedded browser unavailable — stop and restart the run');
      state.runState = 'complete'; state.lastRunStatus = 'error';
      state.activeProcess = null; state.pendingLaunchToken = null;
      io.emit('run:complete', { stats: state.stats, exitCode: -1, error: 'Embedded browser unavailable — please try again.' });
      return res.status(503).json({ error: 'Embedded browser unavailable — please try again.' });
    }
    _dashLog('info', `[EMBEDDED_PROXY_PROBE_OK] bridge alive at ${_desktopEndpoint}`);

  } else if (botEnv.EMBEDDED_BROWSER_MODE === 'true' && botEnv.EMBEDDED_BROWSER_WS_ENDPOINT) {
    // Non-desktop: embedded mode manually configured (dev/testing). Probe and allow
    // graceful fallback to external browser if the proxy is unreachable.
    const _devAlive = await waitForEmbeddedProxy(botEnv.EMBEDDED_BROWSER_WS_ENDPOINT, superseded);
    if (superseded()) return cancelled();
    if (!_devAlive) {
      console.log('[EMBEDDED_ENDPOINT_MISSING] proxy unreachable — falling back to external browser (dev mode)');
      io.emit('log', { timestamp: new Date().toISOString(), level: 'warn', text: '[EMBEDDED_BROWSER_FALLBACK_USED] proxy unreachable — running in external browser' });
      botEnv.EMBEDDED_BROWSER_MODE = 'false';
    }
  }

  // ── Log exact embedded-mode env being passed to the bot subprocess ───────────
  const _spawnEnvText = `[SPAWN_ENV_DESKTOP] EMBEDDED_BROWSER_MODE=${botEnv.EMBEDDED_BROWSER_MODE ?? '(not set)'} EMBEDDED_BROWSER_WS_ENDPOINT=${botEnv.EMBEDDED_BROWSER_WS_ENDPOINT ?? '(not set)'} STATFLOBOT_DESKTOP=${botEnv.STATFLOBOT_DESKTOP ?? '(not set)'} DASHBOARD_ACCESS_VERIFIED=${botEnv.DASHBOARD_ACCESS_VERIFIED ?? '(not set)'}`;
  console.log(_spawnEnvText);
  if (_isDesktop) io.emit('log', { timestamp: new Date().toISOString(), level: 'info', text: redactDiagnosticText(_spawnEnvText) });

  // ── Spawn — comprehensive diagnostics (visible in dashboard log panel) ────
  console.log(`[spawn] ── Windows/Mac parity check ──────────────────────────`);
  console.log(`[spawn] platform           : ${process.platform}`);
  console.log(`[spawn] userId             : ${userId || '(dev/anon — not per-user isolated)'}`);
  console.log(`[spawn] USER_DATA_DIR      : ${process.env.USER_DATA_DIR || '(not set)'}`);
  console.log(`[spawn] botDataRoot        : ${botDataRoot || '(not set — dev mode)'}`);
  console.log(`[spawn] BOT_DATA_DIR       : ${botDataRoot || '(not set)'}`);
  console.log(`[spawn] SESSION_PROFILE_DIR: ${sessionProfileDir || '(default ./playwright-profile)'}`);
  console.log(`[spawn] LOGS_DIR           : ${logsDir           || '(default ./logs)'}`);
  console.log(`[spawn] messages file      : ${messagesFile       || '(default dev path)'}`);
  console.log(`[spawn] NODE_PATH          : ${nodePath}`);

  // Check whether the messages file exists and has content — helps debug empty-message runs
  if (messagesFile) {
    try {
      const msgs = JSON.parse(require('fs').readFileSync(messagesFile, 'utf8'));
      const has2nd = !!(msgs.secondAttemptMessage || '').trim();
      const has3rd = !!(msgs.thirdAttemptMessage  || '').trim();
      console.log(`[spawn] messages on disk   : 2nd=${has2nd ? 'YES' : 'EMPTY'}, 3rd=${has3rd ? 'YES' : 'EMPTY'}`);
    } catch {
      console.log(`[spawn] messages on disk   : (file not found — bot will use empty defaults)`);
    }
  }

  io.emit('log', {
    timestamp: new Date().toISOString(),
    level: 'info',
    text: '[SPAWN] Starting bot',
  });

  if (_isDesktop) {
    _dashLog('info', `[BRIDGE_SERVER_LISTENING_PID] spawning bot — bridge=${botEnv.EMBEDDED_BROWSER_WS_ENDPOINT ?? '(none)'} serverPid=${process.pid}`);
  }

  // ── FINAL_SPAWN_CONTRACT — printed to server console + dashboard panel ───────
  const _contractText = [
    '[FINAL_SPAWN_CONTRACT]',
    `  STATFLOBOT_DESKTOP=${botEnv.STATFLOBOT_DESKTOP ?? '(not set)'}`,
    `  EMBEDDED_BROWSER_MODE=${botEnv.EMBEDDED_BROWSER_MODE ?? '(not set)'}`,
    `  EMBEDDED_BROWSER_WS_ENDPOINT=${botEnv.EMBEDDED_BROWSER_WS_ENDPOINT ?? '(not set)'}`,
    `  USER_DATA_DIR=${botEnv.USER_DATA_DIR ?? '(not set)'}`,
    `  BOT_DATA_DIR=${botEnv.BOT_DATA_DIR ?? '(not set)'}`,
    `  LOGS_DIR=${botEnv.LOGS_DIR ?? '(not set)'}`,
    `  DASHBOARD_ACCESS_VERIFIED=${botEnv.DASHBOARD_ACCESS_VERIFIED ?? '(not set)'}`,
    `  RUFLO_LAUNCH_TOKEN=${botEnv.RUFLO_LAUNCH_TOKEN ? 'present' : 'missing'}`,
    `  RUFLO_DASHBOARD_PORT=${botEnv.RUFLO_DASHBOARD_PORT ?? '(not set)'}`,
  ].join('\n');
  console.log(_contractText);
  io.emit('log', { timestamp: new Date().toISOString(), level: 'info', text: redactDiagnosticText(_contractText) });

  // ── Final spawn contract assertion — last line of defence before spawn ───────
  // Verifies every required embedded var is present in botEnv.
  // No ALLOW_POPUP_BROWSER bypass is accepted here — this is a hard stop.
  if (!process.env.ALLOW_POPUP_BROWSER) {
    const _required = {
      STATFLOBOT_DESKTOP:            botEnv.STATFLOBOT_DESKTOP,
      EMBEDDED_BROWSER_MODE:         botEnv.EMBEDDED_BROWSER_MODE,
      EMBEDDED_BROWSER_WS_ENDPOINT:  botEnv.EMBEDDED_BROWSER_WS_ENDPOINT,
      USER_DATA_DIR:                 botEnv.USER_DATA_DIR,
      BOT_DATA_DIR:                  botEnv.BOT_DATA_DIR,
      LOGS_DIR:                      botEnv.LOGS_DIR,
    };
    const _absent = Object.entries(_required)
      .filter(([, v]) => !v || v === '(not set)')
      .map(([k]) => k);
    if (_absent.length > 0) {
      const _failText = `[FINAL_SPAWN_CONTRACT_FAILED] missing=[${_absent.join(',')}] — run aborted to prevent popup browser`;
      console.error(_failText);
      io.emit('log', { timestamp: new Date().toISOString(), level: 'error', text: _failText });
      state.runState = 'idle'; state.pendingLaunchToken = null; state.activeProcess = null;
      state.lastRunStatus = 'error';
      writeFailureBundle(buildFailureBundle({ exitCode: -1, error: _failText }));
      io.emit('run:complete', { stats: state.stats, exitCode: -1, error: `Embedded env incomplete (${_absent.join(', ')}). Restart StatfloBot.` });
      return res.status(500).json({ code: 'FINAL_SPAWN_CONTRACT_FAILED', missing: _absent, error: _failText });
    }
  }

  // ── boot-last.log — written BEFORE spawn so crash diagnostics survive exit ──
  // Captures the exact command, spawn env, and all child output. Written to the
  // per-user data directory, never inside the signed app bundle.
  const bootLastPath = BOOT_LAST_LOG_PATH;
  try { fs.mkdirSync(path.dirname(bootLastPath), { recursive: true }); } catch {}
  const bootLastLines = [
    `=== boot-last.log — ${new Date().toISOString()} ===`,
    `[BOOT_LAST_CMD]  ${NODE_BIN} ${args.join(' ')}`,
    `[BOOT_LAST_CWD]  ${BOT_WORKING_DIR}`,
    `[BOOT_LAST_ENV]  STATFLOBOT_DESKTOP=${botEnv.STATFLOBOT_DESKTOP ?? '(not set)'}`,
    `[BOOT_LAST_ENV]  EMBEDDED_BROWSER_MODE=${botEnv.EMBEDDED_BROWSER_MODE ?? '(not set)'}`,
    `[BOOT_LAST_ENV]  EMBEDDED_BROWSER_WS_ENDPOINT=${botEnv.EMBEDDED_BROWSER_WS_ENDPOINT ?? '(not set)'}`,
    `[BOOT_LAST_ENV]  USER_DATA_DIR=${botEnv.USER_DATA_DIR ?? '(not set)'}`,
    `[BOOT_LAST_ENV]  BOT_DATA_DIR=${botEnv.BOT_DATA_DIR ?? '(not set)'}`,
    `[BOOT_LAST_ENV]  LOGS_DIR=${botEnv.LOGS_DIR ?? '(not set)'}`,
    `[BOOT_LAST_ENV]  RUFLO_LAUNCH_TOKEN=${botEnv.RUFLO_LAUNCH_TOKEN ? '(present)' : '(not set)'}`,
    `[BOOT_LAST_ENV]  RUFLO_DASHBOARD_PORT=${botEnv.RUFLO_DASHBOARD_PORT ?? '(not set)'}`,
    `[BOOT_LAST_ENV]  LICENSE_SKIP=${botEnv.LICENSE_SKIP ?? '(not set)'}`,
    `[BOOT_LAST_ENV]  DASHBOARD_ACCESS_VERIFIED=${botEnv.DASHBOARD_ACCESS_VERIFIED ?? '(not set)'}`,
    `[BOOT_LAST_ENV]  _isDesktop=${_isDesktop}`,
    '--- stdout/stderr follows ---',
  ];
  try { fs.writeFileSync(bootLastPath, bootLastLines.map(sanitizeLogLine).join('\n') + '\n', 'utf8'); } catch {}

  console.log('[BOT_SPAWN_START] calling spawn — pid will follow');
  _spawnStderr = [];
  _spawnStdout = [];
  let capture = null;
  try {
    capture = prepareCapture({
      verified: _serverIsDesktop && access.allowed === true,
      owner: userId, env: botEnv, version: SERVER_VERSION,
      attempt: list, everyone: args.some(arg => arg.startsWith('--everyone-mode=')),
    });
  } catch { /* missing diagnostics must not prevent an otherwise authorized launch */ }
  const child = spawn(NODE_BIN, args, {
    cwd:   BOT_WORKING_DIR,
    env:   botEnv,
    stdio: capture ? ['ignore', 'pipe', 'pipe', process.platform === 'win32' ? 'overlapped' : 'pipe']
      : ['ignore', 'pipe', 'pipe'],
  });

  state.selectorCapture = capture;
  capture?.bind(child);
  state.activeProcess = child;
  state.lastIdentityBlock = null;

  // Log PID immediately so we know the process actually started
  console.log(`[spawn] child pid: ${child.pid ?? '(no pid — spawn may have failed)'}`);
  io.emit('run:started', { args, cmd: launchLine, pid: child.pid });
  io.emit('log', {
    timestamp: new Date().toISOString(),
    level: 'info',
    text: `[SPAWN] Bot process started — PID ${child.pid}`,
  });

  onDiagnosticLine(child.stdout, line => {
      if (superseded()) return;
      try {
        const timestamp = new Date().toISOString();
        const level = parseLogLevel(line);
        parseStats(line);
        io.emit('log', { timestamp, level, text: line });
        _spawnStdout.push(line);
        if (_spawnStdout.length > 200) _spawnStdout.shift();

        // Capture the log file path the bot announces at startup.
        // Always resolve to absolute path so path-guard checks in Electron work correctly.
        if (!state.lastRunLogFile) {
          const logFileMatch = line.match(/Log file\s*:\s*(run-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.log)$/i);
          if (logFileMatch) {
            state.lastRunLogFile = path.resolve(state.lastRunLogsDir, logFileMatch[1]);
            console.log('[LOG_PATH_GUARD_ALLOWED] captured run log');
          }
        }

        // Detect login state markers emitted by session.js
        if (line.includes('[LOGIN_REQUIRED]')) {
          state.loginState = 'required';
          state.runState = 'login_required';
          io.emit('login:required');
        } else if (line.includes('[LOGIN_DETECTED]')) {
          state.loginState = 'detected';
          state.runState = 'running';
          io.emit('login:detected');
        }

        notifyIdentityBlock(line);

        // Count individual SMS sends for smsSent stat with dedup to handle duplicate stdout lines.
        // [EVERYONE_LINE_SENT] = one line in everyone mode; [SMS_SENT] = normal mode single send.
        if (line.includes('[EVERYONE_LINE_SENT]') || line.includes('[SMS_SENT]')) {
          const bucket = Math.floor(Date.now() / 1000);
          const dedupKey = `${line}:${bucket}`;
          if (state.smsSentSeen.has(dedupKey)) {
            console.log(`[SMS_SENT_DUPLICATE_SKIPPED]`);
          } else {
            state.smsSentSeen.add(dedupKey);
            state.stats.smsSent = (state.stats.smsSent ?? 0) + 1;
            console.log(`[SMS_SENT_COUNTED] total=${state.stats.smsSent}`);
          }
        }

        // Detect network pause/resume markers from statflo.js
        if (line.includes('[RUN_PAUSED_NETWORK]')) {
          io.emit('run:paused_network');
        } else if (line.includes('[RUN_RESUMED_NETWORK]')) {
          io.emit('run:resumed_network');
        }
      } catch (parseErr) {
        // Parser failure must never crash the run
        console.error('[stdout-parser] non-fatal error:', parseErr.message);
      }
  });

  onDiagnosticLine(child.stderr, line => {
      if (superseded()) return;
      try {
        const timestamp = new Date().toISOString();
        notifyIdentityBlock(line);
        console.error(`[stderr] ${line}`);
        io.emit('log', { timestamp, level: 'error', text: line });
        _spawnStderr.push(line);
        // Mirror all stderr into boot-last.log for post-mortem diagnosis
        try { fs.appendFileSync(bootLastPath, `[stderr] ${line}\n`, 'utf8'); } catch {}
      } catch (e) {
        // non-fatal
      }
  });

  child.on('error', (err) => {
    if (superseded()) return;
    console.error(`[BOT_SPAWN_ERROR] spawn failed — ${err.code ?? err.message}`);
    io.emit('log', { timestamp: new Date().toISOString(), level: 'error', text: `[BOT_SPAWN_ERROR] ${redactDiagnosticText(err.message)}` });
  });

  child.on('close', (code, signal) => {
    const exitLabel = signal ? `signal ${signal}` : `code ${code}`;
    console.log(`[BOT_PROCESS_EXIT] code=${code ?? 'null'} signal=${signal ?? 'none'}`);
    console.log(`[spawn] process exited — ${exitLabel}`);
    if (state.activeReportToken !== reportToken) return; // stopped worker superseded by another run
    state.activeReportToken = null;
    try { fs.appendFileSync(bootLastPath, `[BOOT_LAST_EXIT] code=${code ?? 'null'} signal=${signal ?? 'none'}\n`, 'utf8'); } catch {}

    // If the run was stopped by the user, suppress run:complete so the UI
    // doesn't show the completion modal for a user-initiated stop.
    if (state.lastRunStatus === 'stopped') {
      console.log('[spawn] run was user-stopped — suppressing run:complete event');
      state.activeProcess    = null;
      state.pendingLaunchToken = null;
      return;
    }

    // A deliberate list stop exits nonzero. Preserve its final result across
    // the close event and subsequent status resyncs, including its counts.
    const interrupted = ['incomplete', 'sign_in_required'].includes(state.stats.status);
    let exitText = `Process exited — ${exitLabel}`;
    if (!interrupted && code !== 0 && code !== null) {
      exitText += '. Check logs above for the startup error.';
    }

    io.emit('log', {
      timestamp: new Date().toISOString(),
      level: interrupted ? 'warn' : code === 0 ? 'info' : 'error',
      text: exitText,
    });
    state.runState = 'complete';
    state.loginState = null;
    state.activeProcess = null;
    state.pendingLaunchToken = null;
    if (code !== 0 && !interrupted) state.stats.status = 'failed';
    state.lastRunStatus = interrupted ? state.stats.status
      : state.stats.status === 'failed' ? 'error'
      : ['stopped', 'browser_closed'].includes(state.stats.status) ? 'stopped' : 'complete';
    if (interrupted || state.lastRunStatus === 'error') {
      writeFailureBundle(buildFailureBundle({ exitCode: code }));
    }
    // If we never captured a log file from stdout, fall back to newest in logsDir
    if (!state.lastRunLogFile) {
      const newest = latestLogFile(state.lastRunLogsDir);
      if (newest) state.lastRunLogFile = newest.path;
    }

    // Re-emit identity_blocked on exit code 2 so the frontend modal renders
    // even if the initial emit raced ahead of the run:complete event.
    const identityBlock = state.lastIdentityBlock;
    state.lastIdentityBlock = null;
    if (code === 2 && identityBlock) {
      io.emit('run:identity_blocked', { ...identityBlock, message: '[re-emit on exit]' });
      setTimeout(() => {
        io.emit('run:complete', { stats: state.stats, exitCode: code, exitSignal: signal, logFile: state.lastRunLogFile });
      }, 500);
    } else {
      io.emit('run:complete', { stats: state.stats, exitCode: code, exitSignal: signal, logFile: state.lastRunLogFile });
    }
  });

  child.on('error', (err) => {
    if (superseded()) return;
    console.error(`[spawn] process error: ${err.message}`);

    // ENOENT means the node binary was not found in PATH — give an actionable message
    const userMessage = err.code === 'ENOENT'
      ? `FATAL: Cannot find Node.js — tried "${NODE_BIN}". Install Node.js or restart the app from a terminal.`
      : `FATAL: Bot process failed to start — ${redactDiagnosticText(err.message)}`;

    console.error(`[spawn] ${userMessage}`);
    io.emit('log', {
      timestamp: new Date().toISOString(),
      level: 'error',
      text: userMessage,
    });
    state.runState = 'complete';
    state.activeProcess = null;
    state.pendingLaunchToken = null;
    state.lastRunStatus = 'error';
    writeFailureBundle(buildFailureBundle({ exitCode: -1, error: userMessage }));
    io.emit('run:complete', { stats: state.stats, exitCode: -1, error: userMessage, logFile: state.lastRunLogFile });
  });

  res.json({ ok: true, args, cmd: launchLine });
});

app.post('/api/stop', async (req, res) => {
  if (state.runState !== 'running' && state.runState !== 'login_required') {
    return res.status(409).json({ error: 'No active run to stop' });
  }
  // The worker can be uploading its final report while the Stop button is
  // still visible. Don't kill that upload or replace it with a second row.
  if (state.stats.status) return res.json({ ok: true });
  const stoppedCapture = state.selectorCapture;
  state.selectorCapture = null;
  state.activeReportToken = null;
  state.pendingLaunchToken = null;
  killActiveProcess();
  state.runState = 'idle';
  state.loginState = null;
  state.lastRunStatus = 'stopped';
  state.stopRequested = true;
  // File writes precede stdout. Recover only completed counters from this
  // worker's own log, never a prior run or an in-flight line/Send probe.
  const saved = {};
  const stoppedLog = sanitizeLog(state.lastRunLogFile, {
    stopRequested: true, onRunRecord: line => parseStats(line, saved),
  });
  if (saved.processed >= state.stats.processed) Object.assign(state.stats, saved);
  state.stats.status = 'stopped';

  const freshToken = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const freshTokenUserId = decodeJwtSub(freshToken);
  const reportToken = freshTokenUserId && freshTokenUserId === state.lastRunUserId
    ? freshToken
    : state.lastRunToken;
  const stoppedPayload = {
    list_name: state.lastRunList ? state.lastRunList + ' Attempt' : null,
    mode: 'live',
    status: 'stopped',
    sent_count: state.stats.messaged,
    skipped_count: (state.stats.skipped ?? 0) + (state.stats.dnc ?? 0),
    failed_count: state.stats.failed,
    dnc_count: state.stats.dnc,
    duplicate_skipped_count: state.stats.duplicateSkipped,
    skip_reasons: state.stats.skipReasons ?? {},
    raw_log_sanitized: stoppedLog,
    app_version: SERVER_VERSION,
    platform: process.platform,
  };

  // The bot is already stopped, so update the UI and acknowledge the click
  // immediately. The handler continues waiting for the account-history write
  // after the response has been sent.
  io.emit('log', { timestamp: new Date().toISOString(), level: 'warn', text: 'Run stopped by user.' });
  io.emit('run:stopped', { logFile: state.lastRunLogFile, stats: state.stats });
  res.json({ ok: true });

  const stoppedReport = await forwardRunReport(stoppedPayload, reportToken, stoppedCapture);
  if (!stoppedReport.ok) {
    console.warn(`[STOPPED_RUN_REPORT_FAILED] status=${stoppedReport.status} error=${stoppedReport.error ?? 'cloud-rejected'}`);
  }
});

// /api/continue — button-driven fallback for login flow.
// The session.js poll will detect the URL change automatically,
// but this endpoint can be used as an explicit "I'm done" signal.
// It simply emits a dashboard log so the user knows the bot is watching.
app.post('/api/continue', (req, res) => {
  if (state.runState !== 'login_required') {
    return res.status(409).json({ error: 'Not waiting for login' });
  }
  io.emit('log', {
    timestamp: new Date().toISOString(),
    level: 'info',
    text: 'Continue signal received — bot is checking for login…',
  });
  res.json({ ok: true });
});

function runStatusSnapshot() {
  // The process can be "complete" even if it never launched successfully.
  return { state: state.runState, loginState: state.loginState, lastRunStatus: state.lastRunStatus, stats: state.stats };
}

app.get('/api/status', (req, res) => {
  res.json(runStatusSnapshot());
});

// Identity block endpoints — allow frontend to poll for block info when socket timing is unreliable.
app.get('/api/last-identity-block', (req, res) => {
  res.json(state.lastIdentityBlock ?? null);
});
app.post('/api/last-identity-block/clear', (req, res) => {
  state.lastIdentityBlock = null;
  res.json({ ok: true });
});

// Production mode: USER_DATA_DIR is set when running as a packaged Electron app.
// In production we require a valid authenticated userId for every messages request.
// In dev (no USER_DATA_DIR) we allow unauthenticated requests for convenience.
const IS_PRODUCTION = !!process.env.USER_DATA_DIR;

// GET /api/messages — LOCAL-FIRST.
//
// Priority:
//   1. Local per-user file (BOT_DATA_DIR/users/<userId>/messages.json)
//   2. Cloud as fallback ONLY when local is empty (new device / fresh install)
//
// Cloud is NEVER allowed to overwrite non-empty local data — this prevents a
// race where the fire-and-forget POST sync hasn't finished yet, causing the
// next GET to see cloud-empty and clobber the just-saved local copy.
//
// The bot subprocess reads from the local file at run time (src/config.js).
app.get('/api/messages', async (req, res) => {
  const token  = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const userId = decodeJwtSub(token);

  // Production: require a valid authenticated user — never serve shared/fallback data
  if (IS_PRODUCTION && !userId) {
    console.warn('[messages] GET rejected — no valid userId decoded from token');
    return res.status(401).json({ error: 'Authentication required' });
  }

  // ── Step 1: read local file first ─────────────────────────────────────────
  const local = readMessages(userId);
  const localHasContent =
    (local.secondAttemptMessage || '').trim() ||
    (local.thirdAttemptMessage  || '').trim();

  if (localHasContent) {
    console.log('[messages] serving from local cache (local-first)');
    return res.json(local);
  }

  // ── Step 2: local is empty — try cloud as a one-time bootstrap ────────────
  if (CLOUD_API_URL && token) {
    try {
      const cloudRes = await fetch(`${CLOUD_API_URL}/api/messages`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (cloudRes.ok) {
        const data = await cloudRes.json();
        if (typeof data.secondAttemptMessage !== 'string') {
          // Unexpected shape — cloud returned an error object, ignore it
          console.warn('[messages] cloud returned unexpected shape — using local empty');
          return res.json(local);
        }
        const cloudHasContent =
          (data.secondAttemptMessage || '').trim() ||
          (data.thirdAttemptMessage  || '').trim();
        if (cloudHasContent && userId) {
          // Cloud has data the user saved on another device — cache it locally
          writeMessages(userId, {
            secondAttemptMessage: data.secondAttemptMessage,
            thirdAttemptMessage:  data.thirdAttemptMessage,
          });
          console.log('[messages] bootstrapped local cache from cloud');
        }
        return res.json(cloudHasContent ? data : local);
      }
      console.warn('[messages] cloud returned', cloudRes.status, '— serving local empty');
    } catch (err) {
      console.warn('[messages] cloud fetch failed:', err.message, '— serving local empty');
    }
  }

  res.json(local);
});

// POST /api/messages — writes to per-user local cache, fire-and-forgets to cloud.
app.post('/api/messages', async (req, res) => {
  const token  = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const userId = decodeJwtSub(token);

  // Production: require auth — never write to a shared path
  if (IS_PRODUCTION && !userId) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const { secondAttemptMessage, thirdAttemptMessage } = req.body;

  if (typeof secondAttemptMessage !== 'string' || typeof thirdAttemptMessage !== 'string') {
    return res.status(400).json({ error: 'secondAttemptMessage and thirdAttemptMessage must be strings' });
  }
  if (secondAttemptMessage.trim().length === 0 || thirdAttemptMessage.trim().length === 0) {
    return res.status(400).json({ error: 'Messages cannot be empty' });
  }

  const data = { secondAttemptMessage: secondAttemptMessage.trim(), thirdAttemptMessage: thirdAttemptMessage.trim() };

  // Write to per-user local cache first — bot subprocess needs this synchronously at run time
  writeMessages(userId, data);

  // Async cloud sync (non-blocking)
  if (CLOUD_API_URL && token) {
    fetch(`${CLOUD_API_URL}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(data),
    }).catch(err => console.warn('[messages] cloud sync failed:', err.message));
  }

  res.json({ ok: true, ...data });
});

// ── Cloud API proxy ─────────────────────────────────────────────────────────
// Forwards requests from the React client to the cloud backend server-to-server.
// This eliminates all CORS issues — the browser only ever talks to localhost.
//
// Routes proxied:
//   GET  /api/proxy/account
//   POST /api/proxy/checkout/lifetime
//   POST /api/proxy/checkout/monthly
//   POST /api/proxy/billing/portal
//   POST /api/proxy/licenses/register-device

async function proxyCloud(method, cloudPath, req, res) {
  if (!CLOUD_API_URL) {
    console.warn('[proxy] CLOUD_API_URL not configured — check ui/server/.env');
    return res.status(503).json({ error: 'Cloud API not configured', reason: 'no-cloud-url' });
  }
  const hasAuth = !!req.headers.authorization;
  const routeName = cloudPath.split('?')[0];
  console.log(`[proxy] ${method} ${routeName} — auth=${hasAuth ? 'yes' : 'NO'} target=${CLOUD_API_URL}`);
  try {
    const opts = {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}),
      },
      signal: AbortSignal.timeout(12000),
    };
    if (method !== 'GET' && req.body) {
      const body = cloudPath === '/api/runs/feedback' && typeof req.body.note === 'string'
        ? { ...req.body, note: redactDiagnosticText(req.body.note, { freeText: true }) }
        : req.body;
      opts.body = JSON.stringify(body);
    }
    const upstream = await fetch(`${CLOUD_API_URL}${cloudPath}`, opts);
    console.log(`[proxy] ${routeName} → ${upstream.status}`);
    const data = await upstream.json();
    res.status(upstream.status).json(data);
  } catch (err) {
    console.warn(`[proxy] ${routeName} failed:`, redactDiagnosticText(err.message));
    res.status(503).json({ error: 'Cloud API unavailable', reason: 'backend-down' });
  }
}

// ── /api/proxy/account ───────────────────────────────────────────────────────
// Always asks the cloud first. Admin overrides are applied only when the cloud
// itself authenticated the caller and returned the owner's email.
//
// This used to branch on decodeJwtEmail(token) BEFORE contacting the cloud, and
// to synthesise a lifetime admin account when the cloud was unreachable. Since
// that email comes from an unverified JWT payload, any hand-written token
// carrying the owner's address opened the UI subscription gate — and on the
// unreachable-cloud path it did so without the cloud ever seeing the token.
app.get('/api/proxy/account', async (req, res) => {
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

  // Fetch from cloud, log the result, then return to client.
  try {
    const cloudRes = await fetch(`${CLOUD_API_URL}/api/account`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-StatfloBot-Version': SERVER_VERSION,
      },
      signal: AbortSignal.timeout(8000),
    });
    const data = await cloudRes.json();
    const subStatus  = data?.subscription?.status ?? 'none';
    const licStatus  = data?.license?.status ?? 'none';
    const cloudEmail = data?.profile?.email ?? null;
    const hasAccess = data?.hasAccess ?? (licStatus === 'active' || ACTIVE_STATUSES.has(subStatus));
    console.log(`[DESKTOP_PROXY_ACCOUNT] hasAccess=${hasAccess} subStatus=${subStatus} licStatus=${licStatus} isAdmin=${data?.isAdmin ?? false} email=${cloudEmail ?? '(unknown)'}`);
    return res.status(cloudRes.status).json(data);
  } catch (err) {
    console.warn(`[DESKTOP_PROXY_ACCOUNT] cloud unreachable: ${err.message}`);
    return res.status(503).json({ error: 'Cloud API unavailable', reason: 'backend-down' });
  }
});

app.post('/api/proxy/checkout/lifetime',          (req, res) => proxyCloud('POST', '/api/checkout/lifetime',          req, res));
app.post('/api/proxy/checkout/monthly',           (req, res) => proxyCloud('POST', '/api/checkout/monthly',           req, res));
app.post('/api/proxy/billing/portal',             (req, res) => proxyCloud('POST', '/api/billing/portal',             req, res));
app.get ('/api/proxy/pricing',                    (req, res) => proxyCloud('GET',  '/api/pricing',                    req, res));
app.post('/api/proxy/licenses/register-device',   (req, res) => proxyCloud('POST', '/api/licenses/register-device',   req, res));
app.get ('/api/proxy/download',                   (req, res) => proxyCloud('GET',  `/api/download?platform=${encodeURIComponent(req.query.platform ?? '')}`, req, res));
app.get ('/api/proxy/runs',                       (req, res) => proxyCloud('GET',  '/api/runs', req, res));
app.post('/api/proxy/runs/feedback',              (req, res) => proxyCloud('POST', '/api/runs/feedback', req, res));
app.get ('/api/proxy/admin/reliability',          (req, res) => proxyCloud('GET',  '/api/admin/reliability', req, res));
app.get('/api/proxy/admin/selector-evidence', (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const id = req.query.runId;
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) {
    return res.status(400).json({ ok: false });
  }
  return proxyCloud('GET', '/api/admin/selector-evidence?runId=' + id, req, res);
});
app.get ('/api/proxy/admin/run-followups',         (req, res) => proxyCloud('GET',  `/api/admin/run-followups?runId=${encodeURIComponent(req.query.runId ?? '')}`, req, res));
app.post('/api/proxy/admin/run-followups',         (req, res) => proxyCloud('POST', '/api/admin/run-followups', req, res));
app.get ('/api/proxy/run-followups',               (req, res) => proxyCloud('GET',  '/api/run-followups', req, res));
app.post('/api/proxy/run-followups',               (req, res) => proxyCloud('POST', '/api/run-followups', req, res));
app.post('/api/proxy/admin/retention',            (req, res) => proxyCloud('POST', '/api/admin/retention', req, res));
app.post('/api/proxy/admin/owner-summary',        (req, res) => proxyCloud('POST', '/api/admin/owner-summary', req, res));
app.get ('/api/proxy/admin/referrals',            (req, res) => proxyCloud('GET',  '/api/admin/referrals?view=owner-desktop', req, res));
app.post('/api/proxy/admin/referrals/payout',     (req, res) => proxyCloud('POST', '/api/admin/referrals/payout', req, res));
app.get ('/api/proxy/support/notices',            (req, res) => proxyCloud('GET',  `/api/support/notices?installedVersion=${encodeURIComponent(req.query.installedVersion ?? '')}`, req, res));
app.post('/api/proxy/support/notices/ack',         (req, res) => proxyCloud('POST', '/api/support/notices/ack', req, res));
app.get ('/api/proxy/admin/support/reports', (req, res) => {
  const range = req.query.range === 'older' ? 'older' : 'recent';
  return proxyCloud('GET', `/api/admin/support/reports?view=desktop&range=${range}`, req, res);
});
app.get ('/api/proxy/admin/support/reports/:reference/diagnostics', (req, res) => {
  const reference = encodeURIComponent(String(req.params.reference ?? ''));
  return proxyCloud('GET', `/api/admin/support/reports/${reference}/diagnostics`, req, res);
});
app.post('/api/proxy/admin/support/resolve',       (req, res) => proxyCloud('POST', '/api/admin/support/resolve', req, res));

// ── Referral program ─────────────────────────────────────────────────────────
// Read/validate/onboard only. Payout approval is deliberately NOT proxied:
// money movement is web-admin-only and must not be reachable from the desktop app.
app.get ('/api/proxy/referrals/summary',           (req, res) => proxyCloud('GET',  '/api/referrals/summary', req, res));
app.post('/api/proxy/referrals/code',              (req, res) => proxyCloud('POST', '/api/referrals/code', req, res));
app.post('/api/proxy/referrals/validate',          (req, res) => proxyCloud('POST', '/api/referrals/validate', req, res));
app.post('/api/proxy/referrals/connect/onboard',   (req, res) => proxyCloud('POST', '/api/referrals/connect/onboard', req, res));

// ── Debug endpoint ────────────────────────────────────────────────────────────
// Returns live runtime state for the in-app debug panel (admin only).
app.get('/api/debug', requireVerifiedAdmin, (req, res) => {
  const token  = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const userId = decodeJwtSub(token);
  const msgFile = userId ? getMessagesFile(userId) : null;

  let messages = null;
  let messagesSource = 'none';
  if (msgFile) {
    try {
      const raw = fs.readFileSync(msgFile, 'utf8');
      messages = JSON.parse(raw);
      messagesSource = 'local';
    } catch {
      messages = { ...DEFAULT_MESSAGES };
      messagesSource = 'empty-default';
    }
  }

  const deviceFpFile = process.env.USER_DATA_DIR
    ? path.join(process.env.USER_DATA_DIR, 'device.json')
    : null;
  let deviceFingerprint = null;
  try {
    if (deviceFpFile) deviceFingerprint = JSON.parse(fs.readFileSync(deviceFpFile, 'utf8')).fingerprint ?? null;
  } catch {}

  res.json({
    env: {
      platform:     process.platform,
      hostname:     os.hostname(),
      USER_DATA_DIR: process.env.USER_DATA_DIR || null,
      BOT_DATA_DIR:  process.env.BOT_DATA_DIR  || null,
      CLOUD_API_URL: CLOUD_API_URL             || null,
      IS_PRODUCTION,
      serverPort:   PORT,
      buildCommit:  BUILD_COMMIT,
      buildTime:    BUILD_TIME,
    },
    userId,
    messagesFile: msgFile,
    messagesSource,
    messages,
    deviceFingerprint: deviceFingerprint ? deviceFingerprint.slice(0, 8) + '…' : null,
    lastDeviceReg: state.lastDeviceReg,
    runState: state.runState,
  });
});

// ── Failure diagnosis helpers ─────────────────────────────────────────────────

const FATAL_MARKERS = [
  'SERVER_INSTANCE_ID', 'SERVER_ENV_DESKTOP', 'UI_SERVER_ENV_CHECK',
  'RUN_START_ROUTE_HIT', 'FINAL_SPAWN_CONTRACT', 'FINAL_SPAWN_CONTRACT_FAILED',
  'SPAWN_ENV_DESKTOP', 'DASHBOARD_EMBEDDED_REQUIRED', 'EMBEDDED_BROWSER_ENDPOINT_MISSING',
  'EMBEDDED_ENDPOINT_UNAVAILABLE', 'BOOT_FATAL', 'UNCAUGHT_EXCEPTION',
  'UNHANDLED_REJECTION', 'BOOT_LICENSE_BLOCKED', 'BOOT_LICENSE_SKIPPED_DASHBOARD_VERIFIED',
  'PATH_GUARD_REJECTED', 'SUPPORT_EMAIL_DELIVERY_FAILED',
];

function classifyFailure(allLog, bundle) {
  if (allLog.includes('[EMBEDDED_ENDPOINT_UNAVAILABLE]') ||
      (allLog.includes('[DASHBOARD_EMBEDDED_REQUIRED]') && !bundle.embeddedBrowserWsEndpointPresent)) {
    return 'Embedded browser endpoint was not injected into bot env.';
  }
  if (allLog.includes('[FINAL_SPAWN_CONTRACT_FAILED]')) {
    return 'Bot spawn was correctly blocked because embedded vars were missing.';
  }
  if (allLog.includes('[BOOT_LICENSE_BLOCKED]')) {
    return 'Old license gate blocked the bot.';
  }
  if (allLog.includes('[PATH_GUARD_REJECTED]')) {
    return 'Electron path guard rejected a log/file path.';
  }
  if (allLog.includes('[SUPPORT_EMAIL_DELIVERY_FAILED]')) {
    return 'Support report email provider failed.';
  }
  if (!bundle.latestRunLogContent) {
    return 'Run failed before bot logger initialized. Check boot-last.log and server recent logs.';
  }
  if (bundle.stderrLines && bundle.stderrLines.length > 0) {
    return 'Bot process exited with stderr output. Check stderr lines and boot-last.log.';
  }
  if (bundle.exitCode === 1) {
    return 'Bot exited with code 1. Check latest run log for the error.';
  }
  return 'Unknown failure. Check run log, boot-last.log, and server recent logs.';
}

function generateDiagnosticPrompt(bundle) {
  const lines = [
    'Fix this StatfloBot failure. Here is the exact diagnostic bundle:',
    '',
    `Likely cause: ${bundle.likelyCause}`,
    `Fatal markers: ${bundle.fatalMarkers?.join(', ') || 'none'}`,
    `Exit code: ${bundle.exitCode ?? 'unknown'}`,
    `isDesktop: ${bundle.isDesktop}`,
    `userDataDir: ${bundle.userDataDirPresent ? 'present' : 'MISSING'}`,
    `STATFLOBOT_DESKTOP: ${bundle.statflobotDesktopPresent ? 'present' : 'MISSING'}`,
    `EMBEDDED_WS_ENDPOINT: ${bundle.embeddedBrowserWsEndpointPresent ? 'present' : 'MISSING'}`,
    `Server: instanceId=${bundle.serverInstanceId} pid=${bundle.pid} source=${bundle.serverSource}`,
    '',
  ];
  if (bundle.finalSpawnContract) {
    lines.push('--- Final Spawn Contract ---');
    lines.push(bundle.finalSpawnContract.split('\n').slice(0, 15).join('\n'));
    lines.push('');
  }
  if (bundle.bootLastLogContent) {
    lines.push('--- boot-last.log (last 40 lines) ---');
    lines.push(bundle.bootLastLogContent.split('\n').slice(-40).join('\n'));
    lines.push('');
  }
  if (bundle.latestRunLogContent) {
    lines.push('--- Latest Run Log (last 60 lines) ---');
    lines.push(bundle.latestRunLogContent.split('\n').slice(-60).join('\n'));
    lines.push('');
  }
  if (bundle.stderrLines && bundle.stderrLines.length > 0) {
    lines.push('--- stderr ---');
    lines.push(bundle.stderrLines.join('\n'));
    lines.push('');
  }
  return lines.join('\n');
}

function getFailureBundlePath() {
  const dir = process.env.USER_DATA_DIR
    ? path.join(process.env.USER_DATA_DIR, 'failure-reports')
    : path.join(__dirname, 'data', 'failure-reports');
  return path.join(dir, 'latest-failure.json');
}

function sanitizeFailureBundle(bundle) {
  const clean = JSON.parse(JSON.stringify(bundle, redactDiagnosticField));
  // Regenerate the human-readable sections from scrubbed events and fixed
  // wording. Never copy older prompts, paths, exception text or marker labels.
  if (Array.isArray(bundle?.fatalMarkers)) {
    clean.fatalMarkers = FATAL_MARKERS.filter(marker => bundle.fatalMarkers.includes(marker));
    clean.likelyCause = classifyFailure(clean.fatalMarkers.map(marker => '[' + marker + ']').join(' '), clean);
    clean.recommendedNextPrompt = generateDiagnosticPrompt(clean);
  }
  return clean;
}

function buildFailureBundle(options) {
  return sanitizeFailureBundle(collectFailureBundle(options));
}

function collectFailureBundle({ exitCode = null, error = null } = {}) {
  _orig_console_log('[DIAGNOSTICS_CAPTURE_START] building failure bundle');
  try {
    const bootLastPath = BOOT_LAST_LOG_PATH;
    const bootLastContent = readLogFileSafe(bootLastPath);

    const logFile = state.lastRunLogFile
      || (state.lastRunLogsDir ? latestLogFile(state.lastRunLogsDir)?.path : null);

    let latestRunContent = null;
    let logReadError = null;
    if (logFile) {
      try {
        const absLogFile = path.isAbsolute(logFile) ? logFile : path.resolve(path.join(BOT_WORKING_DIR, logFile));
        if (fs.existsSync(absLogFile)) {
          latestRunContent = fs.readFileSync(absLogFile, 'utf8').split('\n').map(sanitizeLogLine).join('\n');
        } else {
          logReadError = `log file not found: ${absLogFile}`;
        }
      } catch (e) {
        logReadError = e.message;
      }
    } else {
      logReadError = 'no log file path captured (run may have failed before bot logger initialized)';
    }

    const allLog = [
      bootLastContent || '',
      latestRunContent || '',
      ..._ringLog.slice(-200),
      ..._spawnStderr,
      error || '',
    ].join('\n');

    const fatalMarkers = FATAL_MARKERS.filter(m => allLog.includes(`[${m}]`));

    const contractIdx = allLog.indexOf('[FINAL_SPAWN_CONTRACT]');
    const finalSpawnContract = contractIdx !== -1
      ? allLog.slice(contractIdx, contractIdx + 700).split('\n').slice(0, 14).join('\n')
      : null;

    const bundle = {
      createdAt:                         new Date().toISOString(),
      appVersion:                        process.env.npm_package_version || null,
      runId:                             logFile ? path.basename(logFile, '.log') : null,
      runStatus:                         state.lastRunStatus,
      exitCode,
      selectedList:                      state.lastRunList || null,
      mode:                              'live',
      pid:                               process.pid,
      serverInstanceId:                  SERVER_INSTANCE_ID,
      serverStartedAt:                   BUILD_TIME,
      serverSource:                      _serverIsDesktop ? 'server-manager' : 'manual-dev',
      isDesktop:                         _serverIsDesktop,
      userDataDirPresent:                !!process.env.USER_DATA_DIR,
      statflobotDesktopPresent:          !!process.env.STATFLOBOT_DESKTOP,
      embeddedBrowserWsEndpointPresent:  !!process.env.EMBEDDED_BROWSER_WS_ENDPOINT,
      botDataDir:                        state.lastRunBotDataDir || null,
      logsDir:                           state.lastRunLogsDir || null,
      logFile:                           logFile || null,
      logReadError,
      finalSpawnContract,
      bootLastLogContent:                bootLastContent,
      latestRunLogContent:               latestRunContent,
      stderrLines:                       _spawnStderr.slice(),
      recentServerLog:                   _ringLog.slice(-100).map(sanitizeLogLine),
      fatalMarkers,
      error,
    };
    _orig_console_log('[DIAGNOSTICS_CAPTURE_SUCCESS]');
    return bundle;
  } catch (e) {
    _orig_console_error(`[DIAGNOSTICS_CAPTURE_FAILED] buildFailureBundle threw: ${e.message}`);
    return {
      createdAt:        new Date().toISOString(),
      runStatus:        state.lastRunStatus,
      lastRunLogFile:   state.lastRunLogFile || null,
      lastRunLogsDir:   state.lastRunLogsDir || null,
      exitCode,
      error:            error || e.message,
      buildError:       e.message,
      pid:              process.pid,
      serverInstanceId: SERVER_INSTANCE_ID,
      isDesktop:        _serverIsDesktop,
      recentServerLog:  _ringLog.slice(-50).map(sanitizeLogLine),
      stderrLines:      _spawnStderr.slice(),
      fatalMarkers:     [],
      likelyCause:      'Diagnostics capture failed: ' + e.message,
      recommendedNextPrompt: 'Diagnostics capture failed — check server logs for [DIAGNOSTICS_CAPTURE_FAILED].',
    };
  }
}

function writeFailureBundle(bundle) {
  const bundlePath = getFailureBundlePath();
  _orig_console_log(`[FAILURE_BUNDLE_WRITE_START] path=${bundlePath}`);
  try {
    fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
    fs.writeFileSync(bundlePath, JSON.stringify(bundle, null, 2), 'utf8');
    state.lastFailureBundle = bundle;
    _orig_console_log(`[FAILURE_BUNDLE_WRITE_SUCCESS] path=${bundlePath} cause="${bundle.likelyCause}" markers=[${bundle.fatalMarkers?.join(',')}]`);
    return true;
  } catch (e) {
    _orig_console_error(`[FAILURE_BUNDLE_WRITE_ERROR] error=${e.message} path=${bundlePath}`);
    return false;
  }
}

function readFailureBundle() {
  if (state.lastFailureBundle) return state.lastFailureBundle;
  try { return sanitizeFailureBundle(JSON.parse(fs.readFileSync(getFailureBundlePath(), 'utf8'))); } catch { return null; }
}

// ── Server environment identification endpoint ────────────────────────────────
// Used by Electron main.js and the UI to confirm they are connected to the
// server-manager-spawned instance (not a manually started dev server).
// No auth required — returns only non-secret env metadata.
app.get('/api/debug/server-env', (_req, res) => {
  res.json({
    instanceId:               SERVER_INSTANCE_ID,
    pid:                      process.pid,
    startedAt:                BUILD_TIME,
    statflobotDesktop:        process.env.STATFLOBOT_DESKTOP || null,
    userDataDir:              process.env.USER_DATA_DIR      || null,
    embeddedBrowserWsEndpoint: process.env.EMBEDDED_BROWSER_WS_ENDPOINT || null,
    parentPortPresent:        !!process.parentPort,
    isDesktop:                _serverIsDesktop,
    cwd:                      process.cwd(),
    source:                   _serverIsDesktop ? 'server-manager' : 'manual-dev',
  });
});

app.get('/api/version', (_req, res) => {
  res.json({
    appVersion:                           SERVER_VERSION,
    serverVersion:                        SERVER_VERSION,
    buildCommit:                          BUILD_COMMIT,
    serverInstanceId:                     SERVER_INSTANCE_ID,
    startedAt:                            BUILD_TIME,
    pid:                                  process.pid,
    routeListIncludesDiagnosticsCapture:  true,
  });
});

// ── Diagnostics API ──────────────────────────────────────────────────────────
// Read-only failure bundle + log file access. These endpoints are admin-only:
// even sanitized diagnostics can reveal automation internals.

app.get('/api/diagnostics/latest', requireVerifiedAdmin, (_req, res) => {
  const bundle = readFailureBundle();
  if (!bundle) {
    return res.json({
      ok:                  false,
      reason:              'no-failure-recorded',
      bundle:              null,
      summary:             null,
      lastRunStatus:       state.lastRunStatus,
      lastRunLogFile:      state.lastRunLogFile || null,
      lastRunLogsDir:      state.lastRunLogsDir || null,
      recentServerLogTail: _ringLog.slice(-20).map(sanitizeLogLine),
      hint:                'POST /api/diagnostics/capture to generate a bundle',
    });
  }
  res.json({ ok: true, summary: bundle.likelyCause, bundle });
});

app.post('/api/diagnostics/capture', requireVerifiedAdmin, (_req, res) => {
  _orig_console_log('[DIAGNOSTICS_CAPTURE_ENDPOINT_HIT]');
  try {
    const bundle = buildFailureBundle({ exitCode: state.lastRunStatus === 'error' ? -1 : null });
    const written = writeFailureBundle(bundle);
    _orig_console_log(`[DIAGNOSTICS_CAPTURE_ENDPOINT_SUCCESS] written=${written} cause="${bundle.likelyCause}"`);
    res.json({ ok: true, summary: bundle.likelyCause, bundle, written });
  } catch (e) {
    _orig_console_error(`[DIAGNOSTICS_CAPTURE_ENDPOINT_FAILED] ${e.message}`);
    const minimalBundle = {
      createdAt:        new Date().toISOString(),
      runStatus:        state.lastRunStatus,
      lastRunLogFile:   state.lastRunLogFile || null,
      buildError:       e.message,
      pid:              process.pid,
      serverInstanceId: SERVER_INSTANCE_ID,
      isDesktop:        _serverIsDesktop,
      recentServerLog:  _ringLog.slice(-30).map(sanitizeLogLine),
      stderrLines:      _spawnStderr.slice(),
      fatalMarkers:     [],
      likelyCause:      'Capture endpoint failed: ' + e.message,
    };
    res.status(500).json(sanitizeFailureBundle({ ok: false, error: e.message, stack: e.stack, minimalBundle }));
  }
});

app.get('/api/diagnostics/capture', requireVerifiedAdmin, (_req, res) => {
  res.status(405).json({
    ok:      false,
    error:   'Use POST /api/diagnostics/capture to trigger a capture',
    method:  'POST',
    version: SERVER_VERSION,
  });
});

app.get('/api/diagnostics/export', requireVerifiedAdmin, (_req, res) => {
  const bundle = readFailureBundle();
  if (!bundle) return res.status(404).json({ ok: false, reason: 'no-failure-recorded' });
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="statflobot-failure-${bundle.serverInstanceId ?? 'unknown'}.json"`);
  res.send(JSON.stringify(bundle, null, 2));
});

app.get('/api/logs/boot-last', requireVerifiedAdmin, (_req, res) => {
  const bootLastPath = BOOT_LAST_LOG_PATH;
  try {
    const raw = fs.readFileSync(bootLastPath, 'utf8');
    const content = raw.split('\n').map(sanitizeLogLine).join('\n');
    res.json({ ok: true, content, path: bootLastPath });
  } catch {
    res.json({ ok: false, reason: 'not-found', content: null });
  }
});

app.get('/api/logs/latest-run', requireVerifiedAdmin, (_req, res) => {
  const logFile = state.lastRunLogFile
    || (state.lastRunLogsDir ? latestLogFile(state.lastRunLogsDir)?.path : null);
  if (!logFile) return res.json({ ok: false, reason: 'no-log-file', content: null });
  const content = readLogFileSafe(logFile);
  if (!content) return res.json({ ok: false, reason: 'read-error', content: null });
  res.json({ ok: true, content, logFile, status: state.lastRunStatus });
});

app.get('/api/diagnostics/recent-server-log', requireVerifiedAdmin, (_req, res) => {
  res.json({ ok: true, lines: _ringLog.slice(-200).map(sanitizeLogLine), total: _ringLog.length });
});

// ── Log file API ──────────────────────────────────────────────────────────────
// Exposes run log files for the in-app "Last Run Logs" panel.
// All content is sanitized — no tokens, keys, or secrets are ever returned.

app.get('/api/logs/latest', requireVerifiedAdmin, (req, res) => {
  const logsDir = state.lastRunLogsDir;
  const logFile = state.lastRunLogFile || (logsDir ? latestLogFile(logsDir)?.path : null);
  if (!logFile) return res.json({ ok: false, reason: 'no-log-file', content: null, logFile: null });
  const content = readLogFileSafe(logFile);
  if (content === null) return res.json({ ok: false, reason: 'read-error', content: null, logFile });
  res.json({ ok: true, logFile, content, status: state.lastRunStatus });
});

app.get('/api/logs/list', requireVerifiedAdmin, (req, res) => {
  const logsDir = state.lastRunLogsDir;
  const files = listLogFiles(logsDir).map(f => ({
    filename:  f.filename,
    timestamp: f.timestamp,
    isCurrent: f.path === state.lastRunLogFile,
  }));
  res.json({ ok: true, logsDir, files });
});

app.get('/api/logs/:filename', requireVerifiedAdmin, (req, res) => {
  const logsDir = state.lastRunLogsDir;
  if (!logsDir) return res.status(404).json({ ok: false, reason: 'no-logs-dir' });
  // Safety: only allow filenames matching expected pattern (no path traversal)
  const { filename } = req.params;
  if (!/^run-[0-9T:.-]+\.log$/.test(filename)) {
    return res.status(400).json({ ok: false, reason: 'invalid-filename' });
  }
  const filePath = path.join(logsDir, filename);
  // Ensure resolved path stays inside logsDir (prevent traversal)
  if (!filePath.startsWith(path.resolve(logsDir))) {
    return res.status(403).json({ ok: false, reason: 'forbidden' });
  }
  const content = readLogFileSafe(filePath);
  if (content === null) return res.status(404).json({ ok: false, reason: 'not-found' });
  res.json({ ok: true, logFile: filePath, content });
});

// ── Support report ────────────────────────────────────────────────────────────
// Saves the support form submission and optionally emails it via Resend.
// Required body fields: email, subject, description.
// Optional: logContent, logFile, runStatus, version, platform.

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Logs are capped before they are emailed. Resend rejects very large bodies and
// nobody reads 90 000 lines — the tail is where failures actually live.
const SUPPORT_LOG_MAX_CHARS = 200_000;

function tailLog(content, maxChars = SUPPORT_LOG_MAX_CHARS) {
  const str = String(content ?? '');
  return { text: boundedDiagnostics(str, maxChars), truncated: str.length > maxChars };
}

/**
 * Resolve the latest failed run log for attachment.
 * Never throws — on any failure it reports *why* the log is unavailable so the
 * report email can say so explicitly instead of silently omitting it.
 */
function resolveLatestFailedLog() {
  try {
    const logsDir = state.lastRunLogsDir;
    const file    = state.lastRunLogFile || (!state.stopRequested && logsDir ? latestLogFile(logsDir)?.path : null);
    if (!file) return { content: null, file: null, available: false, reason: 'no run log found on this machine' };
    // Never attach raw JSON, names or logger metadata to the support request.
    const content = sanitizeLog(file, { supportAttachment: true, stopRequested: state.stopRequested });
    if (!content) return { content: null, file, available: false, reason: 'no readable diagnostic entries' };
    return { content, file, available: true, reason: null };
  } catch (err) {
    return { content: null, file: null, available: false, reason: `log lookup failed: ${err.message}` };
  }
}

app.post('/api/support/report', async (req, res) => {
  const {
    email, subject, description,
    name, accountEmail, botErrorSummary,
    runStatus, version, platform, historyRunId, submissionId,
  } = req.body || {};

  // ── Per-field validation — mirrors the client so each error maps to a field ─
  const fieldErrors = {};
  const emailStr = String(email ?? '').trim();
  if (!emailStr)                             fieldErrors.email = 'Please enter your email address.';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailStr)) fieldErrors.email = 'Please enter a valid email address.';
  if (!String(subject ?? '').trim())         fieldErrors.subject = 'Please enter a subject.';
  if (!String(description ?? '').trim())     fieldErrors.description = 'Please describe what happened.';

  if (Object.keys(fieldErrors).length > 0) {
    console.warn(`[SUPPORT_FORM_SCHEMA_INVALID] fields=${Object.keys(fieldErrors).join(',')}`);
    return res.status(400).json({
      ok: false, error: 'Please correct the highlighted fields.', fieldErrors, endpoint: '/api/support/report',
    });
  }
  console.log('[SUPPORT_FORM_SCHEMA_VALID]');

  const selectedHistoryRunId = typeof historyRunId === 'string' && /^[0-9a-f-]{36}$/i.test(historyRunId)
    ? historyRunId
    : null;
  // Historical diagnostics are resolved by the cloud using the authenticated
  // account + run ID. Latest local diagnostics are read here, never by the UI.
  const log = selectedHistoryRunId
    ? { content: null, file: `cloud-run-${selectedHistoryRunId}.txt`, available: false, reason: 'resolved privately by cloud' }
    : resolveLatestFailedLog();
  const runVersion = log.available ? readRunVersion(log.content) : null;
  if (log.reason) log.reason = redactDiagnosticText(log.reason, { freeText: true });
  if (log.content) log.content = redactDiagnosticText(log.content);
  if (log.available) {
    console.log(`[SUPPORT_REPORT_LOG_ATTACHED] logFile=${log.file ?? 'none'} lines=${log.content.split('\n').length}`);
  } else {
    console.warn(`[SUPPORT_REPORT_LOG_UNAVAILABLE] reason=${log.reason}`);
  }

  const report = {
    name:            redactDiagnosticText(name, { freeText: true }).trim() || null,
    contactEmail:    emailStr,
    accountEmail:    String(accountEmail ?? '').trim() || null,
    subject:         redactDiagnosticText(subject, { freeText: true }).trim(),
    description:     redactDiagnosticText(description, { freeText: true }).trim(),
    botErrorSummary: botErrorSummary ? redactDiagnosticText(botErrorSummary) : null,
    logFile:         log.file ? redactDiagnosticText(path.basename(log.file), { freeText: true }) : null,
    logAvailable:    log.available,
    logUnavailableReason: log.reason,
    runStatus:       redactDiagnosticText(runStatus ?? state.lastRunStatus, { freeText: true }) || null,
    runSentCount:    !selectedHistoryRunId && ['incomplete', 'sign_in_required'].includes(state.stats?.status)
      && (!runStatus || runStatus === state.stats.status) ? state.stats.messaged : undefined,
    // Runtime truth beats a stale/missing renderer value. The attached run may
    // be older, so carry its recorded version separately instead of guessing.
    version:         normalizeAppVersion(SERVER_VERSION) || normalizeAppVersion(version) || 'unknown',
    runVersion,
    platform:        redactDiagnosticText(platform ?? process.platform, { freeText: true }),
    timestamp:       new Date().toISOString(),
    historyRunId:    selectedHistoryRunId,
    submissionId:    typeof submissionId === 'string' ? submissionId : null,
  };

  // ── Save to disk (best effort — never blocks delivery) ────────────────────
  const timestamp  = new Date().toISOString().replace(/[:.]/g, '-');
  const reportsDir = path.join(process.env.USER_DATA_DIR || os.tmpdir(), 'support-reports');
  let saved = false;
  try {
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(
      path.join(reportsDir, `support-${timestamp}.json`),
      JSON.stringify({ ...report, logContent: log.content }, null, 2),
      'utf8'
    );
    saved = true;
    console.log(`[SUPPORT_REPORT_SAVED] dir=${reportsDir} timestamp=${timestamp}`);
  } catch (err) {
    console.warn(`[SUPPORT_REPORT_SAVE_FAILED] ${err.message}`);
  }

  const logForEmail = log.available
    ? tailLog(log.content)
    : { text: `latest failed logs unavailable — ${log.reason}`, truncated: false };

  let emailSent  = false;
  let emailError = null;
  let deliveredVia = null;
  let reportReference = null;
  let cloudReportPersisted = false;
  let finalLogTruncated = logForEmail.truncated;

  // ── Path 1 (primary): the cloud API owns the provider key ─────────────────
  // The desktop app must never ship a Resend key, so delivery is performed by
  // the cloud, which reads RESEND_API_KEY / SUPPORT_EMAIL_TO from its own env.
  if (CLOUD_API_URL) {
    console.log(`[REPORT_EMAIL_SEND_ATTEMPT] transport=cloud target=${CLOUD_API_URL}/api/support/report auth=${req.headers.authorization ? 'yes' : 'NO'}`);
    try {
      const upstream = await fetch(`${CLOUD_API_URL}/api/support/report`, {
        method:  'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}),
        },
        body:   JSON.stringify({ ...report, logContent: logForEmail.text, logTruncated: logForEmail.truncated }),
        signal: AbortSignal.timeout(20000),
      });
      const ct   = upstream.headers.get('content-type') ?? '';
      const body = ct.includes('application/json') ? await upstream.json().catch(() => ({})) : {};
      reportReference = body.reportReference ?? null;
      cloudReportPersisted = body.cloudReportPersisted === true;
      if (upstream.ok && body.emailSent) {
        emailSent    = true;
        deliveredVia = 'cloud';
        log.available = body.logIncluded === true;
        log.reason = body.logIncluded === true ? null : (body.logUnavailableReason ?? log.reason);
        finalLogTruncated = body.logTruncated === true;
        console.log(`[REPORT_EMAIL_SEND_SUCCESS] transport=cloud id=${body.providerId ?? 'unknown'}`);
      } else {
        emailError = body.error ?? `cloud responded HTTP ${upstream.status}`;
        console.warn(`[REPORT_EMAIL_SEND_FAILED] transport=cloud status=${upstream.status} error=${emailError}`);
      }
    } catch (err) {
      emailError = `cloud unreachable: ${err.message}`;
      console.warn(`[REPORT_EMAIL_SEND_FAILED] transport=cloud ${err.message}`);
    }
  } else {
    console.warn('[REPORT_EMAIL_SEND_FAILED] transport=cloud CLOUD_API_URL not configured');
    emailError = 'Cloud API not configured';
  }

  // ── Path 2 (dev fallback): direct Resend when a local key is present ───────
  const supportEmailTo = process.env.SUPPORT_EMAIL_TO;
  const resendApiKey   = process.env.RESEND_API_KEY;
  if (!emailSent && supportEmailTo && resendApiKey) {
    console.log(`[REPORT_EMAIL_SEND_ATTEMPT] transport=resend-direct to=${supportEmailTo}`);
    const htmlBody = [
      '<h2>StatfloBot Support Report</h2>',
      `<p><strong>Name:</strong> ${escapeHtml(report.name ?? 'not provided')}</p>`,
      `<p><strong>Contact email:</strong> ${escapeHtml(report.contactEmail)}</p>`,
      `<p><strong>Account email:</strong> ${escapeHtml(report.accountEmail ?? 'not signed in')}</p>`,
      `<p><strong>Subject:</strong> ${escapeHtml(report.subject)}</p>`,
      `<p><strong>App version:</strong> ${escapeHtml(report.version)}</p>`,
      `<p><strong>Run app version:</strong> ${escapeHtml(report.runVersion || 'Unknown (not recorded in this run)')}</p>`,
      `<p><strong>Platform:</strong> ${escapeHtml(report.platform)}</p>`,
      `<p><strong>Run status:</strong> ${escapeHtml(report.runStatus ?? 'none')}</p>`,
      ...(Number.isSafeInteger(report.runSentCount) ? [`<p>${report.runSentCount} sent; completion could not be verified.</p>`] : []),
      `<p><strong>Timestamp:</strong> ${escapeHtml(report.timestamp)}</p>`,
      `<p><strong>Log file:</strong> ${escapeHtml(report.logFile ?? 'none')}</p>`,
      '<hr/>',
      '<h3>What happened</h3>',
      `<pre style="background:#f4f4f4;padding:12px;border-radius:4px;white-space:pre-wrap">${escapeHtml(report.description)}</pre>`,
      ...(report.botErrorSummary ? ['<h3>Recent bot errors</h3>',
        `<pre style="background:#f4f4f4;padding:12px;border-radius:4px;white-space:pre-wrap">${escapeHtml(report.botErrorSummary)}</pre>`] : []),
      `<h3>Run log${logForEmail.truncated ? ' (truncated)' : ''}</h3>`,
      `<pre style="background:#f4f4f4;padding:12px;border-radius:4px;font-size:11px;white-space:pre-wrap">${escapeHtml(logForEmail.text)}</pre>`,
    ].join('\n');

    try {
      const emailRes = await fetch('https://api.resend.com/emails', {
        method:  'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${resendApiKey}`,
          'Idempotency-Key': `support-report-${submissionId || timestamp}`,
        },
        body:    JSON.stringify({
          from:     process.env.SUPPORT_EMAIL_FROM || 'StatfloBot Support <onboarding@resend.dev>',
          to:       [supportEmailTo],
          reply_to: report.contactEmail,
          subject:  `[StatfloBot Support] ${report.subject}`,
          html:     htmlBody,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (emailRes.ok) {
        emailSent    = true;
        emailError   = null;
        deliveredVia = 'resend-direct';
        console.log(`[REPORT_EMAIL_SEND_SUCCESS] transport=resend-direct to=${supportEmailTo}`);
      } else {
        const errBody = await emailRes.json().catch(() => ({}));
        emailError = errBody.message ?? `HTTP ${emailRes.status}`;
        console.warn(`[REPORT_EMAIL_SEND_FAILED] transport=resend-direct status=${emailRes.status} error=${emailError}`);
      }
    } catch (err) {
      emailError = err.message;
      console.warn(`[REPORT_EMAIL_SEND_FAILED] transport=resend-direct ${err.message}`);
    }
  }

  if (!emailSent) {
    console.warn(`[SUPPORT_EMAIL_DELIVERY_FAILED] error=${emailError ?? 'no transport configured'} saved=${saved}`);
    // 502: the report is valid but we could not deliver it. Never claim success.
    return res.status(502).json({
      ok:         false,
      saved,
      emailSent:  false,
      emailError: emailError ?? 'No email transport configured',
      reportReference,
      cloudReportPersisted,
      logIncluded: log.available,
      logUnavailableReason: log.reason,
      endpoint:   '/api/support/report',
    });
  }

  res.json({
    ok:          true,
    saved,
    emailSent:   true,
    deliveredVia,
    reportReference,
    cloudReportPersisted,
    logIncluded: log.available,
    logUnavailableReason: log.reason,
    logTruncated: finalLogTruncated,
  });
});

// ── Reset local data ──────────────────────────────────────────────────────────
// Clears the per-user local messages file so the next load fetches from cloud.
app.post('/api/reset-local', (req, res) => {
  const token  = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const userId = decodeJwtSub(token);
  if (IS_PRODUCTION && !userId) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const file = getMessagesFile(userId);
  try {
    fs.unlinkSync(file);
    console.log(`[reset-local] deleted messages file: ${file}`);
    res.json({ ok: true, deleted: file });
  } catch (err) {
    if (err.code === 'ENOENT') return res.json({ ok: true, deleted: null, note: 'file did not exist' });
    res.status(500).json({ error: err.message });
  }
});

// ── Device registration endpoint ─────────────────────────────────────────────
// Called by the React app on login and on Account refresh — NOT gated behind a
// subscription check so it works before the user starts a run.
app.post('/api/register-device', async (req, res) => {
  const token  = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const userId = decodeJwtSub(token);

  if (IS_PRODUCTION && !userId) {
    console.warn('[register-device] 401 — no valid userId decoded from token');
    return res.status(401).json({ error: 'Authentication required' });
  }

  const result = await registerDeviceAsync(token);

  if (!result) {
    return res.status(503).json({ error: 'Cloud API not configured or no token provided' });
  }

  // The admin-only error suppression that used to live here keyed off
  // decodeJwtEmail(), which does not verify the token's signature. It granted
  // nothing, but a forged owner-email token could still change what this
  // endpoint reported. Unverified claims drive no behaviour anywhere now, so
  // every caller sees the same, accurate sync result.

  state.lastDeviceReg = { ...result, registeredAt: new Date().toISOString() };
  res.json(state.lastDeviceReg);
});

// ── Static file serving for built React app (production / desktop:start) ─────
const CLIENT_DIST       = path.join(__dirname, '..', 'client', 'dist');
const CLIENT_INDEX_HTML = path.join(CLIENT_DIST, 'index.html');

console.log(`[server] CLIENT_DIST       : ${CLIENT_DIST}`);
console.log(`[server] CLIENT_DIST_EXISTS: ${fs.existsSync(CLIENT_DIST)}`);
console.log(`[server] INDEX_HTML_EXISTS : ${fs.existsSync(CLIENT_INDEX_HTML)}`);

if (fs.existsSync(CLIENT_DIST) && fs.existsSync(CLIENT_INDEX_HTML)) {
  app.use(express.static(CLIENT_DIST));
  // SPA fallback: serve index.html for any non-API, non-socket path
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) return next();
    res.sendFile(CLIENT_INDEX_HTML);
  });
} else {
  // Client build missing — show a diagnostic page instead of a blank/404 response.
  // This makes packaging failures visible rather than showing a black window.
  console.error(`[server] FATAL: CLIENT_DIST not found at ${CLIENT_DIST}`);
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) return next();
    res.status(503).send(
      `<!DOCTYPE html><html><head><meta charset="utf-8"/></head>` +
      `<body style="background:#0a0a0f;color:#f87171;font-family:monospace;padding:40px;margin:0">` +
      `<h2 style="color:#818cf8">StatfloBot — packaging error</h2>` +
      `<p>React client build not found.</p>` +
      `<p style="color:#475569">Expected: ${CLIENT_DIST}</p>` +
      `<p style="color:#475569">resourcesPath env: ${process.env.RESOURCES_PATH || '(not set)'}</p>` +
      `<p style="color:#475569">__dirname: ${__dirname}</p>` +
      `<p style="color:#64748b">Run <code>npm run build:ui</code> then repackage.</p>` +
      `</body></html>`
    );
  });
}

// ── Statflo identity lock helpers ────────────────────────────────────────────

// Mirrors the normalization in src/identity.js — must stay in sync.
function normalizeStatfloKey(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const val = raw.trim().toLowerCase().replace(/@cellularsales\.com$/, '');
  return val.length > 0 ? val : null;
}

function getIdentityFile(botDataDir) {
  if (botDataDir) return path.join(botDataDir, 'statflo-identity.json');
  return null;
}

function readLocalStatfloIdentity(botDataDir) {
  const file = getIdentityFile(botDataDir);
  console.log('[IDENTITY_LOCK_LOAD_START]');
  if (!file) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    // Support both old schema (statfloEmail) and new schema (identityKey)
    const key = (data?.identityKey || data?.statfloEmail || '').trim().toLowerCase()
                  .replace(/@cellularsales\.com$/, '');
    if (key.length > 0) {
      console.log('[IDENTITY_LOCK_LOAD_SUCCESS]');
      return key;
    }
    console.log(`[IDENTITY_LOCK_LOAD_MISSING] file exists but no valid key`);
    return null;
  } catch {
    console.log(`[IDENTITY_LOCK_LOAD_MISSING] file not found or unreadable`);
    return null;
  }
}

function writeLocalStatfloIdentity(botDataDir, raw, identityKey) {
  const file = getIdentityFile(botDataDir);
  if (!file) {
    console.warn(`[IDENTITY_LOCK_SAVE_START] no dir — write skipped`);
    return;
  }
  console.log('[IDENTITY_LOCK_SAVE_START]');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      raw,
      identityKey,
      lockedAt: new Date().toISOString(),
    }, null, 2), 'utf8');
    console.log('[IDENTITY_LOCK_SAVE_SUCCESS]');
    // Verify persistence
    const readBack = (() => {
      try {
        const d = JSON.parse(fs.readFileSync(file, 'utf8'));
        return (d?.identityKey || d?.statfloEmail || '').trim().toLowerCase()
                 .replace(/@cellularsales\.com$/, '') || null;
      } catch { return null; }
    })();
    console.log(`[IDENTITY_LOCK_SAVE_VERIFY] persisted=${readBack === identityKey}`);
  } catch (err) {
    console.warn(`[IDENTITY_LOCK_SAVE_FAILED] ${err.message}`);
  }
}

// ── /api/internal/check-identity ─────────────────────────────────────────────
// Called by the bot subprocess right after Statflo login is confirmed.
// Uses the JWT stored from /api/start to call the cloud identity lock endpoint.
// Falls back to local file when cloud is unavailable.
app.post('/api/internal/check-identity', async (req, res) => {
  // Accept both new format (identityKey + detectedRaw) and legacy (detectedEmail)
  const raw        = req.body.detectedRaw   ?? req.body.detectedEmail ?? '';
  const keyFromBot = req.body.identityKey   ?? null;
  const identityKey = keyFromBot ?? normalizeStatfloKey(raw);

  if (!identityKey || identityKey.length < 2) {
    console.warn('[identity-check] no valid identity key in request — blocking');
    return res.json({ allowed: false, reason: 'no-email-detected' });
  }

  const botDataDir = state.lastRunBotDataDir;
  const token      = state.lastRunToken;

  console.log('[IDENTITY_CHECK]');

  // ── Cloud check ───────────────────────────────────────────────────────────
  if (CLOUD_API_URL && token) {
    try {
      const cloudRes = await fetch(`${CLOUD_API_URL}/api/identity/lock`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body:    JSON.stringify({ identityKey, detectedRaw: raw }),
        signal:  AbortSignal.timeout(10000),
      });
      const data = await cloudRes.json().catch(() => ({}));

      if (cloudRes.status === 409) {
        console.log('[IDENTITY_MISMATCH]');
        return res.json({ allowed: false, reason: 'mismatch', lockedKey: data.lockedKey });
      }

      if (cloudRes.ok) {
        const action = data.action ?? 'matched';
        console.log('[IDENTITY_CHECK]');
        writeLocalStatfloIdentity(botDataDir, raw, identityKey);
        if (action === 'locked') {
          console.log('[STATFLO_IDENTITY_LOCK_CREATED]');
        }
        return res.json({ allowed: true, action, lockedKey: identityKey });
      }

      console.warn(`[IDENTITY_CHECK] cloud returned ${cloudRes.status} — falling back to local`);
    } catch (err) {
      console.warn(`[IDENTITY_CHECK] cloud check failed: ${err.message} — falling back to local`);
    }
  }

  // ── Local fallback ────────────────────────────────────────────────────────
  const localKey = readLocalStatfloIdentity(botDataDir);

  if (!localKey) {
    writeLocalStatfloIdentity(botDataDir, raw, identityKey);
    console.log('[STATFLO_IDENTITY_LOCK_CREATED]');
    return res.json({ allowed: true, action: 'local-lock', lockedKey: identityKey });
  }

  if (localKey === identityKey) {
    console.log('[IDENTITY_CHECK]');
    return res.json({ allowed: true, action: 'local-match', lockedKey: identityKey });
  }

  console.log('[IDENTITY_MISMATCH]');
  return res.json({ allowed: false, reason: 'local-mismatch', lockedKey: localKey });
});

// ── GET /api/identity ─────────────────────────────────────────────────────────
// Returns the locked Statflo identity for the authenticated user.
// Checks local file first, falls back to cloud.
app.get('/api/identity', async (req, res) => {
  const token  = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const userId = decodeJwtSub(token);
  if (IS_PRODUCTION && !userId) return res.status(401).json({ error: 'Authentication required' });

  const userScopedDir  = getUserScopedDir(userId);
  const checkedPath    = userScopedDir ? path.join(userScopedDir, 'statflo-identity.json') : null;
  console.log('[IDENTITY_API_GET_START]');

  const localKey = readLocalStatfloIdentity(userScopedDir);
  if (localKey) {
    console.log('[IDENTITY_API_GET_RESULT]');
    return res.json({ identityKey: localKey, source: 'local', checkedPath });
  }

  if (!CLOUD_API_URL || !token) {
    console.log(`[IDENTITY_API_GET_RESULT] source=missing (no cloud or no token)`);
    return res.json({ identityKey: null, source: 'missing', checkedPath });
  }
  try {
    const r = await fetch(`${CLOUD_API_URL}/api/identity/lock`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!r.ok) {
      console.log('[IDENTITY_API_GET_RESULT]');
      return res.json({ identityKey: null, source: 'missing', checkedPath });
    }
    const data = await r.json();
    console.log('[IDENTITY_API_GET_RESULT]');
    return res.json({ identityKey: data.identityKey ?? null, source: 'cloud', checkedPath });
  } catch {
    console.log(`[IDENTITY_API_GET_RESULT] source=missing (cloud error)`);
    return res.json({ identityKey: null, source: 'missing', checkedPath });
  }
});

// ── POST /api/identity/set ────────────────────────────────────────────────────
// One-time Statflo username entry. Normalizes, saves to cloud + local file.
// Returns 409 on mismatch with existing lock.
app.post('/api/identity/set', async (req, res) => {
  const token  = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const userId = decodeJwtSub(token);
  if (IS_PRODUCTION && !userId) return res.status(401).json({ error: 'Authentication required' });

  const { raw } = req.body;
  const identityKey = normalizeStatfloKey(raw);
  if (!identityKey || identityKey.length < 3 || !identityKey.includes('.')) {
    return res.status(400).json({ error: 'Invalid Statflo username — use first.last format' });
  }

  console.log('[IDENTITY_API_SET_START]');

  if (CLOUD_API_URL && token) {
    try {
      const r = await fetch(`${CLOUD_API_URL}/api/identity/lock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ identityKey, detectedRaw: raw }),
      });
      if (r.status === 409) {
        const data = await r.json().catch(() => ({}));
        return res.status(409).json({ error: 'mismatch', lockedKey: data.lockedKey ?? null });
      }
      if (!r.ok) {
        console.warn(`[IDENTITY_SET] cloud returned ${r.status} — saving locally only`);
      }
    } catch (err) {
      console.warn(`[IDENTITY_SET] cloud unreachable: ${err.message} — saving locally only`);
    }
  }

  const userScopedDir = getUserScopedDir(userId);
  const savedPath     = userScopedDir ? path.join(userScopedDir, 'statflo-identity.json') : null;
  writeLocalStatfloIdentity(userScopedDir, raw, identityKey);

  const persisted = !!readLocalStatfloIdentity(userScopedDir);
  console.log(`[IDENTITY_LOCAL_READ_BACK] persisted=${persisted}`);
  return res.json({ ok: true, identityKey, persisted, savedPath });
});

// Internal one-time launch token verification — called by spawned child on startup.
// Token is valid only once; it is cleared immediately after first use.
app.post('/api/internal/verify-launch', (req, res) => {
  const { token } = req.body;
  console.log(`[VERIFY_LAUNCH] token=${token ? 'present' : 'MISSING'} pendingToken=${state.pendingLaunchToken ? 'present' : 'MISSING'}`);
  if (!token || !state.pendingLaunchToken) {
    console.warn(`[VERIFY_LAUNCH_FAIL] reason=no-token token=${!!token} pending=${!!state.pendingLaunchToken}`);
    return res.status(403).json({ ok: false, reason: 'no-token' });
  }
  try {
    if (!crypto.timingSafeEqual(Buffer.from(token), Buffer.from(state.pendingLaunchToken))) {
      console.warn('[VERIFY_LAUNCH_FAIL] reason=invalid-token (mismatch)');
      return res.status(403).json({ ok: false, reason: 'invalid-token' });
    }
  } catch (e) {
    console.error(`[VERIFY_LAUNCH_FAIL] reason=compare-error tokenLen=${token.length} pendingLen=${state.pendingLaunchToken.length} err=${e.message}`);
    return res.status(403).json({ ok: false, reason: 'token-compare-error' });
  }
  state.pendingLaunchToken = null; // burn after one use
  console.log('[VERIFY_LAUNCH_OK] token accepted and burned');
  res.json({ ok: true });
});

// Keep the active run's cloud credential current. Supabase refreshes the UI
// session automatically; long runs periodically provide that refreshed token
// so their final history row is not lost to an expired spawn-time JWT.
app.post('/api/run/session-token', async (req, res) => {
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const userId = decodeJwtSub(token);
  if (!token || !userId) return res.status(401).json({ ok: false, reason: 'authentication-required' });
  if (state.runState !== 'running' && state.runState !== 'login_required') {
    return res.status(409).json({ ok: false, reason: 'no-active-run' });
  }
  if (!state.lastRunUserId || userId !== state.lastRunUserId) {
    return res.status(403).json({ ok: false, reason: 'active-run-account-mismatch' });
  }
  const access = await verifyAccess(token);
  if (access.allowed === null) return res.status(503).json({ ok: false, reason: 'verification-unavailable' });
  if (access.reason === 'no-token' || access.reason === 'token-invalid') {
    return res.status(401).json({ ok: false, reason: 'authentication-invalid' });
  }
  state.lastRunToken = token;
  res.json({ ok: true });
});

// Authenticated local handoff from the spawned bot. The random report token is
// separate from the one-time launch token and never leaves this machine.
app.post('/api/internal/run-report', async (req, res) => {
  const reportToken = String(req.headers['x-ruflo-report-token'] ?? '');
  if (!safeTokenEqual(reportToken, state.activeReportToken)) {
    return res.status(403).json({ ok: false, reason: 'invalid-report-token' });
  }
  const reportStats = state.stats;
  const result = await forwardRunReport(req.body, state.lastRunToken, state.selectorCapture);
  if (!result.ok) {
    return res.status(result.status || 503).json({ ok: false, error: result.error ?? result.data?.error ?? 'report-failed' });
  }
  // The cloud returns only the inserted id, never customer diagnostics. Keep it
  // in the final stats so optional feedback cannot guess a nearby/previous run.
  const runId = result.data?.runId;
  if (typeof runId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) {
    reportStats.cloudRunId = runId;
  }
  res.json({ ok: true });
});

// ── API terminators (must stay last, after every /api route) ─────────────────
// Without these, an unmatched or throwing /api/* request fell through to
// express's built-in handlers, which reply with an HTML error page. Any client
// calling res.json() on that then failed with `Unexpected token '<'`.

app.use('/api', (req, res) => {
  console.warn(`[API_ROUTE_NOT_FOUND] method=${req.method} path=${req.originalUrl}`);
  res.status(404).json({
    ok:       false,
    error:    `No such API route: ${req.method} ${req.originalUrl}`,
    reason:   'route-not-found',
    endpoint: req.originalUrl,
  });
});

app.use('/api', (err, req, res, _next) => {
  console.error(`[API_UNHANDLED_ERROR] path=${req.originalUrl} error=${err?.message ?? 'unknown'}`);
  if (res.headersSent) return;
  res.status(500).json({
    ok:       false,
    error:    err?.message ?? 'Internal server error',
    reason:   'unhandled-server-error',
    endpoint: req.originalUrl,
  });
});

io.on('connection', (socket) => {
  // Send current state on connect
  socket.emit('status', runStatusSnapshot());

  socket.on('disconnect', (reason) => {
    console.log(`[SOCKET_DISCONNECT_REASON] socket=${socket.id} reason=${reason}`);
  });
});

const PORT = process.env.PORT || 3001;

// Bind explicitly to 127.0.0.1 (IPv4 loopback) rather than letting Node pick
// an interface.  On Windows, server.listen(PORT) without a host can bind to
// the IPv6 loopback (::1) only, which causes the bot subprocess to fail when
// it tries to verify its launch token via http://127.0.0.1:<port>.
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Statflo dashboard server running on http://127.0.0.1:${PORT}`);
  console.log(`[cloud] CLOUD_API_URL = ${CLOUD_API_URL || '(not set — proxy routes will return 503)'}`);
});
