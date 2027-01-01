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
function inspectSend(dispatch) {
  const destination = dispatch?.destination;
  if (dispatch?.premade === true) dispatch = true;
  // Each embedded evaluation has a fresh JS closure, but shares the same
  // document. Keep no account/draft data, and don't keep detached nodes alive.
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
    if (dispatch === 'probe') return { sendingActive, sendBtnDisabled };
    return sendBtnDisabled ? 'accepted' : 'unknown';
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
  if (dispatch && !dispatch.probeOnly) delete document[pending];
  const binding = dispatch?.wizard && document[Symbol.for('statflobot.wizard')];
  const required = binding && binding.selector === dispatch.wizard && binding.panel.deref();
  if (dispatch?.wizard && !required?.isConnected) return 'scope-lost';
  if (dispatch?.probeOnly) dispatch = false;
  const readyPanel = Symbol.for('statflobot.ready-panel');
  if (!dispatch) delete document[readyPanel];
  const custom = dispatch && dispatch !== true && !dispatch.wizard;
  if (custom && (!dispatch.composerSelector || typeof dispatch.expectedText !== 'string' ||
      !dispatch.expectedText.trim())) return 'mismatch';

  if (restriction) return restriction === 'blocked' ? 'disabled' : restriction;

  // The predicate is serialized: match the SMS fields used by probeComposer
  // even on a read-only poll, where no selector argument is provided.
  const inputSelector = custom ? dispatch.composerSelector :
    '#message-input, textarea[placeholder*="message" i], textarea[placeholder*="reply" i], ' +
    'textarea.message-compose, input[placeholder*="message" i], ' +
    '[data-testid="inline-field"][contenteditable="true"], div[contenteditable="true"][data-placeholder]';
  const fields = Array.from(document.querySelectorAll(inputSelector)).filter(el => isVisible(el) &&
    (el.matches('textarea, input[type="text"], input:not([type])') || el.isContentEditable));
  if (fields.length > 1) return custom ? 'mismatch' : 'ambiguous';
  const field = fields[0];
  if (field && disabled(field)) return custom ? 'mismatch' : 'disabled';
  if (custom && (!field || (field.isContentEditable ? field.textContent : field.value) !==
      dispatch.expectedText.replace(/\r\n?/g, '\n'))) return 'mismatch';

  // Prefer the verified input's own form or composer. A generic exact-text
  // button is eligible only inside that control group, never page-wide.
  const composer = '[data-testid="message-compose"], [data-testid="compose-area"], ' +
    '[data-testid="composer"], [data-testid="message-composer"], [data-statflobot-chat-scope], .message-composer, .chat-composer';
  const group = 'form, [role="form"], ' + composer;
  const boundary = 'nav, aside, header, dialog, [role="menu"], [role="toolbar"], ' + panel;
  // The editor and action bar can live in sibling wrappers in the same
  // conversation. Never widen a search to an arbitrary page ancestor.
  // The temporary wizard marker is removed after Next. Use the same
  // bound element for its sibling editor and action bar during rechecks.
  const nearest = field?.closest(group);
  const scope = field && ((required && (!nearest || !required.contains(nearest)) ? required : nearest) ||
    field.closest('[data-testid="chat-view"], [data-testid="conversation-panel"]') || field.parentElement);
  // A verified premade can expose Send with no editable field. Preserve only
  // the existing explicit Statflo controls in that case, never generic buttons.
  const wizard = required || document.querySelector('[data-statflobot-chat-scope]');
  if (wizard && field && !wizard.contains(field)) return 'missing';
  const selector = scope || wizard
    ? 'button, [role="button"], input[type="submit"], input[type="button"]'
    : 'button[data-testid="btn"], button[aria-label="Send" i], button[aria-label="Send message" i]';
  const exact = value => /^send(?: message)?$/i.test((value || '').replace(/\s+/g, ' ').trim());
  const buttons = Array.from((scope || wizard || document).querySelectorAll(selector)).filter(el => {
    if (el.matches('a[href], [role="link"]')) return false;
    if (scope) {
      if (scope === document.body && el.parentElement !== scope) return false;
      if (el.closest(boundary) !== field.closest(boundary)) return false;
      if (el.closest(group) !== field.closest(group) || (el.form && el.form !== field.form)) return false;
    }
    if (wizard && !wizard.contains(el)) return false;
    if (!scope && !wizard && el.closest('form, [role="form"], ' + boundary) &&
        !el.closest(composer + ', [data-testid="conversation-panel"], [data-testid="chat-view"]')) return false;
    const label = el.getAttribute('aria-label');
    const text = el.matches('input') ? el.value : (el.innerText ?? el.textContent);
    if (label && text?.trim() && /[a-z]/i.test(text) && !exact(text)) return false;
    return exact(label || text?.trim() || el.getAttribute('title'));
  });
  if (!buttons.length) return 'missing';
  const visible = buttons.filter(isVisible);
  if (!visible.length) return 'hidden';
  if (visible.length > 1) return 'ambiguous';
  const button = visible[0];
  if (disabled(button)) return 'disabled';

  // Polling and dispatch do the same hit test. Do not force an obscured click.
  const rect = button.getBoundingClientRect();
  const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
  if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
    // Never click during scroll. A fresh poll must still pass all checks.
    button.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    return 'hidden';
  }
  const target = document.elementFromPoint(x, y);
  if (!target || !button.contains(target)) return 'hidden';
  const root = button.closest(panel) || scope || button.parentElement;
  const container = scope || button.closest(group) || root;
  const identity = container === document.body ? button : container;
  if (!dispatch) {
    document[readyPanel] = new WeakRef(identity);
  } else {
    // The same template may be present in another conversation.
    if ((custom || dispatch === true) && document[readyPanel]?.deref() !== identity) return 'scope-lost';
    // A SPA can reuse the same form and draft for a different recipient. Check
    // the live bindings in the dispatch task, without persisting any identifiers.
    if (destination) {
      if (destination.url !== document.location.href) return 'scope-lost';
      for (const el of [field, button].filter(Boolean)) {
        const attr = name => el.closest('[' + name + ']')?.getAttribute(name);
        const account = attr('data-account-id'), contact = attr('data-contact-id');
        const required = el === (field || button) && destination.required;
        if ((required?.account && !account) || (required?.contact && !contact)) return 'scope-lost';
        if ((account && destination.account && account !== destination.account) ||
            (contact && destination.contact && contact !== destination.contact)) return 'scope-lost';
        let numberPresent = false;
        for (const name of ['data-phone', 'data-phone-number', 'data-number', 'data-to']) {
          const value = attr(name);
          if (value) numberPresent = true;
          if (value && destination.number &&
              value.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '') !== destination.number) return 'scope-lost';
        }
        if (required?.number && !numberPresent) return 'scope-lost';
      }
    }
    delete document[readyPanel];
    document[pending] = {
      button: new WeakRef(button),
      panel: new WeakRef(root),
      previous: new WeakSet(sending(root)),
    };
    button.click();
  }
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
