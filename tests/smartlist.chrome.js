'use strict';

// No CRM, account, credentials or live bridge. The engine and its renderer
// predicates run unchanged; the transport is a network-blocked Chrome page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { chromium } = require('playwright');
const { build } = require('../ui/client/node_modules/esbuild');
const { OutcomeTrace } = require('../src/outcome-trace');
const selectors = require('../src/selectors');
const { inspectSmartList } = require('../src/smartlist-state');
const read = name => fs.readFileSync(path.join(__dirname, '../src', name + '.js'), 'utf8');
const list = '3rd Attempt';

function harness(page) {
  let now = 0;
  class Clock extends Date { static now() { return now; } }
  const logs = [];
  const trace = new OutcomeTrace();
  const logger = Object.fromEntries(['info','success','warn','error','debug'].map(level => [level, msg => {
    logs.push(msg);
    trace.record(msg);
  }]));
  const adapter = vm.createContext({ module: {}, Date: Clock, setTimeout, clearTimeout,
    require(name) {
      if (name === './logger') return logger;
      if (name === 'http') return {};
      throw Error(name);
    },
  });
  vm.runInContext(read('embedded-page'), adapter);
  adapter.httpRequest = async (method, url, body) => {
    assert.equal(url, 'https://offline.invalid/api/embedded/evaluate');
    return { result: await page.evaluate('(' + body.fn + ')(...' + JSON.stringify(body.args) + ')') };
  };
  const app = new adapter.module.exports.EmbeddedPage('https://offline.invalid');
  app.waitForTimeout = async ms => {
    now += ms;
    if (await page.evaluate(ms => window.tick?.(ms), ms)) throw Error('fixture clock failed');
  };
  app.goBack = async () => page.evaluate(() => window.restoreProfile());
  const config = { accountsUrl: 'https://offline.invalid/accounts', defaultTimeout: 600, maxRetries: 1,
    lists: { [list]: { label: list, navMode: 'nextActionFilter', text: 'Fixture only' } },
    delayProfiles: { normal: { min: 1, max: 2 } },
  };
  const bot = vm.createContext({
    Date: Clock, module: {}, URL, setTimeout, clearTimeout, process: { platform: 'darwin' },
    require(name) {
      if (name === './logger') return logger;
      if (name === './config') return config;
      if (name === 'dns') return {};
      if (name === './selectors') return selectors;
      if (name === './smartlist-state') return { inspectSmartList };
      if (name === './control-readiness') return require('../src/control-readiness');
      throw Error(name);
    },
  });
  vm.runInContext(read('statflo'), bot);
  const run = (options = {}) => bot.runNextActionList(app, {
    list, mode: 'live', maxClients: Infinity, delayProfile: 'normal', processedClients: new Set(), ...options,
  });
  return { app, bot, logs, trace, run };
}

