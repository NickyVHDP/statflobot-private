'use strict';

// Run separately with: node --test tests/offline-controls.chrome.js
// Uses a temporary Chrome profile, blocked network and synthetic markup.
// Exercise the actual embedded selector and function serialization code; the
// transport is stubbed so it cannot connect to the running desktop app.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('playwright');

function offlineAdapter(page) {
  const logger = { info() {}, debug() {}, warn() {}, success() {}, error() {} };
  const load = file => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
  const adapter = vm.createContext({
    module: { exports: {} }, setTimeout, clearTimeout,
    require(id) {
      if (id === 'http') return {};
      if (id === './logger') return logger;
      throw new Error(id);
    },
  });
  vm.runInContext(load('embedded-page.js'), adapter);
  adapter.httpRequest = async (method, url, body) => {
    assert.equal(url, 'https://offline.invalid/api/embedded/evaluate');
    const result = await page.evaluate('(' + body.fn + ')(...' + JSON.stringify(body.args) + ')');
    return { result };
  };
  const appPage = new adapter.module.exports.EmbeddedPage('https://offline.invalid');
  appPage.waitForTimeout = ms => page.waitForTimeout(ms);

  const bot = vm.createContext({
    module: { exports: {} }, URL, setTimeout, clearTimeout, process: { platform: 'fixture' },
    require(id) {
      if (id === 'dns') return {};
      if (id === './logger') return logger;
      if (id === './config') return { defaultTimeout: 500 };
      if (id === './selectors') return require('../src/selectors');
      if (id === './control-readiness') return require('../src/control-readiness');
      if (id === './smartlist-state') return require('../src/smartlist-state');
      throw new Error(id);
    },
  });
  vm.runInContext(load('statflo.js'), bot);
  return { bot, appPage };
}

