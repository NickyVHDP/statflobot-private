'use strict';

const s = require('./selectors');
const { PAGE_CHECKS, PAGE_POINTS, validPageSample } = require('./diagnostic-privacy');

// These are CSS constants, not the full bot config (which includes messages).
// The renderer compares fixed selector families. Never return attribute values,
// page text, markup, URLs, geometry, DOM handles, counts or exception details.
const known = Object.freeze({
  editor: s.messageInput, starter: s.chatStarterButton, sms: s.smsButton,
  nav: s.smartListsNav, conversations: s.conversationsNav, tab: s.smartListsTab,
  filter: s.slFilterButton, next: s.nextActionFilterButton, cards: s.smartListCard,
  status: s.statusDropdown, apply: s.statusFilterApplyButton, accounts: s.clientNameLink,
  interaction: s.customerInteractionDropdown, outcome: s.outcomeDropdown,
  channel: s.dncAllChannelsRadio, note: s.activityNoteTextarea, save: s.activityConfirmButton,
});

// Self-contained: both Playwright and the Electron bridge serialize this function.
function inspectStructure({ stage, fields, origin, known: k }) {
  try {
    if (location.origin !== origin || !/^\/(?:accounts|t\/conversations)(?:\/|$)/.test(location.pathname) ||
        /(?:^|[?&#])(?:code|state|session_state|access_token|id_token|error)=/i.test(location.search + location.hash) ||
        document.querySelector('input[type=password],input[autocomplete=username],input[autocomplete=one-time-code],form#kc-form-login,form#okta-signin-form')) return null;

    const busy = '[role="progressbar"],[aria-busy=true],[data-testid*="loading" i],.spinner,.dataTables_processing,.dt-processing';
    const dialog = 'dialog[open],[role=dialog],[role=alertdialog]';
    const chat = '[data-testid="conversation-panel"],[data-testid="chat-view"]';
    const composer = '[data-testid="message-compose"],[data-testid="compose-area"],[data-testid="composer"],' +
      '[data-testid="message-composer"],[data-statflobot-chat-scope],.message-composer,.chat-composer';
    const form = 'form,[role=form],' + composer;
    const button = 'button,[role=button],input[type=submit],input[type=button]';
    const rows = '[data-phone-row],.phone-row,.phone-number-row,[data-testid="phone-row"]';
    const send = ':is(' + button + '):is([aria-label="Send" i],[aria-label="Send message" i],[title="Send" i],[title="Send message" i])';
    const status = stage === 'status';
    const selectors = {
      busy, dialog, chat, rows, send, frame: 'iframe',
      modalActions: ':is(' + dialog + ') :is(' + button + ')',
      view: ':is(a,button,[role=button]):is([aria-label="View Account" i],[title="View Account" i])',
      sms: k.sms,
      altSms: ':is(' + button + ',a):is([aria-label="SMS" i],[title="SMS" i],[aria-label="Text message" i],.row-icon-sms):not(' + k.sms + ')',
      rowActions: ':is(' + rows + ') :is(' + button + ')',
      editor: k.editor, starter: k.starter,
      alternative: ':is(' + chat + ',' + composer + ',form) :is(textarea,input[type=text],[role=textbox],[contenteditable=true]):not(:is(' + k.editor + ', ' + k.note + '))',
      rich: ':is(' + chat + ',' + composer + ',form) :is([contenteditable=true],[role=textbox]:not(input,textarea))',
      group: send, actions: button, submit: 'button[type=submit],input[type=submit]',
      icon: ':is(' + button + '):has(svg,[role=img],img)',
      nav: stage === 'list' ? k.conversations : k.nav,
      tab: k.tab, selected: k.tab + '[aria-selected=true]', panel: '[role=tabpanel]',
      filter: status ? k.status : k.filter, next: k.next, apply: k.apply,
      cards: status ? k.accounts : k.cards,
      empty: status ? 'table td.dataTables_empty,table td.dt-empty' : '[data-testid*="empty" i]',
      grid: 'table,[role=grid],[role=table],[role=list],[role=feed]',
      interaction: k.interaction, outcome: k.outcome, channel: k.channel, note: k.note, save: k.save,
      native: 'select', custom: '[role=combobox],[role=listbox],[aria-haspopup=listbox]',
      options: status ? k.status + ' option' : ':is(' + k.interaction + ',' + k.outcome + ') option',
    };
    const stateOf = (el, checkHit) => {
      if (!el.isConnected || !el.getClientRects().length ||
          el.closest('[hidden],[aria-hidden=true]') || getComputedStyle(el).visibility !== 'visible' ||
          el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return 'hidden';
      if (el.closest(':disabled,[aria-disabled=true],.disabled,[inert],[readonly]')) return 'disabled';
      const { left, top, width, height } = el.getBoundingClientRect();
      if (!width || !height) return 'hidden';
      const x = left + width / 2, y = top + height / 2;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return 'offscreen';
      if (checkHit && !el.contains(document.elementFromPoint(x, y))) return 'covered';
      return 'visible';
    };
    const groupFields = new Set(['group', 'actions', 'submit', 'icon']);
    const passive = new Set(['busy', 'dialog', 'frame', 'rows', 'panel', 'empty', 'grid', 'chat']);
    let editorGroup;
    return fields.map(field => {
      if (field === 'form') return editorGroup ? 'present' : editorGroup === null ? 'absent' : 'unknown';
      const root = groupFields.has(field) ? editorGroup : document;
      if (!root) return 'unknown';
      const matches = root.querySelectorAll(selectors[field]);
      if (matches.length > 24) return 'limited';
      // Native options need not have layout boxes until opened. Presence
      // alone is useful, but never inspect which item was selected or its text.
      if (field === 'options') return !matches.length ? 'absent' : matches.length > 1 ? 'multiple' : 'present';
      const controls = Array.from(matches).filter(el =>
        !el.closest('[role=log],[role=note],[data-testid="message-bubble"],[data-testid="message-history"]'));
      if (!controls.length) return 'absent';
      const candidates = controls.map(el => ({ el, state: stateOf(el, !passive.has(field)) }))
        .filter(({ state }) => state !== 'hidden');
      if (!candidates.length) return 'hidden';
      if (candidates.length > 1) return 'multiple';
      const { el, state } = candidates[0];
      if (field === 'editor') editorGroup = el.closest(form);
      return state;
    });
  } catch {
    return null;
  }
}

// Rare, best-effort failure samples. One browser round trip per sample, no
// retries, no subscriptions and no waiting for layout changes. A slow bridge
// disables further checks for this page; a late result cannot be attributed
// to a later contact. No diagnostics are consulted by the decision path.
const budgets = new WeakMap();
async function recordStructure(page, point, logger, accountsUrl) {
  let timer;
  let budget;
  try {
    if (typeof point !== 'string' || !Object.hasOwn(PAGE_POINTS, point) ||
        !page?.evaluate || page.isClosed?.()) return;
    const stage = PAGE_POINTS[point];
    const url = new URL(accountsUrl);
    if (url.protocol !== 'https:') return;
    const current = budgets.get(page) || { samples: new Map(), pending: false, stopped: false };
    if (current.pending || current.stopped || (current.samples.get(stage) || 0) >= 2) return;
    budget = current;
    budgets.set(page, budget);
    budget.pending = true;
    budget.samples.set(stage, (budget.samples.get(stage) || 0) + 1);
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => { budget.stopped = true; resolve(null); }, 120);
    });
    const states = await Promise.race([timeout, page.evaluate(inspectStructure, {
      stage, fields: PAGE_CHECKS[stage], origin: url.origin, known,
    })]);
    if (validPageSample(stage, states)) {
      logger.info('[PAGE_STRUCTURE] ' + stage + ' ' + point + ' ' + states.join(' '));
    }
  } catch {
    // Evaluation errors, including any browser-provided text, stay private.
  } finally {
    clearTimeout(timer);
    if (budget) budget.pending = false;
  }
}

module.exports = { recordStructure };
