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
];
const safe = '[RUN_RESULT] status=failed reason=statflo-sign-in-required';
const legacyText = [...fixtures, safe, '[WARN] [SMS_LINE_CLICK_ERROR] line=2'].join('\n');
const noLeaks = output => assert.doesNotMatch(JSON.stringify(output), /ONLY_FIXTURE|example\.invalid\/path/);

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
      if (name === './diagnostic-privacy') return privacy;
      return require(name);
    },
  });
  const logger = exports.exports;
  for (const msg of fixtures) logger.info(msg);
  logger.warn('nested data', { metadata: { idToken: 'ONLY_FIXTURE_NESTED' } });
  logger.error('failed request', new Error(fixtures[0]));
  logger.debug('trace', { cachedUrl: 'ONLY_FIXTURE_URL' });
  const circular = {}; circular.self = circular;
  logger.error(fixtures[0], circular);
  logger.info(safe);
  noLeaks(output);
  noLeaks(written);
  assert.equal(written.at(-1).msg, safe);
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

test('local upload normalization and legacy failure bundle exports are redacted', () => {
  const bundle = { stderrLines: fixtures, latestRunLogContent: legacyText, recommendedNextPrompt: legacyText };
  const context = {
    ...privacy, SERVER_VERSION: '1.5.89', process: { platform: 'darwin' },
    fs: { readFileSync() { return JSON.stringify(bundle); } }, state: {}, getFailureBundlePath() { return 'fixture'; },
  };
  vm.runInNewContext(['normalizeRunReportPayload', 'sanitizeFailureBundle', 'readFailureBundle'].map(helper).join('\n'), context);
  for (const status of ['completed', 'failed', 'stopped']) {
    const payload = context.normalizeRunReportPayload({ raw_log_sanitized: legacyText, status });
    assert.equal(payload.status, status);
    assert.ok(payload.raw_log_sanitized.includes(safe));
    noLeaks(payload);
  }
  const clean = context.readFailureBundle();
  assert.ok(clean.recommendedNextPrompt.includes(safe));
  noLeaks(clean);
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
  const header = '[INFO] [RUN_VERSION] appVersion=1.5.89\n[INFO] [RUN_DIAGNOSTICS] {"v":1,"counts":{"duplicate_block":1}}\n';
  const content = header + '[INFO] example\n'.repeat(1200) + safe;
  const context = {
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
