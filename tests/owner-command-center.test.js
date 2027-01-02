'use strict';

/**
 * Owner Command Center — the desktop Admin tab redesign.
 *
 * Two kinds of check live here. The behavioural half exercises the pure
 * derivations in ui/client/src/lib/ownerAttention.js directly. The structural
 * half reads component source, because the guarantees that matter most for this
 * screen are about what it does *not* render: a laptop-resident owner view must
 * not carry licence keys, subscription identifiers, or a raw account dump.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

const panel = read('ui', 'client', 'src', 'components', 'AdminPanel.jsx');
const referralsPanel = read('ui', 'client', 'src', 'components', 'AdminReferralsOverview.jsx');
const supportPanel = read('ui', 'client', 'src', 'components', 'AdminSupportReports.jsx');
const reviewPanel = read('ui', 'client', 'src', 'components', 'ReliabilityReview.jsx');
const app = read('ui', 'client', 'src', 'App.jsx');
const proxy = read('ui', 'server', 'index.js');
const supportReportsRoute = read('monetization', 'web', 'app', 'api', 'admin', 'support', 'reports', 'route.ts');
const supportDiagnosticsRoute = read('monetization', 'web', 'app', 'api', 'admin', 'support', 'reports', '[reference]', 'diagnostics', 'route.ts');
const ownerSummaryRoute = read('monetization', 'web', 'app', 'api', 'admin', 'owner-summary', 'route.ts');
const cloudApi = read('ui', 'client', 'src', 'lib', 'cloudApi.js');
const supportHelpers = read('monetization', 'web', 'lib', 'supportReports.ts');

const attention = () => import(
  new URL('../ui/client/src/lib/ownerAttention.js', `file://${__filename}`).href
);

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-08-13T12:00:00.000Z');
const iso = hoursAgo => new Date(NOW - hoursAgo * HOUR).toISOString();

// ── Hierarchy ───────────────────────────────────────────────────────────────

test('the panel is the Owner Command Center, not an Admin Panel', () => {
  assert.match(panel, /Owner Command Center/);
  assert.doesNotMatch(panel, /Admin Panel/);
});

test('the attention summary comes first, above every data section', () => {
  const summary = panel.indexOf('<AttentionSummary');
  assert.ok(summary > 0, 'expected an attention summary');
  for (const section of ['<AdminSupportReports', '<ReliabilityReview', '<AdminReferralsOverview', 'Technical Tools']) {
    assert.ok(panel.indexOf(section) > summary, `${section} must render below the attention summary`);
  }
});

test('sections run payouts → user runs → support → collapsed technical tools', () => {
  const order = ['<AdminReferralsOverview', '<ReliabilityReview', '<AdminSupportReports', 'Technical Tools']
    .map(marker => panel.indexOf(marker));
  assert.ok(order.every(i => i > 0), 'every section must be present');
  for (let i = 1; i < order.length; i++) {
    assert.ok(order[i] > order[i - 1], `section ${i} is out of order`);
  }
});

test('technical tools are collapsed by default and hold the device + debug detail', () => {
  assert.match(panel, /useState\(false\)[\s\S]{0,80}showTechnical|const \[showTechnical, setShowTechnical\] = useState\(false\)/);
  assert.match(panel, /aria-expanded=\{showTechnical\}/);
  // DebugPanel and the device summary must sit inside the collapsed branch.
  const gate = panel.indexOf('{showTechnical && (');
  assert.ok(gate > 0, 'expected a conditional technical-tools body');
  assert.ok(panel.indexOf('<DebugPanel />') > gate, 'DebugPanel belongs inside Technical Tools');
  assert.ok(panel.indexOf('This device') > gate, 'the device summary belongs inside Technical Tools');
});

// ── Removals ────────────────────────────────────────────────────────────────

test('the owner view no longer renders licence, subscription or authenticated-user detail', () => {
  for (const gone of [
    /Authenticated user/i,
    /license_key/,
    /max_devices/,
    /stripe_customer_id/,
    /Subscription/,
    /account\?\.license/,
    /account\?\.subscription/,
    /profile\?\.email/,
  ]) {
    assert.doesNotMatch(panel, gone, `expected ${gone} to be removed from the owner view`);
  }
});

test('the raw account payload dump is gone', () => {
  assert.doesNotMatch(panel, /JSON\.stringify\(account/);
  assert.doesNotMatch(panel, /Raw account payload/);
  assert.doesNotMatch(panel, /<pre/);
});

test('the fabricated Socket status is gone and exactly one real cloud status remains', () => {
  assert.doesNotMatch(panel, /Socket/i, 'the hardcoded always-connected Socket row must not return');
  assert.equal(panel.match(/Cloud API/g)?.length, 1, 'expected exactly one cloud status row');
  assert.match(panel, /backendDown \? 'Unreachable' : 'Connected'/);
});

test('device and account information is stated once, not repeated across sections', () => {
  assert.doesNotMatch(panel, /Registered devices/);
  assert.doesNotMatch(panel, /device_fingerprint/);
  assert.doesNotMatch(panel, /Device registration/);
  assert.equal(panel.match(/Devices on account/g)?.length, 1);
});

test('the Welcome guide is no longer reachable from the owner view', () => {
  assert.doesNotMatch(panel, /Welcome guide/i);
  assert.doesNotMatch(panel, /onShowWelcome/);
  assert.doesNotMatch(panel, /shouldShowWelcome/);
  assert.doesNotMatch(app, /onShowWelcome/, 'App must stop passing the removed prop');
  // First-run onboarding itself is untouched.
  assert.match(app, /shouldShowWelcome\(\)/);
});

// ── Aggregate built-in briefing + deterministic signals ────────────────────

test('free built-in briefing receives only aggregate panel summaries through an owner-only endpoint', () => {
  assert.match(panel, /<AdminSupportReports onLoaded=\{onSupportLoaded\} refreshToken=\{refreshToken\} canInspect=\{canInspect\} \/>/);
  assert.doesNotMatch(panel, /metrics=\{\{[^}]*(?:selector|capture|bundle|comparison)/i,
    'local file analysis must not enter the owner briefing');
  assert.match(panel, /<ReliabilityReview onLoaded=\{onReliabilityLoaded\} refreshToken=\{refreshToken\} canInspect=\{canInspect\} \/>/);
  assert.match(panel, /<AdminReferralsOverview onLoaded=\{onReferralsLoaded\} refreshToken=\{refreshToken\} \/>/);
  assert.match(panel, /setRefreshToken\(current => current \+ 1\)/,
    'the top Refresh button must refresh every owner data panel');
  assert.match(panel, /fetchOwnerAiSummary\(metrics\)/);
  assert.match(proxy, /api\/proxy\/admin\/owner-summary[\s\S]*api\/admin\/owner-summary/);
  assert.match(ownerSummaryRoute, /getAuthUser\(req\)/);
  assert.match(ownerSummaryRoute, /isAdminEmail\(user\.email\)/);
  assert.match(ownerSummaryRoute, /engine: 'built-in'/);
  assert.doesNotMatch(ownerSummaryRoute, /OPENAI_API_KEY|api\.openai\.com|fetch\(/,
    'briefing must stay free and must not call an external model');
  assert.doesNotMatch(ownerSummaryRoute, /raw_log|description|contact_email|actorEmail|user_id/,
    'AI receives metrics only, never logs, report prose, or account identity');

  for (const source of [supportPanel, reviewPanel, referralsPanel]) {
    assert.match(source, /onLoadedRef\.current\?\.\(/,
      'panels must report through a ref so the callback identity cannot restart the fetch');
    assert.match(source, /onLoadedRef\.current\?\.\(null\)/,
      'a failed load must clear the summary rather than leave a stale one');
  }
});

test('support summary counts open reports, oldest age, and delivery failures', async () => {
  const { summarizeSupportReports } = await attention();
  const summary = summarizeSupportReports([
    { status: 'open', created_at: iso(50), support_email_status: 'sent' },
    { status: 'open', created_at: iso(3), support_email_status: 'failed' },
    { status: 'resolved', created_at: iso(200), resolution_email_status: 'error' },
    { status: 'resolved', created_at: iso(10), resolution_email_status: 'sent' },
  ]);

  assert.equal(summary.openCount, 2);
  assert.equal(summary.oldestOpenAt, iso(50));
  assert.equal(summary.emailFailures, 2);
});

test('reliability summary compares the last 24h against the prior daily average', async () => {
  const { summarizeReliability } = await attention();
  const runs = [
    ...Array.from({ length: 6 }, () => ({ created_at: iso(2) })),
    ...Array.from({ length: 29 }, (_, i) => ({ created_at: iso(30 + i * 24) })),
  ];
  const summary = summarizeReliability({
    retentionDays: 30,
    runs,
    categories: { unclassified: 4, process_fatal: 2 },
    versions: { '1.5.60': 28, '1.5.59': 7 },
  }, NOW);

  assert.equal(summary.last24h, 6);
  assert.equal(summary.priorDailyAverage, 1);  // 29 prior failures over 29 days
  assert.equal(summary.trendRatio, 6);
  assert.equal(summary.unclassified, 4);
  assert.equal(summary.topVersion.version, '1.5.60');
  assert.ok(summary.topVersion.share > 0.6, 'expected the failing build to dominate');
});

test('reliability trend is null rather than infinite when there is no prior history', async () => {
  const { summarizeReliability } = await attention();
  const summary = summarizeReliability({ retentionDays: 30, runs: [{ created_at: iso(1) }] }, NOW);
  assert.equal(summary.priorDailyAverage, 0);
  assert.equal(summary.trendRatio, null);
});

test('clean rate compares current live runs, including protected skips but not unresolved or failed runs', async () => {
  const { summarizeReliability } = await attention();
  const good = { created_at: iso(1), status: 'completed', sent_count: 2, skipped_count: 0,
    failed_count: 0, mode: 'live', app_version: '1.5.92', reportableFailure: false, needsReview: false };
  const blocked = { ...good, status: 'completed_no_sends', sent_count: 0, skipped_count: 1 };
  const runs = [good, { ...blocked, skipCategory: 'cooldown', skip_reasons: { SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE: 1 } },
    { ...blocked, skipCategory: 'dnc_saved', dnc_count: 1, skip_reasons: { SKIPPED_DNC_SAVED: 1 } },
    { ...blocked, skipCategory: 'dnc_save_unverified', needsReview: true },
    { ...good, status: 'incomplete' }, { ...good, status: 'failed', sent_count: 0 },
    { ...good, failed_count: 1 }, { ...good, needsReview: true },
    { ...good, mode: 'dry' }, { ...good, app_version: '1.5.91' }, { ...good, created_at: iso(170) },
    { ...good, status: 'stopped' }, { ...good, sent_count: 0 }];
  assert.deepEqual(summarizeReliability({ publicAppVersion: '1.5.92', runs }, NOW).cleanLiveRuns,
    { clean: 3, total: 8, percent: 37.5 });
  assert.equal(summarizeReliability({ runs }, NOW).cleanLiveRuns, null);
  assert.equal(summarizeReliability({ runs: [], publicAppVersion: '1.5.92' }, NOW).cleanLiveRuns, null);
});

test('truncated reliability history never claims a failure spike', async () => {
  const { summarizeReliability, buildAttentionItems } = await attention();
  const reliability = summarizeReliability({
    retentionDays: 30,
    truncated: true,
    runs: [
      ...Array.from({ length: 20 }, () => ({ created_at: iso(2) })),
      { created_at: iso(200) },
    ],
    categories: {},
    versions: { '1.5.63': 21 },
  }, NOW);

  assert.equal(reliability.trendRatio, null);
  assert.match(reliability.trendReason, /History limit reached/);
  assert.ok(!buildAttentionItems({ reliability }, NOW).some(item => item.id === 'reliability-spike'));
});

test('a failed owner section prevents a false all-clear', () => {
  assert.match(panel, /const unavailable = [\s\S]*s === null/);
  assert.match(panel, /Could not check \{unavailable\} owner section/);
  assert.match(panel, /no all-clear is being claimed/);
  assert.match(panel, /<AttentionSummary[\s\S]*items=\{items\}[\s\S]*pending=\{pending\}[\s\S]*unavailable=\{unavailable\}/);
});

test('referral summary reports outstanding liability, not settled money', async () => {
  const { summarizeReferrals } = await attention();
  const summary = summarizeReferrals({
    config: { payoutsEnabled: false },
    queue: [
      { referrerUserId: 'a', awaitingPayment: 2, pendingCents: 1000, eligibleCents: 2500, processingCents: 500, paidCents: 9000, reversedCents: 0 },
      { referrerUserId: 'b', awaitingPayment: 1, pendingCents: 0, eligibleCents: -1500, processingCents: 0, paidCents: 1500, reversedCents: 3000, isNegative: true },
    ],
  });

  // 1000 + 2500 + 500. A negative balance on member B must not reduce the
  // amount independently owed to member A.
  assert.equal(summary.outstandingCents, 4000);
  assert.equal(summary.negativeBalances, 1);
  assert.equal(summary.unconvertedApplications, 3);
  assert.equal(summary.codeCount, 2);
});

test('attention items rank critical first and stay silent about panels that failed', async () => {
  const { summarizeSupportReports, summarizeReliability, summarizeReferrals, buildAttentionItems } = await attention();

  const items = buildAttentionItems({
    support: summarizeSupportReports([
      { status: 'open', created_at: iso(72) },
      { status: 'open', created_at: iso(5), support_email_status: 'failed' },
    ]),
    reliability: summarizeReliability({
      retentionDays: 30,
      runs: [...Array.from({ length: 8 }, () => ({ created_at: iso(3) })), { created_at: iso(100) }],
      categories: { unclassified: 1 },
      versions: { '1.5.60': 9 },
    }, NOW),
    referrals: null,   // this panel failed to load
  }, NOW);

  const ids = items.map(i => i.id);
  assert.ok(ids.includes('support-email'));
  assert.equal(items[0].tone, 'critical', 'critical signals sort to the top');
  assert.ok(ids.every(id => !id.startsWith('referrals-')),
    'a panel that failed to load must not contribute a misleading zero');

  const oldest = items.find(i => i.id === 'support-open');
  assert.match(oldest.detail, /Oldest is 3 days old/);

  assert.deepEqual(buildAttentionItems({}), [], 'no summaries means no claims');
});

test('a clean fleet produces no attention items at all', async () => {
  const { summarizeSupportReports, summarizeReferrals, buildAttentionItems } = await attention();
  const items = buildAttentionItems({
    support: summarizeSupportReports([{ status: 'resolved', created_at: iso(5), resolution_email_status: 'sent' }]),
    referrals: summarizeReferrals({ config: {}, queue: [] }),
  }, NOW);
  assert.deepEqual(items, []);
  assert.match(panel, /Nothing needs your attention right now/);
});

// ── Referral panel simplification ───────────────────────────────────────────

test('referrals lead with liability and owner payout controls behind a disclosure', () => {
  assert.match(referralsPanel, /Referral Rewards & Payouts/);
  assert.match(referralsPanel, /Outstanding liability/);
  assert.match(referralsPanel, /Eligible now/);
  assert.match(referralsPanel, /Available funding/);
  assert.match(referralsPanel, /const \[showDetail, setShowDetail\] = useState\(true\)/,
    'the owner payout controls should be visible immediately');
  assert.match(referralsPanel, /aria-expanded=\{showDetail\}/);
  assert.match(referralsPanel, /\{showDetail && \(/);
});

test('the owner desktop referral view includes guarded payout controls and the identity ledger', () => {
  assert.match(referralsPanel, /Referral Rewards & Payouts/);
  assert.match(referralsPanel, /Who referred whom/);
  assert.match(referralsPanel, /Approve payout/);
  assert.match(referralsPanel, /Approve early/);
  assert.match(referralsPanel, /typed confirmation/i);
  assert.match(proxy, /api\/admin\/referrals\?view=owner-desktop/);
  assert.match(proxy, /api\/admin\/referrals\/payout/);
});

// ── Reliability release health ──────────────────────────────────────────────

test('the user run view shows usage, account identity and reliability signals', () => {
  assert.match(reviewPanel, /User Runs/);
  assert.match(reviewPanel, /Runs · last 24h/);
  assert.match(reviewPanel, /Active users · 7 days/);
  assert.match(reviewPanel, /Messages sent · 24h/);
  assert.match(reviewPanel, /Runs with errors · 24h/);
  assert.match(reviewPanel, /the usual day/);
  assert.match(reviewPanel, /Latest version seen per user/);
  assert.match(reviewPanel, /run\.actorName \|\| run\.actorEmail/);
  assert.doesNotMatch(reviewPanel, /lockedUsername/);
  assert.match(reviewPanel, /summarizeReliability/);
});

// ── Narrowed desktop support projection ─────────────────────────────────────

test('DESKTOP_REPORT_COLUMNS omits identity, diagnostics pointers and provider internals', () => {
  const columns = supportHelpers.match(/export const DESKTOP_REPORT_COLUMNS =([\s\S]*?);\n/)?.[1] ?? '';
  assert.ok(columns, 'expected a DESKTOP_REPORT_COLUMNS projection');

  for (const forbidden of [
    'user_id', 'contact_email', 'bot_run_id', 'log_reference', 'log_unavailable_reason',
    'resolved_by_email', 'support_email_error', 'resolution_email_error',
    'resolution_email_provider_id', 'resolution_email_attempts',
  ]) {
    assert.doesNotMatch(columns, new RegExp(`\\b${forbidden}\\b`),
      `${forbidden} must not reach the desktop app`);
  }

  // Still enough to triage and to resolve a report from the desktop.
  for (const required of ['reference', 'status', 'subject', 'description', 'created_at',
    'support_email_status', 'resolution_email_status', 'resolution_message', 'fixed_in_version']) {
    assert.match(columns, new RegExp(`\\b${required}\\b`), `${required} is needed by the desktop panel`);
  }
});

test('the admin support route serves the narrow projection only for view=desktop', () => {
  assert.match(supportReportsRoute, /searchParams\.get\('view'\) === 'desktop'[\s\S]{0,80}DESKTOP_REPORT_COLUMNS/);
  assert.match(supportReportsRoute, /:\s*ADMIN_REPORT_COLUMNS/,
    'any other view must fall back to the full web-admin projection');
  assert.match(supportReportsRoute, /\.select\(columns\)/);
  // The owner gates are unchanged.
  assert.match(supportReportsRoute, /getAuthUser\(req\)/);
  assert.match(supportReportsRoute, /isAdminEmail\(user\.email\)[\s\S]*status: 403/);
});

test('the local proxy asks for the desktop view', () => {
  assert.match(proxy, /api\/proxy\/admin\/support\/reports[\s\S]{0,120}api\/admin\/support\/reports\?view=desktop/);
});

test('owners can fetch one sanitized report log on demand without widening the queue', () => {
  assert.match(supportPanel, /View private diagnostics/);
  assert.match(supportPanel, /fetchAdminSupportDiagnostics\(selected\.reference\)/);
  assert.match(supportPanel, /Accepted by email service \(delivery not confirmed\)/);
  assert.match(cloudApi, /fetchAdminSupportDiagnostics[\s\S]*encodeURIComponent\(reference\)/);
  assert.match(proxy, /support\/reports\/:reference\/diagnostics[\s\S]*encodeURIComponent/);
  assert.match(supportDiagnosticsRoute, /getAuthUser\(req\)/);
  assert.match(supportDiagnosticsRoute, /isAdminEmail\(user\.email\)/);
  assert.match(supportDiagnosticsRoute, /isValidReportReference\(reference\)/);
  assert.match(supportDiagnosticsRoute, /versionedSupportDiagnostics\(run\.raw_log_sanitized/);
  assert.match(supportDiagnosticsRoute, /\.eq\('user_id', report\.user_id\)/,
    'linked and recovered logs must remain scoped to the reporting account');
  assert.doesNotMatch(supportPanel, /contact_email|user_id|bot_run_id|log_reference/,
    'the UI must not receive identity or raw diagnostic pointers');
});

test('the full projection is still available to the web admin', () => {
  assert.match(supportHelpers, /export const ADMIN_REPORT_COLUMNS =[\s\S]*?user_id/);
  assert.match(supportHelpers, /export const ADMIN_REPORT_COLUMNS =[\s\S]*?contact_email/);
});
