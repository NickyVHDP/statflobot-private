'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { register } = require('node:module');
const root = path.resolve(__dirname, '..');
const web = pathToFileURL(path.join(root, 'monetization/web') + path.sep).href;
register('data:text/javascript,' + encodeURIComponent(`
  const web = ${JSON.stringify(web)};
  export async function resolve(spec, ctx, next) {
    if (spec === 'next/server' || spec === '@/lib/supabase/server' || spec === '@/lib/admin') return { url: 'skip-stub:' + spec, shortCircuit: true };
    if (spec.startsWith('@/')) return next(web + spec.slice(2) + '.ts', ctx);
    return next(spec, ctx);
  }
  export async function load(url, ctx, next) {
    const stubs = {
      'skip-stub:next/server': 'export class NextRequest { constructor(url, init) { this.url=url; this.headers=init.headers; this.json=async()=>JSON.parse(init.body); } } export class NextResponse { static json(body, init) { return { status:init?.status??200, json:async()=>body }; } }',
      'skip-stub:@/lib/supabase/server': 'export const getAuthUser=()=>globalThis.__skipFeedbackTest.user; export const createServiceClient=()=>globalThis.__skipFeedbackTest.client;',
      'skip-stub:@/lib/admin': 'export const isAdminEmail=()=>false;',
    };
    if (stubs[url]) return { format:'module', shortCircuit:true, source:stubs[url] };
    return next(url, ctx);
  }
`), pathToFileURL(__filename).href);

const runId = '11111111-2222-4333-8444-555555555555';
const otherId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const defaultRun = {
  id: runId, user_id: 'customer', app_version: '1.5.88', platform: 'darwin',
  status: 'completed_no_sends', list_name: '1st Attempt', mode: 'live',
  sent_count: 0, skipped_count: 50, failed_count: 0,
  skip_reasons: { SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE: 41, SKIPPED_ALL_LINES_DNC: 7, SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE: 2 },
  raw_log_sanitized: '[WARN] client="Test Customer" page unavailable\n[INFO] [SMS_LINE_COMPOSE_PROBE] ctx=everyone-Test Customer-line1 textArea=false',
};
class Query {
  constructor(state, table) { this.state=state; this.table=table; this.filters=[]; this.action='select'; }
  select() { return this; }
  eq(key, value) { this.filters.push(row=>row[key]===value); return this; }
  maybeSingle() { this.one=true; return this; }
  single() { this.one=true; return this; }
  insert(value) { this.action='insert'; this.value=value; return this; }
  update(value) { this.action='update'; this.value=value; return this; }
  then(resolve, reject) {
    try {
      if (this.state.queryError && this.table==='bot_runs' && this.action==='select') return Promise.resolve({ data:null, error:{message:'unavailable'} }).then(resolve,reject);
      if (this.state.insertError && this.table==='support_reports' && this.action==='insert') return Promise.resolve({ data:null, error:{message:'unavailable'} }).then(resolve,reject);
      const table=this.state[this.table];
      if (!table) throw new Error('Unexpected table: '+this.table);
      if (this.action==='insert') { this.state.writes.push(this.table); table.push({id: this.table==='bot_runs' ? otherId : 'support-id', ...this.value}); }
      const rows=table.filter(row=>this.filters.every(f=>f(row)));
      if (this.action==='update') { this.state.writes.push(this.table); rows.forEach(row=>Object.assign(row,this.value)); }
      return Promise.resolve({data:this.one ? rows[0]??null : rows,error:null}).then(resolve,reject);
    } catch (error) { return Promise.reject(error).then(resolve,reject); }
  }
}
function setup(t, options={}) {
  const state={ user:{id:'customer',email:'customer@example.invalid'}, bot_runs:[structuredClone(defaultRun)], support_reports:[], emails:[], writes:[], ...options };
  state.client={from:table=>new Query(state,table)};
  globalThis.__skipFeedbackTest=state;
  const previousFetch=global.fetch;
  const previousKey=process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY='unit-test-placeholder';
  global.fetch=async(url, opts)=>{
    assert.equal(url,'https://api.resend.com/emails');
    state.emails.push({body:JSON.parse(opts.body),headers:opts.headers});
    return {ok:!state.providerError,status:state.providerError?503:200,json:async()=>({id:'mock-email'})};
  };
  t.after(()=>{ global.fetch=previousFetch; if(previousKey===undefined)delete process.env.RESEND_API_KEY;else process.env.RESEND_API_KEY=previousKey;delete globalThis.__skipFeedbackTest; });
  return state;
}
async function send(body={runId,answer:'some',note:'Some contacts showed a waiting notice.'}) {
  const {POST}=await import(web+'app/api/runs/feedback/route.ts');
  return POST({url:'https://example.invalid/api/runs/feedback',headers:new Headers({authorization:'Bearer test-placeholder'}),json:async()=>body});
}

