'use strict';
const { cleanEvent, buildBundle } = require('./selectorCodec.cjs');
const maxBytes = 128 * 1024;

// The service supplies the UUID, never the desktop. Rebuild the evidence on
// insert AND read, including all derived strings, local node IDs and hints.
function cleanRunEvidence(input, runId) {
  try {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(runId) ||
        input?.schema !== 'statflobot.selector.v1' || !Array.isArray(input.events) ||
        !input.events.length || input.events.length > 160 || !Number.isSafeInteger(input.dropped) ||
        input.dropped < 0 || input.dropped > 1e7 || Buffer.byteLength(JSON.stringify(input)) > maxBytes) return null;
    const events = [];
    let last = 0;
    for (const raw of input.events) {
      const event = cleanEvent(raw);
      if (!event || event.step <= last || (raw.before != null && !event.before) ||
          (raw.after != null && !event.after)) return null;
      last = event.step;
      events.push(event);
    }
    const { attempt, everyone, platform, version, dropped } = input;
    const bundle = buildBundle({ runId, localOnly:false, attempt, everyone, platform, version,
      dropped: Math.max(dropped, last - events.length), events });
    return Buffer.byteLength(JSON.stringify(bundle)) <= maxBytes ? bundle : null;
  } catch { return null; }
}
exports.cleanRunEvidence = cleanRunEvidence;
