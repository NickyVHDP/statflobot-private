'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { register } = require('node:module');

// Exercise the real endpoint, feedback format, sanitizer and classifier. No
// owner account, external network or persistent database is used.
const web = pathToFileURL(path.join(__dirname, '../monetization/web') + path.sep).href;
register('data:text/javascript,' + encodeURIComponent(`
  const WEB = ${JSON.stringify(web)};
  const stubs = {
    'next/server': 'export const NextRequest = Request; export const NextResponse = Response;',
    '@/lib/admin': 'export const isOwnerEmail = email => email === "owner@example.invalid"; export const isAdminEmail = email => isOwnerEmail(email) || email === "admin@example.invalid";',
    '@/lib/supabase/server': 'export const getAuthUser = () => globalThis.__ownerRuns.user; export const createServiceClient = () => globalThis.__ownerRuns.client;',
  };
  export async function resolve(spec, ctx, next) {
    if (stubs[spec]) return { url: 'owner-runs:' + spec, shortCircuit: true };
    if (spec.startsWith('@/')) return next(WEB + spec.slice(2) + '.ts', ctx);
    return next(spec, ctx);
  }
  export async function load(url, ctx, next) {
    if (url.startsWith('owner-runs:')) return { format: 'module', shortCircuit: true, source: stubs[url.slice(11)] };
    return next(url, ctx);
  }
`), pathToFileURL(__filename).href);

const at = new Date().toISOString();
const example = {
  id: 'run-1', user_id: 'account-1', created_at: at, status: 'completed', app_version: '1.5.89',
  sent_count: 3, skipped_count: 1, failed_count: 0, dnc_count: 0,
  skip_reasons: { SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE: 1 },
};

function setup(t, runs = [example]) {
  t.mock.method(globalThis, 'fetch', async url => url === 'https://api.resend.com/emails'
    ? Response.json({ id: 'mock-email' }) : new Response('version: 1.5.89'));
  const state = globalThis.__ownerRuns = {
    user: { email: 'owner@example.invalid' }, queries: [], batches: [],
    bot_runs: runs, support_reports: [], licenses: [],
    profiles: runs.map(run => ({ id: run.user_id, email: 'account@example.invalid' })),
  };
  t.after(() => { delete globalThis.__ownerRuns; });
  state.client = { from(table) {
    let rows = state[table];
    state.queries.push(table);
    return {
      select(columns) { this.columns = columns.split(', '); return this; },
      eq(key, value) { rows = rows.filter(row => row[key] === value); return this; },
      maybeSingle() { this.one = true; return this; },
      single() { this.one = true; return this; },
      insert(ticket) {
        assert.equal(table, 'support_reports');
        const inserted = { ...ticket, id: 'mock-ticket', created_at: at };
        rows.push(inserted);
        rows = [inserted];
        return this;
      },
      update(patch) { assert.equal(table, 'support_reports'); this.patch = patch; return this; },
      gte(key, value) { rows = rows.filter(row => row[key] >= value); return this; },
      in(key, values) {
        if (table === 'support_reports') state.batches.push(values);
        rows = rows.filter(row => values.includes(row[key]));
        return this;
      },
      like(key, value) { rows = rows.filter(row => row[key]?.startsWith(value.slice(0, -1))); return this; },
      order() { return this; },
      limit(max) { rows = rows.slice(0, max); return this; },
      then(resolve, reject) {
        if (table === 'support_reports' && state.unavailable) {
          if (state.unavailable === 'throw') return reject(new Error('private DB error'));
          return resolve({ error: { message: 'private DB error' } });
        }
        if (this.patch) {
          rows.forEach(row => Object.assign(row, this.patch));
          return resolve({ error: null });
        }
        const selected = rows.map(row => Object.fromEntries(this.columns.map(key => [key, row[key]])));
        return resolve({ data: this.one ? selected[0] ?? null : selected });
      },
    };
  } };
  return state;
}

async function get() {
  const { GET } = await import(web + 'app/api/admin/reliability/route.ts');
  return GET({});
}

async function ticket(run, answer = 'some', note = '') {
  const { feedbackDescription } = await import(web + 'lib/skipFeedback.ts');
  return {
    user_id: run.user_id, bot_run_id: run.id, submission_id: run.id, created_at: at,
    subject: 'Run skip feedback — Unknown list', description: feedbackDescription(run, answer, note),
    reference: 'SR-0123456789ABCDEF', contact_email: 'never-share@example.invalid',
  };
}

