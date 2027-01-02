'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { boundedDiagnostics, redactDiagnosticLine } = require('../src/diagnostic-privacy');
const { interruptionStatus } = require('../src/runOutcome');

const source = name => fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8');
const server = source('ui/server/index.js');

// Run the real reporter against only an in-memory, privacy-filtered worker log.
function syntheticReporter(messages) {
  const file = messages.map(msg => JSON.stringify({
    level: 'info', appVersion: '1.5.94', msg: redactDiagnosticLine(msg),
  })).join('\n');
  const localRequire = createRequire(path.resolve(__dirname, '../src/run-reporter.js'));
  const mod = { exports: {} };
  vm.runInNewContext(source('src/run-reporter.js'), {
    module: mod,
    require: name => name === 'fs' ? {
      readFileSync(name) { assert.equal(name, 'current'); return file; },
    } : localRequire(name),
  });
  return mod.exports.sanitizeLog;
}

function desktopStop(state, sanitizeLog) {
  const parser = server.slice(server.indexOf('function parseStats('), server.indexOf('function killActiveProcess('));
  const start = server.indexOf("app.post('/api/stop'");
  const endpoint = server.slice(start, server.indexOf('\n});', start) + 4);
  const calls = { killed: 0, reports: [] };
  let handle;
  vm.runInNewContext(parser + endpoint, {
    state, app: { post(_, fn) { handle = fn; } }, sanitizeLog,
    killActiveProcess() { calls.killed++; }, decodeJwtSub() {},
    SERVER_VERSION: '1.5.94', process: { platform: 'darwin' },
    io: { emit(event, data) { if (event === 'run:stopped') calls.ui = data.stats; } },
    forwardRunReport: async data => { calls.reports.push(data); return { ok: true }; },
  });
  return handle({ headers: {} }, { json() {} }).then(() => calls);
}

test('Stop recovers completed counters, not poll counts or an unfinished seventh contact', async () => {
  const { runEvidence, runDiagnostics, runPositions } = await import('../monetization/web/lib/reliability.ts');
  const messages = [];
  for (let i = 1; i <= 6; i++) {
    messages.push('[SMS_PROBE_START]', '[CONTROL_OBSERVATION] sms_dispatched', '[CONTROL_OBSERVATION] composer_ready',
      ...Array(i === 1 ? 11 : 8).fill('[CONTROL_OBSERVATION] send_multiple_editors'),
      '[RUN_CLIENT_DONE] result=failed processed=' + i + '/∞ clientIdx=' + i + ' sent=0 dnc=0 skip=0 dupSkip=0 fail=' + i);
  }
  messages.push('[SMS_PROBE_START]', '[CONTROL_OBSERVATION] sms_dispatched',
    ...Array(500).fill('[SMS_LINE_ATTEMPT] line=1 client=private_fixture'));
  const sanitizeLog = syntheticReporter(messages);
  assert.equal(runEvidence(sanitizeLog('current')).stop, 'unknown', 'a historical gap is not proof of Stop');
  const calls = await desktopStop({
    runState: 'running', lastRunList: '1st', lastRunLogFile: 'current',
    stats: { processed: 5, messaged: 0, dnc: 0, skipped: 0, duplicateSkipped: 0, failed: 5 },
  }, sanitizeLog);
  assert.equal(calls.killed, 1);
  assert.equal(calls.reports.length, 1);
  assert.equal(calls.ui.processed, 6);
  assert.equal(calls.ui.failed, 6);
  const report = calls.reports[0];
  assert.equal(report.list_name, '1st Attempt');
  assert.equal(report.status, 'stopped');
  assert.equal(report.failed_count, 6);
  assert.equal(report.sent_count, 0);
  assert.equal(report.skipped_count, 0);
  const log = report.raw_log_sanitized;
  assert.doesNotMatch(log, /private_fixture/);
  assert.match(log, /\[RUN_CLIENT_DONE\] .*processed=6.*fail=6/);
  assert.match(log, /\[RUN_RESULT\] status=stopped reason=stop-requested/);
  assert.ok(log.length <= 8000);
  const counts = Object.fromEntries(runDiagnostics(log).map(row => [row.signal, row.count]));
  assert.equal(counts.send_multiple_editors, 51);
  assert.equal(counts.sms_dispatched, 7);
  assert.deepEqual(runPositions(log).groups, [{ label: 'Client error', count: 6, positions: '1–6' }]);
  const evidence = runEvidence(log);
  assert.equal(evidence.stop, 'stop-requested');
  assert.deepEqual(evidence.rows.filter(row => /candidate message editors/.test(row.label)).map(row => row.client), [1, 2, 3, 4, 5, 6]);

  // Repeated truncation for local email, cloud support and owner review must
  // not drop the last completed totals, duplicate records or reorder Stop.
  const { sanitizeSupportDiagnosticText } = await import('../monetization/web/lib/supportReports.ts');
  const full = sanitizeLog('current', { supportAttachment: true, stopRequested: true });
  const email = boundedDiagnostics(full, 3000);
  const owner = sanitizeSupportDiagnosticText(email, 1600);
  assert.ok(full.length > 3000 && email.length <= 3000 && owner.length <= 1600);
  for (const text of [email, owner]) {
    assert.equal((text.match(/\[RUN_CLIENT_DONE\] .*processed=6.*fail=6/g) || []).length, 1);
    assert.equal((text.match(/\[RUN_RESULT\] status=stopped reason=stop-requested/g) || []).length, 1);
    assert.ok(text.indexOf('processed=6') < text.indexOf('[RUN_RESULT]'));
    assert.equal(runEvidence(text).stop, 'stop-requested');
  }
});

