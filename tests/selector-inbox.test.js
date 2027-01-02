'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { readFileSync } = require('node:fs');
const { PassThrough } = require('node:stream');
const path = require('node:path');
const { prepareCapture, reviewHandler, importHandler } = require('../ui/server/selector-inbox');

const owner = 'synthetic-only';
const cloudRunId = 'aaaabbbb-cccc-4777-8666-aaaaaaaaaaaa';
const deployment = {
  STATFLOBOT_DESKTOP: 'true', EMBEDDED_BROWSER_MODE: 'true',
  EMBEDDED_BROWSER_WS_ENDPOINT: 'fixture', DASHBOARD_ACCESS_VERIFIED: '1',
};
// Test the framing/retention boundary independently of browser markup.
const codec = {
  cleanEvent: input => Number.isInteger(input.step)
    ? { step: input.step, transition: input.transition, spacer: input.spacer } : null,
  buildBundle: fields => fields,
};
function create(overrides = {}) {
  return prepareCapture({ requested: true, owner, stats: {}, env: { ...deployment }, version: '1.5.95', ...overrides }, codec);
}
function fixture(stats = {}) {
  const capture = create({ stats });
  const child = new EventEmitter(), pipe = new PassThrough();
  child.stdio = [null, null, null, pipe];
  capture.bind(child);
  return { capture, pipe, close: () => child.emit('close', 0) };
}
function review(state, verifyAccess = async () => ({ allowed: true })) {
  const handler = reviewHandler({ state, verifyAccess, decodeJwtSub: token => token });
  return async (user = owner, method = 'GET', runId) => {
    const response = {
      code: 200,
      set(key, value) { this[key] = value; },
      status(code) { this.code = code; return this; },
      json(value) { this.body = value; },
    };
    await handler({ method, headers: { authorization: user && 'Bearer ' + user, 'x-selector-run': runId } }, response);
    assert.match(response['Cache-Control'], /no-store/);
    return response;
  };
}

test('one-run desktop opt-in never comes from inherited flags or truthy strings', () => {
  for (const requested of [false, null, undefined, 'true', 1]) {
    const env = { ...deployment, STATFLOBOT_SELECTOR_CAPTURE: '1', Statflobot_Selector_Capture: '1' };
    assert.equal(create({ requested, env }), null);
    assert.deepEqual(env, deployment);
  }
  for (const flag of Object.keys(deployment)) {
    assert.equal(create({ env: { ...deployment, [flag]: '' } }), null);
  }
  assert.equal(create({ owner: null }), null);
  assert.equal(create({ env: { ...deployment, LICENSE_SKIP: '1' } }), null);
  const env = { ...deployment };
  assert.ok(create({ env }));
  assert.equal(env.STATFLOBOT_SELECTOR_CAPTURE, '1');
});

