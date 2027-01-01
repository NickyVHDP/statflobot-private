'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ReferralTimelineItem } from '@/lib/referralStatus';
import { AlertTriangle, Check, Copy, Gift, Info, Landmark, Sparkles, Target } from 'lucide-react';

/**
 * Referral panel for the web dashboard.
 *
 * Mirrors ui/client/src/components/ReferralPanel.jsx so the site and desktop
 * app present the same program state.
 *
 * PRIVACY: referred buyers are never identified. The summary endpoint returns
 * only purchase dates and statuses — the referrer does not need to know who
 * bought in order to trust their balance.
 */

interface Props {
  /** Only lifetime customers see the panel; admins are excluded from the program. */
  isLifetime: boolean;
  isAdmin:    boolean;
}

const money = (cents: number) => `${cents < 0 ? '-' : ''}$${(Math.abs(cents ?? 0) / 100).toFixed(2)}`;
const tierRange = (tier: any) => tier.max === null ? `${tier.min}+` : `${tier.min}–${tier.max}`;

/** Keep in sync with ReferralStatus in monetization/web/lib/referrals.ts. */
const STATUS_COLORS: Record<string, string> = {
  code_applied:  '#fbbf24', // applied, nothing earned yet
  not_completed: '#94a3b8',
  purchased:     '#94a3b8',
  available:     '#86efac',
  paid:          '#38bdf8',
  reversed:      '#f87171',
};

interface ReferralPayout {
  id: string;
  status: string;
  amount_cents: number;
  created_at: string;
  completed_at: string | null;
}

const PAYOUT_STATUS: Record<string, { label: string; color: string }> = {
  pending:    { label: 'Queued', color: '#cbd5e1' },
  processing: { label: 'In transit', color: '#fbbf24' },
  paid:       { label: 'Sent', color: '#7dd3fc' },
  // The member summary reports a bank return as failed, with no provider reason.
  failed:     { label: 'Failed or returned', color: '#fca5a5' },
  canceled:   { label: 'Canceled', color: '#cbd5e1' },
};

const dateLabel = (value: string) => new Date(value).toLocaleDateString(undefined, {
  month: 'short', day: 'numeric', year: 'numeric',
});