test('offline desktop controls with a real DOM and no live transport', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true });
  await context.route('**/*', route => route.abort());
  const page = await context.newPage();
  const { bot, appPage } = offlineAdapter(page);

  const { inspectSend } = require('../src/control-readiness');
  const inspect = arg => appPage.evaluate(inspectSend, arg);
  const draft = { expectedText: 'Fixture', composerSelector: '#message-input' };

  await t.test('the activity dropdown has to stabilize with the right option; diagnosis never fills it', async () => {
    const selector = 'select#conversationSelectType';
    await page.setContent(`<select id="conversationSelectType" disabled onchange="this.dataset.changed='yes'">
      <option value="">Choose</option></select>`);
    assert.equal(await bot.waitForDropdown(appPage, selector, '4', 250), 'disabled');
    await page.locator('select').evaluate(el => { el.disabled = false; });
    assert.equal(await bot.waitForDropdown(appPage, selector, '4', 250), 'option-unavailable');
    await page.evaluate(() => {
      setTimeout(() => document.querySelector('select').add(new Option('SMS', '4')), 250);
    });
    assert.equal(await bot.waitForDropdown(appPage, selector, '4', 1500), 'ready');
    assert.equal(await page.locator('select').inputValue(), '');
    assert.equal(await page.locator('select').getAttribute('data-changed'), null);
    await page.locator('select').evaluate(el => el.remove());
    assert.equal(await bot.waitForDropdown(appPage, selector, '4', 200), 'missing');
  });

  await t.test('sibling action bar in the same chat scrolls into view, then rechecks before one click', async () => {
    await page.setContent(`<section data-testid="conversation-panel">
      <div><textarea id="message-input">Fixture</textarea></div>
      <div style="margin-top:150vh"><button onclick="this.disabled=true">Send</button></div>
      </section><button aria-label="Send" id="wrong">Send</button>`);
    assert.equal(await inspect(false), 'hidden');
    assert.equal(await page.locator('section button').isEnabled(), true);
    assert.equal(await inspect(false), 'ready');
    await bot.clickSend(appPage, draft.expectedText);
    assert.equal(await page.locator('section button').isDisabled(), true);
    assert.equal(await page.locator('#wrong').isEnabled(), true);
  });

  await t.test('a preloaded Send cannot transfer its readiness to a different conversation', async () => {
    await page.setContent('<div data-testid="conversation-panel"><button aria-label="Send">Send</button></div>');
    assert.equal(await inspect(false), 'ready');
    await page.evaluate(() => { document.body.innerHTML = '<section><button aria-label="Send" onclick="this.disabled=true">Send</button></section>'; });
    assert.equal(await inspect(true), 'scope-lost');
    assert.equal(await page.locator('button').isEnabled(), true);
  });

  await t.test('a stale status or another conversation cannot confirm our dispatch', async () => {
    await page.setContent(`<section data-testid="conversation-panel" id="chat">
      <span role="status">Sending…</span><span data-status="sending">Pending</span>
      <div class="message" style="opacity:0.5">Draft</div>
      <form><textarea id="message-input">Fixture</textarea>
        <button type="button" id="send">Send</button></form></section>
      <section id="other" data-testid="conversation-panel"><button disabled>Send</button></section>`);
    const probe = async () => ({ ...await bot.probeSendState(appPage) });
    const empty = { sendingActive: false, sendBtnDisabled: false };
    assert.deepEqual(await probe(), empty);
    assert.equal(await inspect(false), 'ready');
    assert.equal(await inspect(draft), 'ready');
    assert.deepEqual(await probe(), empty);
    await page.evaluate(() => {
      document.querySelector('#other').insertAdjacentHTML('beforeend', '<div role="status">Sending</div>');
      document.querySelector('#chat').insertAdjacentHTML('beforeend', '<div hidden data-status="sending"></div>');
    });
    assert.deepEqual(await probe(), empty);
    await page.evaluate(() => {
      document.querySelector('#chat').insertAdjacentHTML('beforeend', '<div role="status">Sending...</div>');
    });
    assert.deepEqual(await probe(), { sendingActive: true, sendBtnDisabled: false });
    assert.deepEqual(await probe(), empty, 'a receipt can only be consumed once');
  });

  await t.test('an unrelated panel cannot supply a fallback Send', async () => {
    for (const content of [
      '<section><textarea id="message-input">Fixture</textarea><aside><button>Send</button></aside></section>',
      '<section><textarea id="message-input">Fixture</textarea><a role="button" href="#oops">Send</a></section>',
      '<section><textarea id="message-input">Fixture</textarea></section><button data-testid="btn">Send</button>',
    ]) {
      await page.setContent(content);
      assert.equal(await inspect(false), 'missing');
      assert.equal(await inspect(draft), 'missing');
    }
  });

  await t.test('the scoped Send wins over another form, never a generic primary', async () => {
    for (const control of [
      '<button type="button"><span> Send </span></button>',
      '<button type="button" aria-label="Send message"><svg width="8" height="8"></svg></button>',
      '<button type="button" title="Send" style="width:40px;height:24px"></button>',
      '<input type="button" value="Send">',
      '<div role="button" tabindex="0">Send message</div>',
    ]) {
      await page.setContent(`<form><button data-testid="btn" disabled>Send</button></form>
        <form><textarea id="message-input">Fixture</textarea>
          <button class="btn primary" data-testid="btn">Apply</button>
          <div id="actions" onclick="this.dataset.hit='yes'">${control}</div>
        </form>`);
      assert.equal(await inspect(false), 'ready');
      assert.equal(await page.locator('#actions').getAttribute('data-hit'), null);
      assert.equal(await inspect(draft), 'ready');
      assert.equal(await page.locator('#actions').getAttribute('data-hit'), 'yes');
      assert.equal(await inspect('accepted'), 'unknown', 'other disabled button cannot confirm the click');
    }
  });

  await t.test('delayed Send can replace a disabled control, with a bounded read-only poll', async () => {
    await page.setContent(`<form><textarea id="message-input">Fixture</textarea>
      <button type="button" id="pending" disabled>Send</button></form>`);
    assert.equal(await bot.pollSendEnabled(appPage, 100, 25), false);
    await page.evaluate(() => {
      setTimeout(() => {
        document.getElementById('pending').outerHTML =
          '<button type="button" onclick="this.disabled=true">Send message</button>';
      }, 150);
    });
    assert.equal(await bot.pollSendEnabled(appPage, 1800, 50), true);
    assert.equal(await page.locator('button').isEnabled(), true);
    await bot.clickSend(appPage, draft.expectedText);
    assert.equal(await page.locator('button').isDisabled(), true);
    assert.equal(await inspect('accepted'), 'accepted');
    assert.equal(await inspect('accepted'), 'unknown');
  });

  await t.test('unrelated, ambiguous, covered and restricted controls stay untouched', async () => {
    for (const [markup, expected] of [
      ['<button>Send later</button>', 'missing'],
      ['<button aria-label="Send">Send invitation</button>', 'missing'],
      ['<button>Send</button><button aria-label="Send">Send</button>', 'multiple_buttons'],
      ['<button aria-disabled="true">Send</button>', 'disabled'],
      ['<button>Send</button><div role="alert">This number has opted out</div>', 'dnc'],
      ...['Wait before messaging again', 'Contact again after 12'].map(text =>
        ['<button>Send</button><div role="alert">' + text + '</div>', 'cooldown']),
      ['<button>Send</button><div role="alert">You must wait until tomorrow</div>', 'disabled'],
      ...['This contact has blocked this number', 'Unsubscribed from messages'].map(text =>
        ['<button>Send</button><div role="alert">' + text + '</div>', 'dnc']),
      ['<button>Send</button><div style="position:fixed;inset:0;z-index:9"></div>', 'hidden'],
    ]) {
      await page.setContent(`<main onclick="this.dataset.clicked='yes'">
        <form><button type="button" data-testid="btn">Send</button></form>
        <form><textarea id="message-input">Fixture</textarea>${markup}</form></main>`);
      assert.equal(await inspect(false), expected);
      assert.equal(await inspect(draft), expected);
      assert.equal(await page.locator('main').getAttribute('data-clicked'), null);
    }
  });

  await t.test('a stale draft fails the final check even after a successful poll', async () => {
    await page.setContent(`<form><textarea id="message-input">Fixture</textarea>
      <button type="button" onclick="this.disabled=true">Send</button></form>`);
    assert.equal(await inspect(false), 'ready');
    await page.locator('textarea').fill('Different draft');
    assert.equal(await inspect(draft), 'mismatch');
    assert.equal(await page.locator('button').isEnabled(), true);
  });

  await t.test('wizard can unmount its starter; Next stays scoped', async () => {
    await page.setContent(`<section style="width:300px">
      <button aria-label="Chat Starter" onclick="this.remove();document.getElementById('inside').hidden=false">Start</button>
      <button aria-label="Next" hidden id="inside" onclick="document.getElementById('send').disabled=false">Next</button>
      <button id="send" data-testid="btn" disabled onclick="this.textContent='Unexpected'">Send</button></section>
      <button aria-label="Next" id="wrong" onclick="this.textContent='Unexpected'">Next</button>`);
    const target = {};
    assert.equal(await bot.runBottomChatStarterFlow(appPage, target), true);
    assert.equal(await page.locator('#wrong').textContent(), 'Next');
    assert.equal(await page.locator('#send').textContent(), 'Send');
    assert.equal(await page.locator('[data-statflobot-chat-scope]').count(), 0);
    await bot.clickSend(appPage, undefined, target);
    assert.equal(await page.locator('#send').textContent(), 'Unexpected');
  });

  await t.test('a bound wizard retains its sibling actions after the temporary marker is removed', async () => {
    await page.setContent(`<section style="width:300px">
      <button aria-label="Chat Starter" onclick="this.nextElementSibling.firstElementChild.value='Fixture';this.remove()">Start</button>
      <div><textarea id="message-input"></textarea></div>
      <div><button id="right" onclick="this.disabled=true">Send</button></div>
      </section><button aria-label="Send" id="wrong" onclick="this.disabled=true">Send</button>`);
    const target = {};
    assert.equal(await bot.runBottomChatStarterFlow(appPage, target), true);
    assert.ok(target.wizard);
    assert.equal(await bot.pollSendEnabled(appPage, 500, 50, target), true);
    assert.equal(await page.locator('#right').isEnabled(), true);
    await bot.clickSend(appPage, undefined, target);
    assert.equal(await page.locator('#right').isDisabled(), true);
    assert.equal(await page.locator('#wrong').isEnabled(), true);
  });

  await t.test('identical templates cannot transfer Send readiness to another conversation', async () => {
    await page.setContent(`<form><textarea id="message-input">Fixture</textarea>
      <button type="button" onclick="this.disabled=true">Send</button></form>`);
    assert.equal(await inspect(false), 'ready');
    await page.evaluate(() => { document.body.innerHTML = document.body.innerHTML; });
    assert.equal(await inspect(draft), 'scope-lost');
    assert.equal(await page.locator('button').isEnabled(), true);
  });

  await t.test('wizard removal after readiness cannot redirect the click to another thread', async () => {
    await page.setContent(`<section style="width:300px">
      <button aria-label="Chat Starter" onclick="this.nextElementSibling.disabled=false">Start</button><button disabled data-testid="btn">Send</button>
      </section><button aria-label="Send" id="wrong" onclick="this.disabled=true">Send</button>`);
    const target = {};
    assert.equal(await bot.runBottomChatStarterFlow(appPage, target), true);
    await page.locator('section').evaluate(el => el.remove());
    await assert.rejects(bot.clickSend(appPage, undefined, target), /SEND_TARGET_CHANGED/);
    assert.equal(await page.locator('#wrong').isEnabled(), true);
  });

  await t.test('Windows newlines and non-ASCII text survive controlled re-entry', async () => {
    await page.setContent('<form><textarea id="message-input"></textarea><button type="button" onclick="this.disabled=true">Send</button></form>');
    const text = 'Hi 👋\r\nCheck the café';
    assert.equal(await bot.refreshComposerInputSignals(appPage, '#message-input', text), true);
    assert.equal(await bot.pollSendEnabled(appPage), true);
    await bot.clickSend(appPage, text);
    assert.equal(await page.locator('button').isDisabled(), true);
  });

  await t.test('hidden View Account does not mask the visible one', async () => {
    await page.setContent('<button hidden>View Account</button><button id="view" onclick="this.textContent=123">View Account</button>');
    await bot.clickViewAccount(appPage);
    assert.equal(await page.locator('#view').textContent(), '123');
  });

  await t.test('premade selection waits for Send', async () => {
    await page.setContent(`<section><div class="rounded-2xl bg-blue-100" onclick="document.querySelector('button').disabled=false">Choose</div>
      <button data-testid="btn" disabled>Send</button></section>`);
    assert.equal(await bot.runTopPremadeFlow(appPage), true);
  });

  await t.test('a custom draft is preserved through dispatch', async () => {
    await page.setContent(`<textarea id="message-input"></textarea>
      <button aria-label="Send" onclick="this.disabled=true">Send</button>`);
    await bot.runNextActionAttemptShared(appPage, 1, { text: 'fixture custom draft' }, 'test', 'test');
    assert.equal(await page.locator('button').isDisabled(), true);
    assert.equal(await page.locator('textarea').inputValue(), 'fixture custom draft');
  });
});
