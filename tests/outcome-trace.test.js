'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OutcomeTrace } = require('../src/outcome-trace');

test('both list formats preserve positions, separate duplicate rows and never copy log details', () => {
  const trace = new OutcomeTrace();
  assert.equal(trace.snapshot(), undefined);
  trace.record('[RUN_CLIENT_DONE] result=duplicate-skipped processed=0/∞');
  assert.equal(trace.snapshot(), undefined);
  trace.record('[RUN_CLIENT_DONE] result=messaged processed=1/∞ clientIdx=0 sent=1 dnc=0 skip=0 dupSkip=0 fail=0');
  trace.record('[RUN_CLIENT_DONE] result=duplicate-skipped processed=1/∞ clientIdx=1 sent=1 dupSkip=1');
  trace.record('[RUN_CLIENT_DONE] processed=2/8 result=dnc reason=dnc sent=1 dnc=1 skip=0 fail=0');
  trace.record('[RUN_CLIENT_DONE] result=failed reason=private-name processed=4/8 clientIdx=5 sent=1 fail=1');
  trace.record('[RUN_CLIENT_DONE] processed=4/8 result=failed');
  trace.record('[RUN_CLIENT_DONE] processed=5/8 result=duplicate-skipped');
  assert.deepEqual(trace.snapshot(), { steps: 'SDGF', omitted: 0 });
  trace.record('[RUN_CLIENT_DONE] processed=3 result=cooldown-skipped');
  assert.deepEqual(trace.snapshot(), { steps: 'SDCF', omitted: 0 });
  trace.record('[RUN_CLIENT_DONE] processed=3 result=messaged');
  assert.deepEqual(trace.snapshot(), { steps: 'SDGF', omitted: 0 }, 'conflicting records stay unknown');
});

test('only fixed reason codes reach the snapshot, including unverified DNC and send uncertainty', () => {
  const trace = new OutcomeTrace();
  const reasons = [
    'SKIPPED_ALL_LINES_DNC',
    'SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE',
    'SKIPPED_ALL_LINES_RECENTLY_MESSAGED',
    'cooldown-skipped',
    'SKIPPED_MIXED_LINE_BLOCKS',
    'SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE',
    'SKIPPED_COMPOSER_TIMEOUT',
    'SKIPPED_HOLD_UNVERIFIED',
    'SKIPPED_DNC_UNVERIFIED',
    'SKIPPED_NO_ELIGIBLE_LINE',
    'SKIPPED_LINES_NOT_FULLY_ATTEMPTED',
    'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE',
    'SKIPPED_SEND_STATE_UNCERTAIN',
    'SKIPPED_MATCHING_MESSAGE',
    'SKIPPED_DRAFT_CHANGED',
    'not-a-real-reason@example.invalid',
    'constructor',
  ];
  reasons.forEach((reason, index) => trace.record('[RUN_CLIENT_DONE] processed=' + (index + 1) + ' result=skipped reason=' + reason));
  assert.deepEqual(trace.snapshot(), { steps: 'DCCCBMTHUUUAXRKKK', omitted: 0 });
});

test('ignore malformed, nested, missing, ambiguous or unsupported result fields', () => {
  const trace = new OutcomeTrace();
  for (const text of [
    null, undefined, {}, '', '[RUN_FAIL] processed=1 result=failed',
    'message="[RUN_CLIENT_DONE] processed=1 result=messaged"',
    '[RUN_CLIENT_DONE] result=failed', '[RUN_CLIENT_DONE] processed=4 sent=2 fail=2',
    '[RUN_CLIENT_DONE] processed=2 result=browser_closed',
    '[RUN_CLIENT_DONE] processed=3 result=sent',
    '[RUN_CLIENT_DONE] processed=2 result=messaged result=failed',
    '[RUN_CLIENT_DONE] processed=1 processed=2 result=messaged',
    '[RUN_CLIENT_DONE] processed=1\n result=failed',
    '[RUN_CLIENT_DONE] processed=1 [RUN_CLIENT_DONE] result=failed',
    ...['0', '-1', '1.5', '1000000000000000000', '1bad', '4/abc'].map(n =>
      '[RUN_CLIENT_DONE] processed=' + n + ' result=failed'),
  ]) trace.record(text);
  assert.equal(trace.snapshot(), undefined);
});

test('retain at most the first 512 positions, even with gaps and replayed tail events', () => {
  const trace = new OutcomeTrace();
  for (let i = 1; i <= 600; i++) trace.record('[RUN_CLIENT_DONE] processed=' + i + '/∞ result=messaged');
  trace.record('[RUN_CLIENT_DONE] processed=600 result=messaged');
  assert.deepEqual(trace.snapshot(), { steps: 'S'.repeat(512), omitted: 88 });
  const partial = new OutcomeTrace();
  partial.record('[RUN_CLIENT_DONE] processed=513 result=failed');
  assert.deepEqual(partial.snapshot(), { steps: 'G'.repeat(512), omitted: 1 });
});
