'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { createRequire } = require('node:module');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const privacy = require('../src/diagnostic-privacy');
test('explicit read-only DNC checks and incomplete list evidence survive redaction without implying a save', () => {
  for (const text of [
    '[INFO] [ACTIVITY_DROPDOWN_CHECK] Outcome: missing (read only)',
    '[WARN] [RUN_INCOMPLETE] 2 sent; completion could not be verified.',
    '[WARN] [SMARTLIST_EXHAUSTION_UNVERIFIED] condition=missing_panel',
  ]) {
    assert.equal(privacy.redactDiagnosticText(text), text);
    assert.doesNotMatch(privacy.redactDiagnosticText(text + ' username=PrivateAlias'), /PrivateAlias|saved/);
  }
});
const version = require('../src/run-version');
const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
const server = read('ui/server/index.js');
const fixtures = [
  'cachedUrl=[.../callback?code=ONLY_FIXTURE_CODE&state=ONLY_FIXTURE_STATE#ONLY_FIXTURE_FRAGMENT]',
  'liveHref=https://example.invalid/path/long/value/final?unknown=ONLY_FIXTURE_QUERY',
  'url=/a/b/c/path#ONLY_FIXTURE_HASH',
  '[EMBEDDED_ADAPTER] url=[.../partial?key=ONLY_FIXTURE_FRAGMENT]',
  '/login/callback/ONLY_FIXTURE_PATH',
  'data%253Fcustom%253DONLY_FIXTURE_ENCODED',
  'redirect_uri=example.invalid/ONLY_FIXTURE_REDIRECT',
  'id_token=ONLY_FIXTURE_ID',
  'sessionToken: ONLY_FIXTURE_SESSION',
  '{"nested":{"code_verifier":"ONLY_FIXTURE_VERIFIER"}}',
  'state=ONLY_FIXTURE_STATE',
  'code=ONLY_FIXTURE_CODE',
  'SAMLResponse=ONLY_FIXTURE_SAML',
  'Authorization: Bearer ONLY_FIXTURE_BEARER',
  'Set-Cookie: id=ONLY_FIXTURE_COOKIE',
  'eyJfoo.ONLY_FIXTURE_JWT.signature',
  '[STATFLO_LOGIN_USERNAME_CAPTURED] raw=ONLY_FIXTURE_BARE key=only_fixture_bare',
  '[INFO]  2026-10-01T10:10:01.000Z [STATFLO_IDENTITY_DETECTED] source=storage val=only_fixture.person',
  '[STATFLO_CURRENT_IDENTITY_DETECTED] raw=ONLY_FIXTURE@unit.invalid key=only_fixture',
  '[STATFLO_IDENTITY_UNKNOWN_BLOCKED] Locked identity is "ONLY_FIXTURE" but authentication failed',
  '[IDENTITY_LOCK_SAVE_VERIFY] readBack=ONLY_FIXTURE',
  '[BOT_FLOW_IDENTITY_RESULT] detected=ONLY_FIXTURE locked=only_fixture',
  '[BOT_FLOW_STOP_AFTER_LOGIN_REASON] identity=mismatch locked=only_fixture detected=ONLY_FIXTURE',
  '[SEND_NOT_CONFIRMED] Léa ONLY_FIXTURE: 0044 20 7777 8888',
  '[SMS_LINE_CLICK_ERROR] line=2 client=ONLY_FIXTURE key=tel:00442077778888 messageBody=ONLY_FIXTURE',
  '[ERROR] [SEND_BUTTON_NOT_FOUND] <input value="ONLY_FIXTURE" /> screenshot=data:image/png;base64,ONLY_FIXTURE',
  '[CLIENT_FINAL_DECISION] result=skipped reason=SKIPPED_COMPOSER_TIMEOUT client=ONLY_FIXTURE',
  'login username: ONLY_FIXTURE',
  'only_fixture.person',
  'ONLY_FIXTURE',
  'Found first Smart Lists result card: "ONLY_FIXTURE"',
  'sent a message: ONLY_FIXTURE',
  '[SMS_LINE_MESSAGE_PASTED] body="ONLY_FIXTURE"',
  '[LOGIN_NAV_FINAL] host=ONLY_FIXTURE path=/ONLY_FIXTURE',
];
const safe = '[RUN_RESULT] status=failed reason=statflo-sign-in-required';
const legacyText = [...fixtures, safe, '[WARN] [SMS_LINE_CLICK_ERROR] line=2'].join('\n');
const noLeaks = output => assert.doesNotMatch(JSON.stringify(output), /ONLY_FIXTURE|example\.invalid\/path|7777|Léa|<input|base64/i);