test('frontend and server ask only about unclear skips, never ordinary cooldown, DNC or uncertain sends',async()=>{
  const ui=await import(pathToFileURL(path.join(root,'ui/client/src/lib/skipFeedback.js')));
  const server=await import(web+'lib/skipFeedback.ts');
  for(const reason of ['SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE','SKIPPED_NO_ELIGIBLE_LINE','SKIPPED_LINES_NOT_FULLY_ATTEMPTED','SKIPPED_ACCOUNT_VIEW_UNAVAILABLE','SKIPPED_UNKNOWN_RESULT','SKIPPED_ALL_LINES_DNC','SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE','SKIPPED_ALL_LINES_RECENTLY_MESSAGED','SKIPPED_SEND_STATE_UNCERTAIN']) {
    const expected=!['SKIPPED_ALL_LINES_DNC','SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE','SKIPPED_ALL_LINES_RECENTLY_MESSAGED','SKIPPED_SEND_STATE_UNCERTAIN'].includes(reason);
    assert.equal(ui.needsSkipFeedback({skipReasons:{[reason]:4}}),expected);
    assert.equal(server.needsSkipFeedback({skip_reasons:{[reason]:4}}),expected);
    assert.equal(ui.needsSkipFeedback({skipReasons:{[reason]:0}}),false);
  }
  assert.deepEqual(ui.SKIP_FEEDBACK_CHOICES.map(c=>c.value).sort(),Object.keys(server.FEEDBACK_ANSWERS).sort());
});

test('skip feedback requires authentication before any database or email action',async t=>{
  const state=setup(t,{user:null});
  assert.equal((await send()).status,401);
  assert.equal(state.emails.length,0); assert.deepEqual(state.writes,[]);
});

test('invalid choices, ids, note types and oversized notes do not create tickets',async t=>{
  const state=setup(t);
  for(const body of [null,{},[],{runId:'bad',answer:'yes'},{runId,answer:'constructor'},{runId,answer:'__proto__'},{runId,answer:'yes',note:{}},{runId,answer:'yes',note:'x'.repeat(1001)}]) assert.equal((await send(body)).status,400);
  const {POST}=await import(web+'app/api/runs/feedback/route.ts');
  assert.equal((await POST({headers:new Headers(),json:async()=>{throw new Error('bad JSON');}})).status,400);
  assert.equal(state.emails.length,0); assert.deepEqual(state.writes,[]);
});

test('feedback is linked to the exact account-owned run with trusted metadata and a separate customer observation',async t=>{
  const state=setup(t);
  const before=structuredClone(state.bot_runs);
  const response=await send({runId,answer:'some',note:'Some showed a notice. <script>not HTML</script>',version:'9.9.9',platform:'spoof',contactEmail:'wrong@example.invalid',sent_count:999});
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.cloudReportPersisted,true);
  assert.equal(state.support_reports.length,1);
  const ticket=state.support_reports[0];
  assert.equal(ticket.bot_run_id,runId); assert.equal(ticket.user_id,'customer');
  assert.equal(ticket.app_version,'1.5.88'); assert.equal(ticket.platform,'darwin');
  assert.equal(ticket.contact_email,'customer@example.invalid'); assert.equal(ticket.submission_id,runId);
  assert.match(ticket.description,/CUSTOMER OBSERVATION[\s\S]*some, but not all/);
  assert.match(ticket.description,/RECORDED BOT OUTCOMES[\s\S]*Sent: 0 · Skipped: 50/);
  assert.match(ticket.description,/SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE: 41/);
  assert.match(state.emails[0].body.html,/&lt;script&gt;/);
  assert.doesNotMatch(state.emails[0].body.html,/Test Customer|9\.9\.9|wrong@example/);
  assert.deepEqual(state.bot_runs,before); assert.ok(state.writes.every(table=>table==='support_reports'));
});

test('another account’s run cannot be queried or used for feedback',async t=>{
  const state=setup(t,{bot_runs:[{...defaultRun,user_id:'other-user'}]});
  assert.equal((await send()).status,404);
  assert.equal(state.emails.length,0); assert.deepEqual(state.writes,[]);
});

