'use strict';

// Trusted, per-worker channel. Only allowlisted complete events may be
// attached to that worker's authenticated run report, never stdout or sockets.
const MAX_LINE = 256 * 1024;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_EVENTS = 160;
const failures = new Set(['not_observed', 'blocked', 'unknown']);
const cloudId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
function prepareCapture({ verified, owner, env, version, attempt, everyone }, codec) {
  // Neither the UI nor inherited shell flags decide which runs to observe.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'STATFLOBOT_SELECTOR_CAPTURE') delete env[key];
  }
  if (verified !== true || !owner || env.STATFLOBOT_DESKTOP !== 'true' ||
      env.EMBEDDED_BROWSER_MODE !== 'true' || !env.EMBEDDED_BROWSER_WS_ENDPOINT ||
      env.DASHBOARD_ACCESS_VERIFIED !== '1' || env.LICENSE_SKIP || env.DEBUG_BYPASS_LICENSE) return null;
  const { cleanEvent } = codec || require('../../src/selector-inspector');
  let end;
  const ended = new Promise(resolve => { end = resolve; });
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
  function finish() {
    if (done) return;
    if (!skipping) consume(frame.subarray(0, used));
    frame.fill(0);
    done = true;
    end();
  }
  env.STATFLOBOT_SELECTOR_CAPTURE = '1';
  return {
    bind(child) {
      const pipe = child.stdio?.[3];
      pipe?.on('error', () => { dropped++; finish(); });
      pipe?.on('data', receive);
      pipe?.once('end', finish);
      child.once('close', finish);
    },
    async forReport(userId) {
      if (discarded || userId !== owner) return null;
      // Worker sends the HTTP report before exit. Only wait briefly for
      // fd 3, never child.close: the child itself is waiting for this response.
      if (!done) {
        let timer;
        await Promise.race([ended, new Promise(resolve => { timer = setTimeout(resolve, 100); })]);
        clearTimeout(timer);
      }
      if (discarded || !items.length) return null;
      const meta = {
        schema:'statflobot.selector.v1',
        attempt: ['1st','2nd','3rd'].includes(attempt) ? attempt : null,
        everyone: typeof everyone === 'boolean' ? everyone : null,
        platform: process.platform,
        version: typeof version === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,5}$/.test(version) ? version : 'unknown',
      };
      // Leave room for server-generated summaries. Prioritize the last failed
      // check, its context and dispatched actions, then other distinct issues.
      const lastIssue = items.findLastIndex(i => failures.has(i.event.transition));
      const priority = (item,i) => {
        if (i === lastIssue || i === items.length - 1) return 6;
        if (lastIssue >= 0 && Math.abs(i - lastIssue) === 1) return 5;
        if (item.event.operation === 'failure' || item.event.transition === 'blocked') return 4;
        if (item.event.dispatched || ['receipt','acceptance'].includes(item.event.operation)) return 3;
        return failures.has(item.event.transition) ? 2 : 1;
      };
      const ranked = items.map((item,i) => ({ ...item, rank:priority(item,i) }))
        .sort((a,b) => b.rank - a.rank || b.event.step - a.event.step);
      let remaining = 126 * 1024;
      const events = [];
      for (const {event,size} of ranked) {
        // Keep the reason even for unusually large snapshots. Missing
        // snapshots are unknown evidence, never a claim of zero matches.
        const compact = size + 420 > remaining;
        const row = compact ? { ...event, before:null, after:null } : event;
        const cost = (compact ? Buffer.byteLength(JSON.stringify(row)) : size) + 420;
        if (cost > remaining) continue;
        remaining -= cost;
        events.push(row);
      }
      events.sort((a,b) => a.step - b.step);
      const lost = Math.max(dropped + items.length - events.length, lastStep - events.length);
      return events.length ? { ...meta, events, dropped: lost } : null;
    },
    discard() {
      discarded = true;
      frame.fill(0);
      items.length = 0;
      end();
    },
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

module.exports = { prepareCapture, importHandler };
