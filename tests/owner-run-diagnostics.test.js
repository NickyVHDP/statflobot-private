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

test('owner check labels and exports keep only validated page structure without changing outcomes', async t => {
  const { PAGE_CHECKS, redactDiagnosticLine } = require('../monetization/web/lib/diagnosticPrivacy.cjs');
  const { exportOwnerRun } = await import('../ui/client/src/lib/ownerRunReview.js');
  const send = [2, 3, 'send', ...PAGE_CHECKS.send.map(field => field === 'send' ? 'covered' : 'absent')];
  const list = [0, 0, 'list', ...PAGE_CHECKS.list.map(field => field === 'busy' ? 'visible' : 'unknown')];
  const makeRun = (id, structure) => ({ ...example, id, platform: 'darwin', status: 'incomplete', sent_count: 2, skipped_count: 0, skip_reasons: {},
    raw_log_sanitized: '[INFO] [RUN_EVIDENCE] ' + JSON.stringify({
      v: 1, stop: 'smartlist-exhaustion-unverified', omitted: 0, events: [[2, 3, 'send_accepted']], structure,
    }),
  });
  const points = ['clickSend', 'waitForClientListReady'];
  const fixture = makeRun('current', { rows: [send, list], points, omitted: 1, text: 'private-fixture' });
  setup(t, [
    fixture,
    makeRun('legacy'),
    makeRun('malformed', { rows: [[...send.slice(0, -1), 'private-fixture']], omitted: 0 }),
    makeRun('injected', { rows: [[2, 3, 'constructor', 'private-fixture']], omitted: 0 }),
    makeRun('injected-point', { rows: [send], points: ['private-fixture'], omitted: 0 }),
    makeRun('wrong-stage', { rows: [send], points: ['waitForClientListReady'], omitted: 0 }),
    { ...fixture, id: 'packed', raw_log_sanitized: redactDiagnosticLine(fixture.raw_log_sanitized) },
  ]);
  const { runs } = await (await get()).json();
  const [current, older, malformed, injected, injectedPoint, wrongStage, packed] = runs.map(exportOwnerRun);
  assert.doesNotMatch(JSON.stringify(runs), /private-fixture|constructor|RUN_EVIDENCE/);
  const { structure, ...sequence } = current.evidence;
  assert.equal(current.app_version, example.app_version);
  assert.equal(current.platform, 'darwin');
  assert.deepEqual(structure, runs[0].evidence.structure);
  assert.deepEqual(structure.rows.map(row => row.checkpoint), points);
  assert.deepEqual(packed.evidence, current.evidence);
  for (const invalid of [injectedPoint, wrongStage]) {
    assert.equal(invalid.evidence.structure?.rows[0]?.checkpoint, undefined);
    assert.deepEqual(invalid.evidence.rows, sequence.rows);
  }
  assert.equal(structure.omitted, 1);
  assert.deepEqual(structure.rows.map(({ client, attempt, stage }) => [client, attempt, stage]),
    [[2, 3, 'Send check'], [0, 0, 'Smart Lists']]);
  assert.match(structure.rows[0].label, /Send \(label or title\): covered/);
  assert.match(structure.rows[1].label, /Loading indicator: visible/);
  for (const run of [older, malformed, injected]) {
    assert.deepEqual(run.evidence, sequence);
    assert.equal(run.summary, current.summary);
    assert.equal(run.needsReview, current.needsReview);
  }
  assert.match(sequence.rows[0].label, /delivery not verified/);
});

