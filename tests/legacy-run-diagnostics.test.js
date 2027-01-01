'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const classifier = import('../monetization/web/lib/reliability.ts');
const ready = '[INFO] [FIRST_ATTEMPT_FLOW_CONFIRMED] path=sendAreaReady';
const missing = '[ERROR] [SEND_BUTTON_NOT_FOUND] Send button not visible after 20000ms';
const clicked = '[INFO] [DNC_LOG_ACTIVITY_DIRECT_CLICKED]';
const timeout = '[ERROR] [CLIENT_FAILURE_SUMMARY] client=1 list=1st Attempt error=[EMBEDDED_ADAPTER] waitForSelector timeout: state=visible sel="select#conversationSelectType" url=private';
const composer = '[WARN] [SMS_LINE_COMPOSER_TIMEOUT] composer did not appear within timeout';
const cards = '[WARN] [CLIENT_ALL_VISIBLE_ALREADY_PROCESSED] all 6 visible cards already seen this run — stopping';
const abort = '[ERROR] [RUN_ABORT_NAVIGATION_RECOVERY_FAILED] stopping before another client';
const everyone = '[WARN] [EVERYONE_NEXTACTION_FALLBACK_ERROR] _everyoneProfileUrl is not defined';
const header = '[INFO] [RUN_DIAGNOSTICS] ';

test('a failed fallback draft is not a DNC activity, including older reports', async () => {
  const { classifyReliabilityLog } = await classifier;
  for (const marker of ['POST_DNC_FAILURE_REASON', 'SMS_FALLBACK_FILL_FAILED']) {
    assert.equal(classifyReliabilityLog('[ERROR] [' + marker + ']').category, 'line_navigation');
  }
  assert.equal(classifyReliabilityLog('[WARN] [DNC_LOG_ACTIVITY_FAILED_NONFATAL]').category, 'dnc_workflow');
});

test('older excerpts retain diagnostic events, not client data or claims about the whole run', async () => {
  const { runDiagnostics, needsLineReview } = await classifier;
  const log = [
    '[INFO] [RUN_VERSION] appVersion=1.4.0',
    ready,
    '[INFO] Private Person: send area already ready complete — Send button confirmed enabled',
    '[INFO] [MODE] LIVE',
    '[INFO] [SEND_BUTTON_LOOKUP_START]',
    missing,
    '[ERROR] [CLIENT_FAILURE_SUMMARY] client=1 error=[SEND_BUTTON_NOT_FOUND] not visible',
    clicked,
    '[INFO] [EMBEDDED_ADAPTER] page.waitForSelector sel="select#conversationSelectType" state=visible',
    timeout,
    everyone, composer, composer, abort, cards,
  ].join('\r\n');
  const diagnostics = runDiagnostics(log);
  assert.deepEqual(diagnostics.map(d => [d.signal, d.count]), [
    ['legacy_send_ready_then_missing', 1],
    ['legacy_activity_form_timeout', 1],
    ['legacy_everyone_reference_error', 1],
    ['legacy_composer_timeout', 2],
    ['legacy_navigation_abort', 1],
    ['legacy_visible_cards_processed', 1],
  ]);
  assert.ok(diagnostics.every(d => d.label.startsWith('Retained log: ')));
  assert.doesNotMatch(JSON.stringify(diagnostics), /private|Person|conversationSelectType|_everyoneProfileUrl|DNC recorded|list exhausted/i);
  assert.equal(needsLineReview(diagnostics, log), true);
});

test('no cross-client or cross-excerpt pairing, no matching arbitrary message payloads', async () => {
  const { runDiagnostics } = await classifier;
  for (const log of [
    [missing, ready], [timeout, clicked],
    [ready, '[INFO] [LOG_EXCERPT] 8 sanitized entries omitted', missing],
    [ready, '[INFO] [CLIENT_LINE_ATTEMPT] line=2', missing],
    [ready, '[INFO] [SEND_BUTTON_CLICKED]', missing],
    [ready.replace('sendAreaReady', 'topPremade'), missing],
    [clicked, '[INFO] [RUN_CLIENT_DONE] client=1', timeout],
    [clicked, timeout.replace('visible', 'attached')],
    [clicked, timeout.replace('conversationSelectType', 'conversationSelectTypeOther')],
    [clicked, '[INFO] [EMBEDDED_ADAPTER] page.waitForSelector sel="select#conversationSelectType" state=visible'],
    ['[WARN] [DEBUG_TEXT] _everyoneProfileUrl is not defined'],
    ['[ERROR] [RUN_FAIL] _otherVariable is not defined'],
    ['[WARN] [DEBUG_TEXT] ' + composer, '[INFO] [NOTE] ' + abort, '[WARN] [NOTE] ' + cards],
  ]) assert.deepEqual(runDiagnostics(log.join('\n')), [], log.join('\n'));
});

test('only actionable markers require a review; activity failures do not imply an account DNC', async () => {
  const { runDiagnostics, needsLineReview, classifySkips, isReportableFailure } = await classifier;
  for (const log of [[ready, missing].join('\n'), [clicked, timeout].join('\n'), everyone, abort]) {
    assert.equal(needsLineReview(runDiagnostics(log), log), true);
  }
  const protectedLog = [composer, '[WARN] [SMS_COOLDOWN_DETECTED]', cards].join('\n');
  assert.equal(needsLineReview(runDiagnostics(protectedLog), protectedLog), false);
  assert.equal(classifySkips({ skipped_count: 1, dnc_count: 0,
    skip_reasons: { SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE: 1 } }).category, 'cooldown');
  assert.equal(isReportableFailure({ status: 'completed', failed_count: 0 }), false);
});

test('desktop proxy property access has its own exact error, not a composer failure', async () => {
  const { runDiagnostics } = await classifier;
  const error = '[ERROR] [EMBEDDED_ADAPTER_MISSING_METHOD] EmbeddedPage._everyoneProfileUrl is not implemented';
  assert.deepEqual(runDiagnostics(error).map(row => row.signal), ['legacy_everyone_reference_error']);
  assert.deepEqual(runDiagnostics(error.replace('_everyoneProfileUrl', 'unrelated')), []);
  const source = require('node:fs').readFileSync(require.resolve('../src/statflo'), 'utf8');
  assert.doesNotMatch(source, /_everyoneProfileUrl/);
});

test('header remains authoritative through 2048 characters; malformed headers never become legacy logs', async () => {
  const { runDiagnostics } = await classifier;
  const json = JSON.stringify({ v: 1, counts: { send_ready: 2, legacy_navigation_abort: 900 } });
  const log = header + json.padEnd(2048) + '\n' + composer;
  assert.deepEqual(runDiagnostics(log).map(d => [d.signal, d.count]), [['send_ready', 2]]);
  for (const value of [json.padEnd(2049), '{', '', '{"v":2}']) {
    assert.deepEqual(runDiagnostics(header + value + '\n' + composer), []);
  }
  assert.deepEqual(runDiagnostics(null), []);
});