async function markup(page, ending) {
  await page.setContent(`<nav><button data-testid="nav-link-nav-conversations">Conversations</button>
    <button aria-selected="true" data-testid="main-tabs-tab-smartlist" id="tab" aria-controls="panel">Smart Lists</button></nav>
    <aside id="panel" role="tabpanel" aria-labelledby="tab">
      <button id="sl-filter-button">Filters</button><h3>Next Action: 3rd Attempt</h3>
      <div id="filters" hidden>
        <button data-testid="listbox-slf-filter-filterByNextAction-btn">3rd Attempt</button>
        <button role="option">3rd Attempt</button><button data-testid="btn" id="apply">Apply</button>
      </div>
      <div id="results"></div>
    </aside>
    <section id="conversation"></section>
    <section role="tabpanel" hidden><button data-testid="smartlist-card-0">Stale</button></section>
    <p role="status">No results found</p>`);
  await page.evaluate(ending => {
    const panel = document.querySelector('#panel');
    const results = panel.querySelector('#results');
    const thread = document.querySelector('#conversation');
    window.clicked = [];
    window.sent = [];
    window.sms = [];
    window.applied = 0;
    window.tick = undefined;
    let id, wait = 0;
    function cards(ids) {
      results.innerHTML = '';
      for (const n of ids) {
        const btn = document.createElement('button');
        btn.dataset.testid = 'smartlist-card-' + n;
        btn.textContent = 'Fixture ' + n;
        btn.onclick = () => {
          id = n;
          window.clicked.push(n);
          thread.innerHTML = '<main data-account-id="acct' + n + '"><button aria-label="View Account">View Account</button></main>';
          thread.querySelector('button').onclick = window.restoreProfile;
        };
        results.append(btn);
      }
    }
    const empty = '<button hidden data-testid="smartlist-card-9">Old</button><p role="status">No matching conversations found.</p>';
    const finish = () => {
      if (ending === 'reappear' && window.sent.length === 2) {
        results.innerHTML = '<progress></progress>';
        return;
      }
      results.innerHTML = empty;
      if (ending === 'loading') results.innerHTML += '<div role="progressbar">Loading</div>';
      if (ending === 'missing') panel.id = 'not-linked';
      if (ending === 'wrong') panel.querySelector('h3').textContent = '2nd Attempt';
      if (ending === 'unknown') results.innerHTML = '';
      if (ending === 'signin') thread.append(Object.assign(document.createElement('input'), { type: 'password' }));
      if (ending === 'earlySignin') thread.innerHTML = '<input type="password">';
      if (ending === 'renderer') window.bridgeLost = true;
    };
    window.restoreProfile = () => {
      thread.innerHTML = '<main data-account-id="acct' + id + '"></main>';
      for (let i = 1; i <= (id === 1 ? 4 : 5); i++) {
        const phone = '20255501' + id + i;
        const line = document.createElement('button');
        line.className = 'dialTwilio js-trigger-twilio-message row-icon-sms';
        line.dataset.phone = phone;
        line.textContent = 'SMS';
        line.onclick = () => {
          window.sms.push([id, i]);
          if (i === 1) return;
          thread.innerHTML = '<main data-account-id="acct' + id + '"><section data-testid="conversation-panel" data-phone="' + phone + '">' +
            '<textarea id="message-input"></textarea><button type="button">Send</button></section></main>';
          thread.querySelector('button').onclick = function () {
            window.sent.push(id);
            if (ending !== 'uncertain') this.disabled = true;
            if (id === 1 && ending !== 'uncertain') cards([2]);
            else finish();
          };
        };
        thread.firstChild.append(line);
        if (id === 2 && (i === 2 || i === 3)) {
          // Real overlay at the final hit test, not a fake return status.
          line.style.position = 'relative';
          const rect = line.getBoundingClientRect();
          const cover = document.createElement('div');
          cover.style.cssText = 'position:fixed;z-index:20;background:gray;top:' + rect.top + 'px;left:' + rect.left +
            'px;width:' + rect.width + 'px;height:' + rect.height + 'px';
          thread.firstChild.append(cover);
        }
      }
    };
    document.querySelector('#sl-filter-button').onclick = () => { document.querySelector('#filters').hidden = false; };
    document.querySelector('#apply').onclick = () => {
      document.querySelector('#filters').hidden = true;
      window.applied++;
      if (ending === 'reappear') {
        window.tick = ms => {
          if ((wait += ms) >= 600) { window.tick = undefined; cards([1, 3]); }
        };
      } else if (ending !== 'stale') finish();
    };
    if (ending === 'initial') results.innerHTML = '';
    else cards([1, 2]);
  }, ending);
}