test('owner sees numbered outcomes but no injected trace data or fabricated client failure', async t => {
  const header = steps => '[INFO] [RUN_DIAGNOSTICS] ' + JSON.stringify({
    v: 1, counts: { session_transition: 1, recovery_failed: 1 },
    outcomes: { steps, omitted: 0, private: 'never expose this' },
  });
  setup(t, [
    { ...example, status: 'failed', sent_count: 1, skipped_count: 3, skip_reasons: { SKIPPED_HOLD_UNVERIFIED: 1 },
      raw_log_sanitized: header('SDMH') + '\n[ERROR] [RUN_ABORT_NAVIGATION_RECOVERY_FAILED] interrupted' },
    { ...example, id: 'malformed', raw_log_sanitized: header('never expose this') },
  ]);
  const { runs } = await (await get()).json();
  assert.equal(runs[0].reportableFailure, true);
  assert.equal(runs[0].failed_count, 0);
  assert.equal(runs[0].category, 'list_recovery');
  assert.equal(runs[0].positions.groups[0].label, 'Hold On · unconfirmed');
  assert.equal(runs[0].positions.groups[0].positions, '4');
  assert.equal(runs[1].positions, null);
  assert.doesNotMatch(JSON.stringify(runs), /never expose this/);
});

test('an incomplete list is reviewable without a log and exports its real counts', async t => {
  const base = { ...example, sent_count: 2, skipped_count: 0, skip_reasons: {}, raw_log_sanitized: null };
  setup(t, [
    { ...base, status: 'incomplete' },
    { ...base, id: 'auth', status: 'sign_in_required', sent_count: 0 },
    { ...base, id: 'mixed', status: 'incomplete', failed_count: 1 },
  ]);
  const data = await (await get()).json();
  const { exportOwnerRun, filterOwnerRuns } = await import('../ui/client/src/lib/ownerRunReview.js');
  assert.equal(filterOwnerRuns(data.runs, 'successful').length, 0);
  assert.equal(data.needsReviewCount, 3);
  assert.equal(data.failureCount, 1);
  const [list, auth, mixed] = data.runs.map(exportOwnerRun);
  assert.equal(list.category, 'list_recovery');
  assert.equal(list.summary, '2 sent; completion could not be verified.');
  assert.equal(list.failed_count, 0);
  assert.equal(auth.category, 'session_login');
  assert.equal(auth.summary, '0 sent; completion could not be verified.');
  assert.equal(mixed.failed_count, 1);
  assert.equal(mixed.category, 'list_recovery');
});

test('owner review never looks up the login lock; repair exports omit account identifiers', async t => {
  const state = setup(t, [{
    ...example, status: 'failed', raw_log_sanitized:
      '[INFO] [STATFLO_LOGIN_USERNAME_CAPTURED] raw=onlyfixture key=onlyfixture\n' +
      '[WARN] [SMS_LINE_CLICK_ERROR] line=2 name="onlyfixture"',
  }]);
  state.licenses.push({ user_id: example.user_id, statflo_identity_raw: 'onlyfixture' });
  const { runs } = await (await get()).json();
  assert.equal(state.queries.includes('licenses'), false);
  assert.equal(runs[0].actorEmail, 'account@example.invalid');
  assert.match(runs[0].raw_log_sanitized, /SMS_LINE_CLICK_ERROR/);
  assert.doesNotMatch(JSON.stringify(runs), /onlyfixture|lockedUsername/);
  const { exportOwnerRun } = await import('../ui/client/src/lib/ownerRunReview.js');
  const bundle = exportOwnerRun({ ...runs[0], actorName: 'onlyfixture', lockedUsername: 'onlyfixture' });
  assert.doesNotMatch(JSON.stringify(bundle), /onlyfixture|account@example|actorEmail|actorName|lockedUsername/);
});

test('authentication and owner allowlist precede every history and feedback query', async t => {
  const state = setup(t);
  state.user = null;
  assert.equal((await get()).status, 401);
  state.user = { email: 'member@example.invalid' };
  assert.equal((await get()).status, 403);
  state.user = { email: 'admin@example.invalid' };
  assert.equal((await get()).status, 403);
  assert.deepEqual(state.queries, []);
});

