'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { register } = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { sendButton } = require('../src/selectors');

// Exercise both real routes and the real structural validator. No browser,
// customer account, network call or production database is involved.
const web = pathToFileURL(path.resolve(__dirname, '../monetization/web') + path.sep).href;
register('data:text/javascript,' + encodeURIComponent(`
  const web = ${JSON.stringify(web)};
  const stubs = {
    'next/server': 'export const NextRequest = Request; export const NextResponse = Response;',
    '@/lib/admin': 'export const isAdminEmail = x => !!x && x !== "user"; export const isOwnerEmail = x => x === "owner";',
    '@/lib/supabase/server': 'export const getAuthUser = () => globalThis.__evidence.user; export const createServiceClient = () => globalThis.__evidence.client;',
  };
  export async function resolve(spec, ctx, next) {
    if (stubs[spec]) return { url: 'evidence:' + spec, shortCircuit: true };
    if (spec.startsWith('@/')) return next(web + spec.slice(2) + '.ts', ctx);
    return next(spec, ctx);
  }
  export async function load(url, ctx, next) {
    if (url.startsWith('evidence:')) return { format:'module', shortCircuit:true, source:stubs[url.slice(9)] };
    return next(url, ctx);
  }
`), pathToFileURL(__filename).href);

const runId = '11111111-2222-4333-8444-555555555555';
const otherId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const evidence = {
  schema:'statflobot.selector.v1', version:'1.5.97', platform:'darwin', attempt:'1st',
  everyone:false, dropped:0, events:[
    { step:1, action:'send', selector:sendButton, operation:'dispatch', rationale:'exact-send',
      dispatched:false, transition:'blocked', reason:'multiple_editors', before:null, after:null },
  ],
};

async function setup(t) {
  const runs = await import(web + 'app/api/runs/route.ts');
  const admin = await import(web + 'app/api/admin/selector-evidence/route.ts');
  const state = globalThis.__evidence = {
    user: { email:'user', id:'current' }, queries:[], logs:[], runs:[], attachments:[],
    now:new Date().toISOString(),
  };
  t.after(() => { delete globalThis.__evidence; });
  for (const method of ['log','warn','error']) t.mock.method(console, method, (...args) => state.logs.push(args));
  state.client = { from(table) {
    state.queries.push(table);
    if (table === 'bot_runs') return {
      insert(row) { this.row = row; return this; },
      select() { return this; },
      single() {
        if (state.runError) return { error:{message:'PRIVATE_db'} };
        state.runs.push(this.row);
        return { data:{ id:runId } };
      },
      eq() { return this; }, gte() { return this; }, order() { return this; },
      limit() { return { data:state.runs }; },
    };
    assert.equal(table, 'run_selector_evidence');
    if (state.unavailable === 'throw') throw new Error('PRIVATE_exception');
    return {
      insert(row) { this.row = row; return this; },
      abortSignal(signal) {
        assert.ok(signal instanceof AbortSignal);
        if (state.unavailable) return { error:{message:'PRIVATE_storage'} };
        state.attachments.push(this.row);
        return {error:null};
      },
      select(columns) { assert.match(columns,/bot_runs!inner\(created_at\)/); return this; },
      eq(column,id) { assert.equal(column,'run_id'); this.id = id; return this; },
      gte(column,cutoff) { assert.equal(column,'bot_runs.created_at'); this.cutoff = cutoff; return this; },
      maybeSingle() {
        if (state.unavailable) return { error:{message:'PRIVATE_storage'} };
        return { data:state.attachments.find(a => a.run_id === this.id && state.now >= this.cutoff) ?? null };
      },
    };
  }};
  state.save = (input, status='failed') => runs.POST({ headers:new Headers(), json:async()=>({
    selector_evidence:input, status, sent_count:2, user_id:'PRIVATE_wrong_account', runId:otherId,
  }) });
  state.history = () => runs.GET({});
  state.get = (params='runId='+runId) => admin.GET(new Request('https://fixture.invalid/?'+params));
  return state;
}

test('run evidence is bound to the inserted row, private, and revalidated on owner read', async t => {
  const db = await setup(t);
  const saved = await db.save({...evidence,runId:otherId,localOnly:true,summary:['PRIVATE_text'],html:'PRIVATE_html'}, 'stopped');
  assert.deepEqual(await saved.json(),{ok:true,runId});
  assert.equal(db.runs[0].user_id,'current');
  assert.equal(db.runs[0].sent_count,2);
  assert.equal(db.runs[0].status,'stopped');
  assert.deepEqual(Object.keys(db.attachments[0]).sort(),['bundle','run_id']);
  assert.equal(db.attachments[0].run_id,runId);
  assert.equal(db.attachments[0].bundle.runId,runId);
  assert.equal(db.attachments[0].bundle.localOnly,false);
  assert.doesNotMatch(JSON.stringify(db.attachments), /PRIVATE_|aaaaaaaa/);
  assert.doesNotMatch(JSON.stringify(db.runs), /selector_evidence|multiple_editors|PRIVATE_/);
  db.attachments[0].bundle.summary = ['PRIVATE_injected'];
  for (const email of ['user','admin','owner']) {
    db.user.email = email;
    assert.doesNotMatch(await (await db.history()).text(), /multiple_editors|PRIVATE_/);
  }
  const response = await db.get();
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'private, no-store');
  const result = await response.json();
  assert.equal(result.ok,true);
  assert.equal(result.bundle.runId,runId);
  assert.equal(result.bundle.events[0].reason,'multiple_editors');
  assert.doesNotMatch(JSON.stringify([result, db.logs]), /PRIVATE_/);
});

