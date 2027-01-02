'use strict';

// node --test tests/selector-inspector-ui.chrome.js
// Exercise the real app, automatic evidence read and legacy file import. The local
// dashboard API and socket are fakes; no live worker, CRM or network calls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { build } = require('../ui/client/node_modules/esbuild');
const { snapshot } = require('../src/selector-snapshot');
const { buildBundle } = require('../src/selector-inspector');
const { fixtureFor } = require('../scripts/selector-fixture');

const runId = '00000000-0000-4000-8000-000000000095';
const otherRunId = '00000000-0000-4000-8000-000000000096';
const client = path.resolve(__dirname, '../ui/client');

async function appBundle() {
  const result = await build({
    stdin: {
      loader: 'jsx', resolveDir: client,
      contents: `
        import { createRoot } from 'react-dom/client';
        import App from './src/App.jsx';
        createRoot(document.querySelector('#app')).render(<App/>);
      `,
    },
    bundle: true, write: false, jsx: 'automatic',
    plugins: [{
      name: 'offline',
      setup(builder) {
        builder.onResolve({ filter: /socket.io-client|hooks\/use(Auth|Subscription)\.js$|lib\/cloudApi|\.jsx$/ }, args => {
          if (/\/(App|AppNav|AdminPanel|AdminSupportReports|ReliabilityReview|SelectorInspector|ControlCard|CompletionModal|EmbeddedBrowserPanel)\.jsx$/.test(args.path)) return;
          return { path: 'fixture', namespace: 'mock' };
        });
        builder.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: `
            import { useState } from 'react';
            export const io = () => ({ on: (name, callback) => window.handlers[name] = callback, disconnect(){} });
            export const getAccessToken = async () => 'offline-test';
            export function useAuth() {
              const [user, changeUser] = useState({ id: 'fixture' });
              window.changeUser = changeUser;
              return { user };
            }
            export const useSubscription = user => ({
              isAdmin:user.id !== 'fixture', account:{profile:{id:user.id}, isOwner:user.id === 'owner'},
              hasAccess:true, refresh:async () => ({ hasAccess:true }),
            });
            export const fetchAdminSupportReports = async () => ({ reports:[] });
            export const fetchReliabilityReview = async () => ({runs:[
              {id:'${runId}',actorName:'Run One',sent_count:0,skipped_count:0,failed_count:1,needsReview:true},
              {id:'${otherRunId}',actorName:'Run Two',sent_count:1,skipped_count:0,failed_count:0,needsReview:false},
            ]});
            export const cleanExpiredDashboardHistory = async () => { throw Error('read only'); };
            export const fetchAdminSupportDiagnostics = async () => { throw Error('no customer reads'); };
            export const resolveAdminSupportReport = async () => { throw Error('no notifications'); };
            export const fetchOwnerAiSummary = async () => ({summary:''});
            export const acknowledgeSupportNotice = () => {};
            export const fetchSupportNotices = async () => ({});
            export const shouldShowWelcome = () => false;
            export default function UnrelatedView() { return null; }
          `,
          resolveDir:client,
        }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

test('no customer diagnostic prompt; owner-only inspection binds to the selected run and keeps legacy files local', async t => {
  const script = await appBundle();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, acceptDownloads: true });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('https://offline.invalid/accounts', route => route.fulfill({
    contentType:'text/html', body: `<form data-testid="conversation-panel">
      <textarea placeholder="Write a message" data-account-id="private-id">private draft</textarea>
      <button type="button" aria-label="Send" class="primary">private label</button>
      <button type="button" aria-label="Send" hidden>another</button>
    </form><div id="app"></div>`,
  }));
  await page.goto('https://offline.invalid/accounts');
  const origin = 'https://offline.invalid';
  const chosen = await page.locator('form button.primary').elementHandle();
  const miss = await page.evaluate(snapshot, { action:'composer', selector:'#message-input', origin });
  const selector = 'button, [role="button"], input[type="submit"], input[type="button"]';
  const matched = await page.evaluate('(' + snapshot.toString() + ')(' + JSON.stringify({action:'send', selector, origin}) +
    ', document.querySelector("form button.primary"))');
  assert.ok(chosen && matched.selected && !miss.matchCount);
  const bundle = buildBundle({
    runId, version:'1.5.95', dropped:2, events:[
      { step:1, action:'composer', operation:'failure', selector:'#message-input', rationale:'checkpoint', dispatched:false,
        transition:'not_observed', reason:'composer_missing', after:miss },
      { step:2, action:'send', operation:'resolve', selector, rationale:'exact-send', dispatched:false,
        transition:'observed', reason:'ready', before:matched, after:matched },
    ],
  });
  assert.equal(bundle.events.length, 2);
  const saved = buildBundle({
    runId, version:'1.5.99', dropped:1, events:[
      { step:1, action:'send', operation:'dispatch', selector, rationale:'pinned-draft', dispatched:false,
        transition:'blocked', reason:'multiple_buttons', before:{ ...matched, selected:null, limited:true },
        gate:'competing_buttons', rejected:{ other_label:2, private_label:7 }, atMs:0, elapsedMs:0 },
      { step:3, action:'send', operation:'dispatch', selector, rationale:'pinned-draft', dispatched:true,
        transition:'pending', reason:'dispatched', before:matched, atMs:1250, elapsedMs:100 },
      { step:4, action:'send', operation:'acceptance', selector, rationale:'fresh-receipt', dispatched:false,
        transition:'observed', reason:'accepted', atMs:1350, elapsedMs:50 },
    ],
  });
  await page.evaluate(bundle => {
    localStorage.setItem('statfloIdentityKey', 'fixture');
    window.electron = { isElectron:true, embeddedBrowser:{
      getStatus:async () => ({ ready:true, url:'about:blank' }),
      onStatus:callback => { window.viewListener = callback; },
      removeStatusListener:() => { window.viewListener = null; },
      hide:() => { window.hiddenView = true; },
      setBounds:() => { window.hiddenView = false; },
    } };
    window.handlers = {};
    window.activations = 0;
    window.calls = [];
    window.statusCode = 200;
    for (const event of ['click','input','change','submit']) {
      document.querySelector('form').addEventListener(event, e => { e.preventDefault(); window.activations++; });
    }
    window.fetch = async (path, options = {}) => {
      const { method = 'GET', headers, body } = options;
      window.calls.push({path, method, headers, body});
      if (path === '/api/admin/selector-inspector/import') {
        if (body instanceof File && window.statusCode===200) {
          return new Response(JSON.stringify({ok:true,bundle:JSON.parse(await body.text())}));
        }
        return new Response(JSON.stringify({ok:false}), {status:window.statusCode});
      }
      if (path === '/api/start') window.handlers['run:started']();
      if (path.startsWith('/api/proxy/admin/selector-evidence?')) {
        if (window.hold) {
          window.heldSignal = options.signal;
          await new Promise(resolve => { window.releaseFetch = resolve; });
        }
        return new Response(JSON.stringify({ ok:true, bundle }), {status:window.statusCode});
      }
      return new Response(JSON.stringify({ ok:true, isDesktop:true, routeListIncludesDiagnosticsCapture:true }));
    };
  }, saved);
  await page.addScriptTag({content:script});
  const getCalls = path => page.evaluate(path => window.calls.filter(c => c.path === path), path);
  const route='/api/admin/selector-inspector/import';
  const evidenceUrl=id=>'/api/proxy/admin/selector-evidence?runId='+id;
  const start = page.getByRole('button', {name:'Start Run', exact:true});
  const inspect = page.getByRole('button', {name:'Inspect controls', exact:true});
  const inspector = page.getByRole('dialog', {name:'Selector Inspector'});
  const assertNoPrompt = async () => {
    assert.doesNotMatch(await page.locator('#app').innerText(),
      /Save extra details|Support details|Review saved details|Selector Inspector|Download support file|Inspect controls|Run history automatically includes|button and layout checks/i);
    assert.equal((await getCalls('/api/selector-inspector')).length, 0);
    assert.equal((await getCalls(route)).length, 0);
    assert.equal((await getCalls(evidenceUrl(runId))).length, 0);
  };
  await start.waitFor();
  await page.getByRole('heading',{name:'Run Configuration'}).waitFor();
  assert.equal(await page.getByRole('link',{name:/Privacy/}).count(), 0);
  await assertNoPrompt();
  await start.click();
  await page.waitForFunction(() => window.calls.some(c=>c.path === '/api/start'));
  assert.equal('selectorCapture' in JSON.parse((await getCalls('/api/start'))[0].body),false);
  await page.evaluate(cloudRunId => window.handlers['run:complete']({
    stats:{ status:'failed', failed:1, cloudRunId }, exitCode:1,
  }), runId);
  await page.getByRole('button',{name:'Review & Send Report'}).waitFor();
  await assertNoPrompt();
  await page.getByRole('button', {name:/Not now/}).click();
  await start.click();
  await page.waitForFunction(() => window.calls.filter(c=>c.path === '/api/start').length === 2);
  assert.equal('selectorCapture' in JSON.parse((await getCalls('/api/start'))[1].body),false);
  await page.evaluate(() => window.handlers['run:stopped']({ stats:{status:'stopped'} }));
  await assertNoPrompt();
  assert.equal(await page.getByRole('button',{name:'Admin'}).count(),0);

  await page.evaluate(() => window.changeUser({id:'other'}));
  await page.getByRole('button',{name:'Admin'}).click();
  const openFile=page.getByRole('button',{name:'Open support file'});
  const first=page.getByRole('button',{name:/Run One/});
  const second=page.getByRole('button',{name:/Run Two/});
  await first.click();
  assert.equal(await openFile.count(),0,'a non-owner cannot import files');
  assert.equal(await inspect.count(),0,'a non-owner cannot inspect runs');
  await page.evaluate(() => window.changeUser({id:'owner'}));
  await openFile.waitFor();
  await first.click();
  await inspect.waitFor();
  assert.equal((await getCalls(evidenceUrl(runId))).length,0,'never eagerly load the evidence');
  await page.evaluate(()=>{window.statusCode=404;});
  await inspect.click();
  await page.getByText(/No saved control checks/).waitFor();
  await page.evaluate(()=>{window.statusCode=403;});
  await inspect.click();
  await page.getByText(/owner account could not be verified/).waitFor();
  assert.equal(await inspector.count(),0);

  // A late response for the first selection must not appear under the second.
  await page.evaluate(()=>{window.statusCode=200;window.hold=true;});
  await inspect.click();
  await page.waitForFunction(()=>window.heldSignal);
  await second.click();
  await page.waitForFunction(()=>window.heldSignal.aborted);
  await page.evaluate(()=>{window.hold=false;window.releaseFetch();});
  await inspect.click();
  await page.getByText(/could not be matched to this run/).waitFor();
  assert.equal((await getCalls(evidenceUrl(otherRunId))).length,1,'even a clean run can be inspected');
  assert.equal(await inspector.count(),0);
  await first.click();
  await inspect.click();
  await inspector.waitFor();
  const lookup=(await getCalls(evidenceUrl(runId))).at(-1);
  assert.equal(lookup.method,'GET');
  assert.equal(lookup.headers.Authorization,'Bearer offline-test');
  assert.equal(lookup.body,undefined);
  assert.match(await inspector.innerText(),/Saved control checks for this run/);
  assert.ok((await inspector.innerText()).includes(runId));
  const summary=inspector.getByRole('region',{name:'Verification summary'});
  assert.match(await summary.innerText(), /1 blocked.*0 not observed/);
  assert.match(await summary.innerText(), /Send clicks captured: 1 · With a linked acceptance signal: 1/);
  assert.match(await summary.innerText(), /neither signal proves delivery/);
  assert.match(await inspector.innerText(), /Gate: competing buttons/);
  assert.match(await inspector.innerText(), /Filtered Send candidates · other label: 2/);
  assert.doesNotMatch(await inspector.innerText(), /private[_ ]label/);
  const reference=inspector.getByRole('region',{name:'Same-run comparison'});
  assert.match(await reference.innerText(), /partial · no choice recorded/);
  assert.match(await reference.innerText(), /Observed #3 · dispatch · before/);
  assert.match(await reference.innerText(), /send acceptance: observed #4/);
  assert.match(await reference.innerText(), /chose button · clear · enabled/);
  const steps=inspector.getByRole('combobox',{name:'Step'});
  await reference.getByRole('button',{name:'Inspect observed step #3'}).click();
  assert.equal(await steps.inputValue(),'1');
  assert.equal(await steps.evaluate(el=>el===document.activeElement),true);
  assert.equal(await reference.count(),0);
  await summary.getByText('Step timeline').click();
  const timeline=summary.getByRole('list',{name:'Recorded steps'});
  assert.match(await timeline.innerText(), /\+0 ms · duration 0 ms/);
  assert.match(await timeline.locator('[aria-current="step"]').innerText(), /\+1.25 s · duration 100 ms/);
  await timeline.getByRole('button',{name:/#4 send/}).press('Enter');
  assert.equal(await steps.inputValue(),'2');
  assert.match(await inspector.innerText(), /No structure captured/);
  await summary.getByRole('button',{name:/First blocked/}).click();
  assert.equal(await steps.inputValue(),'0');
  await inspector.getByText(/Preview exact JSON/).click();
  const preview=await inspector.locator('pre').innerText();
  assert.match(preview, /statflobot.selector.v1/);
  assert.doesNotMatch(preview, /private_label|private draft|private-id/);
  assert.equal((await getCalls(route)).length,0);
  await page.evaluate(()=>window.changeUser({id:'other'}));
  await inspector.waitFor({state:'hidden'});
  assert.equal(await inspect.count(),0);
  await page.evaluate(()=>window.changeUser({id:'owner'}));
  await openFile.waitFor();

  // A file exported before automatic run evidence still opens locally.
  const fileContents=Buffer.from(JSON.stringify(bundle));
  assert.doesNotMatch(fileContents.toString(),/private-id|private draft|private label|offline-test|offline\.invalid/);
  const lookupsBeforeImport=(await getCalls(evidenceUrl(runId))).length;
  const input=page.getByLabel('Support JSON file');
  const attachment={name:'support.json',mimeType:'application/json',buffer:fileContents};
  await page.evaluate(()=>{window.statusCode=403;});
  await input.setInputFiles(attachment);
  await page.getByText(/owner account could not be verified/).waitFor();
  assert.equal(await inspector.count(),0);
  await page.evaluate(()=>{window.statusCode=200;});
  await input.setInputFiles(attachment);
  await inspector.waitFor();
  assert.equal(await inspector.getByRole('checkbox').count(),0,'owner reviews a frozen copy without launching a run');
  assert.match(await inspector.innerText(), /Timing unavailable/);
  assert.match(await inspector.innerText(), /No observed comparison for this action/);
  assert.match(await inspector.innerText(), /0 matches.*Bot choice: None/);
  await inspector.getByRole('button', {name:/Choose #\d+ textarea/}).click();
  await inspector.getByRole('region', {name:'Control comparison'}).waitFor();
  assert.match(await inspector.innerText(), /1 in scope/);
  await inspector.getByRole('combobox', {name:'Step'}).selectOption('1');
  const hidden = matched.nodes.find(n => n.tag === 'button' && !n.visible);
  await inspector.getByRole('combobox', {name:/Compare with/}).selectOption(String(hidden.id));
  const pending = page.waitForEvent('download');
  await inspector.getByRole('button',{name:'Export analysis'}).click();
  const exported=JSON.parse(fs.readFileSync(await (await pending).path(),'utf8'));
  assert.equal(exported.runId, runId);
  assert.equal(exported.comparisons.length,2);
  assert.equal(exported.comparisons[0].source,'owner_hypothesis');
  assert.equal(exported.comparisons[0].verified,false);
  assert.equal(exported.comparisons[0].phase,'after');
  assert.equal(exported.comparisons[0].intended.tag,'textarea');
  assert.equal(exported.comparisons[0].chosen,null);
  assert.equal(exported.comparisons[1].chosen.id,matched.selected);
  assert.equal(exported.comparisons[1].intended.id,hidden.id);
  assert.equal(fixtureFor(exported,2,'before').intended,hidden.id);
  assert.equal(await page.evaluate(()=>window.activations),0);
  assert.equal((await getCalls('/api/start')).length,2);
  assert.equal((await getCalls(route)).length,2);
  assert.equal((await getCalls(evidenceUrl(runId))).length,lookupsBeforeImport);
  await page.evaluate(() => window.changeUser({id:'fixture'}));
  await inspector.waitFor({state:'hidden'});
  assert.equal(await openFile.count(),0);
  assert.deepEqual(errors,[]);
});
