'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sanitizeLog } = require('../src/run-reporter');
const { PAGE_CHECKS, PAGE_LIMIT, redactDiagnosticLine, redactDiagnosticText } = require('../src/diagnostic-privacy');

function excerpt(t, entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statflobot-diagnostic-retention-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run.log');
  fs.writeFileSync(file, entries.map(entry => JSON.stringify({ appVersion: '1.5.88', ...entry })).join('\n'));
  const result = sanitizeLog(file);
  assert.ok(result.length <= 8_000);
  assert.ok(result.split('\n').length <= 100);
  assert.match(result, /^\[INFO\] \[RUN_VERSION\] appVersion=1\.5\.88\n/);
  return result;
}

const successes = count => Array.from({ length: count }, (_, i) => ({
  level: 'info', msg: `[RUN_CLIENT_DONE] clientIdx=${i} result=messaged ${'x'.repeat(110)}`,
}));

const inventory = (observed, reported, dnc, candidates, disabled, callOnly, unspecified, coverage) =>
  '[SMS_LINE_INVENTORY] observed=' + observed + ' reported=' + reported + ' dnc=' + dnc +
  ' candidates=' + candidates + ' disabled=' + disabled + ' callOnly=' + callOnly +
  ' unspecified=' + unspecified + ' coverage=' + coverage;

const pageSample = (stage, overrides = {}) =>
  [stage, ...PAGE_CHECKS[stage].map(field => overrides[field] ?? 'absent')];
const pageEvent = (stage, overrides) => '[PAGE_STRUCTURE] ' + pageSample(stage, overrides).join(' ');

test('page clues survive desktop copy, support truncation and owner export without changing the outcome', async t => {
  const { runEvidence } = await import('../monetization/web/lib/reliability.ts');
  const { sanitizeSupportDiagnosticText } = await import('../monetization/web/lib/supportReports.ts');
  const { exportOwnerRun } = await import('../ui/client/src/lib/ownerRunReview.js');
  const text = excerpt(t, [
    '[SMS_PROBE_START]', '[SMS_PROBE_START]', '[CONTROL_OBSERVATION] send_missing',
    pageEvent('send', { busy: 'visible', send: 'covered' }),
    '[RUN_CLIENT_DONE] processed=1/∞ result=skipped reason=SKIPPED_COMPOSER_TIMEOUT',
    pageEvent('list'), '[RUN_RESULT] status=incomplete reason=smartlist-exhaustion-unverified',
  ].map(msg => ({ level: 'info', msg: redactDiagnosticLine(msg), data: { text: 'PrivateFixture' } })));
  const noisy = text + '\n[INFO] [RUN_LOOP] client=PrivateFixture\n'.repeat(500);
  const original = runEvidence(text);
  assert.equal(original.structure.omitted, 0);
  assert.deepEqual(original.structure.rows.map(r => [r.client, r.attempt, r.stage]),
    [[1, 2, 'Send check'], [0, 0, 'Smart Lists']]);
  assert.match(original.structure.rows[0].label, /Loading indicator: visible/);
  assert.match(original.structure.rows[0].label, /Send [^:]*: covered/);
  assert.equal(original.stop, 'smartlist-exhaustion-unverified');
  assert.equal(original.rows.length, 1);
  for (const copy of [text, redactDiagnosticText(noisy), sanitizeSupportDiagnosticText(noisy, 2000)]) {
    assert.doesNotMatch(copy, /PAGE_STRUCTURE|PrivateFixture/);
    assert.match(copy, /"steps":"T"/);
    const bundle = exportOwnerRun({ actorEmail: 'PrivateFixture@example.invalid', evidence: runEvidence(copy) });
    assert.deepEqual(bundle.evidence, original);
    assert.doesNotMatch(JSON.stringify(bundle), /PrivateFixture/);
  }
});

