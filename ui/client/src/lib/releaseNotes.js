// Customer-facing release notes live with the app so every signed desktop
// build can explain its own changes, even before the network is available.
// Add an entry only when a release changes something a customer can see or use.
export const RELEASE_NOTES = {
  '1.5.99': {
    customerFacing: true,
    title: 'A note from the creator',
    intro: 'I’m sorry StatfloBot has been less reliable lately. I know how frustrating it is to start a run and see no messages sent. I’m working on fixes, but I no longer have direct access to Statflo, so I can’t always reproduce what you’re seeing.',
    changes: [
      {
        title: 'Would you be willing to help me test?',
        description: 'If your organization can provide an approved test account or arrange a screen share using test data, please reach out at statflobot.store/support. Seeing the issue firsthand could help me verify a fix and get it to you sooner.',
      },
    ],
    action: 'Please don’t share passwords, sign-in codes or customer information. Thank you for your patience and support.',
  },
  '1.5.97': {
    customerFacing: true,
    title: 'A skip doesn’t mean your run failed',
    intro: 'I’m working to give every skip, Do Not Contact (DNC) result and failure a clear reason. Here’s how to read your run summary.',
    changes: [
      {
        title: 'Safe skip',
        description: 'When Statflo says a number was messaged recently, StatfloBot skips that line to avoid sending another text too soon.',
      },
      {
        title: 'Account-wide DNC',
        description: 'When every line has a confirmed text opt-out and Statflo confirms the account-wide DNC was saved, that’s a successful outcome, not an error.',
      },
      {
        title: 'Failed run',
        description: 'A problem prevented the run from finishing or every contact attempt failed. Check the summary before retrying, since some messages may already have been sent.',
      },
    ],
    action: 'If a result needs review, check the contact’s conversation or activity in Statflo before trying again.',
  },
  '1.5.93': {
    customerFacing: true,
    title: 'More precise run diagnostics',
    intro: 'If a step fails, StatfloBot can now report whether a control was missing, hidden or blocked. These checks are included in automatic run history to help us make targeted fixes. They don’t capture customer details, messages or screenshots. Sending a support report is still optional.',
    changes: [],
  },
  '1.5.92': {
    customerFacing: true,
    title: 'Better diagnostics for more reliable runs',
    intro: 'We’ve improved how StatfloBot records what happens during a run. If performance drops or a run stops unexpectedly, these details help us pinpoint the problem and make more targeted fixes.',
    changes: [],
  },
  '1.5.90': {
    customerFacing: true,
    title: 'Clearer run summaries and safer sending',
    intro: 'Run summaries now separate Statflo restrictions from problems loading a page or finding a message box.',
    changes: [
      {
        title: 'A final check before Send',
        description: 'StatfloBot waits for the message controls to load and checks the conversation again before clicking Send. A missing button or a recent message is not treated as an opt-out.',
      },
      {
        title: 'More useful support reports',
        description: 'When a run stops early, reports include more detail about where it stopped. You can still add a note about what you saw.',
      },
      {
        title: 'Lifetime referral progress',
        description: 'Open Referral Rewards to see your tier, progress toward the next reward rate, and payout status.',
      },
    ],
    action: 'If a send is marked uncertain, check the conversation in Statflo before retrying.',
  },
  '1.5.89': {
    customerFacing: true,
    title: 'Help us understand skipped contacts',
    intro: 'Certain run summaries now include a short, optional form to help us understand why contacts were skipped.',
    changes: [
      {
        title: 'A quick question after certain runs',
        description: 'Tell us whether Statflo showed a notice asking you to wait before messaging again. This helps distinguish a possible StatfloBot issue from Statflo preventing a repeat message to a recently contacted number.',
      },
      {
        title: 'Add what you noticed',
        description: 'Choose an answer, including “I’m not sure,” and optionally add a short explanation. Your feedback is attached privately to that exact run so support can investigate.',
      },
    ],
    action: 'The form is optional. Cooldown, do-not-contact, and duplicate-message protections are unchanged. Please leave customer names, numbers, and message contents out of your note.',
  },
  '1.5.88': {
    customerFacing: true,
    audience: 'admin',
    title: 'A cleaner owner dashboard',
    intro: 'Keep current support work and outstanding referral payouts in focus, with historical records available when you need them.',
    changes: [
      {
        title: 'Support starts with the last 30 days',
        description: 'Customer Support Reports now opens to recent reports. Choose Older reports to review earlier requests without deleting them or notifying anyone.',
      },
      {
        title: 'Completed payouts leave the active queue',
        description: 'Payout controls show only clearing, eligible, or in-transit rewards. Who referred whom shows Completed after Stripe posts the payout; receiving-bank availability may take longer.',
      },
    ],
    action: 'Open Admin to review active work. Completed referral records remain in the ledger, and payment rules have not changed.',
  },
  '1.5.86': {
    customerFacing: true,
    title: 'A quick note from the creator',
    intro: 'Hey everyone! Just a reminder that if you have issues with StatfloBot, send your failed runs to me so I can do my best to fix them. A small explanation as to what happened helps too. Other than that, thanks for the support and stack some vaps ;)',
    changes: [
      {
        title: 'Tell me what you saw',
        description: 'After a failed run, choose Review & Send Report and add an optional note about what happened. Your run details are attached privately, and you can also report an older run from History.',
      },
    ],
    action: 'A sentence or two is helpful. Please leave customer names, phone numbers, and message contents out of your note. Thanks for helping improve StatfloBot!',
  },
  '1.5.80': {
    customerFacing: true,
    title: 'Private help for a specific run',
    intro: 'StatfloBot support can now ask a private question about one exact run, and you can reply from your Account without exposing customer data.',
    changes: [
      {
        title: 'Questions stay attached to the run',
        description: 'A support follow-up stays beside the run that needs attention, including its recorded version and sent, skipped, and failed totals.',
      },
      {
        title: 'Reply inside StatfloBot',
        description: 'Private support conversations now appear in Account and Run History, so you can explain what happened and help the owner investigate the right run.',
      },
      {
        title: 'Your customer data stays private',
        description: 'Only your StatfloBot account and the verified owner can read the thread. Statflo customer names and message content are never included.',
      },
    ],
    action: 'No setup is needed. If support asks about a run, open Account and reply in Run follow-ups from StatfloBot support.',
  },
  '1.5.79': {
    customerFacing: true,
    title: 'Clear skip reasons and safer rerun guidance',
    intro: 'Run results now explain why contacts were skipped and clearly flag a run that completed without sending any messages.',
    changes: [
      {
        title: 'Skip reasons you can understand',
        description: 'See separate counts for recently messaged contacts, do-not-contact protection, unavailable phone lines, page-access issues, and other safe skip conditions.',
      },
      {
        title: 'No-send runs are no longer marked healthy',
        description: 'When every contact is skipped, the run is labeled Needs Review and explains whether another run is unnecessary or whether Statflo should be checked before retrying.',
      },
      {
        title: 'The same answer in Run History',
        description: 'The privacy-safe breakdown is saved with your account so you and the owner can review it later without exposing customer names or message content.',
      },
    ],
    action: 'No setup is needed. After your next run, review the completion screen or open Account → Run History for the detailed breakdown.',
  },
  '1.5.75': {
    customerFacing: true,
    title: 'More reliable multi-line runs and support diagnostics',
    intro: 'StatfloBot now continues through every available phone line more reliably and gives the owner a secure way to inspect diagnostics attached to support reports.',
    changes: [
      {
        title: 'Remaining phone lines stay available',
        description: 'After one SMS line fails, StatfloBot now reopens the exact customer account before trying the next line instead of falling back to the general Accounts page.',
      },
      {
        title: 'Private support diagnostics for the owner',
        description: 'The Owner Command Center can load one sanitized run log on demand for a selected support report without exposing customer identities or widening the support queue.',
      },
      {
        title: 'Honest email delivery status',
        description: 'Support reports now distinguish an email accepted by the delivery service from a message confirmed in an inbox, while the in-app report remains the reliable source of truth.',
      },
    ],
    action: 'No customer setup is needed. Owners can open Admin → Customer Support Reports and select “View private diagnostics.”',
  },
  '1.5.74': {
    customerFacing: true,
    audience: 'admin',
    title: 'Owner Rewards Hub preview',
    intro: 'The owner Account now shows the customer-style Referral Rewards experience with real program-wide totals.',
    changes: [
      {
        title: 'See the Rewards Hub from Account',
        description: 'The owner can review the same pricing and reward-tier presentation members see without creating a fake referral code or earning owner rewards.',
      },
      {
        title: 'Real program totals',
        description: 'See total rewards paid, in transit, ready to pay, clearing through the 30-day hold, reversed, and awaiting a purchase.',
      },
      {
        title: 'Privacy-safe and read-only',
        description: 'The preview uses aggregate totals only. Member and buyer identities stay hidden, and payout actions remain in the guarded web owner dashboard.',
      },
    ],
    action: 'Owner accounts can open Account → Referral Rewards to inspect the live preview and refresh its totals.',
  },
  '1.5.73': {
    customerFacing: true,
    audience: 'lifetime',
    title: 'A clearer Referral Rewards Hub',
    intro: 'Lifetime members can now see their full referral program progress, upcoming reward tiers, and payout status directly in Account.',
    changes: [
      {
        title: 'Current and future reward tiers',
        description: 'Your Rewards Hub shows the active Lifetime price and reward schedule, your progress toward the next tier, and the higher schedule that begins when Lifetime returns to its standard price.',
      },
      {
        title: 'Clear pending and payout status',
        description: 'Each qualified purchase shows its locked reward amount and where it stands during the 30-day qualification period, bank deposit processing, and completion.',
      },
      {
        title: 'Refund and chargeback protection',
        description: 'A refunded or disputed Lifetime purchase cannot leave an unearned referral reward behind. Pending rewards are reversed safely, with duplicate Stripe events protected against double deductions.',
      },
    ],
    action: 'Lifetime members can open Account → Referral Rewards to review progress and connect a bank if needed. No action is required when bank setup is already complete.',
  },
  '1.5.72': {
    customerFacing: true,
    title: 'More dependable Smart List runs',
    intro: 'StatfloBot now recovers more safely when a client detail view does not load correctly.',
    changes: [
      {
        title: 'Safer recovery when a client view is unavailable',
        description: 'If Statflo temporarily cannot open a client account, StatfloBot returns to your list and safely continues instead of treating the client as a bot failure or DNC.',
      },
    ],
    action: 'No setup is needed. Run your lists normally; the bot will continue safely when a client view is temporarily unavailable.',
  },
  '1.5.71': {
    customerFacing: true,
    title: 'More reliable sign-in after redirects',
    intro: 'StatfloBot now recognizes completed Statflo and Okta sign-ins more reliably, including on Windows.',
    changes: [
      {
        title: 'Smoother login completion',
        description: 'After you finish signing in, StatfloBot now checks the live browser page so it can continue as soon as Statflo returns you to your accounts.',
      },
    ],
    action: 'No setup is needed. Sign in normally before starting a run.',
  },
  '1.5.70': {
    customerFacing: true,
    title: 'More reliable message sending',
    intro: 'StatfloBot is more careful when it fills a message composer and waits for Send to light up.',
    changes: [
      {
        title: 'Better composer recovery',
        description: 'If a controlled Statflo message box looks filled but still does not enable Send, StatfloBot now replays the input signals again before deciding the line is blocked.',
      },
      {
        title: 'Safer blocked-send handling',
        description: 'A disabled Send button no longer gets mistaken for a DNC or cooldown case, which helps keep the run moving on the right line.',
      },
    ],
    action: 'No setup is needed. Run your lists normally; this update helps the bot recover more reliably when Statflo delays composer state changes.',
  },
  '1.5.69': {
    customerFacing: false,
    title: 'Support release placeholder',
    changes: [],
  },
  '1.5.67': {
    customerFacing: true,
    audience: 'lifetime',
    title: 'Clear guidance, right when you need it',
    intro: 'Lifetime members now get concise, plain-language help for Lifetime access, optional Referral Rewards, and Everyone Mode.',
    changes: [
      {
        title: 'Referral Rewards are clearly optional',
        description: 'Your Rewards Hub now explains that sharing is always your choice, may help another rep, and is never required to keep Lifetime access or features.',
      },
      {
        title: 'A safer first step into Everyone Mode',
        description: 'The first time you enable Everyone Mode in this version, StatfloBot explains how it reaches eligible lines, what it skips, and when to use it.',
      },
      {
        title: 'Lifetime explained in one place',
        description: 'Account → Billing now includes a quick explanation of your one-time plan, included updates, and the features that come with it.',
      },
    ],
    action: 'No setup is required. Open Account for Lifetime and Referral Rewards help, or use “How Everyone Mode works” beside the run control.',
  },
  '1.5.66': {
    customerFacing: true,
    title: 'Referral rewards can arrive automatically',
    intro: 'Lifetime members with a connected payout account can now receive eligible referral rewards by automatic bank deposit after the 30-day qualification period.',
    changes: [
      {
        title: 'Automatic bank deposits',
        description: 'Once an eligible reward is ready and your bank connection is active, StatfloBot checks it daily and sends it automatically when program funds are available.',
      },
      {
        title: 'Clear status in your Rewards Hub',
        description: 'Account → Referral Rewards shows your reward balance, bank connection, qualification progress, and payout status in one place.',
      },
    ],
    action: 'Lifetime members can open Account → Referral Rewards to connect a bank or review their status. No action is needed if your bank is already connected.',
  },
  '1.5.63': {
    customerFacing: true,
    title: 'Referral rewards are easier to find',
    intro: 'Lifetime members can find their Rewards Hub in Account, while the owner now has a clear referral overview in the app’s Admin tab.',
    changes: [
      {
        title: 'Lifetime Rewards Hub',
        description: 'Lifetime members can create and copy their code, track tier progress, and follow each referral through its private status timeline from Account → Referral Rewards.',
      },
      {
        title: 'Clearer program information',
        description: 'The StatfloBot website now explains who can participate, how tier progress works, and why rewards pass through qualification and owner review.',
      },
    ],
    action: 'Lifetime members can open Account → Referral Rewards. Owner accounts can review program-wide activity from Admin → Referral Program.',
  },
  '1.5.62': {
    customerFacing: true,
    title: 'Introducing Referral Rewards',
    intro: 'Lifetime members can now share StatfloBot and track referral rewards from one private Rewards Hub.',
    changes: [
      {
        title: 'Your referral code and progress',
        description: 'Open Account to copy your personal code, see qualified referrals, and follow your progress toward higher reward tiers.',
      },
      {
        title: 'Clear reward status',
        description: 'See when a code is applied, a purchase is clearing, a reward is available, or an approved payout is in transit or complete.',
      },
      {
        title: 'Private and owner reviewed',
        description: 'Buyer details stay private, and every payout requires manual StatfloBot owner approval before anything can be sent.',
      },
    ],
    action: 'Lifetime members can open Account → Referral Rewards to get started. No action is needed for monthly members.',
  },
  // Silent wording correction: support notices remain account-private while
  // making clear that the underlying software fix ships to every user.
  '1.5.61': {
    customerFacing: false,
    title: 'Support notice wording correction',
    changes: [],
  },
  '1.5.60': {
    customerFacing: true,
    title: 'Clearer follow-up when you report an issue',
    intro: 'Support reports now stay connected to your account from the moment you send them through resolution.',
    changes: [
      {
        title: 'A reference for every report',
        description: 'After a report is accepted, StatfloBot shows a private reference you can use when following up with support.',
      },
      {
        title: 'Private resolution updates',
        description: 'When your reported issue is fixed, you can receive a clear email and a private notice the next time you open StatfloBot. If the fix requires an update, the notice can take you directly to it.',
      },
    ],
    action: 'No setup is needed. Continue sending failed runs through the report prompt whenever you need help.',
  },
  '1.5.59': {
    customerFacing: false,
    title: 'Unique-client count correction',
    changes: [],
  },
  '1.5.58': {
    customerFacing: true,
    title: 'More reliable full-list runs',
    intro: 'StatfloBot can now recover more safely when Statflo has trouble returning to Smart Lists between customers.',
    changes: [
      {
        title: 'Stronger Smart Lists recovery',
        description: 'If Statflo’s navigation menu becomes unavailable after a message, StatfloBot uses a safe backup route to return to the correct list and continue.',
      },
      {
        title: 'Accurate results after a confirmed send',
        description: 'A successfully sent message stays recorded as sent even if Statflo has a navigation problem afterward. The same customer will not be messaged twice during recovery.',
      },
    ],
    action: 'No setup is needed. Continue running your lists normally.',
  },
  // Silent maintenance release: update cards no longer segment a paid-only
  // product into audience groups. Future meaningful releases still appear.
  '1.5.57': {
    customerFacing: false,
    title: 'Update-note presentation cleanup',
    changes: [],
  },
  '1.5.56': {
    customerFacing: true,
    title: 'Safer, more reliable full-list runs',
    intro: 'StatfloBot is more careful when deciding whether to send, skip a phone number, or record a DNC.',
    changes: [
      {
        audience: 'paid',
        title: 'Safer phone-line decisions',
        description: 'When one number cannot be messaged, StatfloBot checks the next available number on the account. An unclear disabled Send button now causes a safe skip instead of an incorrect DNC.',
      },
      {
        audience: 'paid',
        title: 'Better reliability diagnostics',
        description: 'Failed runs now carry clearer categories so support can identify recurring sending, phone-line, DNC, login, or browser issues and fix them faster.',
      },
    ],
    action: 'No setup is needed. Continue running your lists normally and use the failed-run report prompt whenever an issue appears.',
  },
  '1.5.55': {
    customerFacing: true,
    title: 'Quicker failed-run reports',
    intro: 'Sending a failed run to support now takes less typing.',
    changes: [
      {
        audience: 'everyone',
        title: 'Your contact details are ready',
        description: 'Support reports automatically fill your saved account name and verified email address. You can still edit either field before sending.',
      },
      {
        audience: 'paid',
        title: 'Failed-run reports stay fast and private',
        description: 'The report opens with your contact details and issue summary ready, while technical diagnostics remain hidden and attach securely when sent.',
      },
    ],
    action: 'No setup is needed. Keep your account name current and StatfloBot will fill it for you.',
  },
  '1.5.54': {
    customerFacing: true,
    title: 'Faster help when a run fails',
    intro: 'This update makes it easier to report a failed run while keeping technical diagnostics private.',
    changes: [
      {
        audience: 'everyone',
        title: 'A helpful prompt after failed runs',
        description: 'If the latest run fails or contains failed clients, StatfloBot asks whether you would like to send it to support.',
      },
      {
        audience: 'paid',
        title: 'The correct run is attached securely',
        description: 'Choose Review & Send Report to open a pre-filled report. The latest failed run details are attached privately when you send it.',
      },
    ],
    action: 'No setup is needed. The prompt appears automatically only when a run needs attention.',
  },
  '1.5.53': {
    customerFacing: true,
    title: 'A clearer, more private StatfloBot',
    intro: 'This update improves how new features are explained and keeps support diagnostics out of customer-facing screens.',
    changes: [
      {
        audience: 'everyone',
        title: 'What’s New after meaningful updates',
        description: 'When an update adds or changes something you can use, StatfloBot will show a short, plain-language summary once after the update.',
      },
      {
        audience: 'paid',
        title: 'Private support diagnostics',
        description: 'Run History shows useful results and counts, while technical logs stay private. Sending a report securely attaches the details support needs.',
      },
      {
        audience: 'new',
        title: 'Guidance that matches your stage',
        description: 'New-account guidance and paying-customer changes are labeled clearly, so you can quickly see what applies to you.',
      },
    ],
    action: 'No action is required. Continue using StatfloBot normally.',
  },
};

export function getReleaseNotes(version, context = {}) {
  // The two reporting releases shipped together. Users updating directly
  // to 1.5.98 should see the explanation, but never see it twice.
  const release = RELEASE_NOTES[version === '1.5.98' ? '1.5.97' : String(version ?? '')];
  if (release?.audience === 'admin' && !context.isAdmin) return null;
  if (release?.audience === 'lifetime' && !context.isLifetime) return null;
  return release?.customerFacing ? { version: String(version), ...release } : null;
}

export function releaseNotesStorageKey(version) {
  if (version === '1.5.98') version = '1.5.97';
  return `statflobot_whats_new_seen_v${version}`;
}

export function shouldShowReleaseNotes(version, context = {}) {
  const release = getReleaseNotes(version, context);
  if (!release) return false;
  try { return localStorage.getItem(releaseNotesStorageKey(version)) !== '1'; }
  catch { return true; }
}

export function markReleaseNotesSeen(version) {
  try { localStorage.setItem(releaseNotesStorageKey(version), '1'); } catch {}
}
