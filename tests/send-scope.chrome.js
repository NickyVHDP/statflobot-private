'use strict';

// Synthetic UI only. The same engine runs against Playwright and the desktop
// selector/serialization bridge. Neither can reach an app, CRM or network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('playwright');

const destination = {
  url: 'https://offline.invalid/accounts', account: 'acct-A', contact: 'contact-A', number: '2025550101',
  required: { account: true, contact: true, number: true },
};
const binding = 'data-account-id="acct-A" data-contact-id="contact-A" data-phone="2025550101"';
const unrelated = `<form>
    <textarea placeholder="Write a message">Other draft</textarea>
    <button type="button" data-action="other-form">Send</button></form>
  <section data-testid="conversation-panel" data-account-id="acct-B"
      data-contact-id="contact-B" data-phone="2025550102">
    <textarea placeholder="Reply">Other conversation</textarea>
    <button aria-label="Next" data-action="wrong-next">Next</button>
    <button aria-label="Send" data-action="wrong-chat">Send</button>
  </section>`;
const send = '<button type="button" data-testid="btn" data-action="send">Send</button>';
const draft = '<textarea id="message-input">Selected fixture</textarea>';
const top = `<div data-testid="choice" class="rounded-2xl bg-blue-100" data-action="choose">Selected fixture</div>
  <form><textarea id="message-input"></textarea><button type="button" data-testid="btn" disabled data-action="send">Send</button></form>`;
const bottom = '<div id="wizard"><button aria-label="Chat Starter" data-action="start">Start</button></div>';

function engine(dom, embedded, recipient) {
  let now = 0;
  const events = [];
  const logger = Object.fromEntries(['info', 'warn', 'debug', 'success', 'error'].map(level =>
    [level, message => events.push(message)]));
  function load(file, dependencies) {
    const context = vm.createContext({
      module: { exports: {} }, URL, process: { platform: 'darwin' },
      Date: class extends Date { static now() { return now; } },
      require(id) {
        if (id === './logger') return logger;
        assert.ok(Object.hasOwn(dependencies, id), id);
        return dependencies[id];
      },
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), context);
    return context;
  }
  const bot = load('statflo.js', {
    dns: {}, './config': { accountsUrl: destination.url, defaultTimeout: 500, spaSettleWait: 0,
      delayProfiles: { normal: { min: 0, max: 0 } } },
    './control-readiness': require('../src/control-readiness'), './selectors': require('../src/selectors'),
    './page-structure': require('../src/page-structure'),
  });
  bot.returnToSmartListsDirect = async () => {}; // The fixture ends at the contact result.
  let page = dom;
  if (embedded) {
    const bridge = load('embedded-page.js', { http: {} });
    bridge.httpRequest = async (method, url, body) => {
      assert.equal(url, 'https://offline.invalid/api/embedded/evaluate');
      return { result: await dom.evaluate('(' + body.fn + ')(...' + JSON.stringify(body.args) + ')') };
    };
    page = new bridge.module.exports.EmbeddedPage('https://offline.invalid');
    page._cachedUrl = dom.url();
  }
  page.waitForTimeout = async ms => { now += ms; };
  const target = {};
  return {
    events,
    ready: (signal = 'premadeCards') => bot.runFirstAttemptFlow(page, signal, target, recipient),
    dispatch: () => bot.clickSend(page, undefined, target, recipient),
    everyone: () => bot.runFirstAttemptEveryoneMode(page, {
      clientName: 'fixture', clientProfileUrl: destination.url, list: '1st Attempt', listConfig: {},
      mode: 'fixture', delayProfile: 'normal',
    }),
    clicks: () => dom.evaluate(() => window.actions),
  };
}

