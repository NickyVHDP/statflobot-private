'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { prepareCapture } = require('../ui/server/selector-inbox');
const { cleanRunEvidence } = require('../monetization/web/lib/selectorEvidence.cjs');
const server = readFileSync(require.resolve('../ui/server/index'), 'utf8');
const uuid = '12345678-aaaa-4abc-8abc-deadbeef1111';

test('the website and desktop apply the same closed structural vocabulary', () => {
  const web = readFileSync(require.resolve('../monetization/web/lib/selectorCodec.cjs'), 'utf8');
  assert.equal(web.replace(/\r\n/g, '\n').trimEnd(), require('../scripts/selector-web-codec').render().trimEnd());
});

function desktop() {
  const sent = [];
  const code = server.slice(server.indexOf('function normalizeRunReportPayload('), server.indexOf('// Patterns whose matching lines'));
  const forward = vm.runInNewContext(code + '\nforwardRunReport', {
    CLOUD_API_URL: 'https://fixture.invalid', SERVER_VERSION: '1.5.96', process: {platform:'win32'},
    AbortSignal, decodeJwtSub: token => token, redactDiagnosticText: text => text,
    fetch: async (_url, opts) => {
      sent.push(JSON.parse(opts.body));
      return { ok:true, status:200, json:async()=>({runId:uuid}) };
    },
  });
  return { sent, forward };
}

function worker() {
  const capture = prepareCapture({ verified:true, owner:'account-a', attempt:'1st', everyone:true,
    env:{STATFLOBOT_DESKTOP:'true', EMBEDDED_BROWSER_MODE:'true', EMBEDDED_BROWSER_WS_ENDPOINT:'fixture', DASHBOARD_ACCESS_VERIFIED:'1'} });
  const child = new EventEmitter();
  const pipe = new PassThrough();
  child.stdio = [null, null, null, pipe];
  capture.bind(child);
  pipe.end(JSON.stringify({ step:1, action:'send', selector:require('../src/selectors').sendButton,
    operation:'dispatch', rationale:'pinned-draft', dispatched:false, transition:'blocked',
    text:'private field', token:'private field', reason:'unknown' }) + '\n');
  return capture;
}

test('only the authenticated worker pipe can attach details to its own summary', async () => {
  const { sent, forward } = desktop();
  const payload = {status:'failed', sent_count:2, failed_count:1, selector_evidence:{injected:true}};
  const first = worker();
  assert.equal((await forward(payload,'account-a',first)).ok,true);
  const checked = cleanRunEvidence(sent[0].selector_evidence,uuid);
  assert.equal(checked.events[0].transition,'blocked');
  assert.equal(checked.events[0].dispatched,false);
  assert.equal(checked.everyone,true);
  assert.equal(checked.attempt,'1st');
  assert.doesNotMatch(JSON.stringify(sent),/private field|injected|account-a/);
  assert.equal(await first.forReport('account-a'),null);
  await forward(payload,'account-b',worker());
  await forward(payload,'account-a');
  await forward(payload,'account-a',{ forReport(){throw Error('capture unavailable');}, discard(){} });
  assert.equal(sent.length,4);
  for (const [i,row] of sent.entries()) {
    if (i) assert.equal(row.selector_evidence,undefined);
    assert.equal(row.sent_count,2);
    assert.equal(row.failed_count,1);
    assert.equal(row.status,'failed');
  }
});

test('Stop during browser preparation prevents a stale worker from probing a new session', async () => {
  const source = server.slice(server.indexOf('async function waitForEmbeddedProxy('), server.indexOf('// Map dashboard list picker'));
  let cancelled = false, clears = 0, reads = 0;
  const wait = vm.runInNewContext(source + '\nwaitForEmbeddedProxy', {
    Buffer, setTimeout, http:{
      request(_url, _opts, respond) {
        clears++;
        return {on(){}, setTimeout(){}, write(){}, end(){
          cancelled = true;
          respond({statusCode:200, resume(){}});
        }};
      },
      get(){reads++; throw Error('stale probe');},
    },
  });
  assert.equal(await wait('http://fixture.invalid',()=>cancelled,1000,1),false);
  assert.equal(clears,1);
  assert.equal(reads,0);
});
