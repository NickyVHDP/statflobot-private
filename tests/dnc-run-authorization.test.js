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
const desktop = { STATFLOBOT_DESKTOP: 'true', EMBEDDED_BROWSER_MODE: 'true' };
function runConfig(body, env = desktop, allowed = true) {
  const args = vm.runInNewContext('(function () {\n' +
    between(server, 'const LIST_MAP =', "app.post('/api/start'") +
    between(server, 'const { list, mode, delay, everyoneMode', '// ── Pre-spawn:') +
    '\nreturn args; })()', { path, req: { body }, process: { env }, access: { allowed },
      res: { status: code => ({ json: () => code }) } });
  return Array.isArray(args) ? workerConfig(args) : args;
}

function workerConfig(args) {
  return vm.runInNewContext(
    between(main, 'const argv = minimist', '// Normalise --list') +
    between(main, 'const processedClients = new Set()', '// ── Print startup') +
    '\nrunConfig', {
      minimist, process: { argv: ['node', ...args] },
      listKey: 'fixture', maxClients: Infinity, answers: {}, config: { defaults: {} },
    });
}

test('Start Run automatically enables verified DNC handling across lists, without a checkbox or client flag', async () => {
  const requests = [];
  const config = { list: '1st', mode: 'live', delay: 'safe' };
  const everyoneMode = { first: false, next: false };
  assert.doesNotMatch(read('ui/client/src/components/ControlCard.jsx'), /dncConsentRef|dnc-run-scope|All Channels DNC/);
  const start = vm.runInNewContext(
    between(app, 'const startRun = useCallback', 'const handleIdentitySaved =') + '\nhandleStartRequest', {
      config, everyoneMode, useCallback: fn => fn,
      window: {}, lockedStatfloIdentity: true, hasAccess: true, isAdmin: false, backendDown: false,
      setStartBlockMessage() {}, setMessageBlockError() {}, getAccessToken: async () => '',
      refreshAccount: async () => ({ hasAccess: true, isAdmin: false }),
      fetch: async (url, options) => {
        if (url === '/api/messages') return { ok: true, json: async () =>
          ({ secondAttemptMessage: 'fixture', thirdAttemptMessage: 'fixture' }) };
        if (url === '/api/start') requests.push(JSON.parse(options.body));
        return { ok: true, json: async () => null };
      },
    });
  for (const list of ['1st', '2nd', '3rd']) {
    config.list = list;
    for (const enabled of [false, true]) {
      everyoneMode.first = everyoneMode.next = enabled;
      await start();
      await new Promise(resolve => setImmediate(resolve));
      const body = requests.shift();
      assert.equal(body.list, list);
      assert.equal(Object.hasOwn(body, 'logAllChannelsDnc'), false);
      const run = runConfig(body);
      assert.equal(run.logAllChannelsDnc, true);
      assert.equal(run.everyoneMode, enabled ? (list === '1st' ? 'first' : 'next') : null);
      assert.equal(requests.length, 0);
    }
  }
});

test('manual, unverified and debug starts cannot opt into the desktop default', () => {
  const body = { list: '2nd', mode: 'live', logAllChannelsDnc: true };
  for (const env of [{}, { STATFLOBOT_DESKTOP: 'true' }, { EMBEDDED_BROWSER_MODE: 'true' },
    { ...desktop, DEBUG_BYPASS_LICENSE: '1' }, { ...desktop, LICENSE_SKIP: '1' }]) {
    assert.equal(runConfig(body, env).logAllChannelsDnc, false);
  }
  for (const allowed of [false, null]) assert.equal(runConfig(body, desktop, allowed).logAllChannelsDnc, false);
  for (const legacy of [false, null, 'true', 'false', 1, {}, []]) {
    assert.equal(runConfig({ ...body, logAllChannelsDnc: legacy }).logAllChannelsDnc, false);
  }
  assert.equal(runConfig({ ...body, mode: 'dry' }), 400);
  assert.equal(workerConfig(['src/main.js', '--mode=live']).logAllChannelsDnc, false);
  assert.equal(workerConfig(['src/main.js', '--mode=dry', '--log-all-channels-dnc']).logAllChannelsDnc, false);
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