test('owner compares the same check across distinct comparable live runs, not clients, probes or legacy reports', async t => {
  const { PAGE_CHECKS } = require('../monetization/web/lib/diagnosticPrivacy.cjs');
  const make = (id, state, overrides = {}, point = 'clickSend') => {
    const check = [1, 1, 'send', ...PAGE_CHECKS.send.map(field => field === 'send' ? state : 'absent')];
    return { ...example, id, list_name: '3rd Attempt', platform: 'darwin', mode: 'live',
      raw_log_sanitized: '[INFO] [RUN_EVIDENCE] ' + JSON.stringify({
        v: 1, stop: 'none', events: [], omitted: 0,
        structure: { rows: [check, check], points: [point, point], omitted: 0 },
      }), ...overrides };
  };
  setup(t, [
    make('a', 'covered'), make('b', 'covered'), make('c', 'hidden'), make('b', 'covered'),
    make('d', 'hidden', { platform: 'win32' }), make('e', 'hidden', { list_name: '1st Attempt' }),
    make('f', 'hidden', { app_version: '1.0.0' }), make('g', 'hidden', { mode: 'dry' }),
    make('h', 'hidden', {}, 'completeChatStarter'), make('i', 'hidden', { raw_log_sanitized: null }),
  ]);
  const { runs } = await (await get()).json();
  const [a, b, c, duplicate, ...others] = runs.map(r => r.evidence?.structure?.rows[0]?.comparison);
  assert.deepEqual(a, { same: 1, other: 2 });
  assert.deepEqual(b, a);
  assert.deepEqual(duplicate, b);
  assert.deepEqual(c, { same: 0, other: 2 });
  assert.ok(others.every(item => item === undefined));
});