test('known safety skips and unavailable cloud rows do not create speculative feedback',async t=>{
  const state=setup(t);
  state.bot_runs[0].skip_reasons={SKIPPED_ALL_LINES_DNC:10};
  assert.equal((await send()).status,409);
  state.queryError=true;
  assert.equal((await send()).status,503);
  assert.equal(state.emails.length,0); assert.deepEqual(state.writes,[]);
});

test('repeated submissions for the same run create one private ticket and one accepted email',async t=>{
  const state=setup(t);
  assert.equal((await send()).status,200);
  const replay=await send();
  assert.equal((await replay.json()).duplicateSubmission,true);
  assert.equal(state.support_reports.length,1); assert.equal(state.emails.length,1);
  assert.equal(state.emails[0].headers['Idempotency-Key'],`support-report-customer-${runId}`);
});

test('email failure honestly preserves the saved owner ticket and allows an idempotent retry',async t=>{
  const state=setup(t,{providerError:true});
  const response=await send();
  assert.equal(response.status,502);
  const result=await response.json();
  assert.equal(result.emailSent,false); assert.equal(result.cloudReportPersisted,true);
  assert.equal(state.support_reports[0].support_email_status,'failed');
  state.providerError=false;
  assert.equal((await send()).status,200);
  assert.equal(state.support_reports.length,1); assert.equal(state.support_reports[0].support_email_status,'sent');
});

test('email-only delivery does not pretend a ticket was saved',async t=>{
  setup(t,{insertError:true});
  const response=await send();
  const result=await response.json();
  assert.equal(result.emailSent,true); assert.equal(result.cloudReportPersisted,false);
});

test('cloud run creation returns its saved id without returning private diagnostics',async t=>{
  const state=setup(t,{bot_runs:[]});
  const {POST}=await import(web+'app/api/runs/route.ts');
  const response=await POST({headers:new Headers({'x-statflobot-version':'1.5.89'}),json:async()=>({list_name:'1st Attempt',raw_log_sanitized:'private diagnostic',app_version:'stale-version'})});
  assert.deepEqual(await response.json(),{ok:true,runId:otherId});
  assert.equal(state.bot_runs[0].app_version,'1.5.89');
});

test('local report handoff puts only a validated cloud id into the final summary',async()=>{
  const source=fs.readFileSync(path.join(root,'ui/server/index.js'),'utf8');
  const start=source.indexOf("app.post('/api/internal/run-report'");
  const route=source.slice(start,source.indexOf('\n});',start)+4);
  for(const id of [runId,null,'not-a-run-id']) {
    let handler;
    const state={stats:{messaged:2},activeReportToken:'unit-test'};
    vm.runInNewContext(route,{app:{post(_path,fn){handler=fn;}},state,safeTokenEqual:(a,b)=>a===b,forwardRunReport:async()=>({ok:true,data:{runId:id}})});
    await handler({headers:{'x-ruflo-report-token':'unit-test'},body:{}},{json(){},status(){throw new Error('Unexpected error');}});
    assert.equal(state.stats.cloudRunId,id===runId?runId:undefined);
  }
});

test('the form is optional, account/run keyed, scrollable, and announced to all customers in this release',async()=>{
  const read=file=>fs.readFileSync(path.join(root,file),'utf8');
  const modal=read('ui/client/src/components/CompletionModal.jsx');
  const form=read('ui/client/src/components/SkipFeedbackForm.jsx');
  assert.match(modal,/!!stats\?\.cloudRunId && needsSkipFeedback\(stats\)/);
  assert.match(modal,/key=\{stats\.cloudRunId\}/);
  assert.match(modal,/max-h-\[90vh\] overflow-y-auto/);
  assert.match(form,/Your answer won’t change messaging rules/);
  assert.match(form,/Not now/); assert.match(form,/cloudReportPersisted/);
  assert.match(form,/maxLength=\{1000\}/);
  const notes=await import(pathToFileURL(path.join(root,'ui/client/src/lib/releaseNotes.js')));
  assert.equal(notes.RELEASE_NOTES['1.5.89'].customerFacing,true);
  assert.equal(notes.RELEASE_NOTES['1.5.89'].audience,undefined);
  assert.match(notes.RELEASE_NOTES['1.5.89'].changes[0].description,/preventing a repeat message/);
});
