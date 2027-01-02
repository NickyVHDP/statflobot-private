'use strict';

// Serialized by both Playwright and the Electron bridge. These functions
// cannot close over Node helpers. Never return conversation text or HTML.
function controlState(el, kind) {
  if (!el || !el.isConnected) return 'missing';
  const rect = el.getBoundingClientRect();
  const style = el.ownerDocument.defaultView.getComputedStyle(el);
  if (!rect.width || !rect.height || style.display === 'none' ||
      style.visibility !== 'visible' || style.opacity === '0' ||
      el.closest('[hidden], [aria-hidden="true"]') ||
      el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return 'hidden';
  if (el.disabled || el.readOnly || el.matches(':disabled, .disabled') ||
      el.closest('[inert], [aria-disabled="true"]') || style.pointerEvents === 'none') return 'disabled';
  if (kind === 'composer' && !(el.matches('textarea, input[type="text"], input:not([type])') ||
      el.isContentEditable)) return 'disabled';
  if (kind === 'activate') {
    const hit = el.ownerDocument.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!hit || !el.contains(hit)) return 'hidden';
    el.click();
  }
  return 'ready';
}

// Do the final lookup and dispatch together. The desktop bridge normally
// resolves handles by *index* on each call, which can change on a re-render.
// A primary button, or the first generic wizard button, is NOT necessarily Send.
// All actions below run in the renderer: neither markup nor drafts enter diagnostics.
function inspectSend(dispatch, trace) {
  // Observe the exact branch already taken, not a second approximation of
  // it. Diagnostics must never change the result, look up a new target,
  // retain a value/label, or grant permission to send.
  function decision(result, gate) {
    try { trace?.guard?.(gate); } catch { /* optional */ }
    return result;
  }
  function excluded(reason) {
    try { trace?.exclude?.(reason); } catch { /* optional */ }
    return false;
  }
  const destination = dispatch?.destination;
  // Each embedded evaluation has a fresh JS closure, but shares the same
  // document. Only compare the draft in-page; never return or log its contents.
  const pending = Symbol.for('statflobot.pending-send');
  const isVisible = el => {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return el.isConnected && rect.width > 0 && rect.height > 0 &&
      style.visibility === 'visible' && style.display !== 'none' && style.opacity !== '0' &&
      !el.closest('[hidden], [aria-hidden="true"]') &&
      el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false;
  };
  const disabled = el => el.disabled || el.readOnly || el.matches(':disabled, .disabled') ||
    el.closest('[inert], [aria-disabled="true"]') || window.getComputedStyle(el).pointerEvents === 'none';

  // Snapshot positive sending signals in this conversation only. An old
  // sending indicator, a faded bubble, or an unrelated spinner is not a receipt.
  const panel = '[data-testid="chat-view"], [data-testid="conversation-panel"], [role="dialog"]';
  const sending = root => {
    if (!root?.isConnected || root === document.body) return [];
    const explicit = '[aria-label="Sending" i], [data-status="sending" i]';
    const statuses = root.querySelectorAll(explicit + ', [role="status"], [data-testid="sending"], [data-testid="message-status"]');
    return Array.from(statuses).filter(el => isVisible(el) &&
      el.closest(panel) === root.closest(panel) &&
      (el.matches(explicit) || /^sending(?:…|\.{3})?$/i.test(el.innerText?.trim() || '')));
  };
  if (dispatch === 'accepted' || dispatch === 'probe') {
    const receipt = document[pending];
    const sent = receipt?.button.deref();
    const sendBtnDisabled = !!(sent?.isConnected && (sent.disabled || sent.matches(':disabled, .disabled') ||
      sent.getAttribute('aria-disabled') === 'true'));
    const sendingActive = !!(dispatch === 'probe' && receipt &&
      sending(receipt.panel.deref()).some(el => !receipt.previous.has(el)));
    if (sendBtnDisabled || sendingActive) delete document[pending];
    trace?.(sent, receipt?.panel.deref());
    const receiptGate = sendingActive ? 'sending_indicator' : sendBtnDisabled ? 'clicked_button_disabled' : 'receipt_not_seen';
    if (dispatch === 'probe') return decision({ sendingActive, sendBtnDisabled }, receiptGate);
    return decision(sendBtnDisabled ? 'accepted' : 'unknown', receiptGate);
  }
  // One serialized predicate for composer waits, readiness and the final
  // atomic Send. A notice-only read must not clear an in-flight receipt.
  // A generic delay, system limit or Hold On alone is NOT recent contact.
  let restriction = '';
  const notices = document.querySelectorAll('[role="alert"], [role="alertdialog"], [data-testid="toast"], [data-testid="messaging-restriction"], [aria-live="assertive"], [role="dialog"], dialog[open]');
  for (const notice of notices) {
    if (!isVisible(notice) || notice.closest('[role="log"], [data-testid="message-bubble"], [contenteditable="true"]')) continue;
    // Never use a whole conversation dialog as the message-specific notice.
    if (notice.querySelector?.('[role="log"], [data-testid="message-bubble"], textarea, [contenteditable="true"]')) continue;
    const text = (notice.innerText || '').replace(/\s+/g, ' ').trim();
    if (/\b(?:do\s*not\s*contact|dnc|opted[ -]*out|has unsubscribed|unsubscribed from|has blocked (?:you|this number))\b/i.test(text)) {
      restriction = 'dnc';
      break;
    }
    const limit = /\b(?:send limit|daily limit|rate limit|too many messages|messaging (?:has been disabled|unavailable)|not available for messaging)\b/i.test(text);
    const recent = /\b(?:recently (?:contacted|messaged|texted)|(?:contacted|messaged|texted) (?:this (?:contact|number|customer)|them) (?:too )?recently|(?:messaged|texted|contacted|sent (?:a |another )?message) (?:[\w]+ ){0,3}too recently|already texted|contact again after|message again (?:after|on)|before you send more messages)\b/i.test(text);
    const wait = /\bwait(?: (?:for )?(?:\d+|a|one|another) (?:hours?|hrs?|minutes?|mins?|days?|while))? before (?:you (?:can )?)?(?:text(?:ing)?|messag(?:e|ing)|send(?:ing)? (?:another |a new |more |any more |a )?(?:message|text|sms)s?)\b/i.test(text);
    const again = /\b(?:can(?:not|['’]t)|unable to) (?:send (?:another |a new )?(?:message|text)|message (?:them|this (?:number|contact)) again) (?:until|for)\b/i.test(text);
    if (!limit && (recent || wait || again)) restriction = 'cooldown';
    else if (!restriction && (limit || /\b(?:hold on|too recently|must wait|wait until|waiting for a reply|wait before (?:messaging|sending|texting)|cooldown)\b/i.test(text))) restriction = 'blocked';
  }
  if (dispatch === 'notice') return restriction;
  const action = dispatch?.action;
  const opening = action === 'top' || action === 'starter';
  const selecting = !!action && action !== 'duplicate';
  const wizardId = dispatch?.wizard;
  const readyPanel = Symbol.for('statflobot.ready-panel');
  const wizardKey = Symbol.for('statflobot.wizard');
  const probing = !dispatch || !!dispatch.probeOnly;
  const custom = !probing && dispatch !== true && !dispatch.premade && !wizardId;
  if (custom && (!dispatch.composerSelector || typeof dispatch.expectedText !== 'string' ||
      !dispatch.expectedText.trim())) return decision('mismatch', 'draft_mismatch');
  if (!probing) delete document[pending];
  if (probing && !wizardId && !action) delete document[readyPanel];
  if (restriction) return decision(restriction === 'blocked' ? 'disabled' : restriction, 'restricted');

  const composer = '[data-testid="message-compose"], [data-testid="compose-area"], ' +
    '[data-testid="composer"], [data-testid="message-composer"], .message-composer, .chat-composer';
  const group = 'form, [role="form"], ' + composer;
  const boundary = 'nav, aside, header, dialog, [role="menu"], [role="toolbar"], ' + panel;
  const owner = el => el.closest(panel) || el.closest(group) || el.parentElement;
  const attr = (el, key) => el.closest('[' + key + ']')?.getAttribute(key) || '';
  const currentUrl = document.location?.href;
  const origin = destination?.smsToken && document[Symbol.for('statflobot.sms-origin')];
  if (destination?.smsToken && origin?.token !== destination.smsToken) return decision('scope-lost', 'line_changed');
  if (destination?.url && destination.url !== currentUrl) return decision('scope-lost', 'route_changed');
  if (destination?.account && currentUrl) {
    const route = new URL(currentUrl);
    const id = route.pathname.match(/\/accounts\/([^/]+)/i)?.[1] ||
      route.searchParams.get('account_id') || route.searchParams.get('accountId') ||
      (route.pathname === '/accounts' && route.searchParams.get('client'));
    if (id && id !== destination.account) return decision('scope-lost', 'route_changed');
  }

  // Conflicting attributes always veto a target. Missing metadata alone can
  // never choose one of two conversations. Recheck at the click boundary.
  function recipient(el) {
    const numbers = ['data-phone', 'data-phone-number', 'data-number', 'data-to']
      .map(key => attr(el, key)).filter(Boolean).map(value => value.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''));
    if (new Set(numbers).size > 1) return null;
    return { account: attr(el, 'data-account-id'), contact: attr(el, 'data-contact-id'),
      line: attr(el, 'data-line-id'), number: numbers[0] || '' };
  }
  function matchesRecipient(el, requireAttributes = false) {
    const facts = recipient(el);
    return facts && Object.entries(facts).every(([key, value]) =>
      (!requireAttributes || !destination?.required?.[key] || value) &&
      (!value || ((!destination?.[key] || destination[key] === value) &&
                  (!binding?.facts[key] || binding.facts[key] === value))));
  }
  // Recipient facts seen on a temporary step must survive the remount,
  // even when the outer conversation and the original line lack labels.
  function preservesRecipient(el, other) {
    const facts = recipient(el), peer = other && recipient(other);
    return facts && Object.entries(facts).every(([key, value]) =>
      (!value || !peer?.[key] || peer[key] === value) &&
      (!binding?.facts[key] || binding.facts[key] === (value || peer?.[key])));
  }
  function pin(el) {
    if (!el || el === document) return candidate => candidate === el;
    const ref = new WeakRef(el);
    const keys = ['data-account-id', 'data-contact-id', 'data-line-id', 'data-phone', 'data-phone-number', 'data-number', 'data-to'];
    const values = keys.map(key => attr(el, key));
    return candidate => candidate?.isConnected && ref.deref() === candidate &&
      keys.every((key, i) => attr(candidate, key) === values[i]);
  }

  const binding = !opening && wizardId ? document[wizardKey] : null;
  const required = binding && binding.id === wizardId && binding.panel.deref();
  if (!opening && wizardId && (!required?.isConnected || !binding.matches(required) ||
      binding.url !== currentUrl || !matchesRecipient(required))) return decision('scope-lost', 'panel_changed');

  // Resolve the chooser *and* its click in one renderer task. The desktop
  // adapter's selector/index handles may resolve to a different node on reuse.
  // The wizard contents can remount; its original conversation may not.
  const within = el => !required || (required.contains(el) &&
    el.closest(panel) === required.closest(panel));
  const fresh = el => !origin?.previous.has(el);
  function actionable(el) {
    if (disabled(el)) return decision('disabled', selecting ? 'wizard_control_disabled' : 'button_disabled');
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return decision('hidden', selecting ? 'wizard_control_offscreen' : 'button_offscreen');
    }
    const hit = document.elementFromPoint(x, y);
    return hit && el.contains(hit) ? 'ready' : decision('hidden', selecting ? 'wizard_control_covered' : 'button_covered');
  }
  const inputSelector = custom ? dispatch.composerSelector :
    '#message-input, textarea[placeholder*="message" i], textarea[placeholder*="reply" i], ' +
    'textarea.message-compose, input[placeholder*="message" i], ' +
    '[data-testid="inline-field"][contenteditable="true"], div[contenteditable="true"][data-placeholder]';
  const valueOf = el => el.isContentEditable ? el.textContent : el.value;
  const controlSelector = 'button, [role="button"], input[type="submit"], input[type="button"]';
  const exact = value => /^send(?: message)?$/i.test((value || '').replace(/\s+/g, ' ').trim());
  const sendLike = el => exact(el.getAttribute('aria-label')) || exact(el.getAttribute('title')) ||
    exact(el.matches('input') ? el.value : el.innerText ?? el.textContent);
  // A pre-existing card or Chat Starter in another thread must not
  // override a newly opened line or a restriction on the current thread.
  const candidate = el => isVisible(el) && fresh(el) && matchesRecipient(el) &&
    !el.closest('nav, aside, header, [role="menu"]');
  if (dispatch?.entry) {
    for (const [signal, selector] of Object.entries(dispatch.entry)) {
      const all = Array.from(document.querySelectorAll(selector));
      if (all.some(candidate)) {
        trace?.(null, null, selector, all, 'selected-entry');
        return signal;
      }
    }
  }
  if (selecting) {
    const choices = Array.from((required || document).querySelectorAll(dispatch.selector))
      .filter(el => within(el) && isVisible(el) && fresh(el));
    if (!choices.length) trace?.(null, required);
    if (!choices.length) return 'missing';
    const eligible = choices.filter(candidate);
    trace?.(eligible.length === 1 ? eligible[0] : null, required || (eligible.length === 1 ? owner(eligible[0]) : null),
      dispatch.selector, eligible);
    if (!eligible.length) return 'scope-lost';
    if (eligible.length !== 1) return decision('scope_ambiguous', 'competing_choices');
    const [choice] = eligible;
    const root = required || owner(choice);
    // Top and bottom can coexist in one thread. Their usual preference
    // order is never permission to choose between different recipients.
    if (opening && dispatch.alternative && Array.from(document.querySelectorAll(dispatch.alternative))
        .some(el => candidate(el) && owner(el) !== root)) return decision('scope_ambiguous', 'other_conversation');
    if (!root || root === document.body || !matchesRecipient(root) || !preservesRecipient(choice) ||
        sendLike(choice) || (choice.closest(controlSelector) && sendLike(choice.closest(controlSelector)))) return 'scope-lost';
    const state = actionable(choice);
    if (state !== 'ready') return state;
    delete document[readyPanel];
    if (opening) {
      const prior = new Set();
      for (const input of root.querySelectorAll(inputSelector)) {
        if (isVisible(input) && valueOf(input)?.trim()) prior.add(valueOf(input));
      }
      const hadSend = Array.from(root.querySelectorAll(controlSelector))
        .some(el => isVisible(el) && !disabled(el) && sendLike(el));
      document[wizardKey] = {
        id: wizardId, url: currentUrl, panel: new WeakRef(root), matches: pin(root), stale: value => prior.has(value),
        facts: recipient(choice), hadSend, top: action === 'top',
      };
    } else {
      binding.facts = recipient(choice);
    }
    choice.click();
    return 'activated';
  }

  // A second editor inside the selected conversation is still a conflict.
  // Never select an editor by focus, order, nonempty text or template match.
  let fields = Array.from((required || document).querySelectorAll(inputSelector)).filter(el =>
    within(el) && isVisible(el) && (el.matches('textarea, input[type="text"], input:not([type])') || el.isContentEditable));
  if (!required && fields.length > 1 && destination) {
    // For preloaded drafts, exclude stale/other conversations only if one
    // unique matching owner remains. Never split competitors within it.
    const owners = new Set(fields.filter(candidate).map(owner));
    if (owners.size === 1) fields = fields.filter(el => owners.has(owner(el)));
  }
  if (fields.length > 1) {
    trace?.(null, required || null, inputSelector, fields, 'scoped-editor');
    return decision('multiple_editors', 'competing_editors');
  }
  const [field] = fields;
  const rejectField = (reason, gate) => {
    trace?.(field, required || null, inputSelector, fields, 'scoped-editor');
    return decision(reason, gate);
  };
  if (field && (!matchesRecipient(field, true) || !fresh(field))) return rejectField('scope-lost', 'editor_identity');
  const previous = document[readyPanel];
  const pinned = previous && previous.id === wizardId && (!probing || wizardId);
  if (pinned && !previous.field(field)) return rejectField('scope-lost', 'editor_replaced');
  if (pinned && !previous.sameDraft(field && valueOf(field))) return rejectField(custom ? 'mismatch' : 'draft_changed', 'draft_changed');
  if (field && disabled(field)) return rejectField(custom ? 'mismatch' : 'disabled', 'editor_disabled');
  const draft = field && valueOf(field);
  if (custom && (!field || draft !== dispatch.expectedText.replace(/\r\n?/g, '\n'))) return rejectField('mismatch', 'draft_mismatch');
  if (!custom && field && !draft?.trim()) return rejectField('disabled', 'draft_empty');

  const nearest = field?.closest(group);
  const scope = field && ((required && (!nearest || !required.contains(nearest)) ? required : nearest) ||
    field.closest('[data-testid="chat-view"], [data-testid="conversation-panel"]') || field.parentElement);
  const wizard = required;
  const selector = scope || wizard
    ? controlSelector
    : 'button[data-testid="btn"], button[aria-label="Send" i], button[aria-label="Send message" i]';
  const buttons = Array.from((scope || wizard || document).querySelectorAll(selector)).filter(el => {
    if (el.matches('a[href], [role="link"]')) return excluded('link');
    // For an editorless top template retain the release's explicit-button
    // requirement; an arbitrary text-only action is not an SMS draft.
    if (!field && binding?.top && !el.matches('button[data-testid="btn"], button[aria-label="Send" i], button[aria-label="Send message" i]')) return excluded('non_explicit');
    if (scope) {
      if (scope === document.body && el.parentElement !== scope) return excluded('unrelated');
      if (el.closest(boundary) !== field.closest(boundary)) return excluded('boundary');
      if (el.closest(group) !== field.closest(group) || (el.form && el.form !== field.form)) return excluded('form');
    }
    if (wizard && (!within(el) || (!scope && el.closest(group) !== wizard.closest(group)))) return excluded('outside_wizard');
    if (!scope && wizard && el.closest(boundary) !== wizard.closest(boundary)) return excluded('boundary');
    if (!scope && !wizard && el.closest('form, [role="form"], ' + boundary) &&
        !el.closest(composer + ', [data-testid="conversation-panel"], [data-testid="chat-view"]')) return excluded('unrelated');
    const label = el.getAttribute('aria-label');
    const text = el.matches('input') ? el.value : (el.innerText ?? el.textContent);
    if (label && text?.trim() && /[a-z]/i.test(text) && !exact(text)) return excluded('conflicting_label');
    return exact(label || text?.trim() || el.getAttribute('title')) || excluded('other_label');
  });
  const visible = buttons.filter(isVisible);
  trace?.(visible.length === 1 ? visible[0] : null, scope || wizard || null, selector, buttons);
  if (!buttons.length) return decision('missing', 'no_matching_button');
  if (!visible.length) return decision('hidden', 'button_hidden');
  if (visible.length > 1) return decision('multiple_buttons', 'competing_buttons');
  const [button] = visible;
  if (!fresh(button) || !matchesRecipient(button, !field) || !preservesRecipient(button, field)) return decision('scope-lost', 'button_identity');
  const state = actionable(button);
  if (state !== 'ready') return state;
  if (binding && (field ? binding.stale(draft) : binding.hadSend)) return decision('draft_changed', 'draft_stale');
  const root = button.closest(panel) || wizard || scope || button.parentElement;
  const container = scope || button.closest(group) || root;
  const identity = container === document.body ? button : container;
  if (probing && action !== 'duplicate' && !(wizardId && previous?.id === wizardId)) {
    // Only a local comparison survives the probe. Nothing is serialized back
    // except a fixed state, and dispatch consumes the binding exactly once.
    document[readyPanel] = {
      id: wizardId, url: currentUrl, group: pin(identity), root: pin(root),
      field: pin(field), button: pin(button), sameDraft: value => value === draft,
    };
    return 'ready';
  }
  if (!previous || previous.id !== wizardId || previous.url !== currentUrl ||
      !previous.group(identity) || !previous.root(root) ||
      !previous.field(field) || !previous.button(button)) return decision('scope-lost', 'ready_target_changed');
  if (!previous.sameDraft(draft)) return decision('draft_changed', 'draft_changed');

  // Use the selected editor and conversation history, not another panel's
  // draft or the last outbound bubble on the entire page. Also recheck this
  // within the dispatch task to close the gap after a successful duplicate probe.
  if (!custom && draft && root?.querySelectorAll && (!probing || action === 'duplicate')) {
    // Without an explicit conversation, outbound history can be a sibling
    // of the form. Keep the existing page-wide duplicate veto in that case.
    const history = button.closest(panel) || document;
    const bubbles = history.querySelectorAll(
      '[class*="outbound"] [class*="text"], [class*="sent"] [class*="text"], ' +
      '[class*="message-out"] p, [class*="message-out"] span, [data-testid*="message-out"], ' +
      '[class*="my-message"] p, .message-content, [class*="outgoing"] [class*="body"]'
    );
    const historyRows = Array.from(bubbles).filter(el => el.closest(panel) === button.closest(panel));
    const normalize = text => (text || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const matches = el => el && normalize(el.textContent) === normalize(draft);
    if (matches(historyRows.at(-1))) return decision('duplicate', 'duplicate_history');
    if (history === document && matches(historyRows.filter(el =>
      el.closest(boundary) === button.closest(boundary)).at(-1))) return decision('duplicate', 'duplicate_history');
  }
  if (probing) return 'ready';
  delete document[readyPanel];
  delete document[wizardKey];
  document[pending] = {
    button: new WeakRef(button),
    panel: new WeakRef(root),
    previous: new WeakSet(sending(root)),
  };
  button.click();
  return 'ready';
}

async function readState(handle, kind) {
  try {
    return (await handle.evaluate(controlState, kind)) || 'missing';
  } catch {
    return 'missing'; // detached or unreadable, not an enabled control
  }
}

module.exports = { controlState, readState, inspectSend };
