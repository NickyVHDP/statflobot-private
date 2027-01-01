'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// Release checks run before React/Next are installed. Keep these wiring
// checks dependency-free; tests/referrals.test.js covers the schedule itself.
test('the public reward table uses the same plan as checkout and is reachable from both menus', () => {
  const nav = read('monetization/web/components/SiteNav.tsx');
  const page = read('monetization/web/app/page.tsx');
  assert.equal(nav.match(/href=\{rewardsHref\}/g)?.length, 2);
  assert.match(nav, /=== '\/' \? '#referrals' : '\/#referrals'/, 'keep ?ref= on in-page jumps');
  assert.match(page, /href="#referrals"[\s\S]*id="referrals"/);
  assert.match(page, /getReferralRewardTiers\(pricing\.lifetime_plan_code\)/);
  assert.match(page, /rewardTiers\.map[\s\S]*formatCents\(tier\.cents\)/);
  assert.match(page, /pricing\.isEarlyAdopter && <EarlyBirdSpots/);
});

for (const file of ['monetization/web/components/ReferralPanel.tsx', 'ui/client/src/components/ReferralPanel.jsx']) {
  test(`${file}: customer actions need server eligibility, and sharing needs an active code`, () => {
    const panel = read(file);
    assert.match(panel, /if \(data\.eligible !== true\) return null;[\s\S]*Get my referral code/);
    assert.match(panel, /codeStatus === 'active' \?[\s\S]*handleCopy\(kind\)/);
    assert.match(panel, /await navigator\.clipboard\.writeText[\s\S]*setCopied\(kind\)/);
    assert.doesNotMatch(panel, /thresholdCents === null \? '\$10\.00'/, 'an unset threshold means payouts are paused');
  });

  test(`${file}: recent activity keeps reward amounts and hold dates separate from actual bank payouts`, () => {
    const panel = read(file);
    const activity = panel.slice(panel.indexOf('Recent referrals'));
    assert.match(activity, /referrals\.map[\s\S]*r\.eligibleAt[\s\S]*money\(r\.amountCents\)/);
    assert.doesNotMatch(activity, /currentRateCents|accrualCents|referrals\.slice/);
    assert.match(activity, /Recent payouts[\s\S]*payouts\.map[\s\S]*payout\.created_at/);
    assert.match(activity, /payout\.status === 'paid' && payout\.completed_at/);
    assert.match(activity, /money\(payout\.amount_cents\)/);
    assert.match(panel, /processing:\s*\{ label: 'In transit'/);
    assert.match(panel, /pending:\s*\{ label: 'Queued'/);
    assert.match(panel, /paid:\s*\{ label: 'Sent'/);
    assert.match(panel, /code \|\| hasHistory/, 'historical activity does not depend on having an active code');
    assert.match(panel, /failed:\s*\{ label: 'Failed or returned'/);
  });
}
