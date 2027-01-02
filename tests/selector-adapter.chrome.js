'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {chromium} = require('playwright');
const selectors = require('../src/selectors');
const {inspectSend} = require('../src/control-readiness');
const {createInspector,buildBundle,cleanEvent} = require('../src/selector-inspector');
const {inspectSmartList} = require('../src/smartlist-state');
const {fixtureFor,mountFixture} = require('../scripts/selector-fixture');
const origin = 'https://offline.invalid';
const url = origin+'/accounts';
const runId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const editor = '<textarea id="message-input">PRIVATE_BODY</textarea>';
const send = '<button type="button" aria-label="Send" onclick="window.total++;this.disabled=true">Send</button>';
const form = x=>'<section data-testid="conversation-panel" data-account-id="PRIVATE_ID"><form>'+x+'</form></section>';

function bridge(dom, write, loseReply) {
  let now = 0;
  const logger = new Proxy({}, {get:()=>()=>{}});
  const load = file => {
    const scope = vm.createContext({module:{exports:{}}, URL, setTimeout,clearTimeout,
      Date:class extends Date { static now() { return now; } },
      require(id) {
        if (id==='http' || id==='dns') return {};
        if (id==='./logger') return logger;
        if (id==='./config') return {accountsUrl:url, defaultTimeout:100};
        assert.match(id,/^\.\/(selectors|control-readiness|page-structure|smartlist-state|dnc-activity)$/);
        return require('../src/'+id.slice(2));
      }});
    vm.runInContext(fs.readFileSync(require.resolve('../src/'+file),'utf8'),scope);
    return scope;
  };
  const adapter = load('embedded-page');
  adapter.httpRequest = async (method, address, body) => {
    assert.equal(address,origin+'/api/embedded/evaluate');
    const result = await dom.evaluate('('+body.fn+')(...'+JSON.stringify(body.args)+')');
    if (loseReply && result?.evidence?.dispatched) throw Error('PRIVATE_ERROR');
    return {result};
  };
  const page = new adapter.module.exports.EmbeddedPage(origin);
  page._cachedUrl = url;
  page.waitForTimeout = async ms=>{now+=ms;};
  if (write) page._inspector = createInspector({origin,write,nowMs:()=>now});
  return {page,bot:load('statflo')};
}

