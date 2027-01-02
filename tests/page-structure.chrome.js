'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { recordStructure } = require('../src/page-structure');
const { PAGE_POINTS, PAGE_CHECKS, parsePageStructure, redactDiagnosticLine } = require('../src/diagnostic-privacy');

const local = 'https://offline.invalid/accounts';
const secret = 'PRIVATE_FIXTURE_123456789';
const messages = () => {
  const entries = [];
  return { entries, info: msg => entries.push(msg) };
};

test('the structure recorder is read-only and never copies page/field content', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true });
  await context.route('**/*', route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: 'text/html', body: '<main></main>' }) : route.abort());
  const page = await context.newPage();
  await page.goto(local + '?client=' + secret);
  const capture = async (point, expected = true) => {
    const output = messages();
    await recordStructure({ evaluate: page.evaluate.bind(page) }, point, output, local);
    if (!expected) return assert.deepEqual(output.entries, []);
    assert.equal(output.entries.length, 1, point);
    const [msg] = output.entries;
    assert.equal(redactDiagnosticLine(msg), msg);
    assert.doesNotMatch(msg, /PRIVATE|fixture|123456789|@|http|[<>#?]/i);
    const data = parsePageStructure(msg);
    assert.equal(data.point, point);
    const [stage, ...states] = data.fields;
    assert.equal(stage, PAGE_POINTS[point]);
    return Object.fromEntries(PAGE_CHECKS[stage].map((field, i) => [field, states[i]]));
  };

  await page.setContent('<section data-testid="chat-view" data-contact-id="' + secret + '">' +
    '<div role="log"><button aria-label="Send">' + secret + '</button></div>' +
    '<form><textarea id="message-input" data-tag="' + secret + '">' + secret + '</textarea>' +
    '<button type="submit" disabled><svg></svg></button></form></section>' +
    '<button title="Send" id="' + secret + '">irrelevant</button>');
  await page.evaluate(() => {
    document.querySelector('textarea').focus();
    window.changed = 0;
    for (const name of ['click','input','change','focus','blur','scroll','submit','keydown']) {
      document.addEventListener(name, () => window.changed++, true);
    }
    new MutationObserver(() => window.changed++).observe(document, {
      subtree: true, attributes: true, childList: true, characterData: true,
    });
    // Fail closed if the probe ever tries to read customer text or values.
    for (const [proto, prop] of [[Node.prototype,'textContent'],[HTMLElement.prototype,'innerText'],
      [Element.prototype,'outerHTML'],[Element.prototype,'innerHTML'],[HTMLTextAreaElement.prototype,'value']]) {
      Object.defineProperty(proto, prop, { configurable:true, get() { throw Error('forbidden read'); } });
    }
  });
  const result = await capture('clickSend');
  assert.equal(result.send, 'visible');
  assert.equal(result.group, 'absent');
  assert.equal(result.actions, 'disabled');
  assert.equal(result.submit, 'disabled');
  assert.equal(result.icon, 'disabled');
  assert.equal(result.form, 'present');
  assert.equal(result.editor, 'visible');
  assert.deepEqual(await page.evaluate(() => [window.changed, document.activeElement.tagName, scrollY]), [0,'TEXTAREA',0]);

  // A fresh offline document resets the property traps above.
  await page.goto(local);
  await page.setContent('<div role="dialog"><div role="combobox">New control</div>' +
    '<button aria-label="Save">Done</button></div><div data-testid="chat-view">' +
    '<div role="textbox" contenteditable="true">redesigned editor</div></div>' +
    '<div data-phone-row><button aria-label="SMS">renamed</button></div>' +
    '<button data-testid="main-tabs-tab-smartlist" aria-selected="true">Tab</button>' +
    '<div role="tabpanel"><div role="grid">Loading</div><div role="progressbar">...</div></div>' +
    '<select id="filterByCompletedCall"><option>private</option></select>' +
    '<a id="applySmartListFilters" hidden>Apply</a>');
  const probes = {};
  for (const point of Object.keys(PAGE_POINTS)) probes[point] = await capture(point);
  assert.equal(probes.finishDisabledProfile.custom, 'visible');
  assert.equal(probes.finishDisabledProfile.interaction, 'absent');
  assert.equal(probes.finishDisabledProfile.modalActions, 'visible');
  assert.equal(probes.findDirectComposer.alternative, 'visible');
  assert.equal(probes.findDirectComposer.editor, 'absent');
  assert.equal(probes.waitForComposerAfterSmsLineClick.rich, 'visible');
  assert.equal(probes.openSmsControl.altSms, 'visible');
  assert.equal(probes.scanSmsControls.sms, 'absent');
  assert.equal(probes.scanSmsControls.rowActions, 'visible');
  assert.equal(probes.waitForClientListReady.selected, 'visible');
  assert.equal(probes.waitForClientListReady.busy, 'visible');
  assert.equal(probes.waitForClientListReady.cards, 'absent');
  assert.equal(probes.waitForStatusListReady.options, 'present');
  assert.equal(probes.selectStatusWhenReady.apply, 'hidden');
  assert.equal(probes.clickSend.group, 'unknown');

  const marker = '<button aria-label="Send" style="width:120px;height:60px">Send</button>';
  for (const [markup, state] of [
    ['<div hidden>' + marker + '</div>', 'hidden'],
    ['<div style="margin-top:2000px">' + marker + '</div>', 'offscreen'],
    [marker + '<div style="position:fixed;inset:0;z-index:99"></div>', 'covered'],
    [marker.repeat(2), 'multiple'], [marker.repeat(25), 'limited'],
    ['<div role="log">' + marker + '</div>', 'absent'],
  ]) {
    await page.setContent(markup);
    const before = await page.evaluate(() => scrollY);
    assert.equal((await capture('clickSend')).send, state);
    assert.equal(await page.evaluate(() => scrollY), before);
  }
  await page.setContent('<input type="password">');
  await capture('clickSend', false);
  for (const target of [local + '?code=' + secret, local + '#session_state=' + secret,
    'https://offline.invalid/login', 'https://different.invalid/accounts']) {
    await page.goto(target);
    await capture('clickSend', false);
  }
});
