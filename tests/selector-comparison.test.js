'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBundle } = require('../src/selector-inspector');
const { sendButton } = require('../src/selectors');
const review = import('../ui/client/src/lib/selector-comparison.js');
const {compareSteps} = require('../scripts/selector-fixture');
const {cleanRunEvidence} = require('../monetization/web/lib/selectorEvidence.cjs');

const click = {
  action:'send', operation:'dispatch', selector:sendButton, rationale:'pinned-draft',
  transition:'pending', reason:'dispatched', dispatched:true,
};
const receipt = {
  ...click, operation:'acceptance', rationale:'fresh-receipt',
  transition:'observed', reason:'accepted', dispatched:false,
};

test('timing, gate and filter evidence is rebuilt on storage and read; invalid receipts cannot confirm a send', () => {
  const runId='00000000-0000-4000-8000-000000000099';
  const safe = { ...click, step:1, atMs:350, elapsedMs:50, gate:'button_covered',
    rejected:{ boundary:2, private:'PRIVATE', form:999999999, unrelated:'PRIVATE' } };
  for (const invalid of [{reason:'saved'}, {transition:'blocked'}, {action:'sms',selector:require('../src/selectors').smsButton}]) {
    const events=[safe,{...receipt,step:2,atMs:Date.now(),elapsedMs:17,gate:'PRIVATE',...invalid}];
    const saved=cleanRunEvidence({schema:'statflobot.selector.v1',dropped:0,events},runId);
    const loaded=cleanRunEvidence(saved,runId);
    assert.deepEqual(loaded,saved);
    assert.equal(loaded.events[0].atMs,350);
    assert.equal(loaded.events[0].elapsedMs,50);
    assert.deepEqual(loaded.events[0].rejected,{boundary:2});
    assert.equal(loaded.events[0].followUp.transition,'unknown');
    assert.equal(loaded.events[1].atMs,undefined);
    assert.equal(loaded.events[1].elapsedMs,undefined);
    assert.doesNotMatch(JSON.stringify(loaded),/PRIVATE/);
  }
});

test('two exports compare structural counts only; a missing measurement is unknown and not a replacement selector', () => {
  const empty={scope:null,scopeSource:'document',selected:null,limited:false,matchState:'resolver',
    nodes:[],matches:[],candidates:[],matchCount:0,scopeCount:0};
  const before={...empty,selected:1,matches:[1],candidates:[1],matchCount:1,scopeCount:1,
    nodes:[{id:1,parent:null,position:1,tag:'button',attrs:{},frame:'main',context:'light',shadow:false,
      hit:'clear',visible:true,enabled:true,attached:true,box:[10,20,30,40],text:'PRIVATE',
      hints:[{selector:'button',documentCount:3,scopeCount:3,limited:false}]}]};
  const bundle=event=>({schema:'statflobot.selector.v1',runId:'PRIVATE',events:[{...click,step:1,...event}]});
  const left=[bundle({before}),1];
  const right=[bundle({before:empty,reason:'missing',transition:'not_observed',dispatched:false,gate:'no_matching_button'}),1];
  const result=compareSteps(left,right);
  assert.equal(result.right.gate,'no_matching_button');
  assert.equal(result.right.matches,0);
  assert.equal(result.hints[0].left.document,3);
  assert.equal(result.hints[0].right,null);
  assert.equal(result.verified,false);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
  assert.throws(()=>compareSteps(left,[bundle({before,operation:'acceptance'}),1]));
});

test('retained checks count linked signals separately from clicks and skip gaps', async () => {
  const { summarizeChecks, referenceStep } = await review;
  const { events } = buildBundle({
    runId:'00000000-0000-4000-8000-000000000099', dropped:1,
    events:[
      { ...click, step:1 },
      { ...receipt, step:3 },
      { ...click, step:4, dispatched:null, transition:'unknown', reason:'renderer_error' },
      { ...click, step:5, dispatched:false, transition:'blocked', reason:'disabled' },
      { ...click, step:6 },
      { ...receipt, step:7 },
      { ...click, step:8, dispatched:false, transition:'not_observed', reason:'timeout' },
    ],
  });
  assert.deepEqual(summarizeChecks(events), {
    focus:3, blocked:1, notObserved:1, uncertain:2, sendClicks:2, linkedSignals:1,
  });
  assert.equal(referenceStep(events,3,'before'),4,'only the later dispatch has a linked signal');
  assert.equal(referenceStep(events,4,'before'),null,'no comparison needed for observed follow-up');
  assert.equal(summarizeChecks(events.slice(0,2)).focus,0,'a click with an unknown follow-up merits review');
  assert.equal(summarizeChecks([]).focus,-1);
});

test('comparison uses only same-action observed evidence, not unconfirmed clicks or shared node IDs', async () => {
  const { referenceStep } = await review;
  const check = { ...click, operation:'check', dispatched:false, before:{ selected:1 } };
  const issue = { ...check, step:10, transition:'not_observed', reason:'covered' };
  const ready = { ...check, transition:'observed', reason:'ready', before:{ selected:7 } };
  assert.equal(referenceStep([
    { ...ready, step:7, action:'composer' },
    { ...click, step:8 },
    { ...click, step:9, followUp:{ transition:'unknown' } },
    issue,
  ],3,'before'),-1);
  const events = [
    { ...ready, step:1 },
    { ...ready, step:3 },
    { ...ready, step:4, before:null, after:{ selected:1 } },
    { ...ready, step:5, before:null },
    { ...ready, step:6, operation:'inspect' },
    { ...ready, step:9, selector:'other', before:{ selected:1 } },
    issue,
  ];
  assert.equal(referenceStep(events,6,'before'),1,'nearest matching selector, operation and phase');
  assert.equal(referenceStep(events,6,'after'),2);
  assert.equal(referenceStep(events.slice(4),2,'before'),0,'same selector beats different selector');
  assert.equal(referenceStep(events.slice(5),1,'before'),0,'different selector can still provide context');
});
