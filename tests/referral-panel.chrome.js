'use strict';

// With desktop UI dependencies installed: node --test tests/referral-panel.chrome.js
// Run the actual member panel with synthetic summaries, no cloud or bank access.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { build } = require('../ui/client/node_modules/esbuild');

test('member progress stays cumulative and the referral guide is on demand', async t => {
  const client = path.resolve(__dirname, '../ui/client');
  const bundle = await build({
    stdin: {
      loader: 'jsx', resolveDir: client,
      contents: `
        import { createRoot } from 'react-dom/client';
        import ReferralPanel from './src/components/ReferralPanel.jsx';
        createRoot(document.getElementById('root')).render(<ReferralPanel isLifetime />);
      `,
    },
    bundle: true, write: false, jsx: 'automatic',
    plugins: [{
      name: 'fixture',
      setup(build) {
        build.onResolve({ filter: /lib\/cloudApi$/ }, () => ({ path: 'summary', namespace: 'mock' }));
        build.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: `
            export const fetchReferralSummary = async () => window.summary;
            export function fetchAdminReferrals() { throw Error('owner data'); }
            export function createReferralCode() { throw Error('code creation'); }
            export function openReferralBankOnboarding() { throw Error('bank enrollment'); }
          `,
        }));
      },
    }],
  });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(3000);
  await page.setContent('<div id="root" style="width:414px"></div>');
  const tiers = [{min:1,max:3,cents:1500}, {min:4,max:5,cents:2000}, {min:6,max:null,cents:2500}];
  const sample = {
    eligible: true, code: 'DEMO7K2Q', codeStatus: 'active', holdDays: 30, balance: {},
    referrals: [{ at: '2026-08-28', status: 'paid', amountCents: 1000 }],
  };
  const refresh = page.getByRole('button', { name: 'Refresh rewards' });
  async function render(data) {
    await page.evaluate(value => { window.summary = value; }, data);
    if (await refresh.count()) await refresh.click();
    else await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await refresh.waitFor();
  }
  for (const [count, rate, next, remaining, starts] of [
    [0,15,20,3,4], [2,15,20,1,4], [3,20,25,2,6], [5,25,null,null,null],
    [8,25,null,null,null], [4,20,25,1,6],
  ]) {
    await render({ ...sample, rewards: {
      tiers, netQualifiedCount: count, lifetimeCompletedCount: 8, currentRateCents: rate * 100,
      nextRateCents: next && next * 100, referralsToUnlock: remaining, nextUnlockAt: starts,
      lifetimePriceCents: 10000, capPercent: 40,
    } });
    assert.deepEqual(await page.locator('dd').allTextContents(), [String(count), '$' + rate]);
    const text = await page.locator('body').innerText();
    assert.ok(text.includes(next ? remaining + ' more to unlock $' + next + ' per referral' : 'Top rate unlocked'));
    if (starts) assert.ok(text.includes('starts with referral #' + starts));
    assert.equal(await page.locator('dl + div span:not([class*="bg-white"])').count(), Math.min(count, 5));
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.ok(!text.includes('net product price'));
    assert.ok(text.includes('$10.00'), 'the historical amount is unchanged');
  }
  await page.locator('summary').click();
  assert.match(await page.locator('details').innerText(), /40% of the net product price/);
  await page.getByText('How Referral Rewards works').click();
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await render({ ...sample, codeStatus: 'disabled' });
  assert.equal(await page.getByRole('button', { name: /Copy referral/ }).count(), 0);
  await render({ ...sample, code: null });
  await page.getByRole('button', { name: 'Get my referral code' }).waitFor();
  assert.match(await page.locator('body').innerText(), /progress unavailable/);
});
