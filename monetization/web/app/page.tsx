import { getPricingWindow } from '@/lib/pricing';
import { getReferralRewardTiers, REFERRAL_REWARD_CAP_PERCENT } from '@/lib/referrals';
import { formatCents } from '@/lib/referralAutoPayoutPolicy';
import PricingCard from '@/components/PricingCard';
import EarlyBirdSpots from '@/components/EarlyBirdSpots';
import SiteNav from '@/components/SiteNav';
import FeatureCarousel from '@/components/FeatureCarousel';
import Image from 'next/image';
import { Zap, ChevronDown, MousePointerClick, MonitorDot, FileText, Gift, ArrowRight } from 'lucide-react';

export const dynamic = 'force-dynamic';

export default async function LandingPage({
  searchParams,
}: {
  searchParams: Promise<{ checkout?: string }>;
}) {
  const resolvedSearchParams = await searchParams;
  const pricing = await getPricingWindow();
  const rewardTiers = getReferralRewardTiers(pricing.lifetime_plan_code);
  const canceledCheckout = resolvedSearchParams.checkout === 'canceled';

  return (
    <div className="min-h-screen" style={{ background: 'var(--bg)' }}>
      <SiteNav />

      <main>

        {/* ── Hero ──────────────────────────────────────────────────────────── */}
        <section className="max-w-6xl mx-auto px-6 pt-24 pb-14 text-center">
          <div
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium mb-6 border"
            style={{ background: 'rgba(124,58,237,0.1)', borderColor: 'rgba(124,58,237,0.3)', color: '#a78bfa' }}
          >
            <Zap size={12} />
            Built for Statflo outreach reps
          </div>

          <h1 className="text-4xl sm:text-5xl font-bold text-white mb-5 leading-tight tracking-tight">
            Stop doing repetitive{' '}
            <span
              className="bg-clip-text text-transparent"
              style={{ backgroundImage: 'linear-gradient(135deg, #7c3aed, #818cf8)' }}
            >
              Statflo outreach yourself.
            </span>
          </h1>

          <p className="text-lg max-w-xl mx-auto mb-8 leading-relaxed" style={{ color: '#94a3b8' }}>
            Run 1st, 2nd, and 3rd attempt outreach from a single app. Keep your existing Statflo
            login, reuse saved messaging, and stay in control of every run.
          </p>

          <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
            <a
              href="/auth/sign-up"
              className="px-6 py-3 rounded-xl text-white font-semibold text-sm transition-all hover:opacity-90"
              style={{ background: 'linear-gradient(135deg, #6366f1, #818cf8)', boxShadow: '0 0 24px rgba(99,102,241,0.25)' }}
            >
              Get Started
            </a>
            <a
              href="#how-it-works"
              className="px-6 py-3 rounded-xl text-sm font-medium transition-all border"
              style={{ background: 'transparent', color: '#94a3b8', borderColor: 'rgba(255,255,255,0.1)' }}
            >
              See How It Works
            </a>
          </div>
          <a href="#referrals" className="inline-flex items-center gap-2 mt-6 text-sm font-medium text-violet-300 hover:text-white">
            <Gift size={16} aria-hidden /> See Lifetime referral rates <ArrowRight size={15} aria-hidden />
          </a>
        </section>

        {/* ── Product Preview ───────────────────────────────────────────────── */}
        <section className="max-w-5xl mx-auto px-6 pb-24">
          <p className="text-center text-xs font-medium tracking-widest uppercase mb-4" style={{ color: '#334155' }}>
            What you actually use
          </p>
          <div
            className="rounded-2xl border overflow-hidden"
            style={{
              borderColor: 'rgba(124,58,237,0.2)',
              background: 'rgba(13,13,20,0.8)',
              boxShadow: '0 0 60px rgba(124,58,237,0.08), 0 1px 3px rgba(0,0,0,0.5)',
            }}
          >
            {/* v=2 busts Vercel's image optimization cache after screenshot update */}
            <Image
              src="/app-preview.png?v=2"
              alt="StatfloBot showing the embedded Statflo browser, run controls on the left, and live bot status"
              width={3418}
              height={2016}
              className="w-full h-auto block"
              priority
              unoptimized
            />
            <div
              className="px-6 py-4 border-t text-center"
              style={{ borderColor: 'rgba(255,255,255,0.05)', background: 'rgba(0,0,0,0.3)' }}
            >
              <p className="text-sm" style={{ color: '#475569' }}>
                Pick an attempt, start the run, log into Statflo, and monitor everything from one app window.
              </p>
            </div>
          </div>
        </section>

        {/* ── How It Works ──────────────────────────────────────────────────── */}
        <section id="how-it-works" className="max-w-6xl mx-auto px-6 pb-28">
          <div className="text-center mb-14">
            <p className="text-xs font-medium tracking-widest uppercase mb-3" style={{ color: '#4c1d95' }}>Process</p>
            <h2 className="text-3xl font-bold text-white">How it works</h2>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {[
              {
                step: '01',
                icon: <FileText size={16} />,
                title: 'Pick your attempt',
                body: 'Choose 1st, 2nd, or 3rd attempt and confirm your saved message.',
              },
              {
                step: '02',
                icon: <Zap size={16} />,
                title: 'Launch the run',
                body: 'Start the bot from the dashboard. It opens the embedded Statflo browser.',
              },
              {
                step: '03',
                icon: <MonitorDot size={16} />,
                title: 'Log in',
                body: 'Sign into Statflo/Okta normally when prompted.',
              },
              {
                step: '04',
                icon: <MousePointerClick size={16} />,
                title: 'Watch or stop anytime',
                body: 'Monitor the run from the dashboard and stop it anytime.',
              },
            ].map(({ step, icon, title, body }, i) => (
              <div
                key={step}
                className="rounded-2xl p-5 border flex flex-col gap-4 relative overflow-hidden"
                style={{
                  background: 'rgba(15,12,28,0.6)',
                  borderColor: 'rgba(124,58,237,0.15)',
                  backdropFilter: 'blur(8px)',
                }}
              >
                {/* connector line */}
                {i < 3 && (
                  <div
                    className="absolute top-7 -right-px hidden lg:block"
                    style={{ width: '100%', height: 1, background: 'linear-gradient(90deg, rgba(124,58,237,0.2), transparent)', left: '60%' }}
                  />
                )}
                <div className="flex items-start justify-between">
                  <div
                    className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0"
                    style={{ background: 'rgba(124,58,237,0.15)', border: '1px solid rgba(124,58,237,0.25)', color: '#a78bfa' }}
                  >
                    {icon}
                  </div>
                  <span className="text-2xl font-black leading-none" style={{ color: 'rgba(124,58,237,0.15)', letterSpacing: '-0.05em' }}>
                    {step}
                  </span>
                </div>
                <div>
                  <h3 className="text-white font-semibold text-sm mb-1.5">{title}</h3>
                  <p className="text-sm leading-relaxed" style={{ color: '#64748b' }}>{body}</p>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* ── Feature Carousel ─────────────────────────────────────────────── */}
        <section className="max-w-6xl mx-auto px-6 pb-28">
          <div className="text-center mb-14">
            <p className="text-xs font-medium tracking-widest uppercase mb-3" style={{ color: '#4c1d95' }}>Capabilities</p>
            <h2 className="text-3xl font-bold text-white mb-3">Built around real Statflo work</h2>
            <p className="text-sm max-w-md mx-auto" style={{ color: '#475569' }}>
              Every feature exists because a rep needed it.
            </p>
          </div>
          <FeatureCarousel />
        </section>

        {/* ── Lifetime Referral Rewards ───────────────────────────────────── */}
        <section id="referrals" aria-labelledby="referrals-heading" className="max-w-6xl mx-auto px-6 pb-28 scroll-mt-24">
          <div
            className="rounded-3xl border p-6 sm:p-10 grid lg:grid-cols-2 gap-8 lg:gap-12 items-center"
            style={{ background: 'linear-gradient(145deg, rgba(76,29,149,0.20), rgba(15,12,28,0.72))', borderColor: 'rgba(124,58,237,0.28)' }}
          >
            <div>
              <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-widest mb-3 text-violet-300">
                <Gift size={16} aria-hidden /> Lifetime Referral Rewards
              </p>
              <h2 id="referrals-heading" className="text-3xl font-bold text-white mb-3">Know a rep who could use StatfloBot?</h2>
              <p className="text-sm leading-relaxed text-slate-300">
                Lifetime members can earn a reward when a new customer buys Lifetime. Sharing is completely optional.
                Referrals are never required to keep Lifetime access or features.
              </p>
              <ol className="mt-5 space-y-3 list-decimal pl-5 text-sm leading-relaxed text-slate-300 marker:text-violet-300">
                <li><strong className="text-white">Share your link or code.</strong> Find it in Account → Referral Rewards in the app or on your web dashboard.</li>
                <li><strong className="text-white">They apply the code before checkout.</strong> Their first paid plan must be Lifetime. Previous Monthly or Lifetime buyers and self-referrals don’t qualify. The code doesn’t discount their price.</li>
                <li><strong className="text-white">Track rewards privately.</strong> See your exact active rate and next milestone, then follow each reward through the 30-day hold and automatic bank deposit checks. Buyer details stay private.</li>
              </ol>
            </div>
            <div>
              <div className="rounded-2xl border border-violet-400/20 bg-black/20 p-5 sm:p-6">
                <h3 className="text-lg font-semibold text-white">Current reward rates</h3>
                <p className="mt-1 text-sm text-violet-300">{pricing.lifetime_plan_name} · {formatCents(pricing.lifetime_price_cents)}</p>
                <dl className="my-4 divide-y divide-white/10">
                  {rewardTiers.map(tier => (
                    <div key={tier.min} className="flex flex-wrap items-center justify-between gap-2 py-3">
                      <dt className="text-sm text-slate-300">Qualified referrals {Number.isFinite(tier.max) ? `${tier.min}–${tier.max}` : `${tier.min}+`}</dt>
                      <dd className="text-xl font-bold tabular-nums text-white">{formatCents(tier.cents)} <span className="text-xs font-normal text-slate-400">each</span></dd>
                    </div>
                  ))}
                </dl>
                <p className="text-xs leading-relaxed text-slate-400">
                  Each reward is capped at {REFERRAL_REWARD_CAP_PERCENT}% of the net product price. Earlier rewards keep their original amounts, including those earned at early-adopter rates. Refunds and chargebacks reverse rewards and reduce your qualified count.
                </p>
                <p className="mt-2 text-xs leading-relaxed text-slate-400">
                  Deposits require a connected bank, the minimum available balance, program funds and approval checks. The end of the hold is not a deposit date.
                </p>
              </div>
              <div className="mt-5 flex flex-wrap items-center gap-4 text-sm">
                <a href="#pricing" className="px-5 py-2.5 rounded-xl font-semibold bg-violet-600 hover:bg-violet-500 text-white">See Lifetime options</a>
                <a href="/terms" className="text-violet-300 underline underline-offset-4 hover:text-white">Referral Program terms</a>
              </div>
            </div>
          </div>
        </section>

        {/* ── Pricing ───────────────────────────────────────────────────────── */}
        <section id="pricing" className="max-w-6xl mx-auto px-6 pb-24 scroll-mt-24">
          {canceledCheckout && (
            <p className="text-center text-sm mb-8" style={{ color: '#94a3b8' }}>
              Checkout was canceled — no charge was made.
            </p>
          )}

          <div className="text-center mb-12">
            <p className="text-xs font-medium tracking-widest uppercase mb-3" style={{ color: '#4c1d95' }}>Pricing</p>
            <h2 className="text-3xl font-bold text-white mb-3">Choose your plan</h2>
            <p className="max-w-md mx-auto text-sm" style={{ color: '#64748b' }}>
              Monthly if you want to try it. Lifetime if you know you&apos;ll use it.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 max-w-3xl mx-auto">
            <PricingCard
              planCode="monthly"
              name="Monthly"
              subtitle="Best for trying StatfloBot"
              priceCents={pricing.monthly_price_cents}
              billingType="monthly"
              features={[
                'Full 1st / 2nd / 3rd Attempt automation',
                'Saved message templates',
                'Recent run logs',
                'Cancel any time',
              ]}
            />
            <div>
              <PricingCard
                planCode={pricing.lifetime_plan_code}
                name={pricing.lifetime_plan_name}
                subtitle="Never pay monthly again"
                priceCents={pricing.lifetime_price_cents}
                originalPriceCents={pricing.isEarlyAdopter ? 10000 : undefined}
                billingType="lifetime"
                featured
                badge={pricing.isEarlyAdopter ? 'Early adopter pricing' : 'Best value'}
                features={[
                  'Everything in Monthly',
                  'One-time payment — lifetime access',
                  'All future updates included',
                  'Exclusive Everyone Mode included',
                  'Lifetime Referral Rewards included',
                ]}
                note="Everyone Mode messages every eligible line on a client — exclusive to Lifetime."
              />
              {pricing.isEarlyAdopter && <EarlyBirdSpots initialData={pricing.earlyBird} />}
            </div>
          </div>

        </section>

        {/* ── FAQ ───────────────────────────────────────────────────────────── */}
        <section className="max-w-2xl mx-auto px-6 pt-4 pb-16">
          <div className="text-center mb-12">
            <p className="text-xs font-medium tracking-widest uppercase mb-3" style={{ color: '#4c1d95' }}>FAQ</p>
            <h2 className="text-3xl font-bold text-white">Questions</h2>
          </div>

          <div className="flex flex-col gap-1.5">
            {[
              {
                q: 'Does this use my existing Statflo login?',
                a: 'Yes — same credentials, same Okta flow, just inside a dedicated app window. Nothing changes about how you sign in.',
              },
              {
                q: 'Do I need technical experience?',
                a: "No. Download the installer, sign into StatfloBot, and it's ready to use.",
              },
              {
                q: 'Can I stop a run mid-session?',
                a: "Yes. There's a Stop button on the main screen. It stops immediately.",
              },
              {
                q: 'Does this run in a browser or a separate app?',
                a: "It's a desktop app with Statflo running inside it — not a browser extension, not a tab. Your Statflo session stays inside the app window.",
              },
              {
                q: 'Can I customize 2nd and 3rd attempt messages?',
                a: "Yes. Write them once and they're saved. Edit them any time from the same screen.",
              },
              {
                q: 'What happens if something errors?',
                a: "The app keeps a log of recent runs. If something looks off, you can pull a quick report or reach out to support.",
              },
              {
                q: 'Is it cloud hosted?',
                a: "No. It runs locally on your Mac or PC. Your Statflo credentials never leave your machine.",
              },
              {
                q: 'Are updates included?',
                a: 'Yes, while your subscription is active. Lifetime plan includes all future updates.',
              },
              {
                q: 'How does the Lifetime referral program work?',
                a: <>In Account → Referral Rewards, Lifetime members can create a code, copy a share link, and track referrals and payouts. A new customer must apply the code before starting Lifetime checkout. See the <a className="text-violet-300 underline" href="#referrals">current reward rates</a>.</>,
              },
              {
                q: 'Will StatfloBot work forever?',
                a: "StatfloBot is built to be maintained and improved for the long term. That said, it relies on third-party platforms — Statflo and its authentication systems — that can change independently. Updates are provided on a best-effort basis, and significant platform changes or access restrictions can affect compatibility or update timelines. The built-in log and report tools are there specifically to help diagnose issues and support ongoing maintenance. The goal is to keep StatfloBot running and improving for as long as reasonably possible.",
              },
            ].map(({ q, a }) => (
              <details
                key={q}
                className="group rounded-xl border overflow-hidden"
                style={{ borderColor: 'rgba(255,255,255,0.07)' }}
              >
                <summary
                  className="flex items-center justify-between px-5 py-4 cursor-pointer text-sm font-medium text-white list-none [&::-webkit-details-marker]:hidden transition-colors"
                  style={{ background: 'rgba(255,255,255,0.03)' }}
                >
                  <span>{q}</span>
                  <ChevronDown
                    size={15}
                    className="flex-shrink-0 ml-4 transition-transform duration-200 group-open:rotate-180"
                    style={{ color: '#475569' }}
                  />
                </summary>
                <div
                  className="px-5 py-4 text-sm leading-relaxed"
                  style={{ background: 'rgba(0,0,0,0.2)', borderTop: '1px solid rgba(255,255,255,0.06)', color: '#94a3b8' }}
                >
                  {a}
                </div>
              </details>
            ))}
          </div>
        </section>

        {/* ── Footer fine print ─────────────────────────────────────────────── */}
        <div className="max-w-3xl mx-auto px-6 pb-10 text-center">
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs" style={{ color: '#2d2a3e' }}>
            <span>Secure payment via Stripe</span>
            <span aria-hidden>·</span>
            <a href="/terms" className="hover:text-slate-600 transition-colors">Terms</a>
            <span aria-hidden>·</span>
            <a href="/license" className="hover:text-slate-600 transition-colors">License</a>
            <span aria-hidden>·</span>
            <a href="/privacy" className="hover:text-slate-600 transition-colors">Privacy</a>
            <span aria-hidden>·</span>
            <a href="/support" className="hover:text-slate-600 transition-colors">Support</a>
            <span aria-hidden>·</span>
            <a href="/download" className="hover:text-slate-600 transition-colors">Free installer for Mac &amp; Windows</a>
          </div>

          <details className="group mt-5">
            <summary
              className="inline-flex items-center gap-1 cursor-pointer text-xs select-none list-none [&::-webkit-details-marker]:hidden"
              style={{ color: '#1e1b2e' }}
            >
              <span>Platform Compatibility &amp; Support</span>
              <ChevronDown
                size={11}
                className="transition-transform duration-200 group-open:rotate-180"
                style={{ color: '#1e1b2e' }}
              />
            </summary>
            <p
              className="mt-3 text-xs leading-relaxed mx-auto max-w-lg"
              style={{ color: '#2d2a3e' }}
            >
              StatfloBot is a third-party desktop tool that automates workflows within Statflo.
              Like all software that integrates with external platforms, it depends on
              Statflo&apos;s interface and authentication systems remaining consistent.
              Platform updates, authentication changes, or access restrictions may affect compatibility
              or require updates on our end. We maintain StatfloBot on a best-effort basis and aim
              to support it for as long as reasonably possible. Continuous or indefinite operation
              cannot be guaranteed, which is standard for any third-party integration software.
            </p>
          </details>
        </div>

      </main>
    </div>
  );
}
