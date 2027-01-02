'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const minimist = require('minimist');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const main = read('src/main.js');
const app = read('ui/client/src/App.jsx');
const server = read('ui/server/index.js');
function between(source, start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}

// Exercise the real handoff without starting Electron, the server or a bot.
function runConfig(body) {
  const args = vm.runInNewContext('(function () {\n' +
    between(server, 'const LIST_MAP =', "app.post('/api/start'") +
    between(server, 'const { list, mode, delay, everyoneMode', '// ── Pre-spawn:') +
    '\nreturn args; })()', { path, req: { body } });
  return vm.runInNewContext(
    between(main, 'const argv = minimist', '// Normalise --list') +
    between(main, 'const processedClients = new Set()', '// ── Print startup') +
    '\nrunConfig', {
      minimist, process: { argv: ['node', ...args] },
      listKey: body.list, maxClients: Infinity, answers: {}, config: { defaults: {} },
    });
}

test('All Channels is a separate one-run grant, never inferred from Everyone Mode or truthy input', async () => {
  const requests = [];
  const config = { list: '1st', mode: 'live', delay: 'safe' };
  const consent = { checked: false, value: config.list };
  const dncConsentRef = { current: consent };
  const start = vm.runInNewContext(
    between(app, 'const startRun = useCallback', 'const handleIdentitySaved =') + '\nhandleStartRequest', {
      config, dncConsentRef, everyoneMode: { first: true }, useCallback: fn => fn,
      window: {}, lockedStatfloIdentity: true, hasAccess: true, isAdmin: false, backendDown: false,
      setStartBlockMessage() {}, setMessageBlockError() {}, getAccessToken: async () => '',
      refreshAccount: async () => ({ hasAccess: true, isAdmin: false }),
      fetch: async (url, options) => {
        if (url === '/api/start') requests.push(JSON.parse(options.body));
        return { ok: true, json: async () => null };
      },
    });
  async function launch(duringPreflight) {
    const pending = start();
    duringPreflight?.();
    await pending;
    await new Promise(resolve => setImmediate(resolve));
  }
  await launch();
  consent.checked = true;
  await launch();
  await launch();
  consent.checked = true;
  consent.value = '3rd';
  await launch();
  consent.value = '1st';
  await launch(() => { consent.checked = true; });
  await launch(() => { dncConsentRef.current = { ...consent }; });
  assert.deepEqual(requests.map(body => runConfig(body).logAllChannelsDnc), [false, true, false, false, false, false]);
  assert.ok(requests.every(body => runConfig(body).everyoneMode === 'first'));
  for (const grant of [undefined, false, null, 'true', 'false', 1, {}, []]) {
    assert.equal(runConfig({ ...config, logAllChannelsDnc: grant }).logAllChannelsDnc, false);
  }
  assert.equal(runConfig({ ...config, list: '3rd', logAllChannelsDnc: true }).logAllChannelsDnc, true);
});

test('only a confirmed DNC gets the saved reason, without double-counting the client', () => {
  const stats = { dnc: 0, skipped: 0, skipReasons: {} };
  const logs = [];
  const record = vm.runInNewContext('(outcome) => { const result = outcome.result; let consecutiveErrors;\n' +
    between(main, 'switch (result)', 'logger.info(`[RUN_CLIENT_DONE]') + '\n}', {
      stats, logger: { info: line => logs.push(line) },
    });
  record({ result: 'dnc' });
  record({ result: 'dnc', reason: 'SKIPPED_DNC_SAVED' });
  assert.deepEqual(stats, { dnc: 2, skipped: 0, skipReasons: { SKIPPED_DNC_SAVED: 1 } });
  assert.deepEqual(logs, ['[RUN_SKIP_REASON] reason=SKIPPED_DNC_SAVED total=1']);
});