test('automatic inspection through the production serialized adapter', async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const context=await browser.newContext({offline:true});
  await context.route('**/*',r=>r.request().url()===url ?
    r.fulfill({contentType:'text/html',body:'<div></div>'}) : r.abort());
  const dom=await context.newPage();
  await dom.goto(url);
  const {compareSelection}=await import('../ui/client/src/lib/selector-comparison.js');
  async function setup(markup,lose=false) {
    await dom.setContent(markup);
    await dom.evaluate(()=>{window.total=0;});
    const events=[];
    const harness=bridge(dom,e=>events.push(e),lose);
    return {...harness,events,total:()=>dom.evaluate(()=>window.total)};
  }
  await t.test('chooses the bound panel, observes exactly one click then a distinct acceptance signal',async()=>{
    const {page,events,total}=await setup('<aside>'+send+'</aside>'+form(editor+send));
    assert.equal(await page.evaluate(inspectSend,false),'ready');
    assert.equal(await page.evaluate(inspectSend,{expectedText:'PRIVATE_BODY',composerSelector:'#message-input'}),'ready');
    assert.equal((await page.evaluate(inspectSend,'probe')).sendBtnDisabled,true);
    assert.equal(await total(),1);
    const click=events.find(e=>e.dispatched);
    assert.equal(click.operation,'dispatch');
    assert.equal(click.before.scopeCount,1);
    assert.deepEqual(click.before.cssCounts,{documentCount:2,scopeCount:1});
    assert.equal(click.before.nodes.find(n=>n.id===click.before.selected).enabled,true);
    const receipt=events.at(-1).after;
    assert.equal(receipt.nodes.find(n=>n.id===receipt.selected).enabled,false);
    assert.equal(click.transition,'pending');
    assert.equal(events.at(-1).reason,'accepted');
    assert.equal(events.at(-1).gate,'clicked_button_disabled');
    const bundle=buildBundle({events,runId,version:'1.5.95'});
    assert.doesNotMatch(JSON.stringify(bundle),/PRIVATE|https?:|onclick|access_token|@/);
    assert.equal(bundle.events.length,3);
    assert.equal(bundle.events[1].followUp.reason,'accepted');
    const gap=buildBundle({events:[click,{...events[2],step:5}],runId});
    assert.equal(gap.events[0].followUp.transition,'unknown');
    assert.equal(cleanEvent({...click,selector:'[data-contact="PRIVATE_ID"]'}),null);
  });
  await t.test('two matching controls, no click; rep selection and candidate replay on recreated DOM',async()=>{
    const other=send.replace('type="button"','type="button" class="btn primary"');
    const {page,events,total}=await setup(form(editor+send+other));
    assert.equal(await page.evaluate(inspectSend,false),'multiple_buttons');
    const event=events[0], snap=event.before;
    assert.equal(event.gate,'competing_buttons');
    assert.equal(snap.selected,null);
    assert.equal(snap.matchCount,2);
    assert.equal(event.dispatched,false);
    const pick=compareSelection(event,'before',snap.matches[1]);
    assert.equal(pick.chosen,null);
    assert.ok(pick.selectors.some(h=>h.scopeCount===1 && !h.verified));
    const bundle={...buildBundle({events,runId}),comparisons:[pick]};
    const fixture=fixtureFor(bundle,1);
    assert.equal(fixture.intended,snap.matches[1]);
    const replay=await context.newPage();
    const hits=await replay.evaluate(mountFixture,{fixture,selector:'button.primary'});
    assert.deepEqual(hits.scopeMatches,[pick.intended.id]);
    assert.equal(hits.matchedIntended,true);
    assert.equal(hits.verified,false);
    await replay.close();
    assert.equal(await total(),0);
  });
  await t.test('two inline fields preserve the rejected editor set, not a fictional button click',async()=>{
    const field='<span data-testid="inline-field" contenteditable="true">PRIVATE_BODY</span>';
    const {page,events,total}=await setup(form(field+field+send));
    assert.equal(await page.evaluate(inspectSend,false),'multiple_editors');
    assert.equal(events[0].reason,'multiple_editors');
    assert.equal(events[0].gate,'competing_editors');
    assert.match(events[0].selector,/inline-field/);
    assert.equal(events[0].before.matches.length,2);
    assert.equal(await total(),0);
  });
  for (const value of ['covered','hidden','disabled']) await t.test('blocked '+value+' button',async()=>{
    const {page,events,total}=await setup(form(editor+send.replace('<button','<button '+
      (value==='hidden'?'hidden':value==='disabled'?'disabled':'')))+
      (value==='covered'?'<div style="position:fixed;inset:0"></div>':''));
    assert.notEqual(await page.evaluate(inspectSend,false),'ready');
    assert.equal(events[0].gate,'button_'+value);
    const snap=events[0].before;
    const button=snap.nodes.find(n=>snap.matches.includes(n.id));
    assert.equal(value==='disabled' ? button.enabled : button.hit,value==='disabled' ? false : value);
    assert.equal(await total(),0);
  });

  await t.test('empty draft, filtered candidates, and an eligible replacement produce separate checks without a speculative click', async()=>{
    const {page, events, total}=await setup(form('<textarea id="message-input"></textarea>'+
      '<button type="button">PRIVATE_LABEL</button><button type="button" aria-label="Send">PRIVATE_ACTION</button>'+
      '<nav><button type="button">Send</button></nav>'));
    assert.equal(await page.evaluate(inspectSend,false),'disabled');
    assert.equal(events.at(-1).gate,'draft_empty');
    await dom.locator('textarea').fill('PRIVATE_BODY');
    assert.equal(await page.evaluate(inspectSend,false),'missing');
    assert.equal(events.at(-1).gate,'no_matching_button');
    assert.deepEqual(events.at(-1).rejected,{boundary:1, conflicting_label:1, other_label:1});
    await dom.locator('form').evaluate((el,html)=>el.insertAdjacentHTML('beforeend',html),send);
    assert.equal(await page.evaluate(inspectSend,false),'ready');
    assert.equal(await total(),0);
    assert.equal(await page.evaluate(inspectSend,{expectedText:'PRIVATE_BODY',composerSelector:'#message-input'}),'ready');
    assert.equal(await total(),1);
    const bundle=require('../monetization/web/lib/selectorEvidence.cjs').cleanRunEvidence(
      {schema:'statflobot.selector.v1',events,dropped:0},runId);
    assert.equal(bundle.events[1].rejected.other_label,1);
    assert.equal(bundle.events[1].gate,'no_matching_button');
    assert.equal(bundle.events.at(-1).followUp.transition,'unknown');
    assert.doesNotMatch(JSON.stringify(bundle),/PRIVATE|https:|onclick/);
  });
  await t.test('same missing-control probe across a loader transition keeps both phases and a relative time',async()=>{
    const {page,events,total}=await setup('<div role="progressbar">PRIVATE_OTHER</div>'+form(editor+
      '<div role="progressbar">PRIVATE_LOADER</div><button type="button">PRIVATE_ACTION</button>'));
    assert.equal(await page.evaluate(inspectSend,false),'missing');
    await page.waitForTimeout(133);
    assert.equal(await page.evaluate(inspectSend,false),'missing');
    await dom.locator('form [role=progressbar]').evaluate(el=>{el.hidden=true;});
    await page.waitForTimeout(904);
    assert.equal(await page.evaluate(inspectSend,false),'missing');
    assert.equal(await total(),0);
    const report = require('../monetization/web/lib/selectorEvidence.cjs').cleanRunEvidence(
      {schema:'statflobot.selector.v1',events,dropped:0},runId);
    assert.deepEqual(report.events.map(e=>[e.reason,e.before.busy,e.atMs,e.elapsedMs]),
      [['missing',true,0,0],['missing',false,1050,0]]);
    assert.doesNotMatch(JSON.stringify(report),/PRIVATE|onclick|https?:/);
  });
  await t.test('a missing composer leaves alternatives BEFORE recovery; owner can identify a new control',async()=>{
    const {bot,page,events,total}=await setup('<main data-account-id="fixture-account">'+
      '<button class="dialTwilio js-trigger-twilio-message row-icon-sms" data-phone="2025550101" onclick="window.total++">SMS</button>'+
      '<button class="btn primary" aria-label="Reply">PRIVATE_BODY</button></main>');
    const [line]=await bot.getEnabledSmsLines(page);
    await bot.openSmsControl(page,line.handle,true);
    assert.equal((await bot.waitForComposerAfterSmsLineClick(page,100,line)).reason,'timeout');
    await dom.setContent('<aside>recovered</aside>');
    const bundle=buildBundle({runId,events});
    const opened=bundle.events.find(e=>e.action==='sms' && e.dispatched);
    assert.equal(opened.followUp.reason,'composer_missing');
    const failed=bundle.events.find(e=>e.checkpoint==='waitForComposerAfterSmsLineClick');
    assert.equal(failed.after.matchCount,0);
    assert.equal(failed.after.selected,null);
    const alt=failed.after.nodes.find(n=>n.hints.some(h=>h.selector==='button.btn.primary' && h.scopeCount===1));
    assert.ok(alt);
    assert.equal(compareSelection(failed,'after',alt.id).chosen,null);
    assert.doesNotMatch(JSON.stringify(bundle),/PRIVATE|202555|fixture-account|recovered/);
    assert.equal(await total(),1);
  });
  await t.test('wizard remount distinguishes a detached Next from its replacement and does not adopt it',async()=>{
    const {page,events,total}=await setup('<section data-testid="conversation-panel">'+
      '<button type="button" aria-label="Chat Starter">Start</button></section>');
    await dom.evaluate(()=>{
      const pane=document.querySelector('section');
      pane.querySelector('button').onclick=()=>{
        const next=document.createElement('button');
        next.setAttribute('aria-label','Next');
        next.textContent='Next';
        next.onclick=()=>{ window.total++;pane.replaceChildren(next.cloneNode(true)); };
        pane.replaceChildren(next);
      };
    });
    const request={wizard:'fixture',probeOnly:true};
    assert.equal(await page.evaluate(inspectSend,{...request,action:'starter',selector:selectors.chatStarterButton}),'activated');
    assert.equal(await page.evaluate(inspectSend,{...request,action:'next',selector:selectors.chatStarterNextButton}),'activated');
    const next=events.find(e=>e.operation==='next');
    assert.equal(next.dispatched,true);
    assert.equal(next.after.nodes.find(n=>n.id===next.after.selected).attached,false);
    assert.ok(next.after.matches.every(id=>id!==next.after.selected));
    await dom.evaluate(()=>document.querySelector('section').replaceWith(document.querySelector('section').cloneNode(true)));
    assert.equal(await page.evaluate(inspectSend,request),'scope-lost');
    assert.equal(events.at(-1).reason,'scope-lost');
    assert.equal(await total(),1);
  });
  await t.test('DNC activity dialog with missing dropdown shows the alternate control, not a save',async()=>{
    const {page,events,total}=await setup('<main data-account-id="fixture-account">'+
      '<button class="dialTwilio js-trigger-twilio-message row-icon-sms" disabled>SMS</button>'+
      '<button id="open">Log an Activity</button></main>');
    await dom.evaluate(()=>{
      const btn=document.querySelector('.row-icon-sms');
      document[Symbol.for('statflobot.sms-lines')]=new WeakMap([[btn,{token:1,checkOptOut:()=>true,
        checkScope:()=>({accountScope:true,reported:1})}]]);
      document.querySelector('#open').onclick=()=>{
        document.querySelector('main').insertAdjacentHTML('beforeend',
          '<div role="dialog"><button role="combobox" onclick="window.total++">Private choice</button></div>');
      };
    });
    const result=await require('../src/dnc-activity').submitActivity(page,selectors,{account:'fixture-account',tokens:[1]});
    assert.equal(result,'interaction');
    assert.ok(events.some(e=>e.action==='dnc' && e.dispatched));
    const step=events.find(e=>e.operation==='interaction');
    assert.equal(step.selector,selectors.customerInteractionDropdown);
    assert.equal(step.before.matchCount,0);
    assert.equal(events.at(-1).reason,'timeout');
    assert.ok(step.before.candidates.length);
    assert.equal(events.some(e=>e.reason==='saved'),false);
    assert.equal(await total(),0);
  });
  await t.test('Smart Lists missing target leaves evidence even on renderer exception',async()=>{
    const {page,events}=await setup('<nav><button role="tab">PRIVATE_BODY</button></nav>');
    await assert.rejects(page.locator(selectors.smartListsNav).click());
    const event=events.at(-1);
    assert.equal(event.action,'smartLists');
    assert.equal(event.reason,'renderer_error');
    assert.equal(event.dispatched,false);
    assert.equal(event.before.matchCount,0);
    assert.ok(event.before.candidates.length);
    await page.evaluate(inspectSmartList,{selectors,label:'3rd Attempt'});
    assert.equal(events.at(-1).operation,'read');
  });
  await t.test('lost bridge response remains uncertain and is not retried',async()=>{
    const {bot,page,events,total}=await setup(form(editor+send),true);
    assert.equal(await page.evaluate(inspectSend,false),'ready');
    await assert.rejects(bot.clickSend(page,'PRIVATE_BODY'),e=>e.name==='UncertainSendError'||/UNCERTAIN/.test(e.message));
    assert.equal(await total(),1);
    assert.equal(events.at(-1).dispatched,null);
    assert.equal(events.at(-1).reason,'renderer_error');
    assert.doesNotMatch(JSON.stringify(events),/PRIVATE/);
  });
  await t.test('missing capture, or a broken recorder, never changes a dispatch',async()=>{
    for (const write of [null,()=>{throw Error('private');}]) {
      await dom.setContent(form(editor+send));
      await dom.evaluate(()=>{window.total=0;});
      const {page}=bridge(dom,write);
      assert.equal(!!page._inspector,!!write);
      assert.equal(await page.evaluate(inspectSend,false),'ready');
      assert.equal(await page.evaluate(inspectSend,{expectedText:'PRIVATE_BODY',composerSelector:'#message-input'}),'ready');
      assert.equal(await dom.evaluate(()=>window.total),1);
    }
  });
  for (const scenario of ['clear','duplicate','draft_changed','dnc','cooldown']) {
    await t.test('top premade with automatic capture and '+scenario, async()=>{
      const {page,events,total}=await setup(
        '<section data-testid="conversation-panel"><div class="rounded-2xl bg-blue-100" data-testid="PRIVATE_RECORD">PRIVATE_TEMPLATE</div>'+
        '<form><textarea id="message-input"></textarea>'+send.replace('<button','<button disabled')+'</form></section>');
      await dom.evaluate(()=>{
        document.querySelector('.rounded-2xl').onclick=()=>{
          document.querySelector('textarea').value='PRIVATE_DRAFT';
          document.querySelector('button').disabled=false;
        };
      });
      const probe={wizard:'synthetic',probeOnly:true};
      const selector=selectors.premadeCardItem.join(', ');
      assert.equal(await page.evaluate(inspectSend,{...probe,action:'top',selector}),'activated');
      assert.equal(events[0].selector,selector);
      assert.equal(events[0].action,'premade');
      assert.equal(events[0].dispatched,true);
      assert.equal(await page.evaluate(inspectSend,probe),'ready');
      await dom.evaluate(scenario=>{
        if (scenario==='draft_changed') document.querySelector('textarea').value='PRIVATE_NEW';
        if (scenario==='duplicate') document.querySelector('section').insertAdjacentHTML(
          'beforeend','<div role="log"><p class="message-content">PRIVATE_DRAFT</p></div>');
        if (scenario==='cooldown' || scenario==='dnc') {
          const el=document.createElement('div');
          el.setAttribute('role','alert');
          el.textContent=scenario==='dnc'?'This contact has opted out':'Wait before sending another message';
          document.body.appendChild(el);
        }
      },scenario);
      const result=await page.evaluate(inspectSend,{wizard:probe.wizard,premade:true});
      assert.equal(result,scenario==='clear'?'ready':scenario);
      assert.equal(await total(),scenario==='clear'?1:0);
      const bundle=buildBundle({events,runId,attempt:'1st',everyone:true,platform:'darwin'});
      assert.equal(bundle.events[0].followUp.transition,'observed');
      assert.equal(bundle.events.at(-1).dispatched,scenario==='clear');
      if (scenario!=='clear') assert.equal(bundle.events.at(-1).reason,scenario);
      assert.doesNotMatch(JSON.stringify(bundle),/PRIVATE|This contact|Wait before/);
    });
  }
  await t.test('composer fill reports input events but does not record values or readbacks',async()=>{
    const {bot,page,events,total}=await setup(form(editor+send));
    const draft='PRIVATE_BODY_2025550101';
    assert.ok(await bot.refreshComposerInputSignals(page,'#message-input',draft));
    assert.equal(await dom.locator('textarea').inputValue(),draft);
    assert.ok(events.some(e=>e.action==='composer' && e.operation==='fill' && e.reason==='change_observed'));
    assert.doesNotMatch(JSON.stringify(events),/PRIVATE|202555/);
    assert.equal(await total(),0);
  });
});
