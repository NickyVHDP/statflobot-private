'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const notes = fs.readFileSync(path.join(root, 'ui/client/src/lib/releaseNotes.js'), 'utf8');
const modal = fs.readFileSync(path.join(root, 'ui/client/src/components/WhatsNewModal.jsx'), 'utf8');
const app = fs.readFileSync(path.join(root, 'ui/client/src/App.jsx'), 'utf8');
const account = fs.readFileSync(path.join(root, 'ui/client/src/screens/AccountScreen.jsx'), 'utf8');
const desktopPackage = require('../desktop/package.json');

test('1.5.99 shows the optional, authorized testing invitation once, independently of earlier notes', async t => {
  const release = await import('../ui/client/src/lib/releaseNotes.js');
  const previous = global.localStorage;
  const seen = new Map([[release.releaseNotesStorageKey('1.5.98'), '1']]);
  global.localStorage = { getItem: key => seen.get(key), setItem: (key, value) => seen.set(key, value) };
  t.after(() => { global.localStorage = previous; });
  for (const context of [{}, { isAdmin:true }, { isLifetime:true }, { isLifetime:false }]) {
    assert.equal(release.shouldShowReleaseNotes('1.5.99', context), true);
    const note = release.getReleaseNotes('1.5.99', context);
    assert.match(note.intro, /sorry StatfloBot has been less reliable/);
    assert.deepEqual(note.changes, []);
    assert.match(note.action, /authorized access to Statflo for testing.*statflobot\.store\/support/);
    assert.doesNotMatch(JSON.stringify(note), /password|credentials|sign-in code|screen share/i);
  }
  release.markReleaseNotesSeen('1.5.99');
  assert.equal(release.shouldShowReleaseNotes('1.5.99'), false);
  assert.ok(release.getReleaseNotes('1.5.99'));
});

test('1.5.97 explains safe skips, saved DNCs and failed runs once for everyone', async t => {
  const release = await import('../ui/client/src/lib/releaseNotes.js');
  const previous = global.localStorage;
  const seen = new Map([[release.releaseNotesStorageKey('1.5.93'), '1']]);
  global.localStorage = { getItem: key => seen.get(key), setItem: (key, value) => seen.set(key, value) };
  t.after(() => { global.localStorage = previous; });
  for (const context of [{}, {isLifetime:false}, {isLifetime:true}, {isAdmin:true}]) {
    assert.equal(release.shouldShowReleaseNotes('1.5.97', context), true);
    assert.equal(release.shouldShowReleaseNotes('1.5.98', context), true);
    assert.equal(release.getReleaseNotes('1.5.98', context).version, '1.5.98');
    const entry = release.getReleaseNotes('1.5.97', context);
    assert.match(entry.changes[0].description, /messaged recently/);
    assert.match(entry.changes[1].description, /every line.*confirmed text opt-out.*confirms.*saved/);
    assert.match(entry.changes[2].description, /before retrying/);
    for (const version of ['1.5.97', '1.5.98']) {
      const notice = release.getReleaseNotes(version, context);
      assert.match(notice.action, /needs review/);
      assert.doesNotMatch(JSON.stringify(notice), /automatic checks|diagnostic|selector|button and layout|login|credentials|access to your Statflo/i);
    }
  }
  release.markReleaseNotesSeen('1.5.97');
  assert.equal(release.shouldShowReleaseNotes('1.5.97'), false);
  assert.equal(release.shouldShowReleaseNotes('1.5.98'), false);
  assert.ok(release.getReleaseNotes('1.5.97'));
  assert.equal(release.getReleaseNotes('1.5.96'), null);
});

test('1.5.94 stays silent and leaves the prior diagnostics notice intact', async () => {
  const release = await import('../ui/client/src/lib/releaseNotes.js');
  for (const ctx of [{}, { isLifetime: true }, { isAdmin: true }]) {
    assert.equal(release.shouldShowReleaseNotes('1.5.94', ctx), false);
    assert.equal(release.getReleaseNotes('1.5.94', ctx), null);
    assert.ok(release.getReleaseNotes('1.5.93', ctx));
  }
});

test('1.5.93 explains automatic diagnostics separately from optional support reports', async () => {
  const release = await import('../ui/client/src/lib/releaseNotes.js');
  const disclosure = fs.readFileSync(path.join(root, 'monetization/web/app/privacy/page.tsx'), 'utf8');
  const note = release.getReleaseNotes('1.5.93');
  assert.match(note.intro, /automatic run history/i);
  assert.match(note.intro, /support report is still optional/i);
  assert.match(disclosure, /automatically uploads a run summary/);
  assert.match(disclosure, /Optional Support Reports/);
  assert.match(disclosure, /after 30 days/);
  assert.doesNotMatch(disclosure, /only\s+sent if you choose/i);
});

test('1.5.92 shows only a short diagnostics notice, once for every account type', async t => {
  const release = await import('../ui/client/src/lib/releaseNotes.js');
  const previous = global.localStorage;
  const seen = new Map([[release.releaseNotesStorageKey('1.5.90'), '1']]);
  global.localStorage = { getItem: key => seen.get(key), setItem: (key, value) => seen.set(key, value) };
  t.after(() => { global.localStorage = previous; });
  for (const ctx of [{}, { isLifetime: true }, { isAdmin: true }]) {
    const entry = release.getReleaseNotes('1.5.92', ctx);
    assert.equal(release.shouldShowReleaseNotes('1.5.92', ctx), true);
    assert.match(entry.title, /diagnostics/i);
    assert.match(entry.intro, /targeted fixes/);
    assert.deepEqual(entry.changes, []);
    assert.equal(entry.action, undefined);
  }
  release.markReleaseNotesSeen('1.5.92');
  assert.equal(release.shouldShowReleaseNotes('1.5.92'), false);
  assert.ok(release.getReleaseNotes('1.5.92'));
});

