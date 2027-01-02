'use strict';

// Serialized into both Playwright and Electron. The page keeps a short-lived
// binding between a verified Apply action and its results. Never log, persist,
// or export DOM references, filter text, or card keys.
function inspectSmartList({ selectors: s, label, action = 'read', revision, index, key }, trace) {
  const visible = el => {
    if (!el?.isConnected || !el.getClientRects().length || el.closest('[hidden],[aria-hidden="true"],[inert]')) return false;
    const style = getComputedStyle(el);
    if (style.visibility !== 'visible' || !el.getBoundingClientRect().width || !el.getBoundingClientRect().height) return false;
    for (let p = el; p; p = p.parentElement) if (getComputedStyle(p).opacity === '0') return false;
    return true;
  };
  const all = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(visible);
  const norm = t => (t || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const text = el => norm(el.innerText);
  const slot = Symbol.for('statflobot.smartlist.probe');
  const record = document[slot] ??= { seq: 0 };
  const stop = (reason, state = 'unknown') => {
    record.last = null;
    if (state === 'auth' || reason === 'tab_inactive' || reason === 'missing_panel' || state === 'mismatch') {
      record.binding = null;
      // During Apply, old results can briefly show the previous filter.
      // Do not forget the stale baseline while waiting for them to change.
      if (state === 'auth' || reason === 'tab_inactive') record.pending = null;
    }
    return { state, reason };
  };
  const exact = (els, value) => els.filter(el => text(el) === norm(value));
  const ready = el => visible(el) && !el.matches(':disabled,[aria-disabled="true"]') &&
    !el.closest('[aria-disabled="true"]') && getComputedStyle(el).pointerEvents !== 'none';
  const hit = el => {
    const box = el.getBoundingClientRect();
    const target = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return !!target && el.contains(target);
  };
  if (all(document, 'input[type="password"],form#kc-form-login,form#okta-signin-form').length ||
      /^(?:login|sso|auth)\./i.test(location.hostname) || /(?:^|\.)okta\.com$/i.test(location.hostname) ||
      /\/(?:login|sign-in|signin|authorize|oauth2?|auth|sso|callback|signin-oidc)(?:\/|$)/i.test(location.pathname))
    return stop('auth_transition', 'auth');
  if (document.readyState === 'loading') return stop('loading', 'loading');
  // An ID-less card may be clicked while the previous composer is still
  // interactive. Replacing the textarea itself does not prove a new owner.
  const threadOwner = allowProfile => {
    let fields = all(document, '#message-input,' + s.messageInput +
      ',textarea[placeholder*="reply" i],input[placeholder*="message" i]');
    if (!fields.length && allowProfile) {
      fields = all(document, 'a,button,[aria-label="View Account"]').filter(el =>
        !el.closest(s.smartListCard) && (text(el) === 'view account' || el.getAttribute('aria-label') === 'View Account'));
    }
    if (!fields.length) return null;
    if (fields.length !== 1) return {};
    const attr = name => fields[0].closest('[' + name + ']')?.getAttribute(name)?.trim() || '';
    return { account: attr('data-account-id'), contact: attr('data-contact-id') };
  };
  if (action === 'thread') {
    const before = record.transition;
    const target = threadOwner(true);
    if (before?.revision !== revision || !target) return { state: 'waiting' };
    const compared = ['account', 'contact'].filter(k => before[k] && target[k]);
    if (!compared.length || compared.some(k => before[k] === target[k])) return { state: 'waiting' };
    return { state: 'changed', target };
  }
  const tabs = all(document, s.smartListsTab);
  const tab = tabs[0];
  if (tabs.length !== 1 || tab.getAttribute('aria-selected') === 'false') return stop('tab_inactive');
  const selected = tab.getAttribute('aria-selected') === 'true' || tab.getAttribute('aria-current') === 'page' ||
    tab.getAttribute('data-state') === 'active';
  const controls = tab.getAttribute('aria-controls');
  const filters = all(document, s.slFilterButton);
  let panel, structural = false;
  if (controls) {
    panel = document.getElementById(controls);
  } else {
    const panels = all(document, '[role="tabpanel"]').filter(p =>
      p.getAttribute('aria-labelledby') ? !!tab.id && p.getAttribute('aria-labelledby').split(/\s+/).includes(tab.id)
        : filters.some(f => p.contains(f)));
    if (panels.length === 1) panel = panels[0];
    // A card plus this specific filter in a single Smart Lists sidebar is
    // evidence for populated results only. Never infer empty from a shell.
    if (!panel && !panels.length && filters.length === 1 && !filters[0].closest('[role="tabpanel"]')) {
      for (let p = filters[0].parentElement; p && p !== document.body; p = p.parentElement) {
        if (all(p, s.smartListCard).some(c => !c.closest('[role="tabpanel"]'))) {
          panel = p;
          structural = true;
          break;
        }
      }
    }
  }
  if (!visible(panel)) {
    if (action !== 'apply' || controls || filters.length !== 1) return stop('missing_panel');
    // An initially blank sidebar can have no result nodes before Apply.
    // Snapshot only: this element must never prove completion.
    panel = filters[0].parentElement;
  }
  if (action !== 'apply' && !selected && (!filters.some(f => panel.contains(f)) || !all(panel, s.smartListCard).length))
    return stop('tab_inactive');
  const belongs = el => !el.closest('[role="dialog"],[role="menu"],[role="listbox"],[role="search"],[role="log"],[data-testid="conversation-panel"]') &&
    (!el.closest('[role="tabpanel"]') || el.closest('[role="tabpanel"]') === panel);
  const inPanel = selector => all(panel, selector).filter(belongs);
  const cards = inPanel(s.smartListCard);
  const markers = inPanel('[role="status"],[data-testid*="empty" i],p').filter(el =>
    !el.closest('form,[role="search"],[data-testid^="smartlist-card-"],[data-testid="conversation-panel"],[role="log"]') &&
    /^(?:no (?:matching )?(?:results|accounts|contacts|conversations|clients|records)(?: found| to display| match (?:your|the) filters?)?|0 (?:matching )?(?:results|accounts|contacts|conversations|clients|records)(?: found)?)[.!]?$/.test(text(el)));
  const filter = all(document, s.nextActionFilterButton);
  const attempts = els => els
    .filter(el => !el.closest(s.smartListCard) && !el.querySelector('[role="option"]'))
    .flatMap(el => [text(el), norm(el.getAttribute('aria-label')), norm(el.getAttribute('aria-valuetext'))])
    .flatMap(t => t.match(/\b(?:1st|2nd|3rd) attempt\b/g) || []);
  const labels = attempts(inPanel('[aria-pressed="true"],[data-testid*="filter" i],[role="heading"],h1,h2,h3'));
  if (action !== 'apply' && labels.some(t => t !== norm(label))) return stop('filter_mismatch', 'mismatch');
  const verified = labels.includes(norm(label));
  // A persisted filter can leave the exact same rows after re-applying.
  // Only an explicit *applied* Next Action indicator in the selected panel
  // can authorize reusing them before the filter editor is opened.
  const activeFilter = !!(selected && !structural && cards.length &&
    !filter.length && verified && inPanel('[aria-pressed="true"],[data-testid*="filter" i],[role="heading"],h1,h2,h3')
      .some(el => !el.closest(s.smartListCard) && !el.closest('form') &&
        text(el) === 'next action: ' + norm(label)));
  const nodes = [...cards, ...markers];
  // The SPA can hydrate or drop identifiers after a Send. Keep every
  // available alias so a changed primary key cannot authorize a retry.
  const aliases = cards.map(el => {
    const keys = [];
    for (const attr of ['data-account-id', 'data-contact-id', 'data-conversation-id']) {
      const id = el.getAttribute(attr)?.trim();
      if (id) keys.push(attr + ':' + id);
    }
    const name = norm((el.innerText || '').trim().split('\n')[0]);
    if (name) keys.push(name);
    return keys;
  });
  const names = aliases.map(keys => keys[0] || '');
  // A changing preview, relative timestamp or sort order on the old list
  // cannot prove Apply finished. Keep the full text for click stability.
  const membership = () => JSON.stringify([...names].sort());
  const identity = JSON.stringify(aliases);
  const same = snapshot => snapshot?.panel === panel && snapshot.nodes.length === nodes.length &&
    identity === snapshot.identity && activeFilter === snapshot.activeFilter &&
    nodes.every((n, i) => n === snapshot.nodes[i] && text(n) === snapshot.texts[i]);
  const snapshot = () => ({ panel, nodes, texts: nodes.map(text), identity, activeFilter });
  const apply = exact(all(document, 'button[data-testid="btn"]'), 'apply');
  if (action === 'apply') {
    trace?.(apply.length === 1 ? apply[0] : null, panel, 'button[data-testid="btn"]', apply);
    if (filter.length !== 1 || apply.length !== 1 || !ready(apply[0])) return stop('filter_unverified');
    const field = filter[0];
    const scope = field.closest('form,[role="dialog"],[role="group"]');
    if (scope && !scope.contains(apply[0])) return stop('filter_unverified');
    const options = document.getElementById(field.getAttribute('aria-controls'));
    const chosen = options && visible(options) ? all(options, '[role="option"][aria-selected="true"]') : [];
    const selection = attempts([field, ...chosen]);
    if (!selection.length || selection.some(t => t !== norm(label)))
      return stop('filter_unverified');
    const btn = apply[0];
    btn.scrollIntoView({ block: 'nearest' });
    if (!hit(btn)) return stop('filter_unverified');
    record.pending = { ...snapshot(), label, membership: membership() };
    record.binding = record.last = null;
    btn.click();
    return { state: 'applied' };
  }
  const pending = record.pending;
  if (panel.closest('[aria-busy="true"]') ||
      inPanel('[aria-busy="true"],[role="progressbar"],progress,[data-testid*="spinner" i],[data-testid*="loading" i],.spinner,.loading').length ||
      inPanel('[role="status"]').some(el => /^loading\b/.test(text(el)))) {
    return stop('loading', 'loading');
  }
  if (apply.length && filter.length) return stop('loading', 'loading');
  if (pending && (pending.label !== label || same(pending) ||
      (cards.length && pending.membership === membership())))
    return stop('stale');
  // Never read an arbitrary message preview as a filter label.
  const cardLabels = cards.map(el => el.innerText.split('\n').map(norm)
    .filter(t => /^(?:1st|2nd|3rd) attempt$/.test(t)));
  if (cardLabels.some(ls => ls.some(l => l !== norm(label)))) return stop('filter_mismatch', 'mismatch');
  const bound = record.binding?.panel === panel && record.binding?.label === label && record.binding?.tab === tab &&
    (!record.binding.visibleFilter || verified);
  if (!verified && !pending && !bound && !(cards.length && cardLabels.every(ls => ls.includes(norm(label)))))
    return stop('filter_unverified');
  if (cards.length && markers.length) return stop('conflict');
  if (!cards.length && (structural || !selected || !markers.length)) return stop('no_empty_proof');
  if (!same(record.last) || record.last.label !== label) {
    if (action !== 'read') return stop('card_changed');
    record.last = { ...snapshot(), label, revision: ++record.seq };
  }
  const current = record.last.revision;
  if (action === 'click' || action === 'names') {
    if (action === 'click') trace?.(cards[index], panel, s.smartListCard, cards);
    if (current !== revision || !cards.length) return stop('card_changed');
    if (action === 'names') return { state: 'populated', names, aliases };
    const el = cards[index];
    if (!key || names[index] !== key || !ready(el)) return stop('card_changed');
    el.scrollIntoView({ block: 'nearest' });
    if (!same(record.last) || !ready(el) || !hit(el)) return stop('card_changed');
    const target = {
      account: el.getAttribute('data-account-id')?.trim() || '',
      contact: el.getAttribute('data-contact-id')?.trim() || '',
    };
    const before = !target.account && !target.contact && threadOwner(false);
    record.transition = before ? { ...before, revision } : null;
    el.click();
    return { state: 'clicked', target, aliases: aliases[index], checkThread: !!before };
  }
  if (action === 'settle') {
    trace?.(null, panel, s.smartListCard, cards);
    if (current !== revision) return stop('unstable');
    if (pending || verified) record.binding = { panel, label, tab, visibleFilter: verified };
    record.pending = null;
  }
  const state = cards.length ? 'populated' : 'empty';
  return { state, reason: state, count: cards.length, revision: current, activeFilter: activeFilter && !pending };
}

module.exports = { inspectSmartList };