test('desktop and independently deployed support server ship the same privacy rules', () => {
  assert.equal(read('src/diagnostic-privacy.js'), read('monetization/web/lib/diagnosticPrivacy.cjs'));
});

test('web and desktop redact auth records before path shortening but retain meaningful diagnostics', async () => {
  const web = await import('../monetization/web/lib/supportReports.ts');
  const local = privacy.redactDiagnosticText(legacyText);
  assert.equal(web.redactDiagnosticText(legacyText), local);
  noLeaks(local);
  for (const output of [local, web.sanitizeSupportDiagnosticText(legacyText), web.versionedSupportDiagnostics(legacyText, '1.5.89')]) {
    assert.ok(output.includes(safe));
    assert.match(output, /SMS_LINE_CLICK_ERROR/);
    noLeaks(output);
  }
  assert.equal(web.redactDiagnosticText(local), local);
  noLeaks(web.safeLogReference(fixtures[0]));
  const keep = [
    '[INFO] [RUN_DIAGNOSTICS] {"v":1,"counts":{},"outcomes":{"steps":"SGTGGK","omitted":0}}',
    '[EMBEDDED_ADAPTER] page.waitForSelector sel="select#conversationSelectType" state=visible',
    '[EMBEDDED_ADAPTER] locator.waitFor sel="input#message-input" idx=1 state=attached',
    "[WARN] waiting for locator('textarea#message-input')",
    '[SMS_LINE_COMPOSER_FOUND] selector=#message-input',
  ];
  for (const scrub of [privacy.redactDiagnosticText, web.sanitizeSupportDiagnosticText]) {
    for (const record of keep) {
      assert.equal(scrub(record), record);
      noLeaks(scrub(record + ' ' + fixtures[0]));
    }
    noLeaks(scrub('selector=#message-input-ONLY_FIXTURE'));
    noLeaks(scrub('locator("select#ONLY_FIXTURE")'));
    noLeaks(scrub('url=/select#conversationSelectType-ONLY_FIXTURE'));
  }
});

test('live logger, JSON file, metadata and error stacks never receive callback credentials', () => {
  const output = [], written = [];
  const exports = {};
  vm.runInNewContext(read('src/logger.js'), {
    module: exports, Error, process: { env: { DEBUG: '1' } },
    console: { log: text => output.push(text), error: text => output.push(text) },
    require(name) {
      if (name === 'fs') return { mkdirSync() {}, appendFileSync(_file, text) { written.push(JSON.parse(text)); } };
      if (name === './config') return { logsDir: '/fixture' };
      if (name === './run-version') return version;
      if (name === './runOutcomes') return require('../src/runOutcomes');
      if (name === './diagnostic-privacy') return privacy;
      return require(name);
    },
  });
  const logger = exports.exports;
  for (const msg of fixtures) logger.info(msg);
  logger.warn('nested data', { metadata: { idToken: 'ONLY_FIXTURE_NESTED' } });
  logger.info('[CLIENT_LINE_ATTEMPT] line=1', {
    username: 'ONLY_FIXTURE', deeply: [{ person: 'ONLY_FIXTURE', body: 'ONLY_FIXTURE', ONLY_FIXTURE: 1 }],
  });
  logger.error('[SEND_NOT_CONFIRMED] line=3', new Error('ONLY_FIXTURE\nONLY_FIXTURE'));
  logger.error('failed request', new Error(fixtures[0]));
  logger.debug('trace', { cachedUrl: 'ONLY_FIXTURE_URL' });
  const circular = {}; circular.self = circular;
  logger.error(fixtures[0], circular);
  logger.info(safe);
  noLeaks(output);
  noLeaks(written);
  assert.ok(written.some(record => record.msg === '[CLIENT_LINE_ATTEMPT] line=1'));
  assert.ok(written.some(record => record.msg.includes('SKIPPED_COMPOSER_TIMEOUT')));
  assert.equal(written.at(-1).msg, safe);
});

