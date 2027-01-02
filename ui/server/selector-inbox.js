'use strict';

// Trusted, per-worker channel. Only allowlisted complete events may be
// attached to that worker's authenticated run report, never stdout or sockets.
const MAX_LINE = 256 * 1024;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_EVENTS = 160;
// Reserve space for the cloud envelope, regenerated summaries and follow-ups.
const REPORT_BYTES = 126 * 1024;
const ROW_OVERHEAD = 420;
const failures = new Set(['not_observed', 'blocked', 'unknown']);
const cloudId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

// Rank the same way at both limits. A long run can overflow the worker
// inbox well before the report is requested. All indexes are rebuilt from
// the bounded, sanitized queue, not a history of every step in the run.
function rankEvidence(items) {
  const issues = new Map(), observed = new Map(), dispatched = new Map();
  const promote = (item, rank) => { if (item) item.rank = Math.max(item.rank, rank); };
  let lastIssue;
  for (const [i, item] of items.entries()) {
    const e = item.event;
    item.rank = i >= items.length - 12 ? 2 : 0;
    if (failures.has(e.transition)) {
      const key = [e.action, e.operation, e.selector, e.checkpoint, e.transition, e.reason, e.gate].join('|');
      // Prefer the latest complete example over a later partial repeat.
      const phases = Number(!!e.before) + Number(!!e.after);
      if (phases >= (issues.get(key)?.phases ?? 0)) {
        issues.set(key, { item, phases, good: observed.get(e.action), click: dispatched.get(e.action) });
      }
      lastIssue = i;
      promote(item, 3);
    }
    if (e.action && e.transition === 'observed') observed.set(e.action, item);
    if (e.dispatched) dispatched.set(e.action, item);
    if (e.dispatched || e.operation === 'receipt' || e.operation === 'acceptance') promote(item, 1);
  }
  // Keep baselines even before a problem occurs. An observation and a click
  // are different evidence; neither implies the operation was accepted.
  for (const item of observed.values()) promote(item, 4);
  for (const item of dispatched.values()) promote(item, 5);
  for (const { item, good, click } of issues.values()) {
    const e = item.event;
    promote(item, e.operation === 'failure' || e.transition === 'blocked' ? 9 : 8);
    promote(good, 7);
    promote(click, 7);
  }
  if (lastIssue !== undefined) {
    promote(items[lastIssue], 10);
    for (const offset of [-1, 1]) {
      const neighbour = items[lastIssue + offset];
      if (neighbour?.event.step === items[lastIssue].event.step + offset) promote(neighbour, 6);
    }
  }
  promote(items[0], 4);
  promote(items.at(-1), 6);
}

function packReport(items) {
  rankEvidence(items);
  const ranked = items.slice().sort((a, b) => b.rank - a.rank || b.event.step - a.event.step);
  const rows = new Map();
  let remaining = REPORT_BYTES;
  function keep(event, size = Buffer.byteLength(JSON.stringify(event))) {
    const cost = size + ROW_OVERHEAD;
    const extra = cost - (rows.get(event.step)?.cost || 0);
    if (extra > remaining) return false;
    remaining -= extra;
    rows.set(event.step, { event, cost });
    return true;
  }
  // Reserve about a quarter of the budget for representative reasons and
  // context before spending the rest on complete, unmodified snapshots.
  for (const { event, rank } of ranked) {
    if (rank < 4 || remaining <= REPORT_BYTES * 0.75) break;
    keep({ ...event, before: null, after: null });
  }
  for (const { event, size } of ranked) {
    if (keep(event, size)) continue;
    // If both phases cannot fit, retain one intact. Missing snapshots are
    // unknown evidence, never a claim of zero matches.
    if (event.before && event.after &&
        (keep({ ...event, after: null }) || keep({ ...event, before: null }))) continue;
    if (!rows.has(event.step)) keep({ ...event, before: null, after: null });
  }
  return items.flatMap(({ event }) => rows.get(event.step)?.event || []);
}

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
      // Keep both endpoints. Evict oldest first within the lowest tier.
      while (items.length > MAX_EVENTS || bytes > MAX_BYTES) {
        rankEvidence(items);
        let index = 1;
        for (let i = 2; i < items.length - 1; i++) {
          if (items[i].rank < items[index].rank) index = i;
        }
        bytes -= items.splice(index, 1)[0].size;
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
      const events = packReport(items);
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
