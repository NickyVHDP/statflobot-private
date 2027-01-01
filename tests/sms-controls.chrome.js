'use strict';

// node --test tests/sms-controls.chrome.js
// The actual EmbeddedPage resolves selectors, indexes and serialized functions.
// Only its transport and clock are replaced; no live app/profile is reachable.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('playwright');
const selectors = require('../src/selectors');

function fixture(dom) {
  const logs = [];
  const f = { now: 0, logs };
  const logger = Object.fromEntries(['info', 'warn', 'debug', 'error', 'success'].map(level =>
    [level, message => logs.push(message)]));
  const clock = class extends Date { static now() { return f.now; } };
  function load(file, dependencies) {
    const scope = vm.createContext({
      module: { exports: {} }, URL, Date: clock, process: { platform: 'fixture' },
      require(id) {
        if (id === './logger') return logger;
        assert.ok(Object.hasOwn(dependencies, id), id);
        return dependencies[id];
      },
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), scope);
    return scope;
  }
  const bridge = load('embedded-page.js', { http: {} });
  bridge.httpRequest = async (method, url, body) => {
    assert.equal(url, 'https://offline.invalid/api/embedded/evaluate');
    const result = await dom.evaluate('(' + body.fn + ')(...' + JSON.stringify(body.args) + ')');
    return { result };
  };
  const page = new bridge.module.exports.EmbeddedPage('https://offline.invalid');
  page.waitForTimeout = async ms => { f.now += ms; await f.tick?.(); };
  const bot = load('statflo.js', {
    dns: {}, './config': { defaultTimeout: 500, sendReadySettleMs: 100, spaSettleWait: 0,
      accountsUrl: 'https://offline.invalid/accounts' },
    './selectors': selectors, './control-readiness': require('../src/control-readiness'),
  });
  bot.returnToList = async () => {};
  f.bot = bot;
  f.page = page;
  f.scan = () => bot.getEnabledSmsLines(page);
  f.open = line => bot.openSmsControl(page, line.handle, true);
  f.wait = (line, ms = 300) => bot.waitForComposerAfterSmsLineClick(page, ms, line);
  f.run = () => bot.handleNextActionMultiLineFallback(page, 1,
    { text: 'fixture draft' }, 'test', 'test', '3rd Attempt');
  f.observed = code => logs.includes('[CONTROL_OBSERVATION] ' + code);
  return f;
}

const sms = (number = '2025550101', attributes = '') =>
  '<button class="dialTwilio js-trigger-twilio-message row-icon-sms" data-phone="' + number +
  '" ' + attributes + '>SMS</button>';
const profile = content => '<main data-account-id="fixture-account">' + content + '</main>';
const composer = '<form><textarea id="message-input"></textarea>' +
  '<button type="button" onclick="this.disabled=true;window.sent++">Send</button></form>';

