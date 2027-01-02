import SiteNav from '@/components/SiteNav';

export const metadata = { title: 'Privacy Policy — StatfloBot' };

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mb-10">
      <h2 className="text-lg font-semibold text-white mb-3">{title}</h2>
      <div className="text-sm leading-relaxed space-y-3" style={{ color: '#94a3b8' }}>
        {children}
      </div>
    </div>
  );
}

export default function PrivacyPage() {
  return (
    <div className="min-h-screen" style={{ background: 'var(--bg)' }}>
      <SiteNav />

      <main className="max-w-3xl mx-auto px-6 pt-20 pb-24">
        <div className="mb-12">
          <p className="text-xs font-medium tracking-widest uppercase mb-3" style={{ color: '#4c1d95' }}>Legal</p>
          <h1 className="text-3xl font-bold text-white mb-2">Privacy Policy</h1>
          <p className="text-sm" style={{ color: '#475569' }}>Last updated: January 2027</p>
        </div>

        <div
          className="rounded-2xl p-8 border"
          style={{ background: 'rgba(13,10,25,0.6)', borderColor: 'rgba(255,255,255,0.07)' }}
        >

          <Section title="How StatfloBot Works">
            <p>
              StatfloBot is a local desktop application. The core automation — navigating Statflo and
              sending messages — runs entirely on your machine. Your Statflo session stays inside the
              embedded app window and does not pass through any StatfloBot servers.
            </p>
          </Section>

          <Section title="Credentials & Login">
            <p>
              You sign into Statflo and Okta directly through the embedded browser inside the app —
              the same way you normally would. Your Statflo and Okta passwords are not part of run
              reports. To verify access, we associate your Statflo account identifier (such as your
              username) with your StatfloBot license.
            </p>
          </Section>

          <Section title="Account & License Data">
            <p>
              StatfloBot requires a user account to manage licensing and authentication. Account data
              (email address, license status, payment status) is stored securely through our backend
              infrastructure. Payment processing is handled by Stripe — we do not store payment card data.
            </p>
          </Section>

          <Section title="Automatic Run History & Diagnostics">
            <p>
              StatfloBot automatically uploads a run summary and a sanitized diagnostic excerpt to your
              StatfloBot account, even when you don’t send a support report. This lets you see your
              history across devices. The StatfloBot owner can review the run alongside your account
              name and email to investigate problems and compare performance across app versions.
            </p>
            <p>
              Reports include the run time, app version, operating system, attempt list, run mode,
              outcome counts, skip reasons and the sequence of steps the bot recorded. When a check
              fails, the app may also record which step failed and whether controls such as the message
              box or Send button were found, hidden, disabled or covered.
            </p>
            <p>
              These page checks use predefined labels and positions in the run. They do not include
              Statflo customer names, phone numbers, message text, screenshots, page source, URLs or
              sign-in tokens. Cloud run history is scheduled for removal after 30 days.
            </p>
          </Section>

          <Section title="Optional Support Reports & Feedback">
            <p>
              You can save extra support details for one run at a time. This optional file describes
              the controls the bot looked for, their layout and visibility, and what happened when
              the bot tried to use them. It includes a run reference but no customer messages,
              screenshots or page source. Unlike automatic run history, it stays on your device
              unless you review, download and share it yourself. The app clears the temporary copy
              when you discard it, start another run or quit. Downloaded copies remain until you
              delete them.
            </p>
            <p>
              You choose whether to submit a support report or feedback about skipped contacts.
              Submissions may include your contact details, your own explanation and sanitized
              diagnostics from the run. They can be sent to support by email. Please leave customer
              information, passwords and verification codes out of your notes.
            </p>
            <p>
              Dashboard cleanup removes reports created more than 30 days ago once they are resolved
              or closed. Open reports stay available for follow-up. This cleanup does not remove local
              logs on your device or copies in email.
            </p>
          </Section>

          <Section title="Data We Do Not Sell">
            <p>
              We do not sell, rent, or share your personal data with third parties for marketing purposes.
            </p>
          </Section>

          <Section title="Third-Party Services">
            <p>The following third-party services are used:</p>
            <ul className="list-disc list-inside space-y-1 pl-2">
              <li><strong className="text-slate-300">Stripe</strong> — payment processing</li>
              <li><strong className="text-slate-300">Supabase</strong> — accounts, licenses, run history and support reports</li>
              <li><strong className="text-slate-300">Vercel</strong> — website and backend hosting</li>
              <li><strong className="text-slate-300">Resend</strong> — support email delivery</li>
            </ul>
            <p className="mt-3">
              Each of these services has its own privacy policy governing their use of data.
            </p>
          </Section>

          <Section title="Contact">
            <p>
              Privacy questions?{' '}
              <a href="/support" className="underline underline-offset-2 hover:text-white transition-colors">
                Contact support
              </a>.
            </p>
          </Section>

        </div>

        <div className="mt-8 flex flex-wrap gap-x-4 gap-y-1 text-xs justify-center" style={{ color: '#2d2a3e' }}>
          <a href="/terms" className="hover:text-slate-500 transition-colors">Terms</a>
          <a href="/license" className="hover:text-slate-500 transition-colors">License</a>
          <a href="/privacy" className="hover:text-slate-500 transition-colors">Privacy</a>
          <a href="/support" className="hover:text-slate-500 transition-colors">Support</a>
        </div>
      </main>
    </div>
  );
}