test('spoofed header fields never survive owner copy and support email caps', async () => {
  const web = await import('../monetization/web/lib/supportReports.ts');
  const diagnostics = '[INFO] [RUN_DIAGNOSTICS] ' + JSON.stringify({
    v: 1, counts: { sms_disabled: 2, ONLY_FIXTURE: 1 }, outcomes: { steps: 'SD', omitted: 0, name: 'ONLY_FIXTURE' },
  });
  const evidence = '[INFO] [RUN_EVIDENCE] ' + JSON.stringify({
    v: 1, stop: 'statflo-sign-in-required', events: [[1, 2, 'sms_disabled']], omitted: 0, val: 'ONLY_FIXTURE',
  });
  const raw = [
    '[INFO] [RUN_VERSION] appVersion=1.5.90', diagnostics, evidence, '[INFO] ' + safe,
    '[INFO] [RUN_FAIL] username=ONLY_FIXTURE\n'.repeat(12000),
  ].join('\n');
  for (const text of [
    web.sanitizeSupportDiagnosticText(raw, 10000), web.versionedSupportDiagnostics(raw, '1.5.90'),
  ]) {
    assert.match(text, /"sms_disabled":2/);
    assert.match(text, /"events":\[\[1,2,"sms_disabled"\]\]/);
    assert.ok(text.includes(safe));
    assert.ok(text.length <= 250000);
    noLeaks(text);
  }
  assert.ok(web.sanitizeSupportDiagnosticText(raw, 10000).length <= 10000);
  for (const forged of [evidence.replace('sms_disabled', 'ONLY_FIXTURE'), evidence.replace('1,2', '1,7777888899')]) {
    assert.doesNotMatch(web.sanitizeSupportDiagnosticText(forged), /RUN_EVIDENCE|7777|ONLY_FIXTURE/);
  }
});

test('packaged and development Electron boot logs use the shared privacy filter', () => {
  const source = read('desktop/electron/main.js');
  const status = vm.runInNewContext(source.slice(source.indexOf('function browserStatusUrl('),
    source.indexOf('function sendEmbeddedStatus(')) + '\nbrowserStatusUrl', { URL });
  assert.equal(status('https://example.invalid/callback?code=ONLY_FIXTURE#ONLY_FIXTURE'), 'https://example.invalid');
  assert.equal(status('data:text/html,<title>statflobot-automation-view</title>'), 'about:blank');
  for (const isPackaged of [true, false]) {
    const output = [];
    const expected = path.join(isPackaged ? '/mock/resources' : '/mock', 'src', 'diagnostic-privacy.js');
    const context = {
      __dirname: '/mock/desktop/electron',
      process: { env: {}, platform: 'darwin', resourcesPath: '/mock/resources', stdout: { write: text => output.push(text) } },
      require(name) {
        if (name === expected) return privacy;
        if (name === 'electron') return { app: { isPackaged } };
        if (name === 'fs') return { mkdirSync() {}, appendFileSync(_file, text) { output.push(text); } };
        return require(name);
      },
    };
    vm.runInNewContext(source.slice(0, source.indexOf("bootLog('=== main process boot")), context);
    context.bootLog(legacyText);
    assert.ok(output.every(text => text.includes(safe)));
    noLeaks(output);
  }
});

function helper(name) {
  const index = server.indexOf('function ' + name + '(');
  assert.ok(index > 0);
  return server.slice(index, server.indexOf('\n}', index) + 2);
}

test('stream chunks are reassembled before redaction and a final unterminated run result is delivered', async () => {
  const context = { createInterface, ...privacy };
  vm.runInNewContext(helper('onDiagnosticLine'), context);
  const stream = new PassThrough();
  const events = [];
  context.onDiagnosticLine(stream, line => events.push(line));
  const end = once(stream, 'end');
  stream.write('[INFO] cachedUr');
  stream.write('l=[.../callback?code=ONLY_');
  stream.end('FIXTURE_CHUNK]\r\n' + safe);
  await end;
  noLeaks(events);
  assert.equal(events.length, 2);
  assert.equal(events.at(-1), safe);
});