test('active SMS scope, selected premade and Chat Starter remount', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true });
  await context.route('**/*', route => route.request().url() === destination.url
    ? route.fulfill({ contentType: 'text/html', body: '<main></main>' })
    : route.abort());

  for (const embedded of [false, true]) {
    await t.test(embedded ? 'EmbeddedPage' : 'Playwright', async t => {
      const dom = await context.newPage();
      t.after(() => dom.close());
      async function setup({ extra = '', wizard = false, wrongLine = false, everyone = false,
        duplicate = false, uncertain = false, recipient = destination,
        replacement = '<form>' + draft + send + '</form>' } = {}) {
        await dom.goto(destination.url);
        await dom.setContent(unrelated +
          (everyone ? '<button class="dialTwilio js-trigger-twilio-message row-icon-sms" ' + binding +
            ' data-action="sms">SMS</button>' : '') +
          '<section data-testid="conversation-panel" id="active" ' + binding + (everyone ? ' hidden' : '') + '>' +
          (duplicate ? '<span data-testid="message-out">Selected fixture</span>' : '') +
          (wizard ? bottom : top) + '</section>' +
          '<aside><span data-testid="message-out">Unrelated history</span></aside>');
        await dom.evaluate(({ extra, replacement, wrongLine, uncertain }) => {
          const active = document.querySelector('#active');
          window.actions = [];
          document.body.addEventListener('click', event => {
            const action = event.target.dataset.action;
            window.actions.push(action);
            if (action === 'sms') active.hidden = false;
            if (action === 'choose' && !event.target.hasAttribute('data-noop')) {
              active.querySelector('textarea').value = 'Selected fixture';
              active.querySelector('button').disabled = false;
              active.querySelector('form').insertAdjacentHTML('beforeend', extra);
              event.target.remove();
            }
            if (action === 'start' && !event.target.hasAttribute('data-noop')) {
              event.target.outerHTML = '<button aria-label="Next" data-action="next">Next</button>';
            }
            if (action === 'next') {
              if (wrongLine) active.dataset.phone = '2025550199';
              // The stable conversation survives, the entire wizard subtree does not.
              active.querySelector('#wizard').outerHTML = replacement;
            }
            if (action === 'send' && !uncertain) event.target.disabled = true;
          });
        }, { extra, replacement, wrongLine, uncertain });
        return engine(dom, embedded, recipient);
      }

      await t.test('one top selection synchronously fills the active draft, then dispatches once', async () => {
        const f = await setup();
        assert.equal(await f.ready(), 'topPremade');
        assert.equal(await dom.locator('#active textarea').inputValue(), 'Selected fixture');
        assert.deepEqual(await f.clicks(), ['choose']);
        await f.dispatch();
        assert.deepEqual(await f.clicks(), ['choose', 'send']);
      });

      for (const clone of [false, true]) {
        await t.test('inert card cannot authorize an old draft, remount=' + clone, async () => {
          const f = await setup();
          await dom.locator('#active').evaluate((el, clone) => {
            const choice = el.querySelector('[data-action="choose"]');
            choice.setAttribute('data-noop', '');
            const field = el.querySelector('textarea');
            field.value = 'Previous draft';
            el.querySelector('button').disabled = false;
            if (clone) choice.onclick = () => field.replaceWith(field.cloneNode(true));
          }, clone);
          await assert.rejects(f.ready());
          assert.ok(f.events.includes('[CONTROL_OBSERVATION] send_draft_changed'));
          assert.ok((await f.clicks()).every(action => action === 'choose'));
        });
      }

      await t.test('Everyone opens SMS; earlier unrelated editors and Sends are never selected', async () => {
        const f = await setup({ everyone: true });
        const result = await f.everyone();
        assert.equal(result.result, 'messaged');
        assert.equal(result.sentCount, 1);
        assert.deepEqual(await f.clicks(), ['sms', 'choose', 'send']);
      });

      await t.test('matching draft in active history blocks a duplicate despite unrelated history', async () => {
        const f = await setup({ everyone: true, duplicate: true });
        assert.equal((await f.everyone()).reason, 'SKIPPED_MATCHING_MESSAGE');
        assert.deepEqual(await f.clicks(), ['sms', 'choose']);
      });

      await t.test('without a conversation marker, sibling history outside the form still prevents a duplicate', async () => {
        const f = await setup({ everyone: true, duplicate: true });
        await dom.locator('#active').evaluate(el => {
          el.removeAttribute('data-testid');
          el.querySelector('form').prepend(el.querySelector('[data-action="choose"]'));
          // Keep the unrelated sidebar's later bubble. It must not mask the duplicate.
        });
        assert.equal((await f.everyone()).reason, 'SKIPPED_MATCHING_MESSAGE');
        assert.deepEqual(await f.clicks(), ['sms', 'choose']);
      });

      await t.test('an outbound duplicate appearing after readiness still blocks dispatch', async () => {
        const f = await setup();
        assert.equal(await f.ready(), 'topPremade');
        await dom.locator('#active').evaluate(el => el.insertAdjacentHTML('afterbegin',
          '<span data-testid="message-out">SELECTED   fixture</span>'));
        await assert.rejects(f.dispatch(), /SKIPPED_MATCHING_MESSAGE/);
        assert.deepEqual(await f.clicks(), ['choose']);
      });

      await t.test('no acknowledgement after dispatch never retries the send', async () => {
        const f = await setup({ everyone: true, uncertain: true });
        await assert.rejects(f.everyone(), err => err.isUncertainSend === true);
        assert.deepEqual(await f.clicks(), ['sms', 'choose', 'send']);
      });

      for (const [extra, reason] of [
        ['<textarea placeholder="Write a message">Selected fixture</textarea>', 'send_multiple_editors'],
        ['<button type="button" aria-label="Send message" data-action="second-send">Send</button>', 'send_multiple_buttons'],
      ]) {
        await t.test(reason + ': Everyone stops at the conflict without another line or Send', async () => {
          const f = await setup({ everyone: true, extra });
          await assert.rejects(f.everyone(), err => err.isSendConflict && err.message === reason);
          assert.deepEqual(await f.clicks(), ['sms', 'choose']);
        });
        await t.test(reason + ': refuse ambiguity in the selected form', async () => {
          const f = await setup({ extra });
          await assert.rejects(f.ready());
          assert.ok(f.events.includes('[CONTROL_OBSERVATION] ' + reason));
          assert.ok(!f.events.includes('[CONTROL_OBSERVATION] send_ambiguous'));
          assert.doesNotMatch(f.events.filter(s => /^\[(CONTROL_OBSERVATION|PAGE_STRUCTURE)\]/.test(s)).join('\n'),
            /Selected fixture|Other draft|acct-A|contact-A|202555/);
          assert.deepEqual(await f.clicks(), ['choose']);
        });
        await t.test(reason + ': new competition after readiness still prevents dispatch', async () => {
          const f = await setup();
          assert.equal(await f.ready(), 'topPremade');
          await dom.locator('#active form').evaluate((el, html) => el.insertAdjacentHTML('beforeend', html), extra);
          await assert.rejects(f.dispatch());
          assert.ok(f.events.includes('[CONTROL_OBSERVATION] ' + reason));
          assert.deepEqual(await f.clicks(), ['choose']);
        });
      }

      await t.test('two plausible forms inside the bound conversation are ambiguous', async () => {
        const f = await setup();
        await dom.locator('#active').evaluate(el => el.insertAdjacentHTML('beforeend',
          '<form><textarea placeholder="Write a message">Selected fixture</textarea>' +
          '<button type="button" data-action="other-send">Send</button></form>'));
        await assert.rejects(f.ready());
        assert.ok(f.events.includes('[CONTROL_OBSERVATION] send_multiple_editors'));
        assert.deepEqual(await f.clicks(), ['choose']);
      });

      await t.test('no premade selection when two choices have the same recipient', async () => {
        const f = await setup();
        await dom.locator('#active [data-action="choose"]').evaluate(el => el.after(el.cloneNode(true)));
        await assert.rejects(f.ready(), err => err.isSendConflict && err.message === 'send_scope_ambiguous');
        assert.deepEqual(await f.clicks(), []);
      });

      await t.test('chooser priority cannot choose between two plausible conversations', async () => {
        const f = await setup();
        await dom.locator('#active').evaluate(el => {
          const other = el.cloneNode(false);
          other.innerHTML = '<button aria-label="Chat Starter" data-action="start">Start</button>';
          el.after(other);
        });
        await assert.rejects(f.ready(), err => err.message === 'send_scope_ambiguous');
        assert.deepEqual(await f.clicks(), []);
      });

      await t.test('an editorless top card cannot expose a generic button as a Send', async () => {
        const f = await setup();
        await dom.locator('#active').evaluate(el => {
          const choice = el.querySelector('[data-action="choose"]');
          choice.setAttribute('data-noop', '');
          el.querySelector('form').remove();
          choice.onclick = () => el.insertAdjacentHTML('beforeend', '<button data-action="unsafe">Send</button>');
        });
        await assert.rejects(f.ready());
        assert.deepEqual(await f.clicks(), ['choose']);
      });

      await t.test('a conflicting SMS line ID cannot transfer selection to a new line', async () => {
        const f = await setup({ everyone: true });
        await dom.locator('[data-action="sms"]').evaluate(el => { el.dataset.lineId = 'line-A'; });
        await dom.locator('#active').evaluate(el => { el.dataset.lineId = 'line-B'; });
        await assert.rejects(f.everyone(), err => err.isDraftChanged);
        assert.deepEqual(await f.clicks(), ['sms']);
      });

      for (const change of ['panel', 'contact', 'line', 'draft']) {
        await t.test('premade readiness cannot survive replacement: ' + change, async () => {
          const f = await setup();
          assert.equal(await f.ready(), 'topPremade');
          await dom.locator('#active').evaluate((el, what) => {
            if (what === 'panel') el.replaceWith(el.cloneNode(true));
            if (what === 'contact') el.dataset.contactId = 'contact-C';
            if (what === 'line') el.dataset.phone = '2025550199';
            if (what === 'draft') el.querySelector('textarea').value = 'Changed fixture';
          }, change);
          await assert.rejects(f.dispatch(), err => err.isDraftChanged === true);
          assert.deepEqual(await f.clicks(), ['choose']);
        });
      }

      for (const attr of ['data-account-id', 'data-contact-id', 'data-phone']) {
        await t.test('a Send button cannot override the selected ' + attr, async () => {
          const f = await setup();
          assert.equal(await f.ready(), 'topPremade');
          await dom.locator('#active button').evaluate((el, name) => el.setAttribute(name, '2025550199'), attr);
          await assert.rejects(f.dispatch(), err => err.isDraftChanged === true);
          assert.ok(f.events.includes('[CONTROL_OBSERVATION] send_scope_lost'));
          assert.deepEqual(await f.clicks(), ['choose']);
        });
      }

      for (const [notice, kind] of [
        ['This number has opted out', 'dnc'],
        ['You have to wait before sending another message', 'cooldown'],
      ]) {
        await t.test('a new ' + kind + ' notice overrides a ready premade', async () => {
          const f = await setup();
          assert.equal(await f.ready(), 'topPremade');
          await dom.locator('#active').evaluate((el, message) => {
            const alert = document.createElement('div');
            alert.setAttribute('role', 'alert');
            alert.textContent = message;
            el.append(alert);
          }, notice);
          await assert.rejects(f.dispatch(), err => err.isLineRestriction && err.kind === kind);
          assert.deepEqual(await f.clicks(), ['choose']);
        });
      }

      await t.test('Next replaces wizard, then sends once within original conversation', async () => {
        const f = await setup({ wizard: true });
        assert.equal(await f.ready('chatStarter'), 'bottomChatStarter');
        assert.deepEqual(await f.clicks(), ['start', 'next']);
        await f.dispatch();
        assert.deepEqual(await f.clicks(), ['start', 'next', 'send']);
      });

      const oldDraft = '<textarea id="message-input">Previous draft</textarea>';
      for (const prior of [oldDraft + send, send]) {
        await t.test('inert Chat Starter cannot authorize an old Send ' +
          (prior === send ? 'without a draft' : 'with its stale draft'), async () => {
          const f = await setup({ wizard: true });
          await dom.locator('#wizard').evaluate((el, html) => {
            el.querySelector('[data-action="start"]').setAttribute('data-noop', '');
            el.insertAdjacentHTML('beforeend', html);
          }, prior);
          await assert.rejects(f.ready('chatStarter'));
          assert.deepEqual(await f.clicks(), ['start']);
        });
      }

      await t.test('Chat Starter skips the stale ready draft and requires the draft selected by Next', async () => {
        const f = await setup({ wizard: true });
        await dom.locator('#wizard').evaluate((el, html) => el.insertAdjacentHTML('beforeend', html), oldDraft + send);
        assert.equal(await f.ready('chatStarter'), 'bottomChatStarter');
        assert.deepEqual(await f.clicks(), ['start', 'next']);
        assert.equal(await dom.locator('#active textarea').inputValue(), 'Selected fixture');
        await f.dispatch();
        assert.deepEqual(await f.clicks(), ['start', 'next', 'send']);
      });

      for (const [attr, before, after] of [
        ['data-line-id', 'line-A', 'line-B'], ['data-phone', '2025550101', '2025550199'],
      ]) {
        await t.test('Next cannot change inner ' + attr + ' under an unlabelled conversation', async () => {
          const f = await setup({ wizard: true, recipient: { url: destination.url },
            replacement: '<form ' + attr + '="' + after + '">' + draft + send + '</form>' });
          await dom.locator('#active').evaluate((el, { attr, before }) => {
            for (const key of ['data-account-id', 'data-contact-id', 'data-phone']) el.removeAttribute(key);
            el.querySelector('#wizard').setAttribute(attr, before);
          }, { attr, before });
          await assert.rejects(f.ready('chatStarter'));
          assert.ok(f.events.includes('[CONTROL_OBSERVATION] send_scope_lost'));
          assert.deepEqual(await f.clicks(), ['start', 'next']);
        });
      }

      await t.test('a different conversation’s old top card cannot mask the opened Chat Starter', async () => {
        const f = await setup({ wizard: true, everyone: true });
        await dom.locator('[data-contact-id="contact-B"]').evaluate(el => el.insertAdjacentHTML('afterbegin',
          '<div data-testid="other" class="rounded-2xl bg-blue-100" data-action="wrong-choice">Other</div>'));
        const result = await f.everyone();
        assert.equal(result.result, 'messaged');
        assert.equal(result.sentCount, 1);
        assert.deepEqual(await f.clicks(), ['sms', 'start', 'next', 'send']);
      });

      await t.test('Next remount changing the target line cannot inherit readiness', async () => {
        const f = await setup({ wizard: true, wrongLine: true });
        await assert.rejects(f.ready('chatStarter'));
        assert.deepEqual(await f.clicks(), ['start', 'next']);
      });
    });
  }
});
