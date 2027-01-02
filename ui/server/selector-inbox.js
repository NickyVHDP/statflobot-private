'use strict';

const { randomUUID } = require('node:crypto');

// Private, single-run transport. Never mix the inspector with worker stdout,
// service logs, sockets, crash bundles, history uploads or automatic support.
const MAX_LINE = 256 * 1024;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_EVENTS = 160;
const failures = new Set(['not_observed', 'blocked', 'unknown']);
const cloudId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const localLog = /^(run-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)\.log$/;

function prepareCapture({ requested, owner, env, version, stats, attempt, everyone }, codec) {
  // The worker inherits the server environment. A shell variable (including
  // mixed-case Windows keys) is not permission to inspect this run.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'STATFLOBOT_SELECTOR_CAPTURE') delete env[key];
  }
  if (requested !== true || !owner || env.STATFLOBOT_DESKTOP !== 'true' ||
      env.EMBEDDED_BROWSER_MODE !== 'true' || !env.EMBEDDED_BROWSER_WS_ENDPOINT ||
      env.DASHBOARD_ACCESS_VERIFIED !== '1' || env.LICENSE_SKIP || env.DEBUG_BYPASS_LICENSE) return null;
  env.STATFLOBOT_SELECTOR_CAPTURE = '1';
  // Only load the diagnostic code when the rep opts in.
  const { cleanEvent, buildBundle } = codec || require('../../src/selector-inspector');
  let localId = randomUUID(), stoppedId, pending, finishReport;
  let bytes = 0, dropped = 0, lastStep = 0, done = false, discarded = false;
  const items = [];
  function consume(line) {
    if (!line.length || discarded) return;
    try {
      const event = cleanEvent(JSON.parse(line.toString('utf8')));
      if (!event || event.step <= lastStep) { dropped++; return; }
      lastStep = event.step;
      const size = Buffer.byteLength(JSON.stringify(event));
      if (size > MAX_LINE) { dropped++; return; }
      items.push({ event, size });
      bytes += size;
      // Protect the first observation and recent context. Prefer evicting
      // older routine transitions over the evidence immediately before recovery.
      while (items.length > MAX_EVENTS || bytes > MAX_BYTES) {
        const index = items.findIndex(({ event }, i) =>
          i > 0 && i < items.length - 12 && !failures.has(event.transition));
        bytes -= items.splice(index < 0 ? 1 : index, 1)[0].size;
        dropped++;
      }
    } catch { dropped++; } // Never include raw input or parse errors in logs.
  }

  // Drain even when invalid or discarded. A missing newline cannot grow an
  // unbounded readline buffer, and a split UTF-8 sequence stays intact.
  let used = 0, skipping = false;
  const frame = Buffer.alloc(MAX_LINE);
  function receive(chunk) {
    if (done || discarded) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (!skipping && used + end - start > MAX_LINE) {
        skipping = true;
        dropped++;
      }
      if (!skipping) used += chunk.copy(frame, used, start, end);
      if (newline === -1) break;
      if (!skipping) consume(frame.subarray(0, used));
      frame.fill(0, 0, used);
      used = 0;
      skipping = false;
      start = end + 1;
    }
  }
  function id() {
    const remote = stoppedId || stats.cloudRunId;
    return typeof remote === 'string' && cloudId.test(remote)
      ? { runId: remote, localOnly: false } : { runId: localId, localOnly: true };
  }
  return {
    bind(child) {
      const pipe = child.stdio[3];
      pipe?.on('error', () => { dropped++; });
      pipe?.on('data', receive);
      child.once('close', () => {
        if (!skipping) consume(frame.subarray(0, used));
        frame.fill(0);
        done = true;
      });
    },
    announce(name) {
      const match = localLog.exec(name);
      if (match) localId = match[1];
    },
    // Stop acknowledges the click before the history write finishes. Bind its
    // response to this capture, not to whichever worker is current later.
    stopping() {
      pending = new Promise(resolve => { finishReport = resolve; });
    },
    stopped(runId) {
      if (typeof runId === 'string' && cloudId.test(runId)) stoppedId = runId;
      finishReport?.();
    },
    ready: async () => { await pending; return done && !discarded; },
    ownedBy: userId => !discarded && userId === owner,
    runId: () => id().runId,
    bundle: () => !discarded && done && buildBundle({
      ...id(), version, attempt, everyone, platform:process.platform, events: items.map(item => item.event),
      // Step gaps also expose frames skipped by the worker under backpressure.
      // Don't count a missing step and its rejected frame twice.
      dropped: Math.max(dropped, lastStep - items.length),
    }),
    discard() {
      discarded = true;
      frame.fill(0);
      items.length = 0;
      finishReport?.();
    },
  };
}

