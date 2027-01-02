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
      lists: { '1st Attempt': { navMode: 'statusFilter' } }, accountsUrl: 'https://offline.invalid/accounts' },
    './dnc-activity': require('../src/dnc-activity'),
    './page-structure': require('../src/page-structure'),
    './selectors': selectors, './control-readiness': require('../src/control-readiness'),
  });
  bot.returnToList = async () => {};
  bot.returnToSmartListsDirect = async () => {};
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

test('embedded adapter: failures capture only structural states; retries and dispatch stay in the bot', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true });
  const local = 'https://offline.invalid/accounts';
  await context.route('**/*', route => route.request().url() === local
    ? route.fulfill({ contentType: 'text/html', body: '<main></main>' }) : route.abort());
  const dom = await context.newPage();
  await dom.goto(local);
  const marks = f => f.logs.filter(row => row.startsWith('[PAGE_STRUCTURE]'));
  const sample = message => require('../src/diagnostic-privacy').parsePageStructure(message);
  const draft = 'offline-only marker';
  await dom.setContent('<form><textarea id="message-input">' + draft +
    '</textarea><button type="button" disabled aria-label="Send">Send</button></form>');
  await dom.evaluate(() => { window.clicks = 0; document.onclick = () => window.clicks++; });
  const f = fixture(dom);
  await assert.rejects(f.bot.clickSend(f.page, draft), /SEND_BUTTON_NOT_FOUND/);
  assert.equal(marks(f).length, 1);
  const { point, fields } = sample(marks(f)[0]);
  assert.equal(point, 'clickSend');
  assert.equal(fields[0], 'send');
  assert.ok(fields.includes('disabled'));
  assert.doesNotMatch(marks(f)[0], /marker/);
  assert.equal(await dom.evaluate(() => window.clicks), 0);
  await dom.evaluate(() => { document.querySelector('button').disabled = false; });
  const success = fixture(dom);
  assert.equal(await success.bot.pollSendEnabled(success.page), true);
  await success.bot.clickSend(success.page, draft);
  assert.equal(await dom.evaluate(() => window.clicks), 1);
  assert.deepEqual(marks(success), []);
  await dom.setContent('<main></main>');
  const empty = fixture(dom);
  assert.equal((await empty.wait(undefined)).reason, 'timeout');
  assert.equal(sample(marks(empty)[0]).point, 'waitForComposerAfterSmsLineClick');
  assert.ok(empty.observed('sms_no_composer'));
  await dom.setContent('<div role="alert">Hold on! You have to wait before sending another message.</div>');
  const blocked = fixture(dom);
  assert.equal((await blocked.wait(undefined)).reason, 'cooldown');
  assert.deepEqual(marks(blocked), []);
});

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
  const lineRow = (n, label = '', attributes = 'disabled') =>
    '<li>' + sms('202555010' + n, attributes) + label + '</li>';
  const dncBadge = '<span class="badge">SMS DNC</span>';
  const inventory = f => f.logs.filter(row => row.startsWith('[SMS_LINE_INVENTORY]'));
  const account = rows => '<button>View Account</button><h3>Phone lines (4)</h3><ul>' + rows + '</ul>';

  await t.test('a generic badge can refer to calls: inspect the SMS control on that row, not the call button', async () => {
    for (const everyone of [false, true]) {
      const badge = '<span class="badge">DNC</span>';
      const f = await setup(account(
        lineRow(1, badge, 'aria-disabled="true"') +
        lineRow(2, badge + badge, 'disabled') +
        lineRow(3, badge + '<button disabled>Call</button>', '') +
        lineRow(4, '<span>Do not call</span>', '')));
      const targets = await f.scan();
      assert.deepEqual(Array.from(targets, t => t.key), ['tel:2025550103', 'tel:2025550104']);
      const result = await f.bot.inspectLines(f.page);
      assert.equal(result.hasActiveSms, true);
      assert.deepEqual(inventory(f), [
        '[SMS_LINE_INVENTORY] observed=4 reported=4 dnc=0 candidates=2 disabled=2 callOnly=1 unspecified=3 coverage=complete',
      ]);
      assert.deepEqual(await counts(), [0, 0]);
      await dom.locator('main').evaluate((el, html) => {
        const original = el.innerHTML;
        window.selectedRows = [];
        window.restoreFixture = () => { el.innerHTML = original; };
        el.onclick = e => {
          if (!e.target.matches('.row-icon-sms')) return;
          window.selectedRows.push(e.target.dataset.phone);
          el.innerHTML = html;
        };
      }, composer);
      f.page.goBack = () => dom.evaluate(() => window.restoreFixture());
      const outcome = everyone
        ? await f.bot.runNextActionEveryoneMode(f.page, 1, { text: 'fixture draft' }, 'test', 'test')
        : await f.run();
      assert.equal(outcome, 'messaged');
      assert.deepEqual(await counts(), everyone ? [2, 2] : [1, 1]);
      assert.deepEqual(await dom.evaluate(() => window.selectedRows),
        everyone ? ['2025550103', '2025550104'] : ['2025550103']);
    }
  });

  await t.test('two badges among four lines: normal mode checks an unmarked line and stops on acceptance', async () => {
    const f = await setup(account(lineRow(1, dncBadge) + lineRow(2, dncBadge) +
      lineRow(3, '', '') + lineRow(4, '', '')));
    await dom.locator('main').evaluate((el, html) => {
      for (const btn of el.querySelectorAll('.row-icon-sms')) {
        btn.onclick = () => { window.selected = btn.dataset.phone; el.innerHTML = html; };
      }
    }, composer);
    assert.equal(await f.run(), 'messaged');
    assert.equal(await dom.evaluate(() => window.selected), '2025550103');
    assert.deepEqual(await counts(), [1, 1]);
    assert.deepEqual(inventory(f), [
      '[SMS_LINE_INVENTORY] observed=4 reported=4 dnc=2 candidates=2 disabled=0 callOnly=0 unspecified=0 coverage=complete',
    ]);
    assert.doesNotMatch(f.logs.join(' '), /202555|fixture-account|ALL_LINES_SMS_DNC/);
  });

  await t.test('all four lines explicitly marked and disabled: one observation, no account activity in either mode', async () => {
    for (const everyone of [false, true]) {
      const f = await setup(account([1,2,3,4].map(n => lineRow(n, dncBadge)).join('')) +
        '<button onclick="window.written=true">Log an Activity</button>');
      const result = everyone
        ? await f.bot.runNextActionEveryoneMode(f.page, 1, { text: 'fixture draft' }, 'test', 'test')
        : await f.run();
      assert.equal(result.reason, 'SKIPPED_ALL_LINES_SMS_DNC');
      assert.deepEqual(await counts(), [0, 0]);
      assert.ok(!await dom.evaluate(() => window.written));
      assert.deepEqual(inventory(f), [
        '[SMS_LINE_INVENTORY] observed=4 reported=4 dnc=4 candidates=0 disabled=0 callOnly=0 unspecified=0 coverage=complete',
      ]);
      assert.doesNotMatch(f.logs.join(' '), /dncLogged=true|dnc_saved/);
    }
  });

  await t.test('all gray SMS buttons block the account for texting; unrelated labels cannot verify an opt-out', async () => {
    const f = await setup(account(lineRow(1, '<button><span>DNC</span></button>') +
      lineRow(2, '<span hidden>DNC</span>') + lineRow(3, '<div role="log"><b>DNC</b></div>') +
      lineRow(4, '<span style="color:red">Not DNC</span>')));
    assert.equal((await f.run()).reason, 'SKIPPED_ALL_SMS_DISABLED');
    assert.deepEqual(inventory(f), [
      '[SMS_LINE_INVENTORY] observed=4 reported=4 dnc=0 candidates=0 disabled=4 callOnly=0 unspecified=0 coverage=complete',
    ]);
    assert.deepEqual(await counts(), [0, 0]);
  });

  await t.test('incomplete, unstable or ambiguous profiles never establish a full-account restriction', async () => {
    const all = [1, 2, 3, 4].map(n => lineRow(n, dncBadge)).join('');
    for (const [html, coverage, change] of [
      [account(lineRow(1, dncBadge) + lineRow(2, dncBadge)), 'partial'],
      [account(all).replace('Phone lines (4)', 'Activities (4)'), 'unknown'],
      [account(all) + '<h4>5 lines</h4>', 'ambiguous'],
      [account(all) + '<div role="progressbar">Busy</div>', 'loading'],
      [account(all.replace('2025550102', '2025550101')), 'ambiguous'],
      [account(all.replace('2025550102', '')), 'ambiguous'],
      [account(all) + '<li class="phone-row">No SMS</li>', 'ambiguous'],
      [account(all) + '<div data-testid="phone-row">No SMS</div>', 'ambiguous'],
      [account(all.replace('disabled', '')), 'ambiguous'],
      [account(all), 'ambiguous', el => { el.dataset.accountId = 'different'; }],
      [account(all), 'ambiguous', el => { el.querySelector('.row-icon-sms').dataset.phone = '2025550199'; }],
    ]) {
      const f = await setup(html);
      if (change) f.tick = async () => { if (f.now === 1600) await dom.locator('main').evaluate(change); };
      assert.equal((await f.run()).reason, 'SKIPPED_DNC_UNVERIFIED', coverage);
      assert.equal(inventory(f).length, 1);
      assert.ok(inventory(f)[0].endsWith('coverage=' + coverage), inventory(f)[0]);
      assert.deepEqual(await counts(), [0, 0]);
    }
  });

  // Offline, detached page: these use real selector IDs, not real accounts.
  // The receipt is deliberately synthetic. A different UI must stay unverified.
  const confirmedRows = [1,2,3,4].map(n => lineRow(n, dncBadge)).join('');
  async function activity(scenario, rows = confirmedRows) {
    const f = await setup('<a class="crm-list-account-name" href="https://offline.invalid/accounts/fixture-account" onclick="return false">Fixture</a>' +
      account(rows) + '<button id="open">Log an Activity</button><button>Call</button>');
    const id = selector => selector.split('#')[1].replaceAll('\\', '');
    await dom.evaluate(({ scenario, outcome, radio }) => {
      window.actions = { opened: 0, saved: 0, call: 0 };
      const main = document.querySelector('main');
      const success = '<div role="status">DNC activity successfully saved</div>';
      if (scenario === 'stale') main.insertAdjacentHTML('beforeend', success);
      if (scenario === 'alert') main.insertAdjacentHTML('beforeend', '<div role="alert">Hold on!</div>');
      main.lastElementChild.onclick = () => window.actions.call++;
      document.querySelector('#open').onclick = () => {
        window.actions.opened++;
        const form = document.createElement('form');
        form.innerHTML = '<select id="conversationSelectType"><option value="">Choose</option></select>' +
          '<select id="' + outcome + '"><option value="">Choose</option><option value="DNC">DNC</option></select>' +
          '<label>All Channels<input type="radio" id="' + radio + '"></label><textarea id="phoneMessage"></textarea>' +
          '<button type="button" class="stfloCallWidget__button stfloCallWidget__button--save">Save</button>';
        main.appendChild(form);
        const input = form.querySelector('select');
        const choice = form.querySelector('input');
        if (scenario === 'missing') input.remove();
        if (scenario === 'radio') choice.disabled = true;
        if (scenario === 'ambiguous') form.append(input.cloneNode(true));
        if (scenario === 'note') form.querySelector('textarea').value = 'Existing draft';
        if (scenario === 'delayed') window.releaseOptions = () => input.add(new Option('SMS', '4'));
        else input.add(new Option(scenario === 'wrong' ? 'Voice' : 'SMS', '4'));
        choice.onchange = () => {
          if (scenario === 'switch') main.dataset.accountId = 'other';
          if (scenario === 'enabled') main.querySelector('.row-icon-sms').disabled = false;
          if (scenario === 'added') main.querySelector('h3').innerText = '5 lines';
          if (scenario === 'changed') main.querySelector('.badge').textContent = 'DNC';
          if (scenario === 'reset') input.value = '';
        };
        form.querySelector('button').onclick = () => {
          window.actions.saved++;
          window.actions.values = [input.value, document.getElementById(outcome).value, choice.checked,
            form.querySelector('textarea').value];
          form.remove();
          if (scenario === 'generic') main.insertAdjacentHTML('beforeend', '<div role="status">Saved</div>');
          if (scenario === 'unrelated') document.body.insertAdjacentHTML('beforeend', success);
          if (['ok', 'delayed', 'lost'].includes(scenario)) main.insertAdjacentHTML('beforeend', success);
        };
      };
    }, { scenario, outcome: id(selectors.outcomeDropdown), radio: id(selectors.dncAllChannelsRadio) });
    const opts = { mode: 'live', logAllChannelsDnc: true, list: '1st Attempt', processedClients: new Set() };
    f.actions = () => dom.evaluate(() => window.actions);
    f.execute = (kind, run = opts) => {
      if (kind === 'first') return f.bot.processClient(f.page, 0, run);
      const target = { account: 'fixture-account' };
      const args = [f.page, 1, { text: 'fixture draft' }, 'live', 'safe', '3rd Attempt', target, run];
      return kind === 'everyone' ? f.bot.runNextActionEveryoneMode(...args)
        : f.bot.handleNextActionMultiLineFallback(...args);
    };
    if (scenario === 'delayed') f.tick = () => dom.evaluate(() => {
      if (window.releaseOptions && (window.delayedTicks = (window.delayedTicks || 0) + 1) >= 3) {
        window.releaseOptions();
        delete window.releaseOptions;
      }
    });
    if (scenario === 'lost') {
      const evaluate = f.page.evaluate.bind(f.page);
      f.page.evaluate = async (fn, ...args) => {
        const result = await evaluate(fn, ...args);
        if (result === 'submitted') throw new Error('lost response');
        return result;
      };
    }
    return f;
  }

  await t.test('first, normal and Everyone: all four text opt-outs and authorized, fully loaded form, one verified save', async () => {
    for (const kind of ['first', 'normal', 'everyone']) {
      const f = await activity(kind === 'first' ? 'delayed' : 'ok');
      const outcome = await f.execute(kind);
      assert.equal(outcome.reason, 'SKIPPED_DNC_SAVED', f.logs.slice(-10).join(' '));
      assert.equal(outcome.result, 'dnc');
      assert.ok(f.observed('dnc_saved'));
      const { opened, saved, call, values } = await f.actions();
      assert.deepEqual([opened, saved, call], [1,1,0]);
      assert.deepEqual(values.slice(0, 3), ['4', 'DNC', true]);
      assert.match(values[3], /Calls not checked/);
      assert.deepEqual(await counts(), [0,0]);
      await f.execute(kind);
      assert.equal((await f.actions()).saved, 1);
    }
  });

  await t.test('ambiguous line evidence, alerts and lack of authorization cannot even open the DNC dropdown', async () => {
    for (const [scenario, rows, run] of [
      ['ok', confirmedRows, { mode: 'live' }], ['ok', confirmedRows, { mode: 'dry', logAllChannelsDnc: true }],
      ['ok', confirmedRows.replaceAll('SMS DNC','DNC')], ['ok', confirmedRows.replace('SMS DNC', 'Do not call')],
      ['ok', confirmedRows.replace('SMS DNC', 'DNC all channels')],
      ['ok', lineRow(1, dncBadge)], ['alert', confirmedRows],
      ['ok', confirmedRows.replace('disabled', '')],
    ]) {
      const f = await activity(scenario, rows);
      await f.execute('normal', run);
      assert.deepEqual(await f.actions(), { opened:0, saved:0, call:0 });
    }
  });

  await t.test('no Save on a changed account or line, an invalid field, or an incomplete activity form', async () => {
    for (const scenario of ['missing','radio','changed','ambiguous','wrong','switch','enabled','added','note','reset']) {
      const f = await activity(scenario);
      const outcome = await f.execute('normal');
      assert.equal(outcome.reason, 'SKIPPED_DNC_NOT_LOGGED', scenario);
      assert.deepEqual(await f.actions(), { opened:1, saved:0, call:0 }, scenario);
    }
  });

  await t.test('a nested contact total, notes, or a changed status label cannot authorize the account action', async () => {
    for (const rows of [
      confirmedRows.replace(dncBadge, '<span>SMS DNC</span>'),
      confirmedRows.replace(dncBadge, 'Not ' + dncBadge),
      confirmedRows.replace(dncBadge, '<div role="note">' + dncBadge + '</div>'),
      confirmedRows.replace('SMS DNC', 'DNC — All-Channels'),
    ]) {
      const f = await activity('ok', rows);
      await f.execute('normal');
      assert.equal((await f.actions()).opened, 0);
    }
    const nested = await activity('ok', lineRow(1, dncBadge));
    await dom.locator('ul').evaluate(el => {
      el.dataset.contactId = 'subprofile';
      el.insertAdjacentHTML('afterbegin', '<h4>1 line</h4>');
    });
    await nested.execute('normal');
    assert.equal((await nested.actions()).opened, 0);
  });

  await t.test('a missing, stale or malformed first-attempt link cannot authorize a profile from the current URL', async () => {
    for (const href of ['#', '', 'https://[', '/accounts/not-the-selected-profile']) {
      const f = await activity('ok');
      f.page.url = () => 'https://offline.invalid/accounts/fixture-account';
      await dom.locator('a').evaluate((el, value) => el.setAttribute('href', value), href);
      await f.execute('first');
      assert.equal((await f.actions()).opened, 0);
    }
  });

  await t.test('a missing, generic, stale or unrelated receipt or a bridge error is not success or permission to retry', async () => {
    for (const scenario of ['missing-receipt','stale','generic','unrelated','lost']) {
      const f = await activity(scenario);
      assert.equal((await f.execute('normal')).reason, 'SKIPPED_DNC_SAVE_UNVERIFIED', scenario);
      assert.ok(f.observed('dnc_save_unknown'));
      assert.ok(!f.observed('dnc_saved'));
      await f.execute('normal');
      assert.equal((await f.actions()).saved, 1);
      assert.doesNotMatch(f.logs.join(' '), /202555|fixture-account/);
    }
  });

  await t.test('DNC supersedes a duplicate active number and a badge appearing during scroll blocks dispatch', async () => {
    const f = await setup(lineRow(1, dncBadge) + lineRow(1, '', '') + lineRow(2, '', ''));
    const lines = await f.scan();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].key, 'tel:2025550102');
    f.tick = async () => { if (f.now === 120) await dom.locator('li').last().evaluate(el => {
      el.insertAdjacentHTML('beforeend', '<b>SMS DNC</b>');
    }); };
    await assert.rejects(f.open(lines[0]), /identity_changed/);
    assert.deepEqual(await counts(), [0, 0]);
  });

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
