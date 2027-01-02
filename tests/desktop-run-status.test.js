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
const { interruptionStatus } = require('../src/runOutcome');
const { redactDiagnosticLine } = require('../src/diagnostic-privacy');

// Exercise the real stdout handoff without starting a server or a bot.
function parser() {
  const state = { stats: { failed: 0 } };
  const fn = server.slice(server.indexOf('function parseStats('), server.indexOf('function killActiveProcess('));
  const parse = vm.runInNewContext(fn + '\nparseStats', { state });
  return { stats: state.stats, parse };
}

test('two accepted sends survive an unverified end, nonzero exit, history and copy', async t => {
  const main = read('src/main.js');
  const end = main.slice(main.indexOf('async function finishRun('), main.indexOf('\nmain().catch'));
  const stats = { processed: 4, messaged: 2, skipped: 1, dnc: 1, duplicateSkipped: 3, failed: 0,
    _runError: 'smartlist-exhaustion-unverified' };
  const before = structuredClone(stats);
  const { parse, stats: desktop } = parser();
  parse('[RUN_SUMMARY] processed=4 sent=2 dnc=1 skip=1 dupSkip=3 fail=0');
  const record = msg => parse(redactDiagnosticLine(msg));
  let exitCode, cloud;
  const { RUFLO_DASHBOARD_PORT, RUFLO_REPORT_TOKEN } = process.env;
  t.after(() => {
    for (const [key, value] of Object.entries({ RUFLO_DASHBOARD_PORT, RUFLO_REPORT_TOKEN })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env.RUFLO_DASHBOARD_PORT = '3001';
  process.env.RUFLO_REPORT_TOKEN = 'synthetic';
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    cloud = JSON.parse(opts.body);
    return { ok: true, status: 200 };
  });
  await vm.runInNewContext(end + '\nfinishRun(stats)', {
    stats, interruptionStatus, logger: { info: record, warn: record, summary() {} },
    process: { exit: code => { exitCode = code; } }, session: { closeBrowser() {} },
    runReporter: require('../src/run-reporter'),
  });
  assert.deepEqual(stats, before);
  assert.equal(exitCode, 1);
  assert.equal(desktop.status, 'incomplete');
  assert.equal(desktop._runError, before._runError);
  assert.deepEqual(desktop, { ...before, status: 'incomplete' });
  assert.equal(cloud.status, 'incomplete');
  assert.deepEqual([cloud.sent_count, cloud.skipped_count, cloud.dnc_count, cloud.duplicate_skipped_count, cloud.failed_count],
    [2, 2, 1, 3, 0], 'cloud skipped includes DNC and excludes duplicate rows');

  const start = server.indexOf("child.on('close', (code, signal)");
  const close = server.slice(start, server.indexOf("\n  child.on('error'", start));
  const state = { stats: desktop, lastRunLogFile: 'synthetic.log', activeReportToken: 'current' };
  let finalStats;
  vm.runInNewContext(close, {
    reportToken: 'current',
    state, console: { log() {} }, fs: { appendFileSync() {} }, bootLastPath: 'test-only',
    child: { on: (_, handler) => handler(exitCode, null) },
    io: { emit: (event, payload) => { if (event === 'run:complete') finalStats = payload.stats; } },
    buildFailureBundle() {}, writeFailureBundle() {},
  });
  assert.equal(state.lastRunStatus, 'incomplete');
  const helpers = await guidance;
  assert.equal(helpers.completionStatus(finalStats, exitCode), 'incomplete');
  const source = history.slice(history.indexOf('const STATUS ='), history.indexOf('async function loadCloudHistory('));
  const view = vm.runInNewContext(source + '\n({historyStatus,buildSummary})', { ...helpers });
  assert.equal(view.historyStatus(cloud).label, 'Incomplete');
  for (const run of [finalStats, cloud]) {
    assert.equal(helpers.runFailed(run), false);
    assert.equal(helpers.runNeedsReview(run), true);
    assert.match(helpers.runGuidance(run), /^2 sent; completion could not be verified\./);
    assert.doesNotMatch(helpers.runGuidance(run), /retry|rerun|start a new run|client.*failed/i);
  }
  assert.match(view.buildSummary(cloud), /2 sent; completion could not be verified\.[\s\S]*Failed clients: 0[\s\S]*Legacy restriction · account-wide status unverified: 1/);
  const followup = read('ui/client/src/components/RunFollowupThread.jsx');
  const suggestion = vm.runInNewContext(
    followup.slice(followup.indexOf('function dateLabel('), followup.indexOf('export default function')) + '\nsuggestedMessage',
    { ...helpers },
  )(cloud);
  assert.match(suggestion, /2 sent; completion could not be verified\./);
  assert.doesNotMatch(suggestion, /try one more run|retry|rerun/i);
});

test('an unverified initial list stops before processing and records the selected list', async () => {
  const main = read('src/main.js');
  const begin = main.slice(main.indexOf('activeRunStats = {'), main.indexOf("if (navMode === 'nextActionFilter')"));
  const end = main.slice(main.indexOf('async function finishRun('), main.indexOf('\nmain().catch'));
  for (const reason of ['smartlist-exhaustion-unverified', 'statflo-sign-in-required']) {
    const reports = [];
    const exits = [];
    await vm.runInNewContext(end + '\n(async () => { let activeRunStats;\n' + begin + '\n})()', {
      runConfig: { list: '2nd Attempt', mode: 'live' }, interruptionStatus,
      statflo: { navigateToSmartList: async () => { throw Object.assign(new Error(), { runReason: reason }); } },
      logger: { info() {}, warn() {}, summary() {} }, page: {}, session: { closeBrowser() {} },
      runReporter: { report: (stats, opts) => reports.push({ stats, status: opts.status }) },
      process: { exit: code => exits.push(code) },
    });
    assert.deepEqual(exits, [1]);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].status, interruptionStatus(reason));
    assert.equal(reports[0].stats.list, '2nd Attempt');
    assert.equal(reports[0].stats.processed, 0);
    assert.equal(reports[0].stats.failed, 0);
  }
});

