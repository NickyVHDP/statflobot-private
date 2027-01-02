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