export default function ReferralPanel({ isLifetime, isAdmin }: Props) {
  const [data,     setData]     = useState<any>(null);
  const [loading,  setLoading]  = useState(false);
  const [error,    setError]    = useState<string | null>(null);
  const [copied,     setCopied]     = useState<'link' | 'code' | null>(null);
  const [creating,   setCreating]   = useState(false);
  const [connecting, setConnecting] = useState(false);
  /** Set from ?referralPayout=complete|refresh on the way back from Stripe. */
  const [returnState, setReturnState] = useState<'complete' | 'refresh' | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/referrals/summary');
      if (!res.ok) throw new Error((await res.json()).error ?? `HTTP ${res.status}`);
      setData(await res.json());
      setError(null);
    } catch {
      setData(null);
      setError('Could not load referral rewards.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isLifetime && !isAdmin) load();
  }, [isLifetime, isAdmin, load]);

  // Stripe returns here as ?referralPayout=complete|refresh. Capture it once,
  // then strip it from the URL so it can't reappear on refresh or back-nav.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const status = params.get('referralPayout');
    if (status !== 'complete' && status !== 'refresh') return;
    setReturnState(status);
    params.delete('referralPayout');
    const query = params.toString();
    window.history.replaceState({}, '', window.location.pathname + (query ? `?${query}` : ''));
  }, []);

  // Catches coming back from the Stripe tab after bank setup finished.
  useEffect(() => {
    if (!isLifetime || isAdmin) return;
    const onFocus = () => load();
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isLifetime, isAdmin, load]);

  if (!isLifetime || isAdmin) return null;
  if (!data) {
    return (
      <div id="referral-rewards" className="mt-6 rounded-2xl p-6 border text-xs text-slate-400" style={{ background: 'var(--card)', borderColor: 'var(--border)' }}>
        {error && !loading ? (
          <p role="alert">{error} <button type="button" className="underline text-violet-300" onClick={load}>Try again</button></p>
        ) : 'Loading referrals…'}
      </div>
    );
  }
  if (data.eligible !== true) return null;

  const {
    code, codeStatus, balance, holdDays, thresholdCents,
    referrals = [], payouts = [], payoutsConfigured = false, automaticPayoutsEnabled, rewards,
  } = data;
  const payoutAccount = data.payoutAccount ?? data.connect ?? {};
  const bankReady      = !!payoutAccount.payoutsEnabled;
  const bankNotStarted = !bankReady && (payoutAccount.status ?? 'none') === 'none';
  const bankIncomplete = !bankReady && !bankNotStarted;
  const canConnectBank = !bankReady && payoutsConfigured !== false;

  const hasHistory = referrals.length > 0 || payouts.length > 0 || rewards?.lifetimeCompletedCount > 0;
  const inTransit = payouts.some((payout: ReferralPayout) => payout.status === 'processing');
  const awaitingPayment = referrals.filter((r: ReferralTimelineItem) => r.status === 'code_applied').length;
  const earlyReleased = referrals.find((r: ReferralTimelineItem) => !!r.releasedEarlyAt && r.status === 'available');
  const unlockTarget = rewards?.nextUnlockAt ? rewards.nextUnlockAt - 1 : null;
  const nextPosition = (rewards?.netQualifiedCount ?? 0) + 1;
  const currentTier = rewards?.tiers?.find((tier: any) =>
    nextPosition >= tier.min && (tier.max === null || nextPosition <= tier.max)
  );
  const priorTarget = Math.max(0, (currentTier?.min ?? 1) - 1);
  const progress = unlockTarget
    ? Math.min(100, Math.max(0, ((rewards.netQualifiedCount - priorTarget) / (unlockTarget - priorTarget)) * 100))
    : 100;
  const activeTiers = rewards?.tiers ?? [];
  const standardTiers = rewards?.standardTiers ?? [];

  async function handleCreate() {
    setCreating(true);
    try {
      const res = await fetch('/api/referrals/code', { method: 'POST' });
      if (!res.ok) throw new Error((await res.json()).error ?? 'Could not create a code');
      await load();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setCreating(false);
    }
  }

  async function handleConnect() {
    setError(null);
    setConnecting(true);
    try {
      // A fresh, single-use Stripe link is minted on every click, so a link
      // that already expired or was used never needs to be reused or retried
      // — the next click always gets a brand-new one.
      const res = await fetch('/api/referrals/connect/onboard', { method: 'POST' });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? 'Could not start bank setup. Please try again.');
      window.location.href = body.url;
    } catch (err: any) {
      setError(err.message);
      setConnecting(false);
    }
  }

  async function handleCopy(kind: 'link' | 'code') {
    const link = `${window.location.origin}/?ref=${encodeURIComponent(code)}`;
    try {
      await navigator.clipboard.writeText(kind === 'link' ? link : code);
      setCopied(kind);
      setError(null);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setError('Could not copy automatically. Select and copy the code above.');
    }
  }

  return (
    <div id="referral-rewards" className="mt-6 rounded-2xl p-6 border" style={{ background: 'var(--card)', borderColor: 'var(--border)' }}>
      <div className="flex items-center gap-2 mb-4">
        <Gift size={16} style={{ color: '#818cf8' }} />
        <h2 className="text-sm font-semibold text-white">Referral Rewards</h2>
      </div>
      <div className="flex items-start justify-between gap-3 mb-3">
        <p className="text-xs leading-relaxed text-slate-300">
          <strong className="text-violet-300">Completely optional.</strong> Share with a new customer before Lifetime checkout.
          You never need to refer anyone to keep your Lifetime access or features.
        </p>
        <button type="button" onClick={load} disabled={loading} className="shrink-0 rounded-lg border border-white/10 px-3 py-1.5 text-xs text-violet-300 hover:bg-white/5 disabled:opacity-50">
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
      {rewards && (
        <div className="rounded-xl border border-violet-400/20 bg-violet-500/10 p-4 mb-4">
          <div className="flex flex-wrap justify-between items-start gap-3">
            <div>
              <p className="text-xs text-slate-300 flex gap-1.5 items-center"><Target size={14} aria-hidden /> Next qualified referral · {rewards.earlyPricing?.active ? 'Early rate' : 'Standard rate'}</p>
              <p className="text-2xl font-bold text-white mt-1">{money(rewards?.currentRateCents)}</p>
            </div>
            <div className="sm:text-right">
              <p className="text-sm font-semibold text-violet-300">{rewards.netQualifiedCount} qualified</p>
              <p className="text-xs mt-1 text-slate-300">
                {rewards.nextRateCents
                  ? `${rewards.referralsToUnlock} more to unlock ${money(rewards.nextRateCents)} each`
                  : 'Top rate unlocked'}
              </p>
            </div>
          </div>
          <div className="h-1.5 mt-3 rounded-full overflow-hidden bg-white/10" aria-hidden>
            <div className="h-full rounded-full bg-violet-400" style={{ width: `${progress}%` }} />
          </div>
          <div className="flex flex-wrap gap-2 my-3" aria-label="Reward rates by qualified referral number">
            {activeTiers.map((tier: any) => (
              <span key={tier.min} className={`px-2 py-1 rounded-md text-xs ${tier === currentTier ? 'bg-violet-500/30 text-white' : 'text-slate-300'}`}>
                {tierRange(tier)}: <strong>{money(tier.cents)}</strong> each
              </span>
            ))}
          </div>
          <p className="text-xs text-slate-400 leading-relaxed">
            Lifetime is currently {money(rewards.lifetimePriceCents)}. Rewards already earned are never repriced.
            {' '}Each reward is capped at {rewards.capPercent}% of the net product price.
          </p>
          {rewards.earlyPricing?.active && (
            <p className="text-xs text-slate-300 mt-2 leading-relaxed">
              When early pricing ends or the remaining spots are claimed, new qualifying purchases use these rates:
              {standardTiers.map((tier: any) => (
                <span key={tier.min} className="ml-2 inline-block">{tierRange(tier)}: {money(tier.cents)} each</span>
              ))}
            </p>
          )}
        </div>
      )}
      <details className="mt-2 mb-4 text-xs leading-relaxed">
        <summary className="text-violet-300 cursor-pointer">How Referral Rewards works</summary>
        <p className="mt-2 text-slate-300">A new customer must apply your code before Lifetime checkout. Only paid, qualifying Lifetime purchases earn rewards. Monthly purchases and self-referrals don’t count. Rewards normally clear after {holdDays} days. Refunds and chargebacks reverse rewards.</p>
        <a className="underline text-violet-300" href="/terms">Referral Program terms</a>
      </details>
      {!code ? (
        <button type="button" onClick={handleCreate} disabled={creating}
          className="block mb-4 px-4 py-2 rounded-xl text-sm font-medium bg-violet-600 text-white hover:bg-violet-500 disabled:opacity-50">
          {creating ? 'Creating…' : 'Get my referral code'}
        </button>
      ) : (
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <div className="mr-auto">
            <p className="text-xs text-slate-400 mb-1">Your referral code</p>
            <code className="text-sm tracking-widest text-violet-300 select-all">{code}</code>
          </div>
          {codeStatus === 'active' ? (
            (['code', 'link'] as const).map(kind => (
              <button type="button" key={kind} onClick={() => handleCopy(kind)} aria-live="polite"
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-white/10 text-xs font-medium text-violet-300 hover:bg-white/5">
                {copied === kind ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
                {copied === kind ? 'Copied' : 'Copy'} {kind}
              </button>
            ))
          ) : (
            <p className="text-xs text-red-300">This code is disabled. Contact support if you think this is a mistake.</p>
          )}
        </div>
      )}

      {(code || hasHistory) && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mb-4">
            {[
              { label: `Clearing (${holdDays}d)`, value: money(balance.pendingCents), color: '#cbd5e1' },
              { label: 'Available', value: money(balance.eligibleCents), color: balance.isNegative ? '#f87171' : '#86efac' },
              { label: 'In transit', value: money(balance.processingCents ?? 0), color: '#fbbf24' },
              { label: 'Sent', value: money(balance.paidCents), color: '#7dd3fc' },
            ].map(({ label, value, color }) => (
              <div key={label} className="rounded-xl p-3 bg-black/20">
                <p className="text-xs mb-1 text-slate-400">{label}</p>
                <p className="text-base font-bold tabular-nums break-words" style={{ color }}>{value}</p>
              </div>
            ))}
          </div>

          {earlyReleased && (
            <div
              className="flex gap-2 rounded-xl px-3 py-2.5 mb-4 text-xs leading-relaxed"
              style={{ background: 'rgba(134,239,172,0.08)', border: '1px solid rgba(134,239,172,0.22)', color: '#bbf7d0' }}
            >
              <Sparkles size={13} className="flex-shrink-0 mt-0.5" />
              <span>
                The StatfloBot owner approved your {money(earlyReleased.amountCents)} reward for early payout instead of the remaining 30-day wait.
                {canConnectBank && ' Complete the secure Stripe bank setup below.'}
                {' '}Normal payout checks still apply.
              </span>
            </div>
          )}

          {balance.isNegative && (
            <div
              className="flex gap-2 rounded-xl px-3 py-2.5 mb-4 text-xs leading-relaxed"
              style={{ background: 'rgba(248,113,113,0.1)', border: '1px solid rgba(248,113,113,0.25)', color: '#fca5a5' }}
            >
              <AlertTriangle size={13} className="flex-shrink-0 mt-0.5" />
              <span>
                A referred payment changed after its reward was paid. Future referral rewards will first bring this balance back to zero before another payout can be sent.
              </span>
            </div>
          )}

          {/* Bank deposit — Stripe-hosted enrollment. Automatic sending remains
              subject to the server-side hold, funding, bank-readiness and
              safety controls shown below. */}
          <div className="pt-3" style={{ borderTop: '1px solid var(--border)' }}>
            {returnState && (bankReady || canConnectBank) && (
              <div
                className="flex gap-2 rounded-xl px-3 py-2.5 mb-3 text-xs leading-relaxed"
                style={{ background: 'rgba(129,140,248,0.1)', border: '1px solid rgba(129,140,248,0.25)', color: '#c4b5fd' }}
              >
                <Info size={13} className="flex-shrink-0 mt-0.5" />
                <span>
                  {bankReady
                    ? "You're back from Stripe — bank deposit ready."
                    : returnState === 'complete'
                      ? 'Bank setup can take a minute to confirm. Refresh your rewards to check again.'
                      : 'Bank setup wasn’t finished. Use the button below to resume.'}
                </span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Landmark size={14} style={{ color: bankReady ? '#86efac' : '#64748b' }} />
                <span className="text-xs" style={{ color: '#94a3b8' }}>
                  {bankReady
                    ? 'Bank deposit ready'
                    : bankIncomplete
                      ? 'Bank setup incomplete'
                      : 'Bank deposit not connected'}
                </span>
              </div>
              {canConnectBank && (
                <button
                  onClick={handleConnect}
                  disabled={connecting}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                  style={{ border: '1px solid var(--border)', color: '#c4b5fd' }}
                >
                  {connecting ? 'Opening Stripe…' : bankIncomplete ? 'Finish bank setup' : 'Connect bank securely'}
                </button>
              )}
            </div>

            {canConnectBank && (
              <p className="text-xs mt-2 leading-relaxed text-slate-400">
                Stripe securely collects your bank details for direct deposit — StatfloBot never
                sees or stores your bank account or routing numbers. Setup is normally one-time.
                {automaticPayoutsEnabled && thresholdCents != null
                  ? ' Eligible rewards are checked for automatic bank deposit each day after the 30-day hold.'
                  : ' Rewards remain tracked here.'}
              </p>
            )}
          </div>

          <p className="text-xs mt-2 text-slate-400 leading-relaxed">
            {payoutsConfigured === false
              ? 'Rewards are tracked here while bank payouts are unavailable.'
              : thresholdCents == null
                ? 'Rewards are tracked here. Payouts are paused until the minimum balance is set.'
                : automaticPayoutsEnabled
                  ? `Available balances of ${money(thresholdCents)} or more are scheduled for automatic bank deposit when your bank is ready and program funds are available. Payouts are checked daily and may be paused for review.`
                  : 'Your eligible rewards remain visible here while automatic bank deposits are disabled.'}
          </p>

          {inTransit ? (
            <p className="mt-2 text-xs text-amber-300">A payout is in transit. Refresh to check its latest status.</p>
          ) : balance.processingCents > 0 && (
            <p className="mt-2 text-xs text-amber-300">Payout status may have changed. Refresh to update your balances.</p>
          )}

          <div className="mt-5 grid md:grid-cols-2 gap-5 text-xs leading-relaxed">
            <section className="min-w-0">
              <h3 className="font-semibold text-sm text-white">Recent referrals</h3>
              <p className="mt-1 mb-2 text-slate-400">
                Referred customers are never identified. A code applied at checkout earns nothing until that purchase is paid for.
              </p>
              {awaitingPayment > 0 && <p className="mb-2 text-amber-300">{awaitingPayment} awaiting payment</p>}
              {referrals.length === 0 ? (
                <p className="text-slate-300">No activity yet. Checkouts using your code will appear here.</p>
              ) : (
                <ul className="max-h-64 overflow-y-auto divide-y divide-white/10" tabIndex={0} aria-label="Recent referrals">
                  {referrals.map((r: ReferralTimelineItem, i: number) => (
                    <li key={`${r.at}-${i}`} className="py-2 pr-2 flex justify-between gap-3">
                      <div>
                        <p className="font-medium" style={{ color: STATUS_COLORS[r.status] ?? '#cbd5e1' }}>
                          {r.status === 'reversed' ? 'Reversed' : r.status === 'available' ? 'Cleared' : r.status === 'paid' ? 'Paid (estimated match)' : r.label}
                        </p>
                        <p className="text-slate-400">
                          {dateLabel(r.at)}
                          {r.status === 'purchased' && r.eligibleAt && <> · Hold ends {dateLabel(r.eligibleAt)}</>}
                          {r.releasedEarlyAt && r.status !== 'reversed' && <> · Approved early {dateLabel(r.releasedEarlyAt)}</>}
                        </p>
                      </div>
                      <strong className="text-slate-200 tabular-nums">
                        {r.amountCents == null ? '—' : money(r.amountCents)}
                      </strong>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="min-w-0">
              <h3 className="font-semibold text-sm text-white">Recent payouts</h3>
              <p className="mt-1 mb-2 text-slate-400">
                One payout can cover several rewards. Paid matches use the oldest cleared rewards first. Sent means Stripe posted the payment, not that your bank has credited it.
              </p>
              {payouts.length === 0 ? (
                <p className="text-slate-300">No payouts yet. Bank deposits will appear here when started.</p>
              ) : (
                <ul className="max-h-64 overflow-y-auto divide-y divide-white/10" tabIndex={0} aria-label="Recent payouts">
                  {payouts.map((payout: ReferralPayout) => (
                    <li key={payout.id} className="py-2 pr-2 flex justify-between gap-3">
                      <div>
                        <p className="font-medium" style={{ color: PAYOUT_STATUS[payout.status]?.color ?? '#cbd5e1' }}>
                          {PAYOUT_STATUS[payout.status]?.label ?? 'Status unavailable'}
                        </p>
                        <p className="text-slate-400">
                          Started {dateLabel(payout.created_at)}
                          {payout.status === 'paid' && payout.completed_at && <> · Sent {dateLabel(payout.completed_at)}</>}
                          {payout.status === 'failed' && payout.completed_at && <> · Updated {dateLabel(payout.completed_at)}</>}
                        </p>
                      </div>
                      <strong className="text-slate-200 tabular-nums">{money(payout.amount_cents)}</strong>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </>
      )}
      {error && <p role="alert" className="text-xs mt-3 text-red-300">{error}</p>}
    </div>
  );
}
