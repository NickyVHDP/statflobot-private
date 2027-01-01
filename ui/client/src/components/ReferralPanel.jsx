import { useState, useEffect, useCallback } from 'react';
import { Gift, Copy, Check, Landmark, AlertTriangle, Sparkles, Target } from 'lucide-react';
import ContextualGuideModal from './ContextualGuideModal.jsx';
import { REFERRAL_GUIDE, shouldShowContextualGuide } from '../lib/contextualGuides.js';
import {
  fetchReferralSummary,
  fetchAdminReferrals,
  createReferralCode,
  openReferralBankOnboarding,
} from '../lib/cloudApi';

/**
 * Referral panel for lifetime customers.
 *
 * PRIVACY: referred buyers are never identified here. The server returns only
 * purchase dates and statuses — a referrer does not need to know who bought in
 * order to trust their balance.
 */

const money = (cents) => `${cents < 0 ? '-' : ''}$${(Math.abs(cents ?? 0) / 100).toFixed(2)}`;
const tierRange = (tier) => tier.max === null ? `${tier.min}+` : `${tier.min}–${tier.max}`;

/** Keep in sync with ReferralStatus in monetization/web/lib/referrals.ts. */
const STATUS_COLORS = {
  code_applied:  '#fbbf24', // applied, nothing earned yet
  not_completed: '#94a3b8',
  purchased:     '#94a3b8',
  available:     '#86efac',
  paid:          '#38bdf8',
  reversed:      '#f87171',
};

const PAYOUT_STATUS = {
  pending:    { label: 'Queued', color: '#cbd5e1' },
  processing: { label: 'In transit', color: '#fbbf24' },
  paid:       { label: 'Sent', color: '#7dd3fc' },
  // The member summary reports a bank return as failed, with no provider reason.
  failed:     { label: 'Failed or returned', color: '#fca5a5' },
  canceled:   { label: 'Canceled', color: '#cbd5e1' },
};

const dateLabel = (value) => new Date(value).toLocaleDateString(undefined, {
  month: 'short', day: 'numeric', year: 'numeric',
});

function Card({ title, icon, children }) {
  return (
    <div className="rounded-2xl p-6 border" style={{ background: '#13131f', borderColor: 'rgba(255,255,255,0.07)' }}>
      <div className="flex items-center gap-2 mb-5">
        <span style={{ color: '#818cf8' }}>{icon}</span>
        <h2 className="text-sm font-semibold text-white">{title}</h2>
      </div>
      {children}
    </div>
  );
}