test('optional observation belongs to one account AND run, not the latest report or another support topic', async t => {
  const state = setup(t, [example, { ...example, id: 'run-2' }, { ...example, id: 'run-3', user_id: 'account-2' }]);
  const unrelated = await ticket(state.bot_runs[1], 'yes', 'Never show this');
  state.support_reports = [
    await ticket(example, 'some', 'I saw a pause. reply@example.invalid\nclient="Example Customer"'),
    { ...unrelated, user_id: 'account-2' },
    { ...unrelated, subject: 'Billing request' },
    { ...unrelated, submission_id: 'different-submission' },
    { ...unrelated, description: 'Private support request' },
    { ...unrelated, description: unrelated.description.replace('run-2', 'run-3') },
  ];
  const response = await get();
  assert.match(response.headers.get('cache-control'), /no-store/);
  const data = await response.json();
  assert.equal(data.feedbackAvailable, true);
  assert.equal(data.runs[0].skipFeedback.reference, 'SR-0123456789ABCDEF');
  assert.match(data.runs[0].skipFeedback.answer, /some, but not all/);
  assert.match(data.runs[0].skipFeedback.note, /^I saw a pause/);
  assert.equal(data.runs[1].skipFeedback, null);
  assert.equal(data.runs[2].skipFeedback, null);
  assert.doesNotMatch(JSON.stringify(data), /user_id|submission_id|bot_run_id|Example Customer|never-share|reply@|Never show|RECORDED BOT OUTCOMES|Private support/);
  assert.equal(data.runs[0].category, 'technical_skip');
  assert.equal(data.runs[0].needsReview, true);
  assert.equal(data.failureCount, 0);
});

test('support query failure does not hide run history or imply that nobody answered', async t => {
  const state = setup(t);
  for (state.unavailable of ['query', 'throw']) {
    const data = await (await get()).json();
    assert.equal(data.feedbackAvailable, false);
    assert.equal(data.runs[0].id, example.id);
    assert.doesNotMatch(JSON.stringify(data), /private DB error/);
  }
});

