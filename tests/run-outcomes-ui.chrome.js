'use strict';

// Only synthetic data and offline, in-memory UI. No CRM, worker or real clipboard.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { build } = require('../ui/client/node_modules/esbuild');

test('popup, run history and its copied summary distinguish safe stops from issues', async t => {
  const client = path.resolve(__dirname, '../ui/client');
  const compiled = await build({
    stdin: { resolveDir: client, loader:'jsx', contents:`
      import { createRoot } from 'react-dom/client';
      import CompletionModal from './src/components/CompletionModal.jsx';
      import RunHistoryScreen from './src/screens/RunHistoryScreen.jsx';
      const root = createRoot(document.querySelector('#app'));
      window.historyView = () => root.render(<RunHistoryScreen isAdmin />);
      window.showRun = stats => root.render(<CompletionModal stats={stats} status="complete" />);
    ` },
    jsx:'automatic', bundle:true, write:false,
    plugins:[{ name:'offline', setup(builder) {
      builder.onResolve({filter:/cloudApi\.js$|RunFollowupThread\.jsx$|SkipFeedbackForm\.jsx$/}, () => ({path:'stub',namespace:'offline'}));
      builder.onLoad({filter:/.*/,namespace:'offline'}, () => ({
        contents:'export const getAccessToken = async () => null; export default () => null;',
      }));
    }}],
  });
  const browser = await chromium.launch({ channel:'chrome', headless:true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline:true });
  page.setDefaultTimeout(4000);
  await page.setContent('<div id="app"></div>');
  const safe = { SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE:1, SKIPPED_MATCHING_MESSAGE:1, SKIPPED_DNC_SAVED:1 };
  const unresolved = { SKIPPED_DNC_SAVE_UNVERIFIED:1, SKIPPED_COMPOSER_TIMEOUT:1 };
  const fixtures = [
    ['Safe run', 'completed_no_sends', 0, 3, 1, 0, safe],
    ['Mixed run', 'completed', 2, 5, 1, 0, { ...safe, ...unresolved }],
    ['Incomplete run', 'incomplete', 2, 0, 0, 0, {}],
    ['Navigation', 'failed', 1, 0, 0, 0, {}],
    ['Empty run', 'completed', 0, 0, 0, 0, {}],
    ['Counters', 'completed', 4, 0, 0, 0, { SKIPPED_DNC_SAVED:1 }],
    ['One error', 'completed_with_errors', 1, 0, 0, 1, {}],
  ].map(([list_name,status,sent_count,skipped_count,dnc_count,failed_count,skip_reasons],i) =>
    ({ id:String(i), list_name, status, sent_count, skipped_count, dnc_count, failed_count, skip_reasons }));
  await page.evaluate(runs => {
    Object.defineProperty(navigator, 'clipboard', {value:{writeText:async text => { window.copied = text; }}});
    window.fetch = async url => {
      if (url !== '/api/proxy/runs') throw Error('Unexpected endpoint');
      return { ok:true, json:async () => ({runs,diagnosticsVisible:true}) };
    };
  }, fixtures);
  await page.addScriptTag({ content: compiled.outputFiles[0].text });
  const popup = index => page.evaluate(run => window.showRun({
    status:run.status, processed:run.sent_count + run.skipped_count + run.failed_count,
    messaged:run.sent_count, skipped:run.skipped_count - run.dnc_count, dnc:run.dnc_count,
    skipReasons:run.skip_reasons, failed:run.failed_count,
  }), fixtures[index]);
  const count = async (label, expected) => {
    const card = page.getByText(label, {exact:true}).locator('..');
    assert.equal(await card.locator('span').first().innerText(), expected, label);
  };
  await popup(0);
  await page.getByRole('heading', {name:'Run complete',exact:true}).waitFor();
  for (const [label,n] of [['Safe skips','2'],['DNCs saved','1'],['Skips to review','0'],['Failed clients','0']]) await count(label,n);
  await popup(1);
  await page.getByRole('heading', {name:'This run needs review'}).waitFor();
  for (const [label,n] of [['Safe skips','2'],['DNCs saved','1'],['Skips to review','2'],['Marked sent','2']]) await count(label,n);
  await popup(3);
  await page.getByRole('heading', {name:'Run failed'}).waitFor();
  await count('Marked sent','1');
  await count('Failed clients','0');
  await popup(4);
  await page.getByRole('heading', {name:'No contacts processed'}).waitFor();
  await popup(5);
  await page.getByRole('heading', {name:'This run needs review'}).waitFor();
  await count('DNCs saved','—');
  await count('Marked sent','4');
  assert.doesNotMatch(await page.locator('body').innerText(),/successfully logged/);
  await page.evaluate(() => window.historyView());
  for (const [i,label] of ['Complete','Needs review','Incomplete','Run failed','No contacts processed','Needs review','Client errors'].entries()) {
    const row = page.getByRole('button',{name:new RegExp('^'+fixtures[i].list_name)});
    await row.getByText(label,{exact:true}).waitFor();
  }
  await page.getByRole('button',{name:/^Mixed run/}).click();
  await page.getByRole('button',{name:'Copy',exact:true}).click();
  const copy = await page.evaluate(() => window.copied);
  assert.match(copy,/Status: Needs review/);
  assert.match(copy,/Safe skips: 2\s+DNCs saved: 1/);
  assert.match(copy,/Skips to review: 2\s+Failed clients: 0/);
  assert.match(copy,/DNC save not confirmed/);
});