test('interrupted counts are dynamic and an explicit sign-in requirement stays distinct', async () => {
  const { runGuidance, completionStatus } = await guidance;
  for (const [reason, expected] of [
    ['statflo-sign-in-required', 'sign_in_required'],
    ['smartlist-visible-already-processed', 'incomplete'],
    ['statflo-transition-unresolved', 'incomplete'],
    ['smartlist-exhaustion-unverified', 'incomplete'],
  ]) {
    assert.equal(interruptionStatus(reason), expected);
    const { stats, parse } = parser();
    parse('[RUN_RESULT] status=' + expected + ' reason=' + reason);
    assert.equal(stats._runError, reason);
    assert.equal(completionStatus(stats, 1), expected);
    for (const sent_count of [0, 1, 17]) {
      const text = runGuidance({ status: stats.status, sent_count, failed_count: 1 });
      assert.ok(text.startsWith(sent_count + ' sent; completion could not be verified.'));
      assert.equal(text.includes('Sign in to Statflo'), expected === 'sign_in_required');
    }
  }
  assert.equal(interruptionStatus('unknown'), null);
});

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

test('normal recent-message skips need no review; unverified or missing reasons still do', async () => {
  const helpers = await guidance;
  assert.match(helpers.recentMessageLog('[INFO] 2026-10-01T10:10:01.000Z [SMS_COOLDOWN_DETECTED] [REDACTED]'), /Normal skip: this line was already messaged recently/);
  assert.match(helpers.recentMessageLog('[WARN] [SMS_LINE_COOLDOWN_SKIP_NO_DNC] line=2'), /line 2 was already messaged recently/);
  assert.equal(helpers.recentMessageLog('[WARN] [SMS_COOLDOWN_DETECT_ERROR]'), null);
  assert.equal(helpers.recentMessageLog('[WARN] [CLIENT_FAILURE_SUMMARY] [SMS_COOLDOWN_DETECTED]'), null);
  const source = history.slice(history.indexOf('const STATUS ='), history.indexOf('function formatDate('));
  const status = vm.runInNewContext(source + '\nhistoryStatus', { ...helpers });
  for (const reason of ['SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE', 'SKIPPED_ALL_LINES_RECENTLY_MESSAGED']) {
    const cloud = { status: 'completed_no_sends', sent_count: 0, skipped_count: 1, skip_reasons: { [reason]: 1 } };
    const live = { status: cloud.status, messaged: 0, skipped: 1, skipReasons: cloud.skip_reasons };
    for (const run of [live, cloud]) {
      assert.equal(helpers.runNeedsReview(run), false);
      assert.equal(helpers.runGuidance(run), null);
      assert.match(helpers.skipBreakdown(run)[0].label, /Normal skip: .*already messaged recently/);
      assert.equal(status(run).label, 'Complete');
      assert.ok(helpers.runNeedsReview({ ...run, status: 'incomplete' }));
    }
    assert.ok(helpers.runNeedsReview({ ...cloud, skipped_count: 2 }));
    assert.match(helpers.runGuidance({ ...cloud, skipped_count: 2 }), /do not account for every skip/);
    assert.ok(helpers.runNeedsReview({ ...cloud, failed_count: 1 }));
    const mixed = { ...cloud, skipped_count: 2, skip_reasons: { [reason]: 1, SKIPPED_HOLD_UNVERIFIED: 1 } };
    assert.ok(helpers.runNeedsReview(mixed));
    assert.match(helpers.runGuidance(mixed), /Hold On/);
  }
});

test('missing lines, mixed restrictions and legacy activity cannot establish an account save', async () => {
  const { skipBreakdown, skippedTotal, runNeedsReview, runGuidance } = await guidance;
  const map = read('ui/client/src/components/RunMap.jsx');
  const parse = vm.runInNewContext(map.slice(map.indexOf('function parseLog'), map.indexOf('const INIT =')) + '\nparseLog');
  assert.equal(parse('Client 1: No active SMS lines').res, 'unavailable');
  assert.equal(parse('Client 1: DNC activity logged').res, 'unverified');
  assert.equal(parse('Client 1: DNC').res, 'unverified');
  assert.equal(parse('Client 1: Message SENT').res, 'sent');
  assert.equal(skippedTotal({ dnc: 1, skipped: 2 }), 3);
  assert.equal(skippedTotal({ dnc_count: 1, skipped_count: 3 }), 3);
  const mixed = { skipped: 1, skipReasons: { SKIPPED_MIXED_LINE_BLOCKS: 1 } };
  assert.equal(runNeedsReview(mixed), false);
  assert.doesNotMatch(skipBreakdown(mixed)[0].label, /DNC|failed/i);
  assert.match(skipBreakdown({ skipReasons: { SKIPPED_ALL_LINES_DNC: 1 } })[0].label, /DNC on all checked lines · account-wide status unverified/);
  assert.match(runGuidance({ skipReasons: { SKIPPED_DNC_UNVERIFIED: 1 } }), /SMS controls were unavailable/);
  for (const run of [{ messaged: 1, dnc: 1 }, { sent_count: 1, dnc_count: 1 }, { messaged: 1, skipReasons: { SKIPPED_DNC_SAVED: 1 } }]) {
    assert.doesNotMatch(skipBreakdown(run).map(row => row.label).join(' '), /DNC|successfully logged/i);
  }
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