test('owner layout clues keep expected controls distinct from possible alternatives', async () => {
  const { PAGE_CHECKS, redactDiagnosticLine } = require('../monetization/web/lib/diagnosticPrivacy.cjs');
  const { runEvidence } = await import(web + 'lib/reliability.ts');
  const alternatives = new Set(['altSms', 'rowActions', 'rich', 'icon', 'custom', 'grid']);
  for (const [stage, fields] of Object.entries(PAGE_CHECKS)) {
    const client = ['status', 'list'].includes(stage) ? 0 : 1;
    const check = [client, 0, stage, ...fields.map(field => field === 'frame' ? 'present' : alternatives.has(field) ? 'visible' : 'absent')];
    const line = '[INFO] [RUN_EVIDENCE] ' + JSON.stringify({
      v: 1, stop: 'none', events: [], omitted: 0, structure: { rows: [check], omitted: 0 },
    });
    const [{ label, checkpoint }] = runEvidence(redactDiagnosticLine(line)).structure.rows;
    assert.equal(checkpoint, undefined);
    assert.equal(label.split(' · ').length, fields.length);
    assert.doesNotMatch(label, /\bControl:|undefined/);
    assert.match(label, /Frame element: present/);
    if (stage === 'sms') assert.match(label, /SMS controls: not found.*Other SMS-labeled controls: visible/);
    if (stage === 'send') assert.match(label, /Send \(label or title\): not found.*Icon buttons in editor group: visible/);
    if (stage === 'activity') assert.match(label, /Native dropdown: not found.*Custom dropdown or listbox: visible/);
    if (stage === 'list') assert.match(label, /Results panel: not found.*Table, grid or list: visible/);
  }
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

test('owner and member distinguish text-only DNC on every listed line from an unavailable profile or a saved activity', async t => {
  const { runNeedsReview, skipBreakdown } = await import('../ui/client/src/lib/runGuidance.js');
  const { ownerSkipGuidance } = await import('../ui/client/src/lib/ownerRunReview.js');
  const run = { ...example, sent_count: 0, status: 'completed_no_sends', skip_reasons: { SKIPPED_ALL_LINES_SMS_DNC: 1 } };
  setup(t, [
    run,
    { ...run, id: 'unclear', skip_reasons: { SKIPPED_DNC_UNVERIFIED: 1 } },
    { ...run, id: 'interrupted', status: 'incomplete' },
    { ...run, id: 'mixed', skipped_count: 2, skip_reasons: { ...run.skip_reasons, SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE: 1 } },
  ]);
  const { runs } = await (await get()).json();
  assert.deepEqual(runs.map(item => item.needsReview), [false, true, true, false]);
  assert.deepEqual(runs.map(runNeedsReview), [false, true, true, false]);
  assert.match(ownerSkipGuidance(runs[0]), /every line had an SMS-specific DNC label/);
  assert.equal(skipBreakdown(runs[0])[0].label, 'Every listed line marked DNC for texts · no activity added');
});

test('a confirmed DNC counts once, and an older DNC counter never proves a save', async t => {
  const { runNeedsReview, skipBreakdown, skippedTotal } = await import('../ui/client/src/lib/runGuidance.js');
  const { ownerSkipGuidance } = await import('../ui/client/src/lib/ownerRunReview.js');
  const run = { ...example, sent_count: 0, status: 'completed_no_sends', dnc_count: 1, skip_reasons: { SKIPPED_DNC_SAVED: 1 } };
  setup(t, [
    run,
    { ...run, id: 'mixed', skipped_count: 2, skip_reasons: { ...run.skip_reasons, SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE: 1 } },
    { ...run, id: 'legacy', skipped_count: 2, dnc_count: 2 },
    { ...run, id: 'missing-counter', dnc_count: 0 },
    { ...run, id: 'legacy-only', skip_reasons: {} },
    { ...run, id: 'interrupted', status: 'incomplete' },
  ]);
  const { runs } = await (await get()).json();
  assert.deepEqual(runs.map(item => item.needsReview), [false, false, true, true, true, true]);
  assert.deepEqual(runs.map(runNeedsReview), [false, false, true, true, true, true]);
  const label = 'Full account DNC successfully logged';
  assert.equal(runs[0].categoryLabel, label);
  assert.match(ownerSkipGuidance(runs[0]), /confirmed/);
  for (const item of [...runs, { dnc: 1, skipped: 0, skipReasons: { SKIPPED_DNC_SAVED: 1 } }]) {
    assert.equal(skipBreakdown(item).reduce((sum, row) => sum + row.count, 0), skippedTotal(item));
  }
  assert.deepEqual(skipBreakdown(runs[2]).map(row => [row.reason, row.count]), [['INCONSISTENT_RESTRICTION', 1], ['LEGACY_RESTRICTION', 1]]);
  for (const item of [runs[3], runs[4]]) assert.doesNotMatch(JSON.stringify(skipBreakdown(item)), /successfully logged/);
});

test('an unverified save and a withheld activity are reviewable with distinct evidence, even after other sends', async t => {
  const { runNeedsReview, runGuidance, skipBreakdown } = await import('../ui/client/src/lib/runGuidance.js');
  const { ownerSkipGuidance } = await import('../ui/client/src/lib/ownerRunReview.js');
  const signals = ['dnc_saved', 'dnc_save_unknown', 'dnc_not_logged', 'dnc_identity_changed', 'dnc_form_unavailable', 'dnc_guard_blocked'];
  const header = '[INFO] [RUN_DIAGNOSTICS] ' + JSON.stringify({
    v: 1, counts: Object.fromEntries(signals.map(signal => [signal, 1])), outcomes: { steps: 'VQND', omitted: 0 },
  }) + '\n[INFO] [RUN_EVIDENCE] ' + JSON.stringify({
    v: 1, stop: 'none', omitted: 0, events: signals.map((signal, index) => [Math.min(index + 1, 3), 0, signal]),
  });
  setup(t, [
    { ...example, skip_reasons: { SKIPPED_DNC_SAVE_UNVERIFIED: 1 } },
    { ...example, id: 'withheld', skip_reasons: { SKIPPED_DNC_NOT_LOGGED: 1 } },
    { ...example, id: 'evidence', dnc_count: 1, skipped_count: 4, sent_count: 0, raw_log_sanitized: header,
      skip_reasons: { SKIPPED_DNC_SAVED: 1, SKIPPED_DNC_SAVE_UNVERIFIED: 1, SKIPPED_DNC_NOT_LOGGED: 1, SKIPPED_ALL_LINES_DNC: 1 } },
  ]);
  const { runs } = await (await get()).json();
  assert.ok(runs.every(run => run.needsReview && runNeedsReview(run) && !run.reportableFailure));
  for (const guidance of [runGuidance, ownerSkipGuidance]) {
    assert.match(guidance(runs[0]), /Do not retry/);
    assert.match(guidance(runs[1]), /before submitting/);
  }
  const mixed = runs[2];
  assert.deepEqual(mixed.diagnostics.map(item => item.signal), signals);
  assert.deepEqual(mixed.evidence.rows.map(item => item.label), mixed.diagnostics.map(item => item.label));
  assert.deepEqual(mixed.positions.groups.slice(0, 3).map(item => item.label), skipBreakdown(mixed).slice(0, 3).map(item => item.label));
  assert.match(mixed.positions.groups[3].label, /account-wide status unverified/);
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
  assert.deepEqual(data.runs.filter(r => !r.needsReview).map(r => r.id), ['cooldown', 'mixed', 'matching']);
  assert.equal(data.runs[1].categoryLabel, 'DNC on all checked lines · account-wide status unverified');
  assert.doesNotMatch(data.runs[2].categoryLabel, /DNC|failed/i);
  assert.match(data.runs[6].categoryLabel, /No usable SMS controls/);
  assert.equal(data.failureCount, 1);
  assert.deepEqual(data.categories, { line_navigation: 1 });
  assert.deepEqual(data.versions, { '1.5.89': 1 });
  assert.doesNotMatch(JSON.stringify(data), /Private Person/);
});

test('owner separates protected and saved outcomes, unresolved skips, empty work and stopped runs', async t => {
  const { filterOwnerRuns, ownerRunResult } = await import('../ui/client/src/lib/ownerRunReview.js');
  const { summarizeReliability } = await import('../ui/client/src/lib/ownerAttention.js');
  const empty = { ...example, mode: 'live', sent_count: 0, skipped_count: 0, skip_reasons: {} };
  const safe = { ...empty, status: 'completed_no_sends', skipped_count: 3, dnc_count: 1,
    skip_reasons: { SKIPPED_DNC_SAVED: 1, SKIPPED_ALL_LINES_RECENTLY_MESSAGED: 1, SKIPPED_MATCHING_MESSAGE: 1 } };
  setup(t, [
    { ...safe, id: 'safe' },
    { ...safe, id: 'some-unknown', skipped_count: 4 },
    { ...safe, id: 'stopped', status: 'stopped' },
    { ...empty, id: 'no-work' },
    { ...empty, id: 'draft', status: 'completed_no_sends', skipped_count: 1, skip_reasons: { SKIPPED_MATCHING_MESSAGE: 1 } },
    { ...empty, id: 'contradiction', skip_reasons: { SKIPPED_DNC_SAVED: 1 } },
    { ...empty, id: 'browser', status: 'browser_closed' },
    { ...empty, id: 'failed', status: 'failed' },
  ]);
  const data = await (await get()).json();
  const [good, partial, stopped, noWork, , conflict, browser, failed] = data.runs;
  assert.deepEqual(filterOwnerRuns(data.runs, 'successful').map(r => r.id), ['safe', 'draft']);
  assert.deepEqual(filterOwnerRuns(data.runs, 'review').map(r => r.id), ['some-unknown', 'contradiction', 'browser', 'failed']);
  assert.deepEqual(data.runs.filter(r => r.needsReview).map(r => r.id), ['some-unknown', 'contradiction', 'browser', 'failed']);
  assert.equal(data.failureCount, 1);
  assert.equal(ownerRunResult(stopped).label, 'Stopped');
  assert.equal(ownerRunResult(noWork).empty, true);
  assert.equal(ownerRunResult(browser).label, 'Browser closed');
  assert.equal(ownerRunResult(failed).counts.failed, 0);
  assert.equal(ownerRunResult(conflict).counts.dncSaved, 0);
  assert.equal(ownerRunResult(good).counts.safeSkips, 2);
  assert.equal(ownerRunResult(good).counts.dncSaved, 1);
  const counts = ownerRunResult(partial).counts;
  assert.equal(counts.reviewSkips, 1);
  assert.equal(counts.safeSkips + counts.dncSaved + counts.reviewSkips, partial.skipped_count);
  assert.deepEqual(summarizeReliability(data).cleanLiveRuns, { clean: 2, total: 6, percent: 33.3 });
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
    { ...example, id: 'protected', skip_reasons: { SKIPPED_ALL_LINES_SMS_DNC: 1 }, raw_log_sanitized },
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
