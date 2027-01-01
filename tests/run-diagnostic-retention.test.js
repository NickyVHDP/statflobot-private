'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sanitizeLog } = require('../src/run-reporter');
const { redactDiagnosticLine, redactDiagnosticText } = require('../src/diagnostic-privacy');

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