test('page probes share the evidence budget without displacing the stop, SMS history or profile counts', async t => {
  const { runEvidence } = await import('../monetization/web/lib/reliability.ts');
  const { sanitizeSupportDiagnosticText } = await import('../monetization/web/lib/supportReports.ts');
  const messages = Array.from({ length: 300 }, (_, i) => [
    inventory(999, 999, 400, 300, 299, 300, 299, 'ambiguous'),
    '[SMS_PROBE_START]', '[CONTROL_OBSERVATION] sms_identity_ambiguous',
    pageEvent('send', { send: i ? 'offscreen' : 'disabled' }).replace(' send ',
      i % 2 ? ' send clickSend ' : ' send handleNextActionMultiLineFallback '),
    '[RUN_CLIENT_DONE] processed=' + (i + 1) + '/∞ result=skipped',
  ]).flat();
  messages.push('[RUN_RESULT] status=incomplete reason=smartlist-exhaustion-unverified');
  const text = excerpt(t, messages.map(msg => ({ level: 'info', msg: redactDiagnosticLine(msg) })));
  for (const copy of [text, redactDiagnosticText(text), sanitizeSupportDiagnosticText(text, 4000)]) {
    const data = runEvidence(copy);
    assert.doesNotMatch(copy, /PAGE_STRUCTURE/);
    assert.equal(data.stop, 'smartlist-exhaustion-unverified');
    assert.equal(data.rows.length, 60);
    assert.equal(data.omitted, 240);
    assert.ok(data.structure.rows.length <= PAGE_LIMIT);
    for (const row of data.structure.rows) {
      assert.equal(row.checkpoint, row.client % 2 ? 'handleNextActionMultiLineFallback' : 'clickSend');
    }
    for (const group of [data.structure, data.inventory]) {
      assert.equal(group.rows.length + group.omitted, 300);
      assert.equal(group.rows[0].client, 1);
      assert.equal(group.rows.at(-1).client, 300);
    }
    assert.match(data.structure.rows[0].label, /disabled/);
    assert.match(data.structure.rows.at(-1).label, /offscreen/);
  }
});

test('page fields reject injected text and malformed historical data without erasing legacy evidence', async t => {
  const web = require('../monetization/web/lib/diagnosticPrivacy.cjs');
  const { runEvidence } = await import('../monetization/web/lib/reliability.ts');
  const { sanitizeSupportDiagnosticText } = await import('../monetization/web/lib/supportReports.ts');
  const good = pageEvent('send', { send: 'hidden' });
  const bad = [
    good + ' client=PrivateFixture', good + ' visible', good.split(' ').slice(0, -1).join(' '),
    good.replace(' send ', ' constructor '), good.replace(' send ', ' PrivateFixture '),
    pageEvent('send', { send: 'https://example.invalid/?code=PrivateFixture' }),
    pageEvent('send', { busy: '<input value="PrivateFixture">' }),
    pageEvent('send', { send: 'PrivateFixture@example.invalid' }),
  ];
  for (const redact of [redactDiagnosticLine, web.redactDiagnosticLine]) {
    assert.equal(redact(good), good);
    for (const msg of bad) assert.equal(redact(msg), '[REDACTED]');
  }
  const text = excerpt(t, [...bad, '[CONTROL_OBSERVATION] send_missing'].map(msg => ({ level: 'info', msg })));
  assert.equal(runEvidence(text).structure, undefined);
  assert.doesNotMatch(text, /PAGE_STRUCTURE|PrivateFixture|example\.invalid/);

  const header = structure => '[INFO] [RUN_EVIDENCE] ' + JSON.stringify({
    v: 1, stop: 'run-interrupted', events: [[1, 1, 'send_missing']], omitted: 0, structure,
  });
  const legacy = runEvidence(header());
  assert.equal(legacy.stop, 'run-interrupted');
  assert.equal(legacy.rows.length, 1);
  assert.equal(legacy.structure, undefined);
  const row = [1, 1, ...pageSample('send')];
  const forgedRows = [
    [0, 1, ...pageSample('send')], [1, 0, ...pageSample('list')], [0, 2, ...pageSample('status')],
    [1, -1, ...pageSample('send')], ['PrivateFixture', 1, ...pageSample('send')],
    [1, 1, 'constructor', ...row.slice(3)], [1, 1, ...pageSample('send', { send: 'PrivateFixture' })],
    row.slice(0, -1), [...row, 'PrivateFixture'], [...row.slice(0, -1), ['visible']],
  ];
  for (const structure of [
    ...forgedRows.map(invalid => ({ rows: [row, invalid], omitted: 0 })),
    { rows: Array(PAGE_LIMIT + 1).fill(row), omitted: 0 }, { rows: [row], omitted: 'PrivateFixture' },
  ]) {
    const forged = header(structure);
    assert.deepEqual(runEvidence(forged), legacy);
    for (const copy of [redactDiagnosticText(forged), web.redactDiagnosticText(forged), sanitizeSupportDiagnosticText(forged)]) {
      assert.doesNotMatch(copy, /PrivateFixture|"structure"/);
      assert.deepEqual(runEvidence(copy), legacy);
    }
  }
});