test('authentication and single-run scope are enforced before any evidence query', async t => {
  const db = await setup(t);
  db.user = null;
  assert.equal((await db.save(evidence)).status,401);
  assert.equal((await db.get()).status,401);
  for (const email of ['user','admin']) {
    db.user = { email };
    assert.equal((await db.get()).status,403);
  }
  db.user = {email:'owner'};
  for (const params of ['', 'runId=bad', 'runId='+runId+'&runId='+otherId]) {
    assert.equal((await db.get(params)).status,400);
  }
  assert.deepEqual(db.queries,[]);
});

test('owner cannot load an unrelated, mismatched, expired or invalid attachment', async t => {
  const db = await setup(t);
  await db.save(evidence);
  db.user.email = 'owner';
  assert.equal((await db.get('runId='+otherId)).status,404);
  const saved = db.attachments[0].bundle;
  db.attachments[0].bundle = {...saved,runId:otherId};
  assert.equal((await db.get()).status,404);
  db.attachments[0].bundle = {...saved,events:'PRIVATE_bad'};
  assert.equal((await db.get()).status,404);
  db.attachments[0].bundle = saved;
  db.now = new Date(Date.now()-31*86400000).toISOString();
  assert.equal((await db.get()).status,404);
});

test('customer history preserves a partial-line warning without returning private evidence', async t => {
  const db = await setup(t);
  const base = { status:'completed', sent_count:1, skipped_count:0, failed_count:0, unexpected:'PRIVATE_field' };
  db.runs.push({ ...base, raw_log_sanitized:'[INFO] [RUN_DIAGNOSTICS] {"v":1,"counts":{"line_uncertain":1}}' },
    { ...base, raw_log_sanitized:'[INFO] [RUN_DIAGNOSTICS] {"v":1,"counts":{"sms_hidden":1}}' });
  const result = await (await db.history()).json();
  assert.equal(result.diagnosticsVisible, false);
  assert.deepEqual(result.runs.map(row => [row.sent_count, row.lineReview]), [[1,true],[1,false]]);
  assert.doesNotMatch(JSON.stringify(result), /raw_log|PRIVATE|RUN_DIAGNOSTICS|line_uncertain/);
});

test('history reports an engine mismatch without exposing the worker log', async t => {
  const db = await setup(t);
  db.runs.push({ status:'completed', sent_count:1, skipped_count:0, failed_count:0,
    raw_log_sanitized:'[INFO] [RUN_ACCOUNTING] sent=1 safeSkips=0 dncSaved=0 reviewSkips=0 failed=0 duplicateSkipped=0 inconsistent=true lineReview=false assessment=review' });
  const result = await (await db.history()).json();
  assert.equal(result.runs[0].accountingMismatch, true);
  assert.doesNotMatch(JSON.stringify(result), /raw_log|RUN_ACCOUNTING/);
});

test('legacy uploads, malformed evidence and failed history saves do not create attachments', async t => {
  const db = await setup(t);
  for (const payload of [undefined, { ...evidence, schema:'invalid' }, 'PRIVATE_bad']) {
    assert.deepEqual(await (await db.save(payload)).json(),{ok:true,runId});
  }
  db.runError = true;
  assert.equal((await db.save(evidence)).status,500);
  assert.equal(db.runs.length,3);
  assert.equal(db.queries.includes('run_selector_evidence'),false);
  assert.doesNotMatch(JSON.stringify(db.logs), /PRIVATE_/);
});

test('missing migration or failed evidence write cannot duplicate or fail a saved run', async t => {
  const db = await setup(t);
  for (const failure of ['throw','response']) {
    db.unavailable = failure;
    db.user.email = 'user';
    assert.deepEqual(await (await db.save(evidence,'completed')).json(),{ok:true,runId});
    db.user.email = 'owner';
    const res = await db.get();
    assert.equal(res.status,503);
    assert.deepEqual(await res.json(),{ok:false});
  }
  assert.equal(db.runs.length,2);
  assert.equal(db.attachments.length,0);
  assert.doesNotMatch(JSON.stringify(db.logs), /PRIVATE_/);
});

test('a slow primary write gets its normal response without waiting on evidence', async t => {
  const db = await setup(t);
  const start = Date.now();
  t.mock.method(Date,'now',()=>db.runs.length ? start + 6001 : start);
  assert.deepEqual(await (await db.save(evidence)).json(),{ok:true,runId});
  assert.deepEqual(db.queries,['bot_runs']);
  assert.equal(db.runs.length,1);
});

test('selector evidence schema is bounded, service-only, and cascades with run cleanup', () => {
  const sql = readFileSync(path.join(__dirname,'../supabase/migrations/20270102190000_run_selector_evidence.sql'),'utf8');
  assert.match(sql,/primary key references public\.bot_runs \(id\) on delete cascade/);
  assert.match(sql,/octet_length\(bundle::text\) <= 262144/);
  assert.match(sql,/enable row level security/);
  assert.match(sql,/revoke all on table public\.run_selector_evidence from public, anon, authenticated, service_role/);
  assert.match(sql,/grant select, insert on table public\.run_selector_evidence to service_role/);
});