test('Smart Lists: offline real DOM and embedded bridge', { timeout: 120000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true });
  await context.route('**/*', route => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  await t.test('owner run selection shows incomplete separately and exports only projected evidence', async () => {
    const { runEvidence } = await import('../monetization/web/lib/reliability.ts');
    const { outputFiles } = await build({
      stdin: { loader:'jsx', resolveDir: path.resolve(__dirname, '../ui/client'),
        contents: "import {createRoot} from 'react-dom/client'; import Review from './src/components/ReliabilityReview.jsx'; createRoot(document.querySelector('#app')).render(<Review/>);" },
      bundle:true, write:false, jsx:'automatic',
      plugins:[{ name:'offline', setup(b) {
        b.onResolve({ filter:/cloudApi\.js|RunFollowupThread\.jsx/ }, () => ({path:'fixture',namespace:'offline'}));
        b.onLoad({filter:/.*/,namespace:'offline'}, () => ({
          contents:"export const getAccessToken=async()=>null; export const fetchReliabilityReview=async()=>window.payload; export const cleanExpiredDashboardHistory=()=>{throw Error('read only')}; export default ()=>null;",
        }));
      } }],
    });
    const evidence = runEvidence('[INFO] [RUN_EVIDENCE] ' + JSON.stringify({v:1,stop:'smartlist-exhaustion-unverified',
      events:[[1,2,'send_accepted'],[2,4,'send_accepted'],[0,0,'list_no_empty_proof']],omitted:0}));
    await page.setContent('<main id="app"></main>');
    await page.evaluate(evidence => {
      window.payload = {runs:[{ id:'test', actorEmail:'private@example.invalid', actorName:'Fixture Person',
        lockedUsername:'FixtureLogin', list_name:'3rd Attempt', sent_count:2, skipped_count:0, failed_count:0,
        needsReview:true, status:'incomplete', categoryLabel:'List incomplete', evidence }]};
      window.URL.createObjectURL = blob => { window.exported = blob.text(); return 'blob:offline'; };
      HTMLAnchorElement.prototype.click = () => {};
    }, evidence);
    await page.addScriptTag({content:outputFiles[0].text});
    const row = page.getByRole('button',{name:/Fixture Person/});
    assert.match(await row.innerText(), /2 sent; completion could not be verified\. .*0 failed clients/);
    await row.click();
    await page.getByText(/^Run sequence/).click();
    assert.match(await page.locator('#app ol').innerText(), /Client 2 · SMS check 4.*Send accepted.*delivery not verified[\s\S]*No cards or explicit empty result/);
    await page.getByRole('button',{name:'Export'}).click();
    const json = await page.evaluate(() => window.exported);
    assert.doesNotMatch(json,/private@|Fixture Person|FixtureLogin/);
    assert.deepEqual(JSON.parse(json).runs[0].evidence, evidence);
  });
  await t.test('a stable persisted Next Action reuses identical cards without opening Filters', async () => {
    await markup(page, 'stale');
    const { bot, app } = harness(page);
    const result = await bot.navigateToSmartList(app, list);
    assert.equal(result.state, 'populated');
    assert.equal(result.count, 2);
    assert.deepEqual(await page.evaluate(() => [window.applied, document.querySelector('#filters').hidden]), [0, true]);
  });
  for (const ending of ['complete', 'loading', 'missing', 'wrong', 'unknown', 'reappear', 'signin', 'renderer', 'earlySignin', 'uncertain']) {
    await t.test('two-contact fallback: ' + ending, async () => {
      await markup(page, ending);
      const { run, trace, logs, app } = harness(page);
      if (ending === 'renderer') {
        const evaluate = app.evaluate.bind(app);
        app.evaluate = async (fn, ...args) => {
          if (fn.name === 'inspectSession' && await page.evaluate(() => window.bridgeLost)) throw Error('renderer unavailable');
          return evaluate(fn, ...args);
        };
      }
      const stats = await run();
      const details = await page.evaluate(() => ({ clicked, sent, sms, applied }));
      const expected = ending === 'reappear' ? [1, 2, 3] : ending === 'uncertain' ? [1] : [1, 2];
      assert.deepEqual(details.sent, expected, JSON.stringify({ details, stats, tail: logs.slice(-18) }));
      assert.deepEqual(details.clicked, expected);
      assert.equal(stats.processed, expected.length);
      assert.equal(stats.failed, 0);
      assert.equal(stats.dnc, 0);
      if (ending === 'earlySignin') {
        assert.equal(stats.messaged, 1);
        assert.equal(stats.skipReasons.SKIPPED_SEND_STATE_UNCERTAIN, 1);
        assert.equal(stats._runError, 'statflo-sign-in-required');
        assert.equal(trace.snapshot().steps, 'SX');
        return;
      }
      if (ending === 'uncertain') {
        assert.equal(stats.messaged, 0);
        assert.equal(stats.skipReasons.SKIPPED_SEND_STATE_UNCERTAIN, 1);
        assert.equal(trace.snapshot().steps, 'X');
        return;
      }
      assert.equal(stats.messaged, expected.length);
      assert.equal(stats.skipped, 0);
      assert.equal(trace.snapshot().steps, 'S'.repeat(expected.length));
      assert.deepEqual(details.sms.slice(0, 4), [[1,1], [1,2], [2,1], [2,4]]);
      const codes = trace.evidence().events.map(row => row[2]);
      assert.equal(codes.filter(code => code === 'send_accepted').length, expected.length);
      assert.ok(codes.includes('sms_no_composer'), codes.join(' '));
      assert.ok(codes.includes('sms_covered'), codes.join(' '));
      if (ending === 'complete' || ending === 'reappear') {
        assert.equal(stats._runError, undefined, logs.slice(-20).join('\n'));
        assert.ok(logs.some(m => m.includes('RUN_LOOP_LIST_EXHAUSTED_CONFIRMED')));
        if (ending === 'reappear') assert.equal(details.applied, 1);
      } else {
        const reasons = { signin: 'statflo-sign-in-required', renderer: 'statflo-transition-unresolved' };
        assert.equal(stats._runError, reasons[ending] || 'smartlist-exhaustion-unverified', logs.slice(-12).join('\n'));
        const evidence = { loading: 'list_loading', wrong: 'list_filter_mismatch', missing: 'list_missing_panel',
          unknown: 'list_no_empty_proof', renderer: 'list_unreadable', signin: 'sign_in_required' };
        assert.ok(codes.includes(evidence[ending]), codes.join(' '));
        assert.ok(!logs.some(m => /EXHAUSTED_CONFIRMED|Loaded smart list/.test(m)));
      }
    });
  }
  for (const everyoneMode of [null, 'next']) {
    for (const selection of ['delayed', 'ignored', 'wrong-profile', 'idless-delayed', 'idless-ignored', 'idless-remount', 'idless-anonymous']) {
      await t.test('selected card vs ' + selection + ' thread, everyone=' + !!everyoneMode, async () => {
        await markup(page, 'complete');
        await page.evaluate(selection => {
          const card = document.querySelector('#results button');
          const thread = document.querySelector('#conversation');
          if (!selection.startsWith('idless-')) card.dataset.accountId = 'acct-selected';
          if (selection === 'wrong-profile') return; // Existing fixture opens acct1.
          const show = id => {
            thread.innerHTML = '<main data-account-id="' + id + '"><section data-testid="conversation-panel">' +
              '<textarea id="message-input"></textarea><button type="button">Send</button></section></main>';
            thread.querySelector('textarea').oninput = () => window.edited.push(id);
            thread.querySelector('button').onclick = function () { window.sent.push(id); this.disabled = true; };
          };
          window.edited = [];
          show('acct-old');
          if (selection === 'idless-anonymous') thread.querySelector('main').removeAttribute('data-account-id');
          card.onclick = () => {
            window.clicked.push(1);
            let elapsed = 0;
            if (selection === 'idless-remount') show('acct-old');
            if (selection.endsWith('delayed')) window.tick = ms => {
              if ((elapsed += ms) >= 1000) { window.tick = undefined; show('acct-selected'); }
            };
          };
        }, selection);
        const { run, logs } = harness(page);
        const result = await run({ maxClients: 1, everyoneMode });
        const detail = await page.evaluate(() => ({ clicked, sent, sms, edited: window.edited || [] }));
        const expected = selection.endsWith('delayed') ? ['acct-selected'] : [];
        assert.deepEqual(detail.clicked, [1]);
        assert.deepEqual(detail.sent, expected, logs.slice(-12).join('\n'));
        assert.deepEqual(detail.sms, []);
        assert.ok(!detail.edited.includes('acct-old'));
        assert.equal(result.messaged, expected.length);
        assert.equal(result.skipped, 1 - expected.length);
        assert.equal(result.failed, 0);
      });
    }
  }
  await t.test('preview refresh on the old cards does not verify a new filter', async () => {
    await markup(page, 'stale');
    const { app } = harness(page);
    const probe = action => app.evaluate(inspectSmartList, { selectors, label: list, action });
    await page.evaluate(() => {
      document.querySelector('h3').remove();
      document.querySelector('#filters').hidden = false;
      document.querySelector('#results button').dataset.accountId = 'acct-old';
    });
    assert.equal((await probe('apply')).state, 'applied');
    await page.evaluate(() => document.querySelector('#results button').innerText = 'Fixture 1\nUpdated preview');
    assert.equal((await probe()).reason, 'stale');
    await page.evaluate(() => {
      const results = document.querySelector('#results');
      results.prepend(results.lastChild.cloneNode(true));
      results.lastChild.remove();
    });
    assert.equal((await probe()).reason, 'stale');
  });
  await t.test('initial verified empty, then stale results after Apply', async () => {
    await markup(page, 'initial');
    const { bot, app, run } = harness(page);
    assert.equal((await bot.navigateToSmartList(app, list)).state, 'empty');
    const result = await run();
    assert.equal(result.processed, 0);
    assert.equal(result._runError, undefined);
    await markup(page, 'stale');
    // A generic heading is not an active Next Action filter indicator.
    await page.evaluate(() => document.querySelector('h3').innerText = '3rd Attempt');
    await assert.rejects(bot.navigateToSmartList(app, list), { runReason: 'smartlist-exhaustion-unverified' });
    assert.equal(await page.evaluate(() => window.applied), 1);
  });
  await t.test('old empty state after a spinner or transient cards is not fresh proof', async () => {
    const { app } = harness(page);
    const probe = action => app.evaluate(inspectSmartList, { selectors, label: list, action });
    await markup(page, 'stale');
    await page.evaluate(() => {
      document.querySelector('#results').innerHTML = '<p>No results</p>';
      document.querySelector('#filters').hidden = false;
    });
    assert.equal((await probe('apply')).state, 'applied');
    await page.evaluate(() => document.querySelector('#results').append(document.createElement('progress')));
    assert.equal((await probe()).state, 'loading');
    await page.evaluate(() => document.querySelector('progress').remove());
    assert.equal((await probe()).reason, 'stale');
    await page.evaluate(() => {
      document.querySelector('#results p').hidden = true;
      document.querySelector('#results').insertAdjacentHTML('beforeend','<button data-testid="smartlist-card-a">Fixture</button>');
    });
    assert.equal((await probe()).state, 'populated');
    await page.evaluate(() => {
      document.querySelector('#results button').remove();
      document.querySelector('#results p').hidden = false;
    });
    assert.equal((await probe()).reason, 'stale');
  });
  await t.test('initial populated navigation with explicit linked option and separate detail tab', async () => {
    const { app, bot } = harness(page);
    await markup(page, 'stale');
    await page.evaluate(() => {
      document.querySelector('#panel').removeAttribute('role');
      document.querySelector('#tab').removeAttribute('aria-controls');
      document.querySelector('#conversation').setAttribute('role','tabpanel');
      document.querySelector('h3').remove();
      const field = document.querySelector('#filters button');
      field.innerText = 'Next Action';
      field.setAttribute('aria-controls', 'choices');
      field.insertAdjacentHTML('afterend','<div role="listbox" id="choices"></div>');
      const option = document.querySelector('[role="option"]');
      document.querySelector('#choices').append(option);
      option.onclick = () => option.setAttribute('aria-selected','true');
      document.querySelector('#apply').onclick = () => {
        document.querySelector('#filters').hidden = true;
        document.querySelector('#results').innerHTML = '<button data-testid="smartlist-card-a" data-account-id="a">Fixture<span>2nd Attempt preview</span></button>';
      };
    });
    const before = await bot.navigateToSmartList(app, list);
    const names = await bot.readVerifiedCardNames(app, list, before);
    assert.equal(before.state, 'populated');
    await page.evaluate(() => document.querySelector('#results span').textContent = 'New preview');
    const after = await bot.waitForClientListReady(app, 'nextActionFilter', list);
    assert.deepEqual(await bot.readVerifiedCardNames(app, list, after), names);
    assert.equal(await bot.clickVerifiedSmartCard(app, list, before, 0, names[0]), false);
  });
  await t.test('Playwright and embedded probes agree: scopes, stale nodes, busy, and filter', async () => {
    const { app, bot } = harness(page);
    for (const surface of [page, app]) {
      await markup(page, 'complete');
      const probe = opts => surface.evaluate(inspectSmartList, { selectors, label: list, ...opts });
      const state = await probe();
      assert.equal(state.count, 2);
      await page.evaluate(() => document.querySelector('#results').prepend(document.querySelector('#results').lastChild));
      assert.equal((await probe({ action:'click', revision:state.revision, index:0, key:'fixture 1' })).reason, 'card_changed');
      assert.deepEqual(await page.evaluate(() => window.clicked), []);
      await page.evaluate(() => {
        document.querySelector('#tab').removeAttribute('aria-controls');
        document.querySelector('#results').innerHTML = '<p>0 matching results</p>';
      });
      assert.equal((await probe()).state, 'empty');
      await page.evaluate(() => document.querySelector('#results').innerHTML = '<div role="dialog"><p>No results</p></div>');
      assert.equal((await probe()).reason, 'no_empty_proof');
      await page.evaluate(() => document.querySelector('#panel').setAttribute('aria-busy', 'true'));
      assert.equal((await probe()).state, 'loading');
      await page.evaluate(() => document.querySelector('h3').innerText = '2nd Attempt');
      assert.equal((await probe()).reason, 'filter_mismatch');
    }
  });
});
