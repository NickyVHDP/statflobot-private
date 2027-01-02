'use strict';

// All Channels is an account suppression policy for verified SMS opt-outs. Do not
// record a phone interaction or imply the customer asked to opt out of calls.
const NOTE = 'All lines marked opted out of SMS. All Channels suppression per operator policy. Calls not checked.';

// Serialized in both browser adapters. No DOM, identifiers or labels leave
// the page. Each stage is dispatched at most once, after two stable samples.
function activityStep({ step, account, tokens, controls: c, note, commit }, trace) {
  const all = selector => Array.from(document.querySelectorAll(selector));
  const visible = el => el?.isConnected && el.getClientRects().length &&
    getComputedStyle(el).visibility === 'visible' && !el.closest('[hidden],[aria-hidden="true"]') &&
    el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false;
  const text = el => (el?.innerText || '').trim().replace(/\s+/g, ' ');
  const owner = el => el?.closest('[data-account-id]');
  const notices = all('[role="status"],[role="alert"],[data-testid="toast"]');
  const stateKey = Symbol.for('statflobot.dnc-activity');
  const pending = document[stateKey];
  const run = pending?.token === tokens[0] ? pending : null;
  if (step === 'clear') {
    if (run) delete document[stateKey];
    return 'cleared';
  }
  if (step === 'receipt') {
    trace?.(null, run?.root, null, notices);
    // A closed dialog, a generic "Saved", a stale toast or a different
    // account is not proof of this save. Never retry a submitted form.
    if (!run?.submitted || location.href !== run.url || !run.root.isConnected ||
        all(c.interaction + ',' + c.save).some(visible) ||
        owner(run.root)?.dataset.accountId !== account || visible(run.form)) return 'wait';
    const fresh = notices.filter(el => visible(el) && !run.before.has(el) &&
      owner(el) === run.root && !el.closest('[role="log"],[contenteditable],[data-testid="message-bubble"]'));
    return fresh.length === 1 &&
      /^(?:DNC|do not contact) activity (?:successfully saved|saved(?: successfully)?)(?: for all channels)?[.!]?$/i.test(text(fresh[0]))
      ? 'saved' : 'wait';
  }

  const buttons = all(c.sms);
  const bindings = document[Symbol.for('statflobot.sms-lines')];
  const root = owner(buttons[0]);
  if (!root || root.dataset.accountId !== account || buttons.length !== tokens.length ||
      !buttons.every((btn, index) => {
        const bound = bindings?.get(btn);
        return owner(btn) === root && bound?.token === tokens[index] && bound.checkOptOut?.();
      })) return 'identity';
  const scope = bindings.get(buttons[0]).checkScope?.();
  if (!scope?.accountScope || scope.conflict || scope.busy || scope.reported !== tokens.length ||
      (run && (run.root !== root || run.url !== location.href || run.submitted))) return 'identity';
  if (all('[role="alert"],[role="alertdialog"],[aria-live="assertive"],[data-testid="toast"],[data-testid="messaging-restriction"],[aria-busy="true"],[role="progressbar"],' + c.composers)
      .some(visible)) return 'blocked';

  const usable = el => visible(el) && !el.matches(':disabled,.disabled,[readonly]') &&
    !el.closest('[aria-disabled="true"],[inert]') && getComputedStyle(el).pointerEvents !== 'none';
  const unique = selector => {
    const matches = all(selector);
    return matches.length === 1 ? matches[0] : null;
  };
  const st = run || (document[stateKey] = { token: tokens[0], root, url: location.href });
  const stable = el => {
    if (!usable(el)) return false;
    const r = el.getBoundingClientRect();
    const geom = [r.left, r.top, r.width, r.height].join(',');
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const ready = st.stage === step && st.control === el && st.geometry === geom && el.contains(hit);
    if (!ready && !commit) {
      st.stage = step;
      st.control = el;
      st.geometry = geom;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    return ready;
  };
  if (step === 'open') {
    if (all(c.interaction + ',' + c.outcome + ',' + c.save).length ||
        all('[role="dialog"],dialog[open]').some(visible) ||
        (root.innerText || '').includes(note)) return 'blocked';
    const triggers = all('button,[role="button"]').filter(el => owner(el) === root &&
      visible(el) && /^log an activity$/i.test(text(el)) &&
      !el.closest('[role="log"],[contenteditable],[data-testid="message-bubble"]'));
    trace?.(triggers.length === 1 ? triggers[0] : null, root, null, triggers);
    if (triggers.length !== 1 || !stable(triggers[0])) return 'wait';
    st.opened = true;
    triggers[0].click();
    return 'done';
  }

  if (!st.opened) return 'blocked';
  const interaction = unique(c.interaction);
  const form = interaction?.closest('form,[role="dialog"],dialog,.stfloCallWidget');
  if (trace) {
    const selector = step === 'channel' ? c.all : c[step];
    if (selector) trace(unique(selector), form || root, selector);
  }
  if (!form || !visible(form)) return 'wait';
  if (owner(form) !== root || (st.form && st.form !== form)) return 'identity';
  st.form = form;
  const member = el => usable(el) && form.contains(el) && owner(el) === root &&
    (!el.form || form.contains(el.form) || el.form === form);
  const option = (select, value, label) => {
    if (!member(select)) return false;
    const list = Array.from(select.options).filter(opt => opt.value === value);
    return list.length === 1 && label.test(list[0].label.trim()) &&
      !list[0].matches(':disabled,[hidden],[aria-disabled="true"]') &&
      !list[0].closest('optgroup:disabled,optgroup[hidden]');
  };
  const change = (el, value) => {
    if (!stable(el)) return 'wait';
    if (el.value === value) return 'done';
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'done';
  };
  if (!option(interaction, c.smsValue, /^(?:SMS|text message|SMS \(text message\))$/i)) return 'wait';
  if (step === 'interaction') return change(interaction, c.smsValue);
  if (interaction.value !== c.smsValue) return 'wait';
  const outcome = unique(c.outcome);
  if (!option(outcome, c.dncValue, /^(?:DNC|do not contact(?: \(DNC\))?)$/i)) return 'wait';
  if (step === 'outcome') return change(outcome, c.dncValue);
  if (outcome.value !== c.dncValue) return 'wait';
  const radio = unique(c.all);
  if (!member(radio) || radio.type !== 'radio' ||
      ![...Array.from(radio.labels, text), radio.getAttribute('aria-label')].some(v => /^all channels$/i.test(v))) return 'wait';
  if (step === 'channel') {
    if (!stable(radio)) return 'wait';
    if (!radio.checked) radio.click();
    return 'done';
  }
  if (!radio.checked) return 'wait';
  const field = unique(c.note);
  if (!member(field)) return 'wait';
  if (step === 'note') return field.value && field.value !== note ? 'blocked' : change(field, note);
  const save = unique(c.save);
  if (step !== 'save' || field.value !== note || !member(save) ||
      !/^save(?: activity)?$/i.test(text(save)) || !stable(save)) return 'wait';
  if (!commit) return 'ready';
  st.before = new WeakSet(notices);
  st.submitted = true;
  save.click();
  return 'submitted';
}

async function submitActivity(page, selectors, proof) {
  const options = { ...proof, note: NOTE, controls: {
    sms: selectors.smsButton, composers: selectors.messageInput,
    interaction: selectors.customerInteractionDropdown, outcome: selectors.outcomeDropdown,
    all: selectors.dncAllChannelsRadio, note: selectors.activityNoteTextarea,
    save: selectors.activityConfirmButton, smsValue: selectors.dncValues.customerInteractionValue,
    dncValue: selectors.dncValues.outcomeValue,
  } };
  let attempted = false;
  try {
    for (const step of ['open', 'interaction', 'outcome', 'channel', 'note', 'save', 'receipt']) {
      const params = { ...options, step };
      let state;
      for (let i = 0; i < 32; i++) {
        if (i) await page.waitForTimeout(150);
        state = await page.evaluate(activityStep, i === 31 ? { ...params, finalProbe: true } : params);
        if (state !== 'wait') break;
      }
      if (step === 'receipt') return state === 'saved' ? 'saved' : 'unknown';
      if (step === 'save' && state === 'ready') {
        attempted = true;
        state = await page.evaluate(activityStep, { ...params, commit: true });
        if (state === 'submitted') continue;
        if (!['wait', 'blocked', 'identity'].includes(state)) return 'unknown';
        attempted = false;
      }
      if (state !== 'done') return state === 'identity' || state === 'blocked' ? state : step;
    }
  } catch {
    return attempted ? 'unknown' : 'blocked';
  } finally {
    await page.evaluate(activityStep, { ...options, step: 'clear' }).catch(() => {});
  }
}

module.exports = { submitActivity };