test('the 1.5.91 referral layout opens without What’s New for any account', async () => {
  const release = await import('../ui/client/src/lib/releaseNotes.js');
  for (const ctx of [{}, { isLifetime: false }, { isLifetime: true }, { isAdmin: true }]) {
    assert.equal(release.getReleaseNotes('1.5.91', ctx), null);
    assert.equal(release.shouldShowReleaseNotes('1.5.91', ctx), false);
  }
  assert.ok(release.getReleaseNotes('1.5.90'));
});

test('the owner-dashboard release explains its new controls only to admins', async () => {
  const { pathToFileURL } = require('node:url');
  const release = await import(pathToFileURL(path.join(root, 'ui/client/src/lib/releaseNotes.js')).href);
  assert.equal(release.getReleaseNotes('1.5.88'), null);
  assert.equal(release.getReleaseNotes('1.5.88', { isLifetime: true }), null);
  const ownerNotes = release.getReleaseNotes('1.5.88', { isAdmin: true });
  assert.ok(ownerNotes);
  assert.match(ownerNotes.changes[0].description, /Older reports/);
  assert.match(ownerNotes.changes[1].description, /Completed after Stripe posts/);
});

test('the current desktop version may stay silent when it has no customer-facing changes', () => {
  const versionPattern = new RegExp(`'${desktopPackage.version.replace(/\./g, '\\.')}'`);

  if (versionPattern.test(notes)) {
    assert.match(notes, /customerFacing:\s*(?:true|false)/);
  }
  assert.match(notes, /if \(!release\) return false/);
});

test('the maintenance release stays silent while prior customer guidance is preserved', () => {
  assert.doesNotMatch(notes, /'1\.5\.84':/,
    'background recovery fixes must not create a new-feature launch popup');
  assert.match(notes, /'1\.5\.80':[\s\S]*customerFacing:\s*true/);
  assert.match(notes, /Private help for a specific run/i);
  assert.match(notes, /Reply inside StatfloBot/i);
  assert.match(notes, /'1\.5\.79':[\s\S]*customerFacing:\s*true/);
  assert.match(notes, /Clear skip reasons and safer rerun guidance/i);
  assert.match(notes, /No-send runs are no longer marked healthy/i);
  assert.match(notes, /'1\.5\.75':[\s\S]*customerFacing:\s*true/);
  assert.match(notes, /More reliable multi-line runs and support diagnostics/i);
  assert.match(notes, /Remaining phone lines stay available/i);
  assert.match(notes, /Private support diagnostics for the owner/i);
});

test('the creator-reminder release shows its reminder once for every account type', async t => {
  const { pathToFileURL } = require('node:url');
  const release = await import(pathToFileURL(path.join(root, 'ui/client/src/lib/releaseNotes.js')).href);
  const oldStorage = global.localStorage;
  const values = new Map([[release.releaseNotesStorageKey('1.5.85'), '1']]);
  global.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  t.after(() => { global.localStorage = oldStorage; });
  const reminderVersion = '1.5.86';
  for (const context of [{}, { isLifetime: false }, { isLifetime: true }, { isAdmin: true }]) {
    const entry = release.getReleaseNotes(reminderVersion, context);
    assert.ok(entry);
    assert.match(entry.intro, /Hey everyone!/);
    assert.match(entry.intro, /stack some vaps ;\)/);
    assert.equal(entry.changes.length, 1);
    assert.equal(entry.changes[0].title, 'Tell me what you saw');
    assert.doesNotMatch(JSON.stringify(entry), /right version|recorded version|version installed|marked unknown/i);
    assert.equal(release.shouldShowReleaseNotes(reminderVersion, context), true);
  }
  release.markReleaseNotesSeen(reminderVersion);
  assert.equal(release.shouldShowReleaseNotes(reminderVersion), false);
  assert.ok(release.getReleaseNotes(reminderVersion), 'the reminder can still be reopened from Account');
  assert.equal(release.shouldShowReleaseNotes('1.5.84'), false);
});

test('release notes are shown once per version and maintenance-only releases stay silent', () => {
  assert.match(notes, /statflobot_whats_new_seen_v\$\{version\}/);
  assert.match(notes, /release\?\.customerFacing/);
  assert.match(notes, /localStorage\.getItem/);
  assert.match(notes, /localStorage\.setItem/);
  assert.match(app, /shouldShowReleaseNotes\(version, context\)/);
  assert.match(account, /getReleaseNotes\(appVersion, \{/);
  assert.match(account, /onShowWhatsNew && hasWhatsNew/);
});

test('the paid-only popup presents changes without redundant audience labels', () => {
  assert.doesNotMatch(modal, /For everyone|For paying users|For new users|AUDIENCES/);
  assert.match(modal, /Account → App &amp; Updates/);
  assert.match(account, /View What’s New in v/);
  assert.match(app, /onShowWhatsNew=\{\(\) => openWhatsNew\(true\)\}/);
});

test('first-time onboarding is shown before release notes', () => {
  const welcomeDecision = app.indexOf('shouldShowWelcome()');
  const releaseDecision = app.indexOf('openWhatsNew();', welcomeDecision);
  assert.ok(welcomeDecision > -1 && releaseDecision > welcomeDecision);
  assert.match(app, /setTimeout\(\(\) => openWhatsNew\(\), 250\)/);
});
