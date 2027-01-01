'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const server = read('ui/server/index.js');
const history = read('ui/client/src/screens/RunHistoryScreen.jsx');
const guidance = import('../ui/client/src/lib/runGuidance.js');

// Exercise the real stdout handoff without starting a server or a bot.
function parser() {
  const state = { stats: { failed: 0 } };
  const fn = server.slice(server.indexOf('function parseStats('), server.indexOf('function killActiveProcess('));
  const parse = vm.runInNewContext(fn + '\nparseStats', { state });
  return { stats: state.stats, parse };
}

test('a navigation failure after a client preserves the client counters and separate DNC total', async () => {
  const { stats, parse } = parser();
  parse('[INFO]  2026-10-01T10:10:00.000Z [RUN_SKIP_REASON] reason=SKIPPED_MATCHING_MESSAGE total=1');
  parse('[INFO]  2026-10-01T10:10:00.000Z [RUN_CLIENT_DONE] result=skipped processed=3/8 sent=1 dnc=1 skip=1 dupSkip=2 fail=0');
  parse('[CLIENT_LINE_SUMMARY] client=4 sent=8 dnc=6 recentlyMessaged=7');
  parse('[RUN_REPORT_POSTING] route=local-refresh-proxy sent=1 skipped=2 failed=0');
  parse('[INFO]  2026-10-01T10:10:01.000Z [RUN_RESULT] status=failed reason=smartlist-recovery-failed-after-outcome');
  assert.equal(stats.processed, 3);
  assert.equal(stats.messaged, 1);
  assert.equal(stats.dnc, 1);
  assert.equal(stats.skipped, 1);
  assert.equal(stats.duplicateSkipped, 2);
  assert.equal(stats.failed, 0);
  assert.equal(stats.skipReasons.SKIPPED_MATCHING_MESSAGE, 1);
  assert.equal(stats.status, 'failed');
  const { completionStatus, runGuidance, runNeedsReview } = await guidance;
  assert.equal(completionStatus(stats, 0), 'error');
  assert.ok(runNeedsReview(stats));
  assert.match(runGuidance(stats), /could not confirm the end of the list/);
});

test('ignore result lookalikes, repeats and unrecognized local details', () => {
  const { parse, stats } = parser();
  const marker = '[RUN_RESULT] status=failed reason=statflo-sign-in-required';
  assert.equal(parse('[CLIENT_NAME] ' + marker), false);
  assert.equal(parse(marker + ' ' + marker), false);
  assert.equal(parse('[RUN_RESULT] status=failed reason=unknown-local-reason'), true);
  assert.equal(parse('[RUN_RESULT] status=completed reason=none'), false);
  assert.equal(stats.status, 'failed');
  assert.equal(stats._runError, undefined);
});

test('zero-client interruptions show actionable guidance even with no skips or only expected skips', async () => {
  const { runGuidance, runNeedsReview, runFailed } = await guidance;
  for (const [reason, expected] of [
    ['statflo-sign-in-required', /Sign in to Statflo/],
    ['smartlist-visible-already-processed', /already handled/],
    ['smartlist-exhaustion-unverified', /could not confirm/],
    ['smartlist-recovery-failed-before-exhaustion', /could not confirm/],
    ['statflo-transition-unresolved', /could not confirm/],
    ['statuslist-recovery-failed-after-outcome', /could not confirm/],
    ['statuslist-recovery-failed-before-exhaustion', /could not confirm/],
  ]) {
    const { parse, stats } = parser();
    parse('[RUN_RESULT] status=failed reason=' + reason);
    assert.equal(stats._runError, reason);
    assert.ok(runFailed({ _runError: reason }));
    assert.ok(runNeedsReview(stats));
    assert.match(runGuidance(stats), expected);
    assert.match(runGuidance({ ...stats, skipped: 1, skipReasons: { SKIPPED_ALL_LINES_DNC: 1 } }), expected);
  }
});

test('history keeps failed runs and failed clients separate, preserving no-send and stopped states', async () => {
  const helpers = await guidance;
  const source = history.slice(history.indexOf('const STATUS ='), history.indexOf('function formatDate('));
  const status = vm.runInNewContext(source + '\nhistoryStatus', { ...helpers });
  const failed = { status: 'failed', sent_count: 0, failed_count: 0, skipped_count: 0 };
  assert.equal(status(failed).label, 'Run failed');
  assert.equal(status({ ...failed, skipped_count: 1 }).label, 'Run failed');
  assert.match(helpers.runGuidance(failed), /Statflo sign-in/);
  assert.equal(status({ status: 'completed_with_errors', failed_count: 2 }).label, 'Client errors');
  assert.equal(helpers.runFailed({ status: 'completed_with_errors', failed_count: 2 }), false);
  assert.equal(status({ status: 'stopped', skipped_count: 2 }).label, 'Stopped');
  assert.equal(status({ status: 'completed_no_sends', skipped_count: 1 }).label, 'Needs review');
  assert.equal(status({ status: 'completed', sent_count: 1 }).label, 'Complete');
});

test('exit signals, stops, successful sends and technical skips have distinct outcomes', async () => {
  const { completionStatus, runGuidance, runNeedsReview } = await guidance;
  assert.equal(completionStatus({}, null), 'error');
  assert.equal(completionStatus({}, 1), 'error');
  assert.equal(completionStatus({ status: 'browser_closed' }, 0), 'stopped');
  assert.equal(completionStatus({ status: 'completed' }, 0), 'complete');
  assert.equal(runGuidance({ status: 'completed', sent_count: 1 }), null);
  assert.equal(runNeedsReview({ sent_count: 2, skipped_count: 1, skip_reasons: { SKIPPED_MATCHING_MESSAGE: 1 } }), false);
  assert.match(runGuidance({ sent_count: 1, skip_reasons: { SKIPPED_HOLD_UNVERIFIED: 1 } }), /Wait for the notice/);
  assert.match(runGuidance({ messaged: 1, skipReasons: { SKIPPED_COMPOSER_TIMEOUT: 1 } }), /message box to load/);
});

test('status resync retains failed outcome without publishing unrelated server state', () => {
  const source = server.slice(server.indexOf('function runStatusSnapshot('), server.indexOf("app.get('/api/status'"));
  const state = { runState: 'complete', loginState: null, lastRunStatus: 'error', stats: { failed: 0 }, lastRunToken: 'private' };
  const snapshot = vm.runInNewContext(source + '\nrunStatusSnapshot()', { state });
  assert.equal(snapshot.state, 'complete');
  assert.equal(snapshot.lastRunStatus, 'error');
  assert.equal(snapshot.stats.failed, 0);
  assert.equal(snapshot.lastRunToken, undefined);
  assert.match(server, /socket\.emit\('status', runStatusSnapshot\(\)\)/);
  assert.match(server, /res\.json\(runStatusSnapshot\(\)\)/);
});