test('offline SMS adapter: account, line, hit testing and reply evidence', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true });
  await context.route('**/*', route => route.abort());
  const dom = await context.newPage();

  async function setup(content) {
    await dom.setContent(profile(content));
    await dom.evaluate(() => {
      window.opened = 0;
      window.sent = 0;
      document.body.onclick = e => { if (e.target.matches('.row-icon-sms')) window.opened++; };
    });
    return fixture(dom);
  }
  const counts = () => dom.evaluate(() => [window.opened, window.sent]);

  await t.test('a visible dialog tied to sending another message blocks readiness and dispatch; no repeat clicks', async () => {
    const f = await setup(composer + '<div role="dialog"><h3>Hold on!</h3><p>You have to wait before sending another message.</p></div>');
    await dom.locator('textarea').fill('fixture draft');
    for (const check of [() => f.bot.waitForFirstAttemptMessageUiReady(f.page),
      () => f.bot.pollSendEnabled(f.page), () => f.bot.clickSend(f.page, 'fixture draft')]) {
      await assert.rejects(check(), err => err.isRecentMessage === true);
    }
    assert.deepEqual(await counts(), [0, 0]);
    assert.equal(f.now, 0);
  });

  await t.test('one anonymous SMS row with a fresh explicit wait is a normal recent-contact skip', async () => {
    const f = await setup('<button>View Account</button>' + sms(''));
    await dom.locator('.row-icon-sms').evaluate(el => {
      el.onclick = () => { el.parentNode.innerHTML = '<div role="alert">Hold on! Wait before sending another message.</div>'; };
    });
    const outcome = await f.run();
    assert.equal(outcome.reason, 'SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE');
    assert.deepEqual(await counts(), [1, 0]);
  });

  await t.test('offscreen row and moving layout settle before a single click', async () => {
    const f = await setup('<div style="height:170vh"></div>' + sms());
    const [line] = await f.scan();
    f.tick = async () => {
      if (f.now === 240) await dom.locator('button').evaluate(el => { el.style.marginLeft = '45px'; });
    };
    await f.open(line);
    assert.ok(f.now >= 360);
    assert.ok(f.observed('sms_offscreen') && f.observed('sms_unsettled') && f.observed('sms_recovered'));
    assert.deepEqual(await counts(), [1, 0]);
    await assert.rejects(f.open(line));
    assert.deepEqual(await counts(), [1, 0]);
  });

  await t.test('a temporary cover clears; a persistent one is never bypassed', async () => {
    for (const recover of [true, false]) {
      const f = await setup(sms() + '<aside style="position:fixed;inset:0;z-index:5"></aside>');
      const [line] = await f.scan();
      if (recover) {
        f.tick = async () => { if (f.now === 240) await dom.locator('aside').evaluate(el => el.remove()); };
        await f.open(line);
      } else await assert.rejects(f.open(line), /covered/);
      assert.ok(f.observed('sms_covered') && !f.observed('sms_hidden'));
      assert.deepEqual(await counts(), [recover ? 1 : 0, 0]);
    }
  });

  for (const [reason, mutate] of [
    ['hidden', el => { el.hidden = true; }],
    ['disabled', el => { el.disabled = true; }],
    ['detached', el => el.remove()],
    ['identity_changed', el => el.replaceWith(el.cloneNode(true))],
    ['identity_changed', el => { el.dataset.phone = '2025550199'; }],
    ['identity_changed', el => { el.parentElement.dataset.accountId = 'other'; }],
  ]) {
    await t.test('reject ' + reason + ' during scroll: ' + mutate, async () => {
      const f = await setup(sms());
      const [line] = await f.scan();
      f.tick = async () => { if (f.now === 120) await dom.locator('button').evaluate(mutate); };
      await assert.rejects(f.open(line), new RegExp(reason));
      assert.ok(f.observed('sms_' + reason));
      assert.deepEqual(await counts(), [0, 0]);
    });
  }

  await t.test('conflicting, duplicate or unlabeled lines never become distinct identities', async () => {
    const f = await setup(sms() + sms('+1 (202) 555-0101') +
      '<li>202-555-0102' + sms('2025550103') + '</li>' + sms('', 'data-testid="1234567890"') +
      '<div role="row"><a href="tel:+12025550104">Call</a>' + sms('') + '</div>');
    const lines = await f.scan();
    assert.deepEqual(Array.from(lines, l => l.ambiguous), [true, true, true, true, false]);
    assert.equal(lines[4].key, 'tel:2025550104');
    const next = await f.scan();
    for (const line of lines.filter(l => l.ambiguous)) assert.ok(next.every(l => l.key !== line.key));
    assert.doesNotMatch(f.logs.join(' '), /202555|fixture-account|tel:|pos:/);
  });

  await t.test('a stale composer or a reply for another line cannot be used', async () => {
    const stale = await setup(sms() + composer);
    await assert.rejects(stale.open((await stale.scan())[0]), /identity_changed/);
    assert.deepEqual(await counts(), [0, 0]);
    const f = await setup(sms());
    const [line] = await f.scan();
    await f.open(line);
    await dom.locator('main').evaluate((el, html) => {
      el.innerHTML = '<section data-number="2025550199">' + html + '</section>';
    }, composer);
    assert.equal((await f.wait(line)).reason, 'identity-changed');
    assert.deepEqual(await counts(), [1, 0]);
  });

  await t.test('a late composer with visible loading is accepted without another click', async () => {
    const f = await setup(sms() + '<div role="progressbar">Loading</div>');
    const [line] = await f.scan();
    await f.open(line);
    f.tick = async () => {
      if (f.now > 13500) await dom.locator('main').evaluate((el, html) => { el.innerHTML = html; }, composer);
    };
    assert.equal((await f.wait(line, 13000)).found, true);
    assert.ok(f.observed('composer_late') && !f.observed('sms_no_composer'));
    assert.deepEqual(await counts(), [1, 0]);
  });

  for (const [kind, text] of [
    ['dnc', 'This contact has opted out'], ['blocked', 'You must wait until tomorrow'],
    ['blocked', 'Hold on!'], ['blocked', 'Hold on! You must wait until the page loads.'],
    ['cooldown', 'Hold on! You have to wait before sending another message.'],
    ['cooldown', 'Please wait 24 hours before you can send another text.'],
    ['blocked', 'Daily limit reached. Wait before sending another message.'],
    ['dnc', 'This contact has opted out. Wait before sending another message.'],
    ['blocked', 'Messaging has been disabled'], ['timeout', ''],
  ]) {
    await t.test('distinguish dispatched result: ' + kind + ' ' + text, async () => {
      const f = await setup(sms() + '<div role="log"><div role="alert">Do not contact</div></div>');
      const [line] = await f.scan();
      await f.open(line);
      if (text) await dom.locator('main').evaluate((el, text) => {
        el.innerHTML = '<div role="alert">' + text + '</div>';
      }, text);
      assert.equal((await f.wait(line)).reason, kind);
      assert.equal(f.observed('composer_timeout'), kind === 'timeout');
      assert.ok(f.observed('sms_dispatched') && f.observed(kind === 'timeout' ? 'sms_no_composer' : 'sms_' + kind));
      assert.deepEqual(await counts(), [1, 0]);
    });
  }

  await t.test('same form and draft cannot transfer a Send across contact or phone changes', async () => {
    for (const attr of ['data-account-id', 'data-phone']) {
      const f = await setup(sms());
      const [line] = await f.scan();
      await f.open(line);
      await dom.locator('main').evaluate((el, html) => { el.innerHTML = html; }, composer);
      assert.equal((await f.wait(line)).found, true);
      await dom.locator('textarea').fill('fixture draft');
      assert.ok(await f.bot.pollSendEnabled(f.page, 300));
      await dom.locator('main').evaluate((el, name) => el.setAttribute(name, '2025550199'), attr);
      await assert.rejects(f.bot.clickSend(f.page, 'fixture draft', undefined, line.destination), /SEND_TARGET_CHANGED/);
      assert.deepEqual(await counts(), [1, 0]);
    }
  });

  await t.test('direct normal and Everyone stop on recipient drift or disappearing metadata', async () => {
    for (const everyone of [false, true]) {
      for (const attr of ['data-account-id', 'data-contact-id', 'data-phone']) {
        for (const value of ['2025550199', null]) {
          const f = await setup('<section data-contact-id="contact-a" data-phone="2025550102">' +
            composer + '</section><button onclick="window.fallback=true">View Account</button>');
          await dom.evaluate(({ attr, value }) => {
            window.fallback = false;
            document.querySelector('textarea').oninput = e => {
              const owner = e.target.closest('[' + attr + ']');
              if (owner && value) owner.setAttribute(attr, value);
              else owner?.removeAttribute(attr);
            };
          }, { attr, value });
          const run = everyone ? f.bot.runNextActionEveryoneMode : f.bot.runNextActionAttemptShared;
          await assert.rejects(run(f.page, 1, { text: 'fixture draft' }, 'test', 'test'),
            err => err.name === 'SEND_TARGET_CHANGED' && err.isDraftChanged);
          assert.ok(f.observed('send_target_changed'));
          assert.equal(await dom.evaluate(() => window.fallback), false);
          assert.deepEqual(await counts(), [0, 0]);
        }
      }
    }
  });

  await t.test('URL-only direct thread change stops a same-form, same-draft send', async () => {
    const f = await setup(composer);
    await dom.evaluate(() => {
      document.querySelector('main').removeAttribute('data-account-id');
      document.querySelector('textarea').oninput = () => { window.location.hash = 'other-contact'; };
    });
    await assert.rejects(f.bot.runNextActionAttemptShared(f.page, 1, { text: 'fixture draft' }, 'test', 'test'),
      err => err.name === 'SEND_TARGET_CHANGED' && err.isDraftChanged);
    assert.deepEqual(await counts(), [0, 0]);
  });

  await t.test('Everyone does not navigate Back after a covered, undispatched row', async () => {
    const f = await setup('<button>View Account</button><span style="position:relative">' + sms() +
      '<i style="position:absolute;inset:0;z-index:3"></i></span>' + sms('2025550102'));
    await dom.locator('main').evaluate((el, html) => {
      el.lastElementChild.onclick = () => { el.innerHTML = html; };
    }, composer);
    let backs = 0;
    f.page.goBack = async () => { backs++; };
    const outcome = await f.bot.runNextActionEveryoneMode(f.page, 1, { text: 'fixture draft' }, 'test', 'test');
    assert.equal(outcome, 'messaged', f.logs.slice(-18).join('\n'));
    assert.equal(backs, 0);
    assert.ok(f.observed('sms_covered'));
    assert.deepEqual(await counts(), [1, 1]);
  });

  await t.test('a late explicit messaging restriction overrides prior readiness', async () => {
    for (const alert of [
      '<span data-testid="messaging-restriction">This number has opted out</span>',
      '<div role="alert">Messaging unavailable</div>',
    ]) {
      const f = await setup(composer);
      await dom.locator('textarea').fill('fixture draft');
      assert.equal(await f.bot.pollSendEnabled(f.page, 300), true);
      await dom.locator('main').evaluate((el, html) => el.insertAdjacentHTML('beforeend', html), alert);
      await assert.rejects(f.bot.clickSend(f.page, 'fixture draft'),
        alert.includes('opted out') ? /SKIPPED_LINES_NOT_FULLY_ATTEMPTED/ : /SEND_BUTTON_NOT_FOUND/);
      assert.deepEqual(await counts(), [0, 0]);
    }
  });

  await t.test('matching one ID cannot override a conflicting account or contact', async () => {
    for (const attr of ['data-account-id', 'data-contact-id']) {
      const f = await setup('<section data-phone="2025550102">' + composer + '</section><button>View Account</button>');
      await dom.locator('main').evaluate((el, args) => {
        el.dataset.contactId = 'contact-a';
        el.lastElementChild.onclick = () => {
          el.setAttribute(args.attr, 'other');
          el.innerHTML = args.rows;
        };
      }, { attr, rows: sms() + sms('2025550102') });
      assert.equal(await f.bot.runNextActionEveryoneMode(f.page, 1, { text: 'fixture draft' }, 'test', 'test'), 'messaged');
      assert.deepEqual(await counts(), [0, 1]);
    }
  });

  await t.test('profile, intent and reply route evidence must agree with explicit account IDs', async () => {
    const f = await setup(sms());
    const [line] = await f.scan();
    const conflict = { account: 'fixture-account', url: 'https://offline.invalid/accounts/other' };
    assert.equal(f.bot.bindSmsProfile([line], conflict), null);
    const wrong = { ...line, profile: { ...line.profile, ...conflict } };
    assert.equal(f.bot.bindSmsProfile([wrong]), null);
    await dom.locator('main').evaluate((el, html) => { el.innerHTML = html; }, composer);
    assert.equal(await f.bot.verifySmsReply(f.page, await f.page.$('#message-input'), wrong), false);
    const parse = f.bot.smsRouteAccount;
    assert.equal(parse('https://offline.invalid/accounts?client=fixture'), 'fixture');
    for (const url of ['https://unrelated.invalid/accounts?client=fixture',
      'https://offline.invalid/t/conversations?client=fixture',
      'https://offline.invalid/accounts?client=fixture&client=another']) assert.equal(parse(url), '');
  });

  await t.test('an old restriction cannot be tallied against a new line', async () => {
    const f = await setup(sms() + '<div role="alert">This contact has opted out</div>');
    await assert.rejects(f.open((await f.scan())[0]), /existing restriction/);
    assert.ok(f.observed('sms_blocked') && !f.observed('sms_dnc'));
    assert.deepEqual(await counts(), [0, 0]);
  });

  await t.test('Everyone skips the verified direct recipient even when it is the second row', async () => {
    const f = await setup('<section data-phone="2025550102">' + composer + '</section><button>View Account</button>');
    await dom.locator('main').evaluate((el, args) => {
      el.lastElementChild.onclick = () => {
        el.innerHTML = args.rows;
        el.querySelectorAll('button').forEach(button => {
          button.onclick = () => {
            window.selected = button.dataset.phone;
            el.innerHTML = args.composer;
          };
        });
      };
    }, { rows: sms() + sms('2025550102'), composer });
    const result = await f.bot.runNextActionEveryoneMode(f.page, 1, { text: 'fixture draft' }, 'test', 'test', '3rd Attempt');
    assert.equal(result, 'messaged');
    assert.deepEqual(await counts(), [1, 2]);
    assert.equal(await dom.evaluate(() => window.selected), '2025550101');
  });

  await t.test('3rd Attempt normal: restored line must match both account and original number', async () => {
    for (const change of ['account', 'number', 'none']) {
      const f = await setup('<button>View Account</button>' + sms() + sms('2025550102') + sms('2025550103'));
      await dom.locator('main').evaluate(el => {
        el.querySelector('.row-icon-sms').onclick = () => {
          el.innerHTML = '<div role="alert">You messaged this contact too recently</div>';
        };
      });
      f.page.goBack = () => dom.locator('main').evaluate((el, args) => {
        if (args.change === 'account') el.dataset.accountId = 'another-account';
        el.innerHTML = args.button;
        el.querySelector('button').onclick = () => { el.innerHTML = args.composer; };
      }, { change, button: sms(change === 'number' ? '2025550199' : '2025550102'), composer });
      const outcome = await f.run();
      assert.equal(outcome.result || outcome, change === 'none' ? 'messaged' : 'skipped');
      assert.deepEqual(await counts(), change === 'none' ? [2, 1] : [1, 0]);
      assert.doesNotMatch(f.logs.join(' '), /202555|fixture-account|tel:|pos:|fixture draft/);
    }
  });
});