test('identity refusal reaches the desktop from either pipe without echoing a login', async () => {
  for (const kind of ['mismatch', 'unknown']) {
    const events = [];
    const context = { createInterface, ...privacy, state: {}, io: { emit: (event, value) => events.push([event, value]) } };
    vm.runInNewContext(helper('onDiagnosticLine') + '\n' + helper('notifyIdentityBlock'), context);
    const stream = new PassThrough();
    context.onDiagnosticLine(stream, context.notifyIdentityBlock);
    const end = once(stream, 'end');
    stream.write('[ERROR] [STATFLO_IDENTITY_' + kind.toUpperCase() + '_BLOCKED] locked=ONLY_FIXTURE\n');
    stream.end('[ERROR] [BOT_FLOW_STOP_AFTER_LOGIN_REASON] identity=' + kind);
    await end;
    assert.equal(events.length, 1);
    assert.equal(events[0][0], 'run:identity_blocked');
    assert.equal(events[0][1].reason, kind);
    noLeaks(events);
  }
});

test('local upload normalization and legacy failure bundle exports are redacted', () => {
  const bundle = {
    stderrLines: fixtures, latestRunLogContent: legacyText, recommendedNextPrompt: legacyText,
    fatalMarkers: ['EMBEDDED_ENDPOINT_UNAVAILABLE', 'ONLY_FIXTURE'], likelyCause: 'ONLY_FIXTURE',
    serverInstanceId: 'ONLY_FIXTURE', logFile: '/Users/ONLY_FIXTURE/logs/run.log',
  };
  const context = {
    ...privacy, SERVER_VERSION: '1.5.89', process: { platform: 'darwin' },
    FATAL_MARKERS: ['EMBEDDED_ENDPOINT_UNAVAILABLE'],
    fs: { readFileSync() { return JSON.stringify(bundle); } }, state: {}, getFailureBundlePath() { return 'fixture'; },
  };
  vm.runInNewContext(['normalizeRunReportPayload', 'classifyFailure', 'generateDiagnosticPrompt',
    'sanitizeFailureBundle', 'readFailureBundle'].map(helper).join('\n'), context);
  for (const status of ['completed', 'failed', 'stopped']) {
    const payload = context.normalizeRunReportPayload({ raw_log_sanitized: legacyText, status });
    assert.equal(payload.status, status);
    assert.ok(payload.raw_log_sanitized.includes(safe));
    noLeaks(payload);
  }
  const clean = context.readFailureBundle();
  assert.ok(clean.recommendedNextPrompt.includes(safe));
  assert.match(clean.recommendedNextPrompt, /Embedded browser endpoint was not injected/);
  assert.match(clean.recommendedNextPrompt, /Fatal markers: EMBEDDED_ENDPOINT_UNAVAILABLE/);
  noLeaks(clean);
});

test('identity checks still enforce a lock but never hand raw identifiers to the logger', async () => {
  const output = [];
  const module = { exports: {} };
  vm.runInNewContext(read('src/identity.js'), {
    module, require(name) {
      if (name === 'fs') return { readFileSync() { return JSON.stringify({ identityKey: 'only_fixture' }); } };
      if (name === './logger') return { info: msg => output.push(msg), warn: msg => output.push(msg) };
      return require(name);
    },
  });
  const check = value => module.exports.checkAndLockIdentity(value, { botDataDir: '/fixture' });
  assert.equal((await check('ONLY_FIXTURE')).allowed, true);
  assert.equal((await check('ONLY_FIXTURE_OTHER')).allowed, false);
  assert.match(output.join('\n'), /STATFLO_IDENTITY_MISMATCH_BLOCKED/);
  noLeaks(output);
});

test('legacy JSON logs are scrubbed before completed, failed and stopped runs leave the device', async () => {
  const raw = legacyText.split('\n').map(msg => JSON.stringify({ level: 'info', msg })).join('\n');
  const uploads = [];
  const reporterRequire = createRequire(path.resolve(__dirname, '../src/run-reporter.js'));
  const module = { exports: {} };
  vm.runInNewContext(read('src/run-reporter.js'), {
    module, AbortController, setTimeout, clearTimeout, console: { log() {} },
    process: { platform: 'darwin', env: {
      STATFLOBOT_APP_VERSION: '1.5.89', RUFLO_CLOUD_URL: 'https://unit.invalid', RUFLO_ACCESS_TOKEN: 'fake',
    } },
    fetch: async (_url, opts) => { uploads.push(JSON.parse(opts.body)); return { ok: true }; },
    require(name) {
      if (name === 'fs') return { readFileSync() { return raw; } };
      return reporterRequire(name);
    },
  });
  for (const status of ['completed', 'failed', 'stopped']) {
    await module.exports.report({ list: 'Test', mode: 'live' }, { logFilePath: 'fixture', status });
  }
  assert.deepEqual(uploads.map(run => run.status), ['completed', 'failed', 'stopped']);
  assert.ok(uploads.every(run => run.raw_log_sanitized.includes(safe)));
  noLeaks(uploads);
});