function reviewHandler({ state, verifyAccess, decodeJwtSub }) {
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const fail = status => res.status(status).json({ ok: false });
    try {
      const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '')?.[1];
      if (!token) return fail(401);
      const capture = state.selectorCapture;
      const userId = decodeJwtSub(token);
      if (!userId || !capture?.ownedBy(userId)) return fail(404);
      const access = await verifyAccess(token);
      if (access.allowed !== true) return fail(access.allowed === null ? 503 : 403);
      const ready = await capture.ready();
      // Another launch, discard, or account switch can race either await.
      if (capture !== state.selectorCapture || userId !== state.lastRunUserId ||
          !capture.ownedBy(userId)) return fail(404);
      if (!ready || ['running', 'login_required'].includes(state.runState)) return fail(409);
      if (req.method === 'DELETE') {
        if (req.headers['x-selector-run'] !== capture.runId()) return fail(409);
        capture.discard();
        state.selectorCapture = null;
        return res.json({ ok: true });
      }
      const bundle = capture.bundle();
      return bundle ? res.json({ ok: true, bundle }) : fail(404);
    } catch { return fail(503); }
  };
}

// A downloaded file may be pretty-printed. Apply the smaller live-capture
// budgets again to the reconstructed events. No path, filename, ticket, or
// imported account identifier is ever used to look up a customer's records.
const MAX_FILE = 48 * 1024 * 1024;
function rebuildImport(bytes) {
  const { cleanEvent, buildBundle } = require('../../src/selector-inspector');
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (input?.schema !== 'statflobot.selector.v1' || !Array.isArray(input.events) ||
      input.events.length > MAX_EVENTS || typeof input.localOnly !== 'boolean' ||
      typeof input.runId !== 'string' || (!input.localOnly && !cloudId.test(input.runId)) ||
      !Number.isSafeInteger(input.dropped) || input.dropped < 0 || input.dropped > 1e7) return null;
  let last = 0, total = 0;
  const events = [];
  for (const raw of input.events) {
    const event = cleanEvent(raw);
    // Never silently replace a damaged or untrusted snapshot with "not found".
    if (!event || event.step <= last || (raw.before != null && !event.before) ||
        (raw.after != null && !event.after)) return null;
    const size = Buffer.byteLength(JSON.stringify(event));
    total += size;
    if (size > MAX_LINE || total > MAX_BYTES) return null;
    last = event.step;
    events.push(event);
  }
  // cleanEvent regenerates hint selectors and validates structural data.
  // Never trust imported summaries, comparisons or transition correlations.
  const { runId, localOnly, version, attempt, everyone, platform } = input;
  return buildBundle({ runId, localOnly, version, attempt, everyone, platform,
    events, dropped: Math.max(input.dropped, last - events.length) });
}

function importHandler({ desktop, verifyAccess, raw }) {
  const type = 'application/octet-stream';
  const read = raw({ type, limit: MAX_FILE, inflate: false });
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const fail = status => res.status(status).json({ ok: false });
    if (!desktop) return fail(403);
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '')?.[1];
    if (!token) return fail(401);
    try {
      // Only the bearer token goes to the cloud. Require the authenticated
      // owner's explicit flag, never a decoded email, UI state or admin fallback.
      const access = await verifyAccess(token);
      if (access?.allowed == null) return fail(503);
      if (access.status === 'unauthenticated') return fail(401);
      if (access.allowed !== true || access.reason !== 'admin' || access.isOwner !== true) return fail(403);
      if (req.headers['content-type']?.toLowerCase() !== type) return fail(400);
      if (Number(req.headers['content-length']) > MAX_FILE) return fail(413);
      read(req, res, error => {
        if (error || !Buffer.isBuffer(req.body)) return fail(error?.status === 413 ? 413 : 400);
        try {
          if (req.body.length > MAX_FILE) return fail(413);
          const bundle = rebuildImport(req.body);
          return bundle ? res.json({ ok: true, bundle }) : fail(400);
        } catch { return fail(400); }
        finally { req.body.fill(0); }
      });
    } catch { return fail(503); }
  };
}

module.exports = { prepareCapture, reviewHandler, importHandler };