test('dedicated worker pipe never reaches stdout/stderr and keeps the last unterminated event', async () => {
  const capture = create({ stats: { cloudRunId } });
  const child = spawn(process.execPath, ['-e',
    'const fs=require("node:fs"); for (const chunk of [' +
    JSON.stringify('{"step":1,"private":"fixture"}\n{"ste') + ',' + JSON.stringify('p":2}') +
    ']) fs.writeSync(3,chunk);',
  ], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  capture.bind(child);
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.equal(logs, '');
  const bundle = capture.bundle();
  assert.equal(bundle.runId, cloudRunId);
  assert.equal(bundle.localOnly, false);
  assert.deepEqual(bundle.events.map(e => e.step), [1, 2]);
  assert.doesNotMatch(JSON.stringify(bundle), /private|fixture/);
});

// Use only the production termination functions; never invoke main or launch a browser.
const main = readFileSync(require.resolve('../src/main'), 'utf8');
const finishWorker = main.slice(main.indexOf('async function finishRun('), main.indexOf('\nmain().catch'));

test('a failed worker flushes its last missing-composer event before explicit exit', async () => {
  const env = { ...deployment };
  const capture = prepareCapture({ requested: true, owner, env, stats: { cloudRunId }, version: '1.5.95' });
  const child = spawn(process.execPath, ['-e', `
    const inspector = require('./selector-inspector').forDesktop();
    const point = 'waitForComposerAfterSmsLineClick';
    const wrapped = inspector.wrap(function inspectionCheckpoint() {}, [inspector.checkpoints[point], point], '');
    wrapped.complete({
      value: 'fixture private text',
      evidence: {
        dispatched: false, url: 'https://fixture.invalid/?code=fake',
        before: {
          selected: null, scope: null, scopeSource: 'document', matchState: 'css',
          nodes: [], candidates: [], matches: [], matchCount: 0, scopeCount: 0,
          limited: false, user: 'private name',
        },
      },
    });
    ${finishWorker}
    const interruptionStatus = () => false;
    const logger = { info(){}, summary(){}, error(){} };
    const session = { closeBrowser(){} }, runReporter = { report(){} };
    finishRun({ processed: 1, messaged: 0, failed: 1 });
  `], { cwd: path.resolve(__dirname, '../src'), env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  capture.bind(child);
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(logs, '');
  assert.equal(code, 1);
  const { body } = await review({ selectorCapture: capture, lastRunUserId: owner, runState: 'complete' })();
  assert.equal(body.bundle.schema, 'statflobot.selector.v1');
  assert.equal(body.bundle.runId, cloudRunId);
  assert.equal(body.bundle.events[0].reason, 'composer_missing');
  assert.equal(body.bundle.events[0].before.matchCount, 0);
  assert.match(body.bundle.summary[0], /0 matches/);
  assert.doesNotMatch(JSON.stringify(body), /private|fixture|https:|synthetic-only|code=/);
});

test('backpressure retains the newest pending frame through controlled worker exit', async () => {
  const env = { ...deployment };
  const capture = create({ env });
  const child = spawn(process.execPath, ['-e', `
    // Force backpressure independent of the platform's kernel pipe size.
    const net = require('node:net');
    net.Socket = class extends net.Socket {
      constructor(options) { super(options); this.cork(); }
    };
    const write = require('./selector-pipe').pipeWriter();
    write({step:1, spacer:'x'.repeat(128 * 1024)});
    write({step:2});
    write({step:3});
    ${finishWorker}
    drainSelectorCapture().then(() => process.exit(2));
  `], { cwd: path.resolve(__dirname, '../src'), env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  capture.bind(child);
  const [code] = await once(child, 'close');
  assert.equal(code, 2);
  const bundle = capture.bundle();
  assert.deepEqual(bundle.events.map(e => e.step), [1, 3]);
  assert.equal(bundle.dropped, 1);
});

test('a stuck diagnostic reader cannot indefinitely delay shutdown or change its status', async () => {
  const child = spawn(process.execPath, ['-e', `
    const write = require('./selector-pipe').pipeWriter();
    for (let i = 1; i <= 8; i++) write({step:i, spacer:'x'.repeat(250 * 1024)});
    ${finishWorker}
    drainSelectorCapture().then(() => process.exit(0));
  `], {
    cwd: path.resolve(__dirname, '../src'), env: { STATFLOBOT_SELECTOR_CAPTURE: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'], timeout: 2000,
  });
  // Deliberately do not drain fd3 until the process exits.
  const [code, signal] = await once(child, 'exit');
  child.stdio[3].destroy();
  assert.equal(signal, null);
  assert.equal(code, 0);
});

test('bad frames, excess bytes and routine polls cannot displace first, recent or failure evidence', () => {
  const { capture, pipe, close } = fixture();
  capture.announce('run-2027-01-01T01-00-00-000Z.log');
  capture.announce('untrusted-path.log');
  pipe.write('not JSON\n{}\n');
  pipe.write('x'.repeat(256 * 1024));
  pipe.write('overflow\n');
  for (let step = 1; step <= 200; step++) {
    pipe.write(JSON.stringify({ step, transition: step === 2 ? 'blocked' : 'observed' }) + '\n');
  }
  close();
  const bundle = capture.bundle();
  assert.equal(bundle.dropped, 43);
  assert.equal(bundle.events.length, 160);
  assert.equal(bundle.runId, 'run-2027-01-01T01-00-00-000Z');
  assert.equal(bundle.localOnly, true);
  assert.deepEqual(bundle.events.slice(0, 3).map(e => e.step), [1, 2, 43]);
  assert.equal(bundle.events.at(-1).step, 200);
  assert.doesNotMatch(JSON.stringify(bundle), /overflow|untrusted-path/);
  const large = fixture();
  for (let step = 1; step <= 36; step++) {
    large.pipe.write(JSON.stringify({ step, transition: 'unknown', spacer: 'x'.repeat(200 * 1024) }) + '\n');
  }
  large.close();
  assert.ok(large.capture.bundle().dropped > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(large.capture.bundle().events)) < 5 * 1024 * 1024);
});

test('post-run review and discard require active verified ownership and the displayed run', async () => {
  const { capture, pipe, close } = fixture({ cloudRunId });
  const state = { selectorCapture: capture, lastRunUserId: owner, runState: 'running' };
  const request = review(state);
  pipe.write('{"step":1}\n');
  assert.equal((await request()).code, 409);
  close();
  assert.equal((await request()).code, 409);
  state.runState = 'complete';
  assert.equal((await request('')).code, 401);
  assert.equal((await request('other-user')).code, 404);
  assert.equal((await review(state, async () => ({ allowed: false }))()).code, 403);
  assert.equal((await review(state, async () => ({ allowed: null }))()).code, 503);
  assert.equal((await request()).body.bundle.runId, cloudRunId);
  assert.equal((await request(owner, 'DELETE', 'other-run')).code, 409);
  assert.equal((await request(owner, 'DELETE', cloudRunId)).code, 200);
  assert.equal((await request()).code, 404);
  assert.equal(capture.bundle(), false);
});

test('worker backpressure and a rejected frame cannot silently hide missing steps', () => {
  const { capture, pipe, close } = fixture();
  pipe.write('{"step":1}\n{}\n{"step":5}\n');
  close();
  assert.equal(capture.bundle().dropped, 3);
  assert.deepEqual(capture.bundle().events.map(e => e.step), [1, 5]);
});

test('stopped uploads resolve to the correct cloud row; a new launch invalidates outstanding reviews', async () => {
  const { capture, close } = fixture();
  const state = { selectorCapture: capture, lastRunUserId: owner, runState: 'idle' };
  capture.stopping();
  close();
  const read = review(state)();
  await new Promise(resolve => setImmediate(resolve));
  capture.stopped(cloudRunId);
  assert.equal((await read).body.bundle.runId, cloudRunId);
  const stale = await review(state, async () => {
    capture.discard();
    state.selectorCapture = create();
    return { allowed: true };
  })();
  assert.equal(stale.code, 404);
  assert.deepEqual(stale.body, { ok: false });
});

const ownerAccess = { allowed: true, reason: 'admin', isOwner: true };
const fileHeaders = { authorization: 'Bearer fixture', 'content-type': 'application/octet-stream' };
function importFixture() {
  const sample = {
    nodes: [{ id: 1, parent: null, tag: 'button', attrs: { 'aria-label': 'Send' }, position: 1, hit: 'clear',
      frame: 'main', context: 'light', shadow: false, enabled: true, visible: true, attached: true, box: [0, 1, 2, 3],
      hints: ['button[aria-label="Send"]', 'button'].map(selector => ({
        selector, scopeCount: 1, documentCount: 1, limited: false,
      })) }],
    candidates: [1], matches: [1], selected: 1, scope: null, scopeSource: 'document', matchState: 'css',
    limited: false, matchCount: 1, scopeCount: 1,
  };
  const attempt = {
    step: 1, action: 'send', operation: 'dispatch', selector: require('../src/selectors').sendButton,
    rationale: 'pinned-draft', dispatched: true, transition: 'pending', reason: 'dispatched', before: sample,
  };
  return require('../src/selector-inspector').buildBundle({
    runId: cloudRunId, localOnly: false, version: '1.5.95', platform: 'darwin', attempt: '3rd', everyone: false,
    events: [attempt, { ...attempt, step: 2, operation: 'acceptance', dispatched: null, rationale: 'fresh-receipt',
      before: null, transition: 'unknown', reason: 'unconfirmed' }],
  });
}

function fileRoute(verifyAccess = async () => ownerAccess, desktop = true) {
  let reads = 0;
  const route = importHandler({
    verifyAccess, desktop,
    raw: options => {
      assert.deepEqual(options, { type: 'application/octet-stream', inflate: false, limit: 48 * 1024 * 1024 });
      return (req, _res, next) => { reads++; req.body = req.file; next(); };
    },
  });
  return async (input, headers = {}) => {
    const file = Buffer.from(typeof input === 'string' ? input : JSON.stringify(input));
    const res = {
      code: 200, set(key, value) { this[key] = value; },
      status(code) { this.code = code; return this; },
      json(data) { this.data = data; },
    };
    await route({ headers: { ...fileHeaders, ...headers }, file }, res);
    assert.match(res['Cache-Control'], /no-store/);
    if (res.code !== 200) assert.deepEqual(res.data, { ok: false });
    return { code: res.code, body: res.data, reads, file };
  };
}

test('file import authenticates each request with the bearer only, before parsing; admin alone is insufficient', async () => {
  let decision = ownerAccess;
  const checks = [];
  const request = fileRoute(async (...args) => { checks.push(args); return decision; });
  const file = importFixture();
  assert.equal((await request(file, { authorization: '' })).code, 401);
  assert.equal((await request(file, { authorization: 'fixture' })).code, 401);
  assert.equal((await fileRoute(undefined, false)(file)).code, 403);
  assert.equal(checks.length, 0);
  assert.equal((await request(file)).code, 200);
  for (const [access, expected] of [
    [{ ...ownerAccess, isOwner: false }, 403],
    [{ allowed: true, reason: 'admin' }, 403],
    [{ ...ownerAccess, reason: 'hasAccess' }, 403],
    [{ ...ownerAccess, allowed: false }, 403],
    [{ allowed: null }, 503], [{ allowed: false, status: 'unauthenticated' }, 401],
  ]) {
    decision = access;
    const result = await request('not json');
    assert.equal(result.code, expected);
    assert.equal(result.reads, 1, 'no additional file parsed for denied access');
  }
  assert.deepEqual(checks, Array.from({ length: 7 }, () => ['fixture']));
  const unreachable = fileRoute(async () => { throw Error('synthetic server error'); });
  assert.equal((await unreachable(file)).code, 503);
});

test('import derives correlations and selector hints from bounded structural events, not file assertions', async () => {
  const file = importFixture();
  assert.equal(file.events.length, 2);
  file.comparisons = [{ selector: 'private' }];
  file.summary = ['private'];
  file.account = 'private';
  file.events[0].followUp = { transition: 'observed', reason: 'accepted' };
  file.events[0].before.nodes[0].hints[0].private = 'private';
  file.events[0].before.nodes[0].text = 'private';
  const result = await fileRoute()(file);
  assert.equal(result.code, 200);
  assert.deepEqual(result.body, { ok: true, bundle: importFixture() });
  assert.equal(result.body.bundle.events[0].followUp.transition, 'unknown');
  assert.ok(result.file.every(byte => byte === 0));
  assert.doesNotMatch(JSON.stringify(result.body), /private/);
});

test('import rejects malformed, oversized or unsafe samples without reflecting input', async () => {
  const request = fileRoute();
  assert.equal((await request('private', { 'content-type': 'application/json' })).code, 400);
  const tooBig = await request('private', { 'content-length': String(48 * 1024 * 1024 + 1) });
  assert.equal(tooBig.code, 413);
  assert.equal(tooBig.reads, 0);
  assert.equal((await request('private')).code, 400);
  for (const corrupt of [
    file => file.schema = 'private',
    file => file.runId = 'private',
    file => file.runId = 'run-2027-01-01T01-00-00-000Z',
    file => file.events = Array(161).fill(file.events[0]),
    file => file.events[1].step = 1,
    file => file.events[0].selector = 'input[name="private"]',
    file => file.events[0].before.nodes[0].attrs.href = 'private',
    file => file.events[0].before.nodes[0].hints[0].selector = 'input[name="private"]',
    file => file.events[0].before.selected = 10,
  ]) {
    const file = importFixture();
    corrupt(file);
    assert.equal((await request(file)).code, 400);
  }
});

test('import authority uses only the fresh cloud owner flag, never a local email or role', async () => {
  const server = readFileSync(require.resolve('../ui/server/index'), 'utf8');
  const source = server.slice(server.indexOf('async function verifyAccess('), server.indexOf('const app = express()'));
  let verifiedOwner;
  const requests = [], logs = [];
  const verify = require('node:vm').runInNewContext(source + '\nverifyAccess', {
    CLOUD_API_URL: 'https://fixture.invalid', SERVER_VERSION: '1.5.95', AbortSignal,
    console: { log: line => logs.push(line), warn: line => logs.push(line) },
    fetch: async (url, opts) => {
      requests.push({ url, opts });
      return { ok: true, json: async () => ({
        profile: { is_admin: true, email: 'fixture@example.invalid' }, isOwner: verifiedOwner,
      }) };
    },
  });
  const request = fileRoute(token => verify(token, { privateCheck: true }));
  for (verifiedOwner of [true, false, 'true', undefined]) {
    assert.equal((await request(importFixture())).code, verifiedOwner === true ? 200 : 403);
  }
  assert.equal(requests.length, 4);
  for (const { url, opts } of requests) {
    assert.equal(url, 'https://fixture.invalid/api/account');
    assert.equal(opts.cache, 'no-store');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, 'Bearer fixture');
    assert.equal(opts.body, undefined);
  }
  assert.deepEqual(logs, []);
});

// Root-only CI installs the dashboard after its worker suite. Exercise real
// Express parsing too when the desktop dependencies are present, without
// opening sockets or loading the server entry point.
const dashboardRequire = require('node:module').createRequire(require.resolve('../ui/server/index'));
let express;
try { express = dashboardRequire('express'); }
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
if (express) test('desktop raw route accepts bytes, rejects compressed data and never falls through', async () => {
  const { IncomingMessage, ServerResponse } = require('node:http');
  const endpoint = '/api/admin/selector-inspector/import';
  const app = express();
  app.post(endpoint, importHandler({ desktop: true, verifyAccess: async () => ownerAccess, raw: express.raw }));
  const submit = (file, headers = {}) => new Promise((resolve, reject) => {
    const req = new IncomingMessage(new PassThrough());
    req.url = endpoint;
    req.method = 'POST';
    req.headers = { ...fileHeaders, 'content-length': String(Buffer.byteLength(file)), ...headers };
    req.push(Buffer.from(file));
    req.push(null);
    const res = new ServerResponse(req);
    res.end = data => resolve({ status: res.statusCode, body: JSON.parse(data), cache: res.getHeader('Cache-Control') });
    app.handle(req, res, err => reject(err || Error('Unexpected fallthrough')));
  });
  const file = JSON.stringify(importFixture(), null, 2);
  const result = await submit(file);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, bundle: importFixture() });
  assert.match(result.cache, /no-store/);
  const refused = await submit(file, { 'content-encoding': 'gzip' });
  assert.equal(refused.status, 400);
  assert.deepEqual(refused.body, { ok: false });
});
