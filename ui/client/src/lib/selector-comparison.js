const missed = event => event.transition === 'blocked' || event.transition === 'not_observed';
const uncertain = event => event.transition === 'unknown' ||
  (event.followUp && event.followUp.transition !== 'observed');

// Counts describe the retained checks, not customers, successful sends or
// terminal failures. Only the validated follow-up can link a click to a signal.
export function summarizeChecks(events) {
  const firstMiss = events.findIndex(missed);
  const focus = firstMiss >= 0 ? firstMiss : events.findIndex(uncertain);
  const clicks = events.filter(event => event.action === 'send' &&
    event.operation === 'dispatch' && event.dispatched === true);
  return {
    focus,
    blocked: events.filter(event => event.transition === 'blocked').length,
    notObserved: events.filter(event => event.transition === 'not_observed').length,
    uncertain: events.filter(uncertain).length,
    sendClicks: clicks.length,
    linkedSignals: clicks.filter(({ followUp }) => followUp?.expected === 'send_acceptance' &&
      followUp.transition === 'observed' && followUp.reason === 'accepted').length,
  };
}

// Compare within this bundle only. Prefer the same selector, then operation,
// then comparable snapshots. Distance breaks ties; IDs are local to a snapshot.
// null: no comparison needed. -1: comparison needed but no observed reference.
export function referenceStep(events, index, phase) {
  const check = events[index];
  if (!check || !(missed(check) || uncertain(check))) return null;
  let best = -1, rank = -1;
  events.forEach((candidate, i) => {
    if (i === index || candidate.action !== check.action || missed(candidate) || uncertain(candidate)) return;
    const observed = candidate.transition === 'observed' ||
      (candidate.dispatched === true && candidate.followUp?.transition === 'observed');
    if (!observed) return;
    const score = (candidate.selector === check.selector ? 8 : 0) +
      (candidate.operation === check.operation ? 4 : 0) +
      (candidate[phase] ? 2 : candidate.before || candidate.after ? 1 : 0);
    if (score > rank || (score === rank && Math.abs(candidate.step - check.step) < Math.abs(events[best].step - check.step))) {
      best = i;
      rank = score;
    }
  });
  return best;
}

// The local overlay selects record IDs, never DOM nodes or browser actions.
// Counts come from the original scope; missing nodes in a bounded sample
// cannot be used to conclude that an unverified locator is unique.
export function compareSelection(event, phase, intendedId) {
  const snap = ['before', 'after'].includes(phase) && event?.[phase];
  if (!snap || !snap.candidates.includes(intendedId)) throw Error('Select a captured control');
  const intended = snap.nodes.find(n => n.id === intendedId);
  if (!intended) throw Error('Control not captured');
  const chosen = snap.nodes.find(n => n.id === snap.selected) || null;
  const verdict = !chosen ? 'No bot target was established'
    : chosen.id === intended.id ? 'Same control in this snapshot'
    : 'Different controls in this snapshot';
  return {
    step:event.step, phase, chosen, intended, verdict, source:'owner_hypothesis', verified:false,
    selectors:intended.hints.map(h => ({
      selector:h.selector, scopeCount:h.scopeCount, documentCount:h.documentCount,
      limited:h.limited || snap.limited, verified:false,
    })),
  };
}