test('a draft stopped before sending is eligible for feedback and is read back by the owner', async t => {
  const run = {
    ...example, id: '11111111-2222-4333-8444-555555555555', list_name: 'Test list',
    skip_reasons: { SKIPPED_DRAFT_CHANGED: 1 },
  };
  const state = setup(t, [run]);
  const oldKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = 'offline-placeholder';
  t.after(() => {
    if (oldKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = oldKey;
  });
  const { POST } = await import(web + 'app/api/runs/feedback/route.ts');
  state.user = { id: run.user_id, email: 'member@example.invalid' };
  const submitted = await POST(new Request('https://example.invalid/api/runs/feedback', {
    method: 'POST', body: JSON.stringify({ runId: run.id, answer: 'no', note: 'No notice was visible.' }),
  }));
  const receipt = await submitted.json();
  assert.equal(receipt.cloudReportPersisted, true);
  state.user = { email: 'owner@example.invalid' };
  const data = await (await get()).json();
  const { ownerSkipGuidance } = await import('../ui/client/src/lib/ownerRunReview.js');
  assert.equal(data.runs[0].category, 'technical_skip');
  assert.equal(data.runs[0].needsReview, true);
  assert.match(ownerSkipGuidance(data.runs[0]), /did not send those drafts/);
  const answer = data.runs[0].skipFeedback;
  assert.equal(answer.reference, receipt.reportReference);
  assert.match(answer.answer, /did not see/);
  assert.equal(answer.note, 'No notice was visible.');
  assert.doesNotMatch(JSON.stringify(answer), /member@|mock-email|mock-ticket/);
});

test('recent-message skips alone are normal even with zero sends; other warnings survive', async t => {
  const run = { ...example, sent_count: 0, status: 'completed_no_sends',
    skip_reasons: { SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE: 1 } };
  setup(t, [
    run,
    { ...run, id: 'all', skip_reasons: { SKIPPED_ALL_LINES_RECENTLY_MESSAGED: 1 } },
    { ...run, id: 'hold', skip_reasons: { SKIPPED_HOLD_UNVERIFIED: 1 } },
    { ...run, id: 'partial', skipped_count: 2 },
    { ...run, id: 'interruption', status: 'sign_in_required' },
    { ...run, id: 'uncertain', raw_log_sanitized: '[WARN] [SEND_NOT_CONFIRMED]' },
  ]);
  const { runs, needsReviewCount } = await (await get()).json();
  assert.equal(needsReviewCount, 4);
  assert.deepEqual(runs.filter(row => !row.needsReview).map(row => row.id), [run.id, 'all']);
  assert.match(runs[0].categoryLabel, /Normal skip: this line was already messaged recently/);
  assert.match(runs[1].categoryLabel, /already messaged recently/);
  assert.match(runs[2].categoryLabel, /Hold On/);
});

test('mixed runs separate missing controls, incomplete reports, cooldowns and actual failures', async t => {
  const skip = (id, reason, patch) => ({ ...example, id, skip_reasons: { [reason]: 1 }, ...patch });
  setup(t, [
    skip('cooldown', 'SKIPPED_ALL_LINES_RECENTLY_MESSAGED'),
    skip('dnc', 'SKIPPED_ALL_LINES_DNC'),
    skip('mixed', 'SKIPPED_MIXED_LINE_BLOCKS'),
    skip('matching', 'SKIPPED_MATCHING_MESSAGE'),
    skip('missing', 'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE'),
    skip('uncertain', 'SKIPPED_SEND_STATE_UNCERTAIN'),
    skip('unverified', 'SKIPPED_DNC_UNVERIFIED'),
    skip('future', 'SKIPPED_FUTURE_REASON'),
    skip('incomplete', 'SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE', { skipped_count: 3 }),
    { ...example, id: 'no-reasons', sent_count: 0, skip_reasons: {} },
    { ...example, id: 'failed', failed_count: 1, raw_log_sanitized: '[WARN] [SMS_LINE_CLICK_ERROR] client="Private Person"' },
  ]);
  const data = await (await get()).json();
  assert.deepEqual(data.runs.map(r => r.category), [
    'cooldown', 'dnc', 'protected_skip', 'matching_message', 'technical_skip', 'uncertain_send',
    'unverified_dnc', 'unclear_skip', 'unclear_skip', 'unclear_skip', 'line_navigation',
  ]);
  assert.deepEqual(data.runs.filter(r => !r.needsReview).map(r => r.id), ['cooldown', 'dnc', 'mixed', 'matching']);
  assert.equal(data.runs[1].categoryLabel, 'DNC on all checked lines · account-wide status unverified');
  assert.doesNotMatch(data.runs[2].categoryLabel, /DNC|failed/i);
  assert.match(data.runs[6].categoryLabel, /No usable SMS controls/);
  assert.equal(data.failureCount, 1);
  assert.deepEqual(data.categories, { line_navigation: 1 });
  assert.deepEqual(data.versions, { '1.5.89': 1 });
  assert.doesNotMatch(JSON.stringify(data), /Private Person/);
});

test('diagnostic headers only surface fixed counters; skip excerpts rebuild allowlisted events', async t => {
  const counts = { sms_missing: 2, hold_notice: 1, composer_ready: 999999, hold_unscoped: -1,
    send_ready: '2', send_hidden: 0.2, hold_hidden: 1000000, constructor: 9, private_counter: 8 };
  const raw_log_sanitized = [
    '[INFO] [RUN_VERSION] appVersion=1.5.89',
    '[INFO] [RUN_DIAGNOSTICS] ' + JSON.stringify({ v: 1, counts, secretText: 'Private text' }),
    '[INFO] [SMS_LINE_COMPOSE_PROBE] ctx=everyone-Example Person-line1 textArea=false premade=false',
    '[WARN] [SMS_LINE_CLICK_ERROR] client="Example Person" 555-555-1234',
    '[INFO] [DEBUG_VISIBLE_TEXT] private conversation',
    '[INFO] [UNSAFE_MARKER] never include',
  ].join('\n');
  setup(t, [
    { ...example, id: 'partial', raw_log_sanitized },
    { ...example, id: 'legacy', sent_count: 0, raw_log_sanitized: raw_log_sanitized.split('\n').slice(2).join('\n') },
    { ...example, id: 'protected', skip_reasons: { SKIPPED_ALL_LINES_DNC: 1 }, raw_log_sanitized },
    { ...example, id: 'clean', skipped_count: 0, skip_reasons: {}, raw_log_sanitized },
    { ...example, id: 'failure', failed_count: 1, raw_log_sanitized: raw_log_sanitized.split('\n').slice(0, 5).join('\n') },
  ]);
  const { runs } = await (await get()).json();
  assert.deepEqual(runs[0].diagnostics.map(d => [d.signal, d.count]), [
    ['sms_missing', 2], ['composer_ready', 999999], ['hold_notice', 1],
  ]);
  assert.equal(runs[0].raw_log_sanitized, 'SMS_LINE_COMPOSE_PROBE textArea=false premade=false × 1\nSMS_LINE_CLICK_ERROR × 1');
  assert.equal(runs[1].raw_log_sanitized, runs[0].raw_log_sanitized);
  assert.deepEqual(runs[1].diagnostics, []);
  assert.equal(runs[2].raw_log_sanitized, null);
  assert.equal(runs[3].raw_log_sanitized, null);
  assert.deepEqual(runs[3].diagnostics, runs[0].diagnostics);
  assert.equal(runs[3].needsReview, false);
  assert.match(runs[4].raw_log_sanitized, /SMS_LINE_CLICK_ERROR/);
  assert.doesNotMatch(JSON.stringify(runs), /Example Person|555-555|private_counter|UNSAFE_MARKER|private conversation|Private text/);
  const { runDiagnostics } = await import(web + 'lib/reliability.ts');
  for (const invalid of ['{', 'null', '{"v":2,"counts":{"send_ready":1}}', 'x'.repeat(2000)]) {
    assert.deepEqual(runDiagnostics('[INFO] [RUN_DIAGNOSTICS] ' + invalid), []);
  }
});

test('an uncertain extra line survives a successful zero-skip run without counting as a failure', async t => {
  const base = { ...example, sent_count: 1, skipped_count: 0, skip_reasons: {} };
  const recorded = (id, counts) => ({
    ...base, id, raw_log_sanitized: '[INFO] [RUN_DIAGNOSTICS] ' + JSON.stringify({ v: 1, counts }),
  });
  const state = setup(t, [
    recorded('ready', { sms_ready: 1, composer_ready: 1, send_ready: 1 }),
    recorded('recovered', { sms_missing: 1, sms_recovered: 1, duplicate_block: 1 }),
    recorded('uncertain', { send_ready: 1, line_uncertain: 1 }),
    recorded('identity', { identity_block: 1 }),
    recorded('multiple', { send_ambiguous: 1 }),
    { ...base, id: 'legacy', raw_log_sanitized: '[WARN] [SEND_NOT_CONFIRMED] client="Private Person"' },
  ]);
  const data = await (await get()).json();
  const { filterOwnerRuns } = await import('../ui/client/src/lib/ownerRunReview.js');
  const flagged = filterOwnerRuns(data.runs, 'review');
  assert.deepEqual(flagged.map(r => r.id), ['uncertain', 'identity', 'multiple', 'legacy']);
  assert.ok(flagged.every(r => r.category === 'line_review' && r.lineReview && !r.reportableFailure));
  assert.ok(flagged[0].diagnostics.some(item => item.signal === 'line_uncertain' && item.count === 1));
  assert.equal(flagged.at(-1).raw_log_sanitized, 'SEND_NOT_CONFIRMED × 1');
  assert.equal(data.failureCount, 0);
  assert.deepEqual(data.categories, {});
  assert.equal(state.queries.includes('support_reports'), false);
});

test('all options round-trip, including no note; filtering and exports keep notes private', async t => {
  const { exportOwnerRun, filterOwnerRuns, ownerSkipGuidance } = await import('../ui/client/src/lib/ownerRunReview.js');
  const { FEEDBACK_ANSWERS } = await import(web + 'lib/skipFeedback.ts');
  const choices = Object.keys(FEEDBACK_ANSWERS);
  const state = setup(t, Array.from({ length: 101 }, (_, i) => ({ ...example, id: 'run-' + i })));
  for (const [i, choice] of choices.entries()) {
    state.support_reports.push(await ticket(state.bot_runs[100 - i], choice, i ? 'Private\n\nexplanation' : ''));
  }
  state.support_reports.push(await ticket(state.bot_runs[0], 'no', 'x'.repeat(1001)));
  const data = await (await get()).json();
  assert.equal(data.feedbackAvailable, true);
  assert.ok(state.batches.length > 1);
  assert.deepEqual(state.batches.flat(), state.bot_runs.map(run => run.id));
  const answered = filterOwnerRuns(data.runs, 'feedback');
  assert.deepEqual(answered.map(run => run.skipFeedback.answer), Object.values(FEEDBACK_ANSWERS).reverse());
  assert.equal(answered.at(-1).skipFeedback.note, null);
  assert.equal(answered[0].skipFeedback.note, 'Private\n\nexplanation');
  assert.equal(data.runs[0].skipFeedback, null);
  assert.equal(ownerSkipGuidance(answered[0]), ownerSkipGuidance(data.runs[0]));
  assert.equal(filterOwnerRuns(data.runs, 'skipped').length, 101);
  assert.equal(filterOwnerRuns(data.runs, 'review').length, 101);
  const exported = answered.map(exportOwnerRun);
  assert.equal(exported[0].skipFeedback.answer, answered[0].skipFeedback.answer);
  assert.doesNotMatch(JSON.stringify(exported), /Private|explanation|SR-0123456789ABCDEF/);
});