test('already finished worker does not get a second stopped report or a fabricated stop reason', async () => {
  const sanitizeLog = syntheticReporter(['[RUN_RESULT] status=failed reason=all-clients-failed']);
  const calls = await desktopStop({ runState: 'running', stats: { status: 'failed' } }, sanitizeLog);
  assert.equal(calls.killed, 0);
  assert.equal(calls.reports.length, 0);
  const log = sanitizeLog('current', { stopRequested: true });
  assert.match(log, /status=failed reason=all-clients-failed/);
  assert.doesNotMatch(log, /stop-requested/);
});

test('scope signals remain distinct through support projection and owner export; legacy ambiguity is not attributed to buttons', async () => {
  const { runDiagnostics, runEvidence, needsLineReview } = await import('../monetization/web/lib/reliability.ts');
  const { versionedSupportDiagnostics } = await import('../monetization/web/lib/supportReports.ts');
  const { exportOwnerRun } = await import('../ui/client/src/lib/ownerRunReview.js');
  const codes = ['send_multiple_editors', 'send_multiple_buttons', 'send_scope_lost', 'send_draft_changed', 'send_scope_ambiguous', 'send_ambiguous'];
  const sanitizeLog = syntheticReporter([
    '[SMS_PROBE_START]', ...codes.map(code => '[CONTROL_OBSERVATION] ' + code),
    '[CONTROL_OBSERVATION] private_fixture', '[RUN_RESULT] status=failed reason=all-clients-failed',
  ]);
  const email = versionedSupportDiagnostics(sanitizeLog('current', { supportAttachment: true }), '1.5.94');
  const diagnostics = runDiagnostics(email);
  const evidence = runEvidence(email);
  assert.equal(evidence.stop, 'all-clients-failed');
  assert.equal(diagnostics.length, codes.length);
  assert.equal(new Set(diagnostics.map(row => row.label)).size, codes.length);
  for (const code of codes) {
    const row = diagnostics.find(item => item.signal === code);
    assert.equal(row.count, 1);
    assert.ok(needsLineReview([row], null));
    assert.ok(evidence.rows.some(item => item.label === row.label));
  }
  assert.match(diagnostics.find(row => row.signal === 'send_ambiguous').label, /editor or button/);
  const bundle = exportOwnerRun({ evidence, diagnostics, actorEmail: 'private_fixture@example.invalid', lockedUsername: 'private_fixture' });
  assert.doesNotMatch(email + JSON.stringify(bundle), /private_fixture/);
});

test('worker reports specific terminal reasons instead of none, without changing outcomes', async () => {
  const main = source('src/main.js');
  const finish = main.slice(main.indexOf('async function finishRun('), main.indexOf('\nmain().catch'));
  for (const [stats, status, reason] of [
    [{ processed: 6, failed: 6, messaged: 0 }, 'failed', 'all-clients-failed'],
    [{ processed: 6, failed: 3, messaged: 3 }, 'completed_with_errors', 'client-errors'],
    [{ processed: 6, failed: 3, messaged: 3, _browserClosed: true }, 'browser_closed', 'browser-closed'],
    [{ processed: 6, failed: 6, messaged: 0, _runError: 'statflo-sign-in-required' }, 'sign_in_required', 'statflo-sign-in-required'],
  ]) {
    const lines = [];
    let report;
    await vm.runInNewContext(finish + '\nfinishRun(stats)', {
      stats, interruptionStatus, process: { exit() {} }, session: { closeBrowser() {} },
      logger: { info: line => lines.push(line), warn() {}, error() {}, summary() {} },
      runReporter: { report(snapshot, options) { report = { ...snapshot, status: options.status }; } },
    });
    assert.deepEqual(report, { ...stats, status });
    assert.deepEqual(lines, ['[RUN_RESULT] status=' + status + ' reason=' + reason]);
  }
});