test('profile snapshots survive noise and re-sanitization without turning a badge into an activity save', async t => {
  const { runEvidence } = await import('../monetization/web/lib/reliability.ts');
  const { sanitizeSupportDiagnosticText } = await import('../monetization/web/lib/supportReports.ts');
  const { exportOwnerRun } = await import('../ui/client/src/lib/ownerRunReview.js');
  const mixed = inventory(4, 4, 2, 2, 0, 1, 1, 'complete');
  const all = inventory(4, 4, 4, 0, 0, 0, 0, 'complete');
  const text = excerpt(t, [
    mixed, mixed, '[SEND_STARTED_FAST]',
    '[RUN_CLIENT_DONE] processed=1/∞ result=messaged',
    all, '[RUN_CLIENT_DONE] processed=2/∞ result=skipped reason=SKIPPED_ALL_LINES_SMS_DNC',
    inventory(2, 4, 2, 0, 0, 0, 0, 'partial'), '[RUN_CLIENT_DONE] processed=3/∞ result=skipped',
    inventory(2, 0, 0, 0, 1, 1, 0, 'unknown'), '[RUN_CLIENT_DONE] processed=4/∞ result=skipped',
    inventory(0, 4, 0, 0, 0, 0, 0, 'loading'), '[RUN_CLIENT_DONE] processed=5/∞ result=skipped',
    inventory(2, 2, 1, 1, 0, 0, 0, 'ambiguous'), '[RUN_CLIENT_DONE] processed=6/∞ result=skipped',
    inventory(2, 2, 0, 0, 2, 0, 2, 'complete'), '[RUN_CLIENT_DONE] processed=7/∞ result=skipped reason=SKIPPED_DNC_UNVERIFIED',
    '[RUN_RESULT] status=completed reason=none',
  ].map(msg => ({level:'info', msg:redactDiagnosticLine(msg)})).concat(successes(400)));
  assert.doesNotMatch(text, /SMS_LINE_INVENTORY/); // raw lines were outside the retained excerpt
  for (const copy of [text, redactDiagnosticText(text), sanitizeSupportDiagnosticText(text, 2000)]) {
    assert.match(copy, /"steps":"SPKKKKU"/);
    const evidence = runEvidence(copy);
    const snapshot = exportOwnerRun({ actorEmail:'fixture@example.invalid', evidence }).evidence.inventory;
    assert.equal(snapshot.omitted, 0);
    assert.deepEqual(snapshot.rows.map(r => r.client), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(snapshot.rows.map(r => r.label), [
      '2 of 4 lines marked DNC for texts · 2 SMS options to check · 1 call-only DNC · 1 DNC with channel unclear',
      '4 of 4 lines marked DNC for texts',
      '2 of 2 visible rows marked DNC for texts · 4 lines reported · partial view',
      '1 of 2 visible rows blocked for texting · 1 disabled SMS button without a confirmed text opt-out · account total unknown · 1 unverified · 1 call-only DNC',
      'No SMS controls visible · 4 lines reported · still loading',
      '1 of 2 visible rows marked DNC for texts · 2 lines reported · line identities unclear · 1 SMS option to check',
      '2 of 2 lines blocked for texting · 2 text DNC inferred from disabled SMS · 2 DNC with channel unclear',
    ]);
    assert.doesNotMatch(JSON.stringify(evidence), /saved|logged|fixture|eligible/i);
  }
});

test('DNC receipts, unconfirmed saves and withheld writes remain distinct after export and truncation', async t => {
  const { runEvidence, runDiagnostics } = await import('../monetization/web/lib/reliability.ts');
  const { sanitizeSupportDiagnosticText } = await import('../monetization/web/lib/supportReports.ts');
  const signals = ['dnc_saved', 'dnc_save_unknown', 'dnc_form_unavailable', 'dnc_not_logged'];
  const text = excerpt(t, [
    '[CONTROL_OBSERVATION] dnc_saved', '[RUN_CLIENT_DONE] processed=1/3 result=dnc reason=SKIPPED_DNC_SAVED',
    '[CONTROL_OBSERVATION] dnc_save_unknown', '[RUN_CLIENT_DONE] processed=2/3 result=skipped reason=SKIPPED_DNC_SAVE_UNVERIFIED',
    '[CONTROL_OBSERVATION] dnc_form_unavailable', '[CONTROL_OBSERVATION] dnc_not_logged',
    '[RUN_CLIENT_DONE] processed=3/3 result=skipped reason=SKIPPED_DNC_NOT_LOGGED',
  ].map(msg => ({ level: 'info', msg: redactDiagnosticLine(msg) })).concat(successes(400)));
  for (const copy of [text, redactDiagnosticText(text), sanitizeSupportDiagnosticText(text, 2000)]) {
    assert.match(copy, /"steps":"VQN"/);
    assert.deepEqual(runEvidence(copy).rows.map(row => row.client), [1,2,3,3]);
    assert.deepEqual(runDiagnostics(copy).map(row => row.signal).sort(), signals.slice().sort());
  }
});

test('invalid profile counts and forged labels cannot add data or erase valid evidence', async () => {
  const web = require('../monetization/web/lib/diagnosticPrivacy.cjs');
  const { runEvidence } = await import('../monetization/web/lib/reliability.ts');
  const good = inventory(4, 4, 2, 2, 0, 1, 1, 'complete');
  for (const redact of [redactDiagnosticLine, web.redactDiagnosticLine]) {
    assert.equal(redact(good), good);
    for (const bad of [
      good + ' client=private', good.replace('dnc=2', 'dnc=3'),
      good.replace('complete', 'private'), good.replace('reported=4', 'reported=3'),
      inventory(0, 0, 0, 0, 0, 0, 0, 'complete'), inventory(1000, 0, 0, 0, 0, 0, 0, 'unknown'),
      good.replace('callOnly=1', 'callOnly=2'), good.replace('unspecified=1', 'unspecified=private'),
      good.replace(' callOnly=1 unspecified=1', ''),
    ]) assert.equal(redact(bad), '[REDACTED]');
  }
  for (const row of [
    [0, 4, 4, 2, 2, 0, 1, 1, 'complete'], [1, 3, 4, 2, 1, 0, 0, 0, 'complete'],
    [1, 4, 4, 4, 2, 0, 0, 0, 'complete'], [1, 4, 4, 2, 2, 0, 1, 1, 'private'],
    [1, 4, 4, 2, 2, 0, 0, 1, 'complete', 'private'], [1, 4, 4, 'private', 2, 0, 0, 0, 'complete'],
    [1, 4, 4, 2, 2, 0, 1, 2, 'complete'], [1, 4, 4, 2, 2, 0, 'private', 0, 'complete'],
  ]) {
    const forged = '[INFO] [RUN_EVIDENCE] ' + JSON.stringify({
      v: 1, stop: 'run-interrupted', events: [[1,1,'send_accepted']], omitted: 0,
      inventory: {rows:[row], omitted:0},
    });
    for (const copy of [forged, redactDiagnosticText(forged), web.redactDiagnosticText(forged)]) {
      const result = runEvidence(copy);
      assert.equal(result.inventory, undefined);
      assert.equal(result.stop, 'run-interrupted');
      assert.equal(result.rows.length, 1);
    }
  }
});

test('bounded inventory preserves first and latest profiles without displacing terminal evidence', async t => {
  const { runEvidence } = await import('../monetization/web/lib/reliability.ts');
  const messages = Array.from({length:300}, (_,i) => [
    inventory(999, 999, 400, 300, 299, 300, 299, 'ambiguous'), '[SMS_PROBE_START]',
    '[CONTROL_OBSERVATION] sms_identity_ambiguous',
    '[RUN_CLIENT_DONE] processed=' + (i + 1) + '/∞ result=skipped',
  ]).flat();
  messages.push('[RUN_RESULT] status=incomplete reason=smartlist-exhaustion-unverified');
  const text = excerpt(t, messages.map(msg => ({level:'info', msg})));
  const data = runEvidence(redactDiagnosticText(text));
  assert.equal(data.stop, 'smartlist-exhaustion-unverified');
  assert.equal(data.rows.length, 60);
  assert.equal(data.omitted, 240);
  assert.equal(data.inventory.rows.length + data.inventory.omitted, 300);
  assert.equal(data.inventory.rows[0].client, 1);
  assert.equal(data.inventory.rows.at(-1).client, 300);
});

test('two accepted sends keep separate ordered SMS checks and terminal evidence through historical reads and email caps', async t => {
  const { runEvidence, runPositions } = await import('../monetization/web/lib/reliability.ts');
  const { sanitizeSupportDiagnosticText } = await import('../monetization/web/lib/supportReports.ts');
  const entry = msg => ({ level: 'info', msg: redactDiagnosticLine(msg) });
  const accepted = n => [
    '[NEXT_ACTION_SHARED_FALLBACK_START] client=' + n,
    '[SMS_PROBE_START]', '[CONTROL_OBSERVATION] sms_dispatched',
    '[CONTROL_OBSERVATION] sms_no_composer',
    '[SMS_PROBE_START]', '[CONTROL_OBSERVATION] sms_dispatched',
    '[CONTROL_OBSERVATION] composer_ready', '[SEND_BUTTON_CLICKED]',
    '[SEND_STARTED_FAST] accepted', '[RUN_CLIENT_DONE] processed=' + n + '/∞ result=messaged',
  ].map(entry);
  const text = excerpt(t, [
    ...accepted(1), ...successes(700), ...accepted(2),
    entry('[CONTROL_OBSERVATION] list_missing_panel'),
    entry('[STATFLO_LOGIN_USERNAME_CAPTURED] raw=PrivateAlias'),
    entry('[EMBEDDED_ADAPTER] cachedUrl=https://fixture.invalid/auth#code=example'),
    entry('[RUN_RESULT] status=incomplete reason=smartlist-exhaustion-unverified'),
    ...successes(700),
  ]);
  const historic = text + '\n[INFO] [STATFLO_LOGIN_USERNAME_CAPTURED] raw=PrivateAlias\n' +
    '[INFO] [RUN_LOOP] client=PrivateContact https://fixture.invalid/?session_state=example\n'.repeat(400);
  for (const copy of [text, redactDiagnosticText(historic), sanitizeSupportDiagnosticText(historic, 3500)]) {
    assert.doesNotMatch(copy, /PrivateAlias|PrivateContact|example|fixture\.invalid/);
    assert.equal(runPositions(copy).groups[0].positions, '1–2');
    const data = runEvidence(copy);
    assert.equal(data.stop, 'smartlist-exhaustion-unverified');
    assert.equal(data.omitted, 0);
    const acceptedRows = data.rows.filter(row => row.label.includes('Send accepted'));
    assert.deepEqual(acceptedRows.map(r => [r.client,r.attempt]), [[1,2],[2,2]]);
    assert.ok(acceptedRows.every(r => /delivery not verified/.test(r.label)));
    assert.deepEqual(data.rows.at(-1), { client:0, attempt:0, label:'No verified Smart Lists results panel' });
  }
  assert.equal(runEvidence(text.replace('list_missing_panel','PrivateAlias')), null);
  assert.equal(runEvidence(text.replace('smartlist-exhaustion-unverified','PrivateAlias')), null);
});

test('ordered evidence is bounded and retains the latest stop without mislabeling DNC or missing sends', async t => {
  const { runEvidence } = await import('../monetization/web/lib/reliability.ts');
  const text = excerpt(t, [
    ...Array.from({length:400}, (_,i) => ({level:'info', msg:'[CONTROL_OBSERVATION] ' + (i % 2 ? 'sms_offscreen' : 'sms_covered')})),
    {level:'warn', msg:'[SMS_LINE_DNC_DETECTED]'},
    {level:'warn', msg:'[DNC_WITHHELD_UNVERIFIED]'},
    {level:'warn', msg:'[SEND_CONFIRMATION_TIMEOUT]'},
    {level:'info', msg:'[CONTROL_OBSERVATION] list_filter_mismatch'},
    {level:'info', msg:'[RUN_RESULT] status=incomplete reason=smartlist-exhaustion-unverified'},
  ]);
  const evidence = runEvidence(text);
  assert.equal(evidence.omitted, 344);
  assert.equal(evidence.rows.length, 60);
  assert.deepEqual(evidence.rows.slice(-4).map(row => row.label),
    ['Line-level opt-out observed','No usable SMS controls · account update withheld','Send not confirmed · do not retry','Different attempt filter visible']);
  assert.doesNotMatch(text, /dnc_saved|send_accepted/);
});

test('full-run probes survive truncation; only known aggregate counts are retained', t => {
  const text = excerpt(t, [
    { level: 'info', msg: '[CONTROL_OBSERVATION] sms_disabled' },
    { level: 'info', msg: '[CONTROL_OBSERVATION] sms_disabled' },
    { level: 'info', msg: '[CONTROL_OBSERVATION] sms_recovered' },
    { level: 'info', msg: '[CONTROL_OBSERVATION] private_value' },
    { level: 'info', msg: '[RUN_DIAGNOSTICS] {"v":1,"counts":{"send_ready":999}}' },
    { level: 'warn', msg: '[EVERYONE_NEXTACTION_LINE_CLICK_ERROR] line=3' },
    { level: 'warn', msg: '[SMS_COOLDOWN_DETECTED] ctx=fixture' },
    ...successes(400),
    { level: 'info', msg: '[SMS_LINE_ATTEMPT] line=2 key=label:private name and row' },
    { level: 'info', msg: '[SESSION_CLIENT_REMEMBERED] name="private name"' },
    { level: 'summary', msg: 'run complete' },
  ]);
  const header = text.split('\n')[1];
  assert.deepEqual(JSON.parse(header.split('[RUN_DIAGNOSTICS] ')[1]), {
    v: 1, counts: { sms_disabled: 2, sms_recovered: 1, line_not_opened: 1, cooldown_signal: 1 },
  });
  assert.doesNotMatch(text, /private|CONTROL_OBSERVATION|send_ready/);
  assert.ok(text.endsWith('[SUMMARY] run complete'));
});

test('an early failed client survives a long successful tail alongside the final run state', t => {
  const text = excerpt(t, [
    { level: 'info', msg: '[CLIENT_LINE_ATTEMPT] client="Test Customer" key=opaque-line' },
    { level: 'error', msg: '[CLIENT_FAILURE_SUMMARY] client=3 error=profile-timeout' },
    { level: 'warn', msg: '[RUN_FAIL] consecutive=1 reason=profile-timeout' },
    ...successes(300),
    { level: 'info', msg: '[RUN_LOOP_LIST_EXHAUSTED_CONFIRMED] clientIdx=2 visible=2' },
    { level: 'summary', msg: 'run complete' },
  ]);
  assert.match(text, /CLIENT_FAILURE_SUMMARY.*profile-timeout/);
  assert.match(text, /RUN_FAIL.*reason=profile-timeout/);
  assert.match(text, /CLIENT_LINE_ATTEMPT/);
  assert.match(text, /LOG_EXCERPT.*sanitized entries omitted/);
  assert.match(text, /RUN_LOOP_LIST_EXHAUSTED_CONFIRMED/);
  assert.ok(text.endsWith('[SUMMARY] run complete'));
  assert.doesNotMatch(text, /Test Customer/);
});

test('a 121-client trace and the run-level stop survive a long log without raw line data', async t => {
  const steps = Array.from({ length: 121 }, (_, i) => {
    const result = i < 6 ? 'messaged' : i < 53 ? 'skipped reason=SKIPPED_ALL_LINES_DNC'
      : i < 120 ? 'skipped reason=SKIPPED_NO_ELIGIBLE_LINE' : 'skipped reason=SKIPPED_COMPOSER_TIMEOUT';
    return { level: 'info', msg: '[RUN_CLIENT_DONE] processed=' + (i + 1) + '/∞ result=' + result };
  });
  const text = excerpt(t, [
    ...steps, ...successes(300),
    { level: 'warn', msg: '[CLIENT_ALL_VISIBLE_ALREADY_PROCESSED] end not confirmed' },
    { level: 'info', msg: '[RUN_RESULT] status=failed reason=smartlist-visible-already-processed' },
  ]);
  const { runPositions, runDiagnostics } = await import('../monetization/web/lib/reliability.ts');
  assert.deepEqual(runPositions(text).groups.map(row => [row.label, row.positions]), [
    ['Message box timed out', '121'], ['Eligibility unclear', '54–120'],
    ['Restriction signal · account-wide status unverified', '7–53'], ['Marked sent', '1–6'],
  ]);
  assert.equal(runDiagnostics(text)[0].signal, 'visible_seen');
  assert.match(text, /RUN_RESULT.*smartlist-visible-already-processed/);
});

test('recovered warning noise does not displace earlier failures', t => {
  const text = excerpt(t, [
    { level: 'error', msg: '[CLIENT_FINAL_DECISION] client="Test Customer" result=failed reason=bot-error' },
    ...Array.from({ length: 300 }, () => ({ level: 'warn', msg: 'Smart Lists nav unavailable — using hard recovery' })),
    { level: 'info', msg: '1st Attempt list recovered successfully state=rows' },
    { level: 'summary', msg: 'run complete' },
  ]);
  assert.match(text, /result=failed reason=bot-error/);
  assert.match(text, /list recovered successfully/);
  assert.ok(text.endsWith('[SUMMARY] run complete'));
});

test('multiple separated failures stay chronological with their latest tail', t => {
  const text = excerpt(t, [
    { level: 'error', msg: 'failure-one' }, ...successes(120),
    { level: 'warn', msg: '[RUN_FAIL] reason=failure-two' }, ...successes(120),
    { level: 'error', msg: '[RUN_ABORT_NAVIGATION_RECOVERY_FAILED] failure-three' },
    { level: 'summary', msg: 'run complete' },
  ]);
  assert.ok(text.indexOf('failure-one') < text.indexOf('failure-two'));
  assert.ok(text.indexOf('failure-two') < text.indexOf('failure-three'));
  assert.ok(text.endsWith('[SUMMARY] run complete'));
});

test('failure prioritization never promotes sensitive or customer-content entries', t => {
  const text = excerpt(t, [
    { level: 'error', msg: '[RUN_FAIL] password=private-value' },
    { level: 'error', msg: '[DEBUG_VISIBLE_TEXT] private customer conversation' },
    { level: 'error', msg: '[RUN_FAIL] private-data', data: { secret: 'do-not-upload' } },
    { level: 'error', msg: '[RUN_FAIL] client="Test Customer" test@example.invalid (615) 555-1212 /Users/test/private/logs/run.log' },
    { level: 'error', msg: '[RUN_FAIL] ctx=everyone-Test Customer-line1' },
    ...successes(250),
    { level: 'summary', msg: 'run complete' },
  ]);
  assert.match(text, /RUN_FAIL.*\[REDACTED\]/);
  assert.doesNotMatch(text, /private-value|conversation|private-data|do-not-upload|Test Customer|test@example|615|\/Users\/test/);
});

test('verbose and multiline failures cannot crowd out the final summary or exceed caps', t => {
  const text = excerpt(t, [
    { level: 'error', msg: '[RUN_FAIL] reason=timeout\n' + 'x'.repeat(20_000) },
    ...successes(200),
    { level: 'summary', msg: 'run complete' },
  ]);
  assert.match(text, /reason=timeout/);
  assert.match(text, /entry truncated/);
  assert.ok(text.endsWith('[SUMMARY] run complete'));
});

test('many failures preserve the first and most recent failures within the same caps', t => {
  const text = excerpt(t, Array.from({ length: 500 }, (_, i) => ({
    level: 'error', msg: `failure=${i} ${'x'.repeat(100)}`,
  })).concat({ level: 'summary', msg: 'run complete' }));
  assert.match(text, /failure=0 /);
  assert.match(text, /failure=499 /);
  assert.ok(text.endsWith('[SUMMARY] run complete'));
});

test('short logs remain complete and missing logs remain safe', t => {
  assert.equal(excerpt(t, [
    { level: 'info', msg: 'starting run' },
    { level: 'warn', msg: 'recovery succeeded' },
    { level: 'summary', msg: 'run complete' },
  ]), '[INFO] [RUN_VERSION] appVersion=1.5.88\n[INFO] starting run\n[WARN] recovery succeeded\n[SUMMARY] run complete');
  assert.equal(sanitizeLog(null), null);
  assert.equal(sanitizeLog(path.join(os.tmpdir(), 'statflobot-missing-diagnostic-file.log')), null);
});

test('malformed entries are ignored without losing a valid failure or exposing raw text', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statflobot-malformed-diagnostic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run.log');
  fs.writeFileSync(file, 'malformed private customer content\nnull\n' + JSON.stringify({
    level: 'error', msg: '[RUN_FAIL] reason=profile-timeout',
  }));
  const text = sanitizeLog(file);
  assert.match(text, /RUN_FAIL.*reason=profile-timeout/);
  assert.doesNotMatch(text, /private customer content|null/);
  fs.writeFileSync(file, 'only malformed private customer content');
  assert.equal(sanitizeLog(file), null);
});
