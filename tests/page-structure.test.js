'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recordStructure } = require('../src/page-structure');
const { PAGE_POINTS, PAGE_CHECKS, redactDiagnosticLine } = require('../src/diagnostic-privacy');
const { OutcomeTrace } = require('../src/outcome-trace');

const local = 'https://offline.invalid/accounts';
const secret = 'PRIVATE_FIXTURE_123456789';
const messages = () => {
  const entries = [];
  return { entries, info: msg => entries.push(msg) };
};

test('each fixed failure branch round-trips with its exact checkpoint and a bounded description', async () => {
  const { runEvidence } = await import('../monetization/web/lib/reliability.ts');
  for (const [point, stage] of Object.entries(PAGE_POINTS)) {
    const output = messages();
    await recordStructure({ evaluate: async () => PAGE_CHECKS[stage].map(() => 'hidden') }, point, output, local);
    const trace = new OutcomeTrace();
    assert.equal(output.entries.length, 1);
    trace.record(redactDiagnosticLine(output.entries[0]));
    const header = redactDiagnosticLine('[INFO] [RUN_EVIDENCE] ' + JSON.stringify(trace.evidence()));
    const check = runEvidence(header).structure.rows[0];
    assert.equal(check.checkpoint, point);
    assert.ok(check.condition.length > 10 && check.condition.length < 150);
    assert.equal(check.client, ['list', 'status'].includes(stage) ? 0 : 1);
    assert.equal(trace.snapshot(), undefined);
  }
});

test('recorder rejects forged results, bounds work and discards late checks and error payloads', async () => {
  const output = messages();
  const states = PAGE_CHECKS.send.map(() => 'visible');
  let calls = 0;
  const live = { evaluate: async () => { calls++; return states; } };
  const record = (page = live, name = 'clickSend') => recordStructure(page, name, output, local);
  for (const result of [null, secret, {}, [secret], states.concat(secret), states.map(() => secret)]) {
    await record({ evaluate: async () => result });
  }
  await record({ evaluate: async () => { throw Error(secret); } });
  await record({ isClosed: () => true, evaluate: live.evaluate });
  for (const bad of ['toString', '__proto__', secret]) await record(live, bad);
  assert.equal(calls, 0);
  let finish;
  const stalled = { evaluate: () => new Promise(resolve => { calls++; finish = resolve; }) };
  await Promise.all([record(stalled), record(stalled)]);
  finish(states);
  await record(stalled);
  assert.equal(calls, 1);
  assert.deepEqual(output.entries, []);
  await record();
  await record();
  await record();
  assert.equal(calls, 3);
  assert.equal(output.entries.length, 2);
  await recordStructure({ evaluate: live.evaluate }, 'clickSend', { info() { throw Error(secret); } }, local);
});
