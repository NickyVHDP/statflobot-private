'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { outcomeBreakdown } = require('../src/runOutcomes');
const { redactDiagnosticLine } = require('../src/diagnostic-privacy');
const { sanitizeLog } = require('../src/run-reporter');

const reasons = {
  SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE: 2, SKIPPED_MATCHING_MESSAGE: 1,
  SKIPPED_DNC_SAVED: 1, SKIPPED_ACCOUNT_VIEW_UNAVAILABLE: 1, SKIPPED_HOLD_UNVERIFIED: 1,
};
const live = { processed: 9, messaged: 2, skipped: 5, dnc: 1, failed: 1,
  duplicateSkipped: 4, skipReasons: reasons };
const cloud = { sent_count: 2, skipped_count: 6, dnc_count: 1, failed_count: 1,
  duplicate_skipped_count: 4, skip_reasons: reasons };

test('one total per contact across engine, customer and owner views; duplicate rows do not inflate it', async () => {
  const ui = await import('../ui/client/src/lib/runGuidance.js');
  const web = await import('../monetization/web/lib/runOutcomes.js');
  assert.equal(outcomeBreakdown.toString(), web.outcomeBreakdown.toString());
  for (const run of [live, cloud]) {
    assert.deepEqual(ui.outcomeBreakdown(run), { sent:2, safeSkips:3, dncSaved:1, reviewSkips:2,
      failed:1, duplicates:4, inconsistent:false, lineReview:false });
    assert.equal(ui.runNeedsReview(run), true);
  }
});

test('cloud summaries cannot override a worker mismatch or erase an unchecked line', () => {
  const receipt = '[INFO] [RUN_ACCOUNTING] sent=2 safeSkips=3 dncSaved=1 reviewSkips=2 failed=1 duplicateSkipped=4 inconsistent=false lineReview=false assessment=client_errors';
  const read = raw_log_sanitized => outcomeBreakdown({ ...cloud, raw_log_sanitized });
  assert.deepEqual(read(receipt), outcomeBreakdown(cloud));
  assert.equal(read(receipt.replace('sent=2', 'sent=1')).inconsistent, true);
  assert.equal(read(receipt.replace('inconsistent=false', 'inconsistent=true')).inconsistent, true);
  assert.equal(read(receipt.replace('lineReview=false', 'lineReview=true')).lineReview, true);
  assert.equal(read('text ' + receipt.replace('sent=2', 'sent=1')).inconsistent, false);
});

test('safe exclusions do not mask a stop, an unexplained contact or an unresolved line', async () => {
  const { runNeedsReview } = await import('../ui/client/src/lib/runGuidance.js');
  const clean = { status:'completed_no_sends', sent_count:0, skipped_count:2, dnc_count:1,
    skip_reasons:{ SKIPPED_DNC_SAVED:1, SKIPPED_ALL_LINES_RECENTLY_MESSAGED:1 } };
  assert.equal(runNeedsReview(clean), false);
  for (const status of ['failed','incomplete','stopped','sign_in_required']) {
    assert.equal(runNeedsReview({ ...clean, status }), true);
  }
  const one = { status:'completed', sent_count:1, skipped_count:0, failed_count:0 };
  assert.equal(runNeedsReview(one), false);
  assert.equal(runNeedsReview({ ...one, lineReview:true }), true);
  assert.equal(runNeedsReview({ ...one, skipped_count:1 }), true);
  const historical = outcomeBreakdown({ ...clean, skip_reasons:{} });
  assert.equal(historical.dncSaved, 0);
  assert.equal(historical.reviewSkips, 2);
  for (const invalid of [{ ...clean,dnc_count:0 },{ ...live, processed:8 },{ ...cloud, skipped_count:3 }]) {
    const result = outcomeBreakdown(invalid);
    assert.equal(result.inconsistent, true);
    assert.equal(result.safeSkips + result.dncSaved, 0);
    assert.equal(runNeedsReview(invalid), true);
  }
});

test('sanitized accounting survives a long log without permitting user text in the marker', t => {
  const path = require.resolve('../src/logger');
  const real = createRequire(path);
  const records = [], mod = {};
  vm.runInNewContext(fs.readFileSync(path, 'utf8'), { module:mod, process:{env:{}}, console:{log(){}},
    require(name) {
      if (name === './config') return { logsDir:'/synthetic' };
      if (name === 'fs') return { mkdirSync(){}, appendFileSync(_,text){records.push(JSON.parse(text));} };
      return real(name);
    },
  });
  mod.exports.summary(live, 'completed_with_errors');
  const marker = '[RUN_ACCOUNTING] sent=2 safeSkips=3 dncSaved=1 reviewSkips=2 failed=1 duplicateSkipped=4 inconsistent=false lineReview=false assessment=client_errors';
  assert.equal(records[0].msg, marker);
  assert.equal(redactDiagnosticLine(marker + ' PRIVATE_text'), '[REDACTED]');
  mod.exports.summary({ processed:1, messaged:1 });
  assert.match(records.at(-2).msg, /lineReview=false assessment=clean$/);
  mod.exports.info('[CONTROL_OBSERVATION] line_uncertain');
  mod.exports.summary({ processed:1, messaged:1 });
  assert.match(records.at(-2).msg, /reviewSkips=0 failed=0 .*lineReview=true assessment=review$/);
  const noise = (JSON.stringify({level:'info',msg:'[RUN_SKIP_REASON] reason=SKIPPED_MATCHING_MESSAGE total=1'})+'\n').repeat(450);
  t.mock.method(fs, 'readFileSync', () => noise + records.slice(0,2).map(row=>JSON.stringify(row)).join('\n')+'\n'+noise);
  const excerpt = sanitizeLog('fixture');
  assert.ok(excerpt.includes(marker));
  const { boundedDiagnostics } = require('../src/diagnostic-privacy');
  assert.ok(boundedDiagnostics(excerpt, 500).includes(marker));
  assert.ok(excerpt.length <= 10000);
});
