'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { inspectSend, controlState, readState } = require('../src/control-readiness');

// Like the embedded browser, execute the serialized predicates without Node
// closures. A returned "ready" on a read is never an authorization to click.
function fixture() {
  const window = { getComputedStyle: el => ({ visibility: 'visible', ...el.style }) };
  const fields = [], buttons = [], notices = [], clicks = [];
  const document = {
    defaultView: window,
    querySelector: () => null,
    querySelectorAll: selector => selector.startsWith('#message-input') ? fields :
      selector.startsWith('button') ? buttons : notices,
    elementFromPoint: () => document.hit,
  };
  const check = vm.runInNewContext('(' + inspectSend.toString() + ')', { document, window });
  const control = vm.runInNewContext('(' + controlState.toString() + ')', { document, window });
  const add = (group, opts) => {
    const el = {
      isConnected: true, ownerDocument: document, parentElement: document,
      getBoundingClientRect: () => ({ width: 40, height: 20, left: 0, top: 0 }),
      closest: s => s.includes('aria-disabled') && el.ariaDisabled ? el : null,
      matches: s => s.includes('textarea') && group === fields,
      contains: n => n === el, scrollIntoView() {}, click() { clicks.push(el); },
      getAttribute: s => s === 'aria-label' ? el.label : null, ...opts,
    };
    group.push(el);
    return el;
  };
  const next = add(buttons, { textContent: 'Next' });
  const button = document.hit = add(buttons, { textContent: 'Send' });
  const field = add(fields, { value: 'Text' });
  const dispatch = { expectedText: 'Text', composerSelector: '#message-input' };
  return { window, document, fields, buttons, notices, clicks, check, control, add, next, button, field, dispatch };
}

test('a Send probe never clicks; only the unique visible Send can dispatch, never Next', () => {
  const f = fixture();
  f.add(f.buttons, { textContent: 'Send', style: { opacity: '0' } });
  assert.equal(f.check(false), 'ready');
  assert.equal(f.clicks.length, 0);
  assert.equal(f.check(f.dispatch), 'ready');
  assert.deepEqual(f.clicks, [f.button]);
});

test('missing, ambiguous, disabled, covered or hidden sends never click', () => {
  for (const [state, change] of [
    ['missing', f => f.button.textContent = 'Send later'],
    ['missing', f => { f.button.label = 'Send'; f.button.textContent = 'Send later'; }],
    ['missing', f => f.button.label = 'Send invitation'],
    ['multiple_buttons', f => f.add(f.buttons, { label: 'Send' })],
    ['multiple_editors', f => f.add(f.fields, { value: 'Text' })],
    ['hidden', f => f.button.style = { visibility: 'hidden' }],
    ['hidden', f => f.document.hit = f.next],
    ['disabled', f => f.button.ariaDisabled = true],
    ['disabled', f => f.button.disabled = true],
    ['disabled', f => f.button.style = { pointerEvents: 'none' }],
    ['dnc', f => f.add(f.notices, { innerText: 'Contact has opted out' })],
    ['cooldown', f => f.add(f.notices, { innerText: 'You contacted them too recently.' })],
    ['disabled', f => f.add(f.notices, { innerText: 'Hey, hold on!' })],
  ]) {
    const f = fixture();
    change(f);
    assert.equal(f.check(false), state);
    assert.equal(f.check(true), state);
    assert.equal(f.clicks.length, 0);
  }
});

test('custom send checks exact text and uniqueness in the same dispatch', () => {
  for (const change of [
    f => f.field.value = 'Text!', f => f.field.readOnly = true,
    f => f.fields.pop(),
    f => f.field.style = { display: 'none' }, f => f.dispatch.expectedText = null,
  ]) {
    const f = fixture();
    change(f);
    assert.equal(f.check(f.dispatch), 'mismatch');
    assert.equal(f.clicks.length, 0);
  }
  const competing = fixture();
  competing.add(competing.fields, { value: 'Text' });
  assert.equal(competing.check(competing.dispatch), 'multiple_editors');
  assert.deepEqual(competing.clicks, []);
});

test('chooser click respects hit testing; stale handles are not ready', async () => {
  const f = fixture();
  assert.equal(f.control(f.next, 'activate'), 'hidden');
  f.document.hit = f.next;
  assert.equal(f.control(f.next, 'activate'), 'ready');
  assert.deepEqual(f.clicks, [f.next]);
  assert.equal(await readState({ evaluate: async () => null }, 'sms'), 'missing');
  assert.equal(await readState({ evaluate: async () => { throw Error('detached'); } }, 'composer'), 'missing');
});

test('only the dispatched control can acknowledge a send, and only once', () => {
  const f = fixture();
  assert.equal(f.check('accepted'), 'unknown');
  assert.equal(f.check(false), 'ready');
  assert.equal(f.check(f.dispatch), 'ready');
  f.next.disabled = true;
  assert.equal(f.check('accepted'), 'unknown');
  f.button.disabled = true;
  assert.equal(f.check('accepted'), 'accepted');
  assert.equal(f.check('accepted'), 'unknown');
  assert.deepEqual(f.clicks, [f.button]);
});

test('a removed control or a later failed dispatch invalidates prior acknowledgement', () => {
  for (const invalidate of [f => f.button.isConnected = false, f => {
    f.field.value = 'Changed';
    assert.equal(f.check(f.dispatch), 'mismatch');
  }]) {
    const f = fixture();
    assert.equal(f.check(false), 'ready');
    assert.equal(f.check(f.dispatch), 'ready');
    invalidate(f);
    f.button.disabled = true;
    assert.equal(f.check('accepted'), 'unknown');
    assert.deepEqual(f.clicks, [f.button]);
  }
});