function OwnerRewardsPreview({ data, onRefresh, loading }) {
  const queue = data?.queue ?? [];
  const config = data?.config ?? {};
  const total = (field) => queue.reduce((sum, row) => sum + (Number(row?.[field]) || 0), 0);
  const awaitingPayment = queue.reduce((sum, row) => sum + (Number(row?.awaitingPayment) || 0), 0);
  const activeTiers = config.tiers ?? [];
  const standardTiers = config.standardTiers ?? [];

  return (
    <Card title="Referral Rewards" icon={<Gift size={16} />}>
      <div className="rounded-xl px-4 py-3 mb-4" style={{ background: 'rgba(99,102,241,0.08)', border: '1px solid rgba(129,140,248,0.2)' }}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold mb-1" style={{ color: '#c4b5fd' }}>Owner preview</p>
            <p className="text-xs leading-relaxed" style={{ color: '#94a3b8' }}>
              This is the customer Rewards Hub layout filled with real, program-wide totals.
              These amounts are not your personal earnings, and owner accounts never receive a referral code.
            </p>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg text-[11px] font-medium disabled:opacity-50"
            style={{ border: '1px solid rgba(255,255,255,0.09)', color: '#c4b5fd' }}
          >
            {loading ? 'Refreshing…' : 'Refresh totals'}
          </button>
        </div>
      </div>

      <div className="rounded-xl p-4 mb-4" style={{ background: 'rgba(14,165,233,0.06)', border: '1px solid rgba(56,189,248,0.18)' }}>
        <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
          <div>
            <p className="text-[10px] uppercase tracking-widest" style={{ color: '#38bdf8' }}>
              {config.earlyPricing?.active ? 'Early-adopter program' : 'Standard program'}
            </p>
            <p className="text-sm font-semibold text-white mt-1">
              Lifetime is currently {money(config.lifetimePriceCents ?? 0)}
            </p>
          </div>
          {config.earlyPricing?.active && (
            <p className="text-[11px] text-right" style={{ color: '#94a3b8' }}>
              {config.earlyPricing.remaining} of {config.earlyPricing.cap} early spots remain
              {config.earlyPricing.daysRemaining !== null && <> · up to {config.earlyPricing.daysRemaining} days</>}
            </p>
          )}
        </div>

        <p className="text-[11px] mb-2" style={{ color: '#94a3b8' }}>What members currently earn per qualified purchase</p>
        <div className="grid grid-cols-3 gap-2">
          {activeTiers.map((tier) => (
            <div key={`${tier.min}-${tier.max}`} className="rounded-lg p-2 text-center" style={{ background: 'rgba(0,0,0,0.2)' }}>
              <p className="text-[10px]" style={{ color: '#64748b' }}>{tierRange(tier)} qualified</p>
              <p className="text-sm font-semibold" style={{ color: '#c4b5fd' }}>{money(tier.cents)} each</p>
            </div>
          ))}
        </div>

        {config.earlyPricing?.active && standardTiers.length > 0 && (
          <div className="mt-3 pt-3" style={{ borderTop: '1px solid rgba(255,255,255,0.07)' }}>
            <p className="text-[11px] leading-relaxed" style={{ color: '#94a3b8' }}>
              When Lifetime returns to <strong className="text-white">{money(config.standardLifetimePriceCents)}</strong>, new qualifying purchases use the higher schedule:
            </p>
            <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-[11px]" style={{ color: '#86efac' }}>
              {standardTiers.map((tier) => (
                <span key={`${tier.min}-${tier.max}`}>{tierRange(tier)}: {money(tier.cents)} each</span>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
        {[
          { label: 'Total paid to referrers', value: money(total('paidCents')), color: '#38bdf8' },
          { label: 'In transit', value: money(total('processingCents')), color: '#fbbf24' },
          { label: 'Ready to pay', value: money(total('eligibleCents')), color: total('eligibleCents') < 0 ? '#f87171' : '#86efac' },
          { label: `Clearing (${config.holdDays ?? 30}d)`, value: money(total('pendingCents')), color: '#94a3b8' },
        ].map(({ label, value, color }) => (
          <div key={label} className="rounded-xl p-3" style={{ background: 'rgba(0,0,0,0.2)' }}>
            <p className="text-[10px] mb-1" style={{ color: '#475569' }}>{label}</p>
            <p className="text-base font-bold" style={{ color }}>{value}</p>
          </div>
        ))}
      </div>

      <div className="rounded-xl p-4" style={{ background: 'rgba(0,0,0,0.18)', border: '1px solid rgba(255,255,255,0.06)' }}>
        <div className="flex items-center gap-1.5 mb-3">
          <Target size={13} style={{ color: '#a78bfa' }} />
          <p className="text-[10px] uppercase tracking-widest" style={{ color: '#818cf8' }}>Program snapshot</p>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-center">
          <div><p className="text-lg font-bold text-white">{queue.length}</p><p className="text-[10px]" style={{ color: '#64748b' }}>member codes</p></div>
          <div><p className="text-lg font-bold" style={{ color: '#fbbf24' }}>{awaitingPayment}</p><p className="text-[10px]" style={{ color: '#64748b' }}>awaiting purchase</p></div>
          <div><p className="text-lg font-bold" style={{ color: '#f87171' }}>{money(total('reversedCents'))}</p><p className="text-[10px]" style={{ color: '#64748b' }}>reversed</p></div>
          <div><p className="text-lg font-bold" style={{ color: '#c4b5fd' }}>{config.thresholdCents === null ? 'Not set' : money(config.thresholdCents ?? 0)}</p><p className="text-[10px]" style={{ color: '#64748b' }}>payout threshold</p></div>
        </div>
        <p className="text-[10px] leading-relaxed mt-3" style={{ color: '#475569' }}>
          Member and buyer identities stay private in this Account preview. Payout controls remain in the guarded web owner dashboard.
        </p>
      </div>
    </Card>
  );
}

export default function ReferralPanel({ isLifetime, isAdmin }) {
  const [data,     setData]     = useState(null);
  const [loading,  setLoading]  = useState(false);
  const [err,      setErr]      = useState(null);
  const [copied,     setCopied]     = useState(null);
  const [creating,   setCreating]   = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [showGuide,  setShowGuide]  = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setErr(null);
    try {
      setData(await (isAdmin ? fetchAdminReferrals() : fetchReferralSummary()));
    } catch {
      setData(null);
      setErr('Could not load referral rewards.');
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (isLifetime || isAdmin) load();
  }, [isLifetime, isAdmin, load]);

  // Bank setup happens in the system browser, not this window, so the app has
  // no return URL to read. Refreshing on focus is how it picks up the new
  // status when the customer switches back after finishing (or abandoning)
  // Stripe-hosted enrollment.
  useEffect(() => {
    if (!isLifetime && !isAdmin) return;
    const onFocus = () => load();
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isLifetime, isAdmin, load]);

  useEffect(() => {
    if (isLifetime && !isAdmin && data?.eligible === true && shouldShowContextualGuide(REFERRAL_GUIDE.id)) setShowGuide(true);
  }, [data, isLifetime, isAdmin]);

  if (!isLifetime && !isAdmin) return null;
  if (!data) {
    return (
      <Card title="Referral Rewards" icon={<Gift size={16} />}>
        {err && !loading ? (
          <p role="alert" className="text-xs text-slate-400">
            {err} <button type="button" onClick={load} className="underline text-violet-300">Try again</button>
          </p>
        ) : (
          <p className="text-xs text-slate-400">{isAdmin ? 'Loading owner preview…' : 'Loading referrals…'}</p>
        )}
      </Card>
    );
  }
  if (isAdmin) return <OwnerRewardsPreview data={data} onRefresh={load} loading={loading} />;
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
  const inTransit = payouts.some((payout) => payout.status === 'processing');
  const awaitingPayment = referrals.filter((r) => r.status === 'code_applied').length;
  const earlyReleased = referrals.find((r) => !!r.releasedEarlyAt && r.status === 'available');
  const unlockTarget = rewards?.nextUnlockAt ? rewards.nextUnlockAt - 1 : null;
  const nextPosition = (rewards?.netQualifiedCount ?? 0) + 1;
  const currentTier = rewards?.tiers?.find((tier) =>
    nextPosition >= tier.min && (tier.max === null || nextPosition <= tier.max)
  );
  const priorTarget = Math.max(0, (currentTier?.min ?? 1) - 1);
  const progress = unlockTarget
    ? Math.min(100, Math.max(0, ((rewards.netQualifiedCount - priorTarget) / (unlockTarget - priorTarget)) * 100))
    : 100;
  const activeTiers = rewards?.tiers ?? [];
  const standardTiers = rewards?.standardTiers ?? [];

  async function handleCreate() {
    setCreating(true); setErr(null);
    try {
      await createReferralCode();
      await load();
    } catch (e) {
      setErr(e.message);
    } finally {
      setCreating(false);
    }
  }

  async function handleCopy(kind) {
    const link = `https://statflobot.store/?ref=${encodeURIComponent(code)}`;
    try {
      await navigator.clipboard.writeText(kind === 'link' ? link : code);
      setCopied(kind);
      setErr(null);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setErr('Could not copy automatically. Select and copy the code above.');
    }
  }

  async function handleConnect() {
    setErr(null);
    setConnecting(true);
    // A fresh, single-use Stripe link is minted on every click, so a link
    // that already expired or was used never needs to be reused or retried
    // — the next click always gets a brand-new one.
    try { await openReferralBankOnboarding(); }
    catch (e) { setErr(e.message); }
    finally { setConnecting(false); }
  }

  return (
    <>
    <Card title="Referral Rewards" icon={<Gift size={16} />}>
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
            {activeTiers.map((tier) => (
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
              {standardTiers.map((tier) => (
                <span key={tier.min} className="ml-2 inline-block">{tierRange(tier)}: {money(tier.cents)} each</span>
              ))}
            </p>
          )}
        </div>
      )}
      <button type="button" onClick={() => setShowGuide(true)} className="mb-4 text-xs font-medium text-violet-300">
        How Referral Rewards works
      </button>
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
            (['code', 'link']).map(kind => (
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
          <div className="pt-3" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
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
                  style={{ border: '1px solid rgba(255,255,255,0.09)', color: '#c4b5fd' }}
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
                {' '}Stripe opens in your browser — come back to this app afterward to see your status.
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
                  {referrals.map((r, i) => (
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
                  {payouts.map((payout) => (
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
      {err && <p role="alert" className="text-xs mt-3 text-red-300">{err}</p>}
    </Card>
    {showGuide && (
      <ContextualGuideModal
        guide={REFERRAL_GUIDE}
        onClose={() => setShowGuide(false)}
        onConfirm={() => setShowGuide(false)}
      />
    )}
    </>
  );
}