test('history, support attachments and legacy uploads retain events without display names or metadata', async () => {
  const web = await import('../monetization/web/lib/supportReports.ts');
  const messages = [
    '[DUPLICATE_PROTECTION] Alice Example line=2: last message already matches template',
    '[DUPLICATE_VISIBLE_CLIENT_SKIPPED_THIS_RUN] Alice Example (key=/accounts/12345) already handled this run',
    '[SEND_NOT_CONFIRMED] Alice Example: delivery not confirmed',
    '[CLIENT_SUCCESS_TRACKED] client=Alice Example key=alice example outcome=messaged',
    '[CLIENT_LINE_RESULT] client="Alice Example" line=1 state=dnc',
    'José O’Connor: Message SENT',
    'Pat: trying SMS line 1/2',
    'Pat: Chat Starter flow complete — Send button confirmed enabled',
    'Pat: SMS line 2 failed — no composer',
    '[CONTROL_OBSERVATION] composer_timeout',
    '[RUN_CLIENT_DONE] result=skipped reason=SKIPPED_COMPOSER_TIMEOUT processed=1/1',
    ...legacyText.split('\n'),
  ];
  const raw = messages.map(msg => JSON.stringify({
    level: 'info', appVersion: '1.5.89', msg, data: { context: 'ONLY_FIXTURE_METADATA' },
  })).join('\n');
  const reporterRequire = createRequire(path.resolve(__dirname, '../src/run-reporter.js'));
  const module = { exports: {} };
  vm.runInNewContext(read('src/run-reporter.js'), {
    module, require: name => name === 'fs' ? { readFileSync: () => raw } : reporterRequire(name),
  });
  const { sanitizeLog } = module.exports;
  const history = sanitizeLog('fixture');
  const context = { sanitizeLog, state: { lastRunLogFile: 'fixture' } };
  vm.runInNewContext(helper('resolveLatestFailedLog'), context);
  const attached = context.resolveLatestFailedLog();
  assert.equal(attached.available, true);
  for (const text of [
    history, attached.content, web.sanitizeSupportDiagnosticText(raw),
    web.sanitizeSupportDiagnosticText(messages.map(msg => '[INFO] ' + msg).join('\n')),
  ]) {
    noLeaks(text);
    assert.doesNotMatch(text, /Alice|Example|José|Connor|Pat:|12345/i);
    assert.match(text, /\[DUPLICATE_PROTECTION\]/);
    assert.match(text, /\[SEND_NOT_CONFIRMED\]/);
    assert.match(text, /SMS line 2 failed/);
    assert.match(text, /SKIPPED_COMPOSER_TIMEOUT/);
  }
  assert.equal(web.diagnosticRunVersion(web.sanitizeSupportDiagnosticText(raw)), '1.5.89');
  assert.match(history, /"duplicate_block":1/);
  assert.match(attached.content, /"composer_timeout":1/);
  assert.match(attached.content, /"steps":"T"/);
});

test('long support tails retain the diagnostic header, and unreadable files never fall back to raw text', () => {
  const header = '[INFO] [RUN_VERSION] appVersion=1.5.89\n[INFO] [RUN_DIAGNOSTICS] {"v":1,"counts":{"duplicate_block":1}}\n' +
    '[INFO] [RUN_EVIDENCE] {"v":1,"stop":"none","events":[[1,0,"duplicate_block"]],"omitted":0}\n';
  const content = header + '[INFO] example\n'.repeat(1200) + safe;
  const context = {
    boundedDiagnostics: privacy.boundedDiagnostics,
    sanitizeLog(_file, opts) { return opts?.supportAttachment ? content : null; },
    state: { lastRunLogFile: 'fixture' },
  };
  vm.runInNewContext([helper('resolveLatestFailedLog'), helper('tailLog')].join('\n'), context);
  const log = context.resolveLatestFailedLog();
  assert.equal(log.available, true);
  assert.equal(log.content, content);
  const tail = context.tailLog(log.content, 500);
  assert.equal(tail.truncated, true);
  assert.ok(tail.text.length <= 500 && tail.text.startsWith(header) && tail.text.endsWith(safe));
  context.sanitizeLog = () => null;
  assert.equal(context.resolveLatestFailedLog().available, false);
});
