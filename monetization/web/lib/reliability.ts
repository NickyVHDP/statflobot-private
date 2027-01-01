export type ReliabilityCategory =
  | 'send_confirmation'
  | 'list_recovery'
  | 'line_navigation'
  | 'dnc_workflow'
  | 'session_login'
  | 'embedded_browser'
  | 'identity_safety'
  | 'process_fatal'
  | 'unclassified';

const CATEGORY_MARKERS: ReadonlyArray<{
  category: ReliabilityCategory;
  markers: readonly string[];
}> = [
  {
    category: 'list_recovery',
    markers: ['RUN_ABORT_NAVIGATION_RECOVERY_FAILED', 'CLIENT_ALL_VISIBLE_ALREADY_PROCESSED', 'SMARTLIST_EXHAUSTION_UNVERIFIED'],
  },
  {
    category: 'send_confirmation',
    markers: [
      'SMS_SEND_BLOCKED_SELECTOR_UNCERTAIN',
      'SEND_BUTTON_NOT_FOUND',
      'SEND_NOT_CONFIRMED',
      'UNCERTAIN_SEND_SKIP_CLIENT',
    ],
  },
  {
    category: 'line_navigation',
    markers: [
      'SMS_LINE_CLICK_ERROR',
      'SMS_LINE_INCOMPLETE_NO_DNC',
      'SMS_LINE_FILL_FAILED_NO_DNC',
      'SMS_FALLBACK_FILL_FAILED',
      // Historical fallback composer failures used this name even when
      // there had been no DNC activity or attempted account write.
      'POST_DNC_FAILURE_REASON',
      'SMS_LINE_UNCERTAIN_SKIP_NO_DNC',
    ],
  },
  {
    category: 'dnc_workflow',
    markers: [
      'DNC_MENU_NOT_FOUND',
      'DNC_LOG_ACTIVITY_FAILED_NONFATAL',
    ],
  },
  {
    category: 'session_login',
    markers: ['LOGIN_NAV_FAILED', 'LOGIN_REQUIRED', 'LOGIN_TIMEOUT'],
  },
  {
    category: 'embedded_browser',
    markers: [
      'EMBEDDED_BRIDGE_LOST',
      'EMBEDDED_ADAPTER_MISSING_METHOD',
      'RUN_STOPPED_BROWSER_CLOSED',
    ],
  },
  {
    // These are intentional access protections, not automation defects. They
    // remain visible as their own category so they are never mixed into fixes.
    category: 'identity_safety',
    markers: ['STATFLO_IDENTITY_MISMATCH_BLOCKED', 'STATFLO_IDENTITY_UNKNOWN_BLOCKED'],
  },
  {
    category: 'process_fatal',
    markers: ['BOOT_FATAL', 'UNCAUGHT_EXCEPTION', 'RUN_ALL_CLIENTS_FAILED'],
  },
] as const;

export const RELIABILITY_CATEGORY_LABELS: Record<ReliabilityCategory, string> = {
  list_recovery: 'Smart Lists not verified',
  send_confirmation: 'Send confirmation',
  line_navigation: 'Phone-line navigation',
  dnc_workflow: 'DNC workflow',
  session_login: 'Login / session',
  embedded_browser: 'Embedded browser',
  identity_safety: 'Identity safety block',
  process_fatal: 'Fatal process error',
  unclassified: 'Unclassified failure',
};

export function classifyReliabilityLog(rawLog: unknown): {
  category: ReliabilityCategory;
  categoryLabel: string;
  markers: string[];
} {
  const text = String(rawLog ?? '');
  const matched = CATEGORY_MARKERS.flatMap(({ category, markers }) =>
    markers.filter((marker) => text.includes(`[${marker}]`)).map((marker) => ({ category, marker }))
  );
  const category = matched[0]?.category ?? 'unclassified';
  return {
    category,
    categoryLabel: RELIABILITY_CATEGORY_LABELS[category],
    markers: Array.from(new Set(matched.map(({ marker }) => marker))).slice(0, 12),
  };
}

export function isReportableFailure(run: { status?: unknown; failed_count?: unknown }): boolean {
  const status = String(run.status ?? '').toLowerCase();
  return Number(run.failed_count) > 0 || [
    'failed', 'error', 'completed_with_errors', 'browser_closed',
  ].includes(status);
}

/** Only recorded final outcomes determine skip categories. Neither a page
 * probe nor a customer's observation proves a cooldown or delivery. */
export function classifySkips(run: {
  skipped_count: number;
  dnc_count: number;
  skip_reasons: Record<string, number>;
}) {
  if (!run.skipped_count) return null;
  const reasons = run.skip_reasons || {};
  const count = (reason: string) => Number(reasons[reason]) || 0;
  if (count('SKIPPED_SEND_STATE_UNCERTAIN') > 0) {
    return { category: 'uncertain_send', categoryLabel: 'Send state uncertain', needsReview: true };
  }
  if (count('SKIPPED_DRAFT_CHANGED') > 0) {
    return { category: 'technical_skip', categoryLabel: 'Draft missing or changed', needsReview: true };
  }
  if (count('SKIPPED_COMPOSER_TIMEOUT') > 0) {
    return { category: 'technical_skip', categoryLabel: 'Message box timed out', needsReview: true };
  }
  if (count('SKIPPED_HOLD_UNVERIFIED') > 0) {
    return { category: 'unclear_skip', categoryLabel: 'Hold On · restriction unconfirmed', needsReview: true };
  }
  if (count('SKIPPED_DNC_UNVERIFIED') > 0) {
    return { category: 'unverified_dnc', categoryLabel: 'No usable SMS controls · line eligibility unverified', needsReview: true };
  }
  for (const [reason, categoryLabel] of Object.entries({
    SKIPPED_ACCOUNT_VIEW_UNAVAILABLE: 'Account view unavailable',
    SKIPPED_LINES_NOT_FULLY_ATTEMPTED: 'Not all phone lines could be checked',
    SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE: 'Message composer unavailable',
    SKIPPED_NO_ELIGIBLE_LINE: 'Could not verify an eligible SMS line',
  })) {
    if (count(reason) > 0) return { category: 'technical_skip', categoryLabel, needsReview: true };
  }

  // The historical counter is part of skipped_count. It does not attest
  // that a full-account activity was saved or that all lines were checked.
  if (run.dnc_count > 0) {
    return { category: 'unclear_skip', categoryLabel: 'Legacy restriction · account-wide status unverified', needsReview: true };
  }
  const cooldown = count('SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE') + count('SKIPPED_ALL_LINES_RECENTLY_MESSAGED');
  const dnc = count('SKIPPED_ALL_LINES_DNC');
  const mixed = count('SKIPPED_MIXED_LINE_BLOCKS');
  const matching = count('SKIPPED_MATCHING_MESSAGE');
  const total = Object.keys(reasons).reduce((sum, reason) => sum + count(reason), 0);
  if (total !== run.skipped_count || cooldown + dnc + mixed + matching !== total) {
    return { category: 'unclear_skip', categoryLabel: 'Skip reason unclear', needsReview: true };
  }
  if (matching === total) return { category: 'matching_message', categoryLabel: 'Existing message matched', needsReview: false };
  if (matching > 0) return { category: 'protected_skip', categoryLabel: 'Protected skips', needsReview: false };
  if (cooldown === total) {
    const categoryLabel = total === 1 && count('SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE') === 1
      ? 'Normal skip: this line was already messaged recently'
      : 'Normal skips: the checked lines were already messaged recently';
    return { category: 'cooldown', categoryLabel, needsReview: false };
  }
  if (dnc === total) return { category: 'dnc', categoryLabel: 'DNC on all checked lines · account-wide status unverified', needsReview: false };
  return { category: 'protected_skip', categoryLabel: 'Different restrictions on different lines · skipped', needsReview: false };
}

const DIAGNOSTIC_LABELS: Record<string, string> = {
  sms_missing: 'SMS control missing',
  sms_hidden: 'SMS control hidden',
  sms_offscreen: 'SMS control outside viewport after scrolling',
  sms_covered: 'SMS control covered',
  sms_detached: 'SMS control detached',
  sms_identity_changed: 'SMS target changed',
  sms_identity_ambiguous: 'SMS line identity ambiguous',
  sms_unsettled: 'SMS control still moving',
  sms_dispatched: 'SMS control clicked',
  sms_no_composer: 'No composer after SMS click',
  sms_blocked: 'Messaging blocked',
  sms_dnc: 'Opt-out notice on a checked line',
  sms_cooldown: 'This line was already messaged recently',
  sms_disabled: 'SMS control disabled',
  sms_ready: 'SMS control ready',
  sms_recovered: 'SMS control ready on recheck',
  sms_ambiguous: 'SMS line identity unclear',
  composer_missing: 'Composer missing',
  composer_hidden: 'Composer hidden',
  composer_disabled: 'Composer disabled',
  composer_ready: 'Composer ready',
  composer_mismatch: 'Message verification failed',
  send_missing: 'Send button missing',
  send_hidden: 'Send button hidden',
  send_disabled: 'Send button disabled',
  send_ready: 'Send button ready',
  send_ambiguous: 'Multiple Send buttons',
  duplicate_block: 'Existing message matched',
  hold_hidden: 'Wait text in hidden content',
  hold_unscoped: 'Wait text outside notice',
  hold_notice: 'Visible wait notice',
  cooldown_signal: 'Statflo showed a recent-message notice',
  dnc_signal: 'Line restriction observed',
  dnc_unverified: 'No usable SMS controls · eligibility unverified',
  profile_unavailable: 'Account view unavailable',
  line_not_opened: 'Line did not open',
  line_uncertain: 'Line state uncertain',
  identity_block: 'Identity check blocked',
  recovery_failed: 'Page recovery failed',
  session_transition: 'Sign-in or page transition observed',
  sign_in_required: 'Sign-in screen blocked progress',
  transition_timeout: 'Page transition did not settle',
  return_deferred: 'Return to filtered list needed recovery',
  composer_timeout: 'Message box wait expired',
  composer_extended: 'Message box still loading · extra wait',
  composer_late: 'Message box appeared during extra wait',
  send_late: 'Send became available on recheck',
  send_lookup_timeout: 'Send still unavailable at deadline',
  send_target_changed: 'Message panel changed before Send',
  visible_seen: 'Visible cards already processed · end unconfirmed',
  end_unverified: 'Could not verify the end of the list',
};

// Older builds saved only a bounded excerpt. These are observations of
// specific events in that excerpt, not counters for the entire run. Keep
// them separate so an uploaded counters object cannot assert these findings.
const RETAINED_SIGNALS = {
  legacy_send_ready_then_missing: 'Send reported ready, then not found',
  legacy_activity_form_timeout: 'Activity form timed out after Log Activity click',
  legacy_everyone_reference_error: 'Everyone mode profile reference error',
  legacy_composer_timeout: 'Message composer timed out',
  legacy_navigation_abort: 'Run stopped after navigation recovery failed',
  legacy_visible_cards_processed: 'All visible cards already processed',
};

function retainedLogDiagnostics(log: string) {
  type Signal = keyof typeof RETAINED_SIGNALS;
  const counts = new Map<Signal, number>();
  const record = (signal: Signal) => counts.set(signal, (counts.get(signal) || 0) + 1);
  let pending: 'send' | 'activity' | null = null;
  let remaining = 0;
  for (const line of log.split(/\r?\n/)) {
    // Only accept errors in actual error slots, not marker names or exception
    // text quoted in a customer message. Never copy the payload into the result.
    const error = line.match(/^\[(?:WARN|ERROR)\] (?:\[(?:EVERYONE_NEXTACTION_FALLBACK_ERROR|RUN_FAIL)\] |\[CLIENT_FAILURE_SUMMARY\] .*?\berror=)?(?:ReferenceError: |Error: )?(.*)$/)?.[1] || '';
    // Pair only nearby events with known intermediate records. A new client,
    // different line, success marker or [LOG_EXCERPT] breaks the sequence.
    if (pending && remaining-- > 0) {
      if (pending === 'send') {
        if (/^\[INFO\] (?:\[MODE\] LIVE|\[SEND_BUTTON_LOOKUP_START\]|.*: send area already ready complete — Send button confirmed enabled)$/.test(line)) continue;
        if (/^\[(?:WARN|ERROR)\] \[SEND_BUTTON_NOT_FOUND\](?: |$)/.test(line)) record('legacy_send_ready_then_missing');
      } else {
        if (/^\[INFO\] \[EMBEDDED_ADAPTER\] page\.waitForSelector sel="select#conversationSelectType" state=visible$/.test(line)) continue;
        if (/^(?:\[EMBEDDED_ADAPTER\] )?waitForSelector timeout:? state=visible sel="select#conversationSelectType"(?: |$)/.test(error)) record('legacy_activity_form_timeout');
      }
    }
    pending = null;
    if (/^\[INFO\] \[FIRST_ATTEMPT_FLOW_CONFIRMED\] path=sendAreaReady$/.test(line)) pending = 'send';
    if (/^\[INFO\] \[DNC_LOG_ACTIVITY_DIRECT_CLICKED\]$/.test(line)) pending = 'activity';
    if (pending) remaining = 5;

    if (/^_everyoneProfileUrl is not defined(?: |$)/.test(error) ||
        /^\[ERROR\] \[EMBEDDED_ADAPTER_MISSING_METHOD\] EmbeddedPage\._everyoneProfileUrl is not implemented$/.test(line)) {
      record('legacy_everyone_reference_error');
    }
    if (/^\[(?:WARN|ERROR)\] \[SMS_LINE_COMPOSER_TIMEOUT\](?: |$)/.test(line)) record('legacy_composer_timeout');
    if (/^\[ERROR\] \[RUN_ABORT_NAVIGATION_RECOVERY_FAILED\](?: |$)/.test(line)) record('legacy_navigation_abort');
    if (/^\[(?:INFO|WARN)\] \[CLIENT_ALL_VISIBLE_ALREADY_PROCESSED\](?: |$)/.test(line)) record('legacy_visible_cards_processed');
  }
  return Array.from(counts, ([signal, count]) => ({
    signal, count, label: 'Retained log: ' + RETAINED_SIGNALS[signal],
  }));
}

// Reported data is untrusted. Project only known counters from this schema,
// not arbitrary JSON, selectors, log context or text read from Statflo.
export function runDiagnostics(log: string | null) {
  if (!log) return [];
  const header = log.match(/^\[INFO\] \[RUN_DIAGNOSTICS\] ([^\r\n]{1,2048})$/m);
  if (!header) {
    // Reject malformed or oversized headers instead of interpreting their
    // surrounding text as a legacy report.
    if (/^\[INFO\] \[RUN_DIAGNOSTICS\]/m.test(log)) return [];
    return retainedLogDiagnostics(log);
  }
  try {
    const data = JSON.parse(header[1]);
    if (data?.v !== 1) return [];
    return Object.entries(DIAGNOSTIC_LABELS).flatMap(([signal, label]) => {
      const count = data.counts?.[signal];
      return Number.isSafeInteger(count) && count > 0 && count <= 999999 ? [{ signal, label, count }] : [];
    });
  } catch {
    return [];
  }
}

const EVIDENCE_LABELS = new Map(Object.entries({
  ...DIAGNOSTIC_LABELS,
  send_clicked: 'Send clicked', send_accepted: 'Send accepted · delivery not verified',
  send_uncertain: 'Send not confirmed · do not retry', profile_fallback: 'Switched to View Account',
  dnc_detected: 'Line-level opt-out observed', dnc_withheld: 'No usable SMS controls · account update withheld',
  list_populated: 'Filtered cards visible', list_empty: 'Explicit empty results visible',
  list_missing_panel: 'No verified Smart Lists results panel',
  list_filter_mismatch: 'Different attempt filter visible', list_filter_unverified: 'Applied filter not verified',
  list_tab_inactive: 'Smart Lists tab not active', list_loading: 'Results still loading',
  list_unreadable: 'Page check could not be read', list_auth_transition: 'Sign-in transition',
  list_stale: 'No fresh results after Apply', list_unstable: 'Results did not settle',
  list_no_empty_proof: 'No cards or explicit empty result', list_conflict: 'Cards and empty message both visible',
  list_card_changed: 'Card changed or could not be verified', list_already_seen: 'All visible cards already handled',
}));

// Defensive projection: never pass through raw header values or renderer text.
export function runEvidence(log: string | null) {
  const header = log?.match(/^\[INFO\] \[RUN_EVIDENCE\] ([^\r\n]{1,3000})$/m);
  if (!header) return null;
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 999999;
  try {
    const { v, stop, events, omitted } = JSON.parse(header[1]);
    if (v !== 1 || !valid(omitted) || !Array.isArray(events) || events.length > 60 ||
        typeof stop !== 'string' || !/^(?:none|unknown|uncaught-exception|run-interrupted|statflo-(?:sign-in-required|transition-unresolved)|smartlist-(?:visible-already-processed|exhaustion-unverified)|(?:smart|status)list-recovery-failed-(?:after-outcome|before-exhaustion))$/.test(stop)) return null;
    const rows = [];
    for (const tuple of events) {
      if (!Array.isArray(tuple) || tuple.length !== 3 || !valid(tuple[0]) || !valid(tuple[1])) return null;
      const label = EVIDENCE_LABELS.get(tuple[2]);
      if (!label) return null;
      rows.push({ client: tuple[0], attempt: tuple[1], label });
    }
    return { stop, rows, omitted };
  } catch { return null; }
}

// Only fixed labels and numeric run positions are exposed, not any
// untrusted field from the header. Trace records clients, not SMS lines.
const TRACE_LABELS = new Map(Object.entries({
  F: 'Client error', X: 'Send not confirmed', T: 'Message box timed out',
  H: 'Hold On · unconfirmed', M: 'Composer unavailable', A: 'Account unavailable',
  U: 'Eligibility unclear', B: 'Mixed restrictions', C: 'Normal skip: already messaged recently',
  D: 'Restriction signal · account-wide status unverified', R: 'Existing message matched', K: 'Other skip',
  S: 'Marked sent', G: 'No recorded outcome',
}));

export function runPositions(log: string | null) {
  const header = log?.match(/^\[INFO\] \[RUN_DIAGNOSTICS\] ([^\r\n]{1,2048})$/m);
  if (!header) return null;
  try {
    const data = JSON.parse(header[1]);
    const { steps, omitted } = data?.outcomes || {};
    if (data?.v !== 1 || typeof steps !== 'string' || !steps.length || steps.length > 512 ||
        !Number.isSafeInteger(omitted) || omitted < 0 || omitted > 999999 ||
        (omitted && steps.length !== 512) || [...steps].some(code => !TRACE_LABELS.has(code))) return null;
    const groups = [...TRACE_LABELS].flatMap(([code, label]) => {
      const ranges: string[] = [];
      let count = 0;
      for (let i = 0; i < steps.length; i++) {
        if (steps[i] !== code) continue;
        const first = i;
        while (steps[i + 1] === code) i++;
        ranges.push(first === i ? String(i + 1) : (first + 1) + '–' + (i + 1));
        count += i + 1 - first;
      }
      return count ? [{ label, count, positions: ranges.join(', ') }] : [];
    });
    return { groups, omitted };
  } catch { return null; }
}

const SKIP_MARKERS = new Set([
  'SMS_LINES_STILL_MISSING', 'SMS_LINE_KEYS_AMBIGUOUS', 'SMS_LINE_CLICK_ERROR',
  'SMS_LINE_NOT_CONFIRMED_OPEN', 'SMS_LINE_COMPOSER_TIMEOUT', 'SMS_LINE_COMPOSER_NOT_FOUND',
  'SMS_LINE_FULL_RECOVERY_FAILED', 'SMS_LINE_PROFILE_RESTORE_FAILED', 'SMS_LINE_INCOMPLETE_NO_DNC',
  'SMS_LINE_FILL_FAILED_NO_DNC', 'SMS_LINE_UNCERTAIN_SKIP_NO_DNC', 'SMS_LINE_DNC_DETECTED',
  'SMS_COOLDOWN_DETECTED', 'SMS_LINE_COOLDOWN_SKIP_NO_DNC', 'SMS_COOLDOWN_DETECT_ERROR',
  'FIRST_ATTEMPT_LINE1_FINAL_SKIP', 'DNC_MENU_NOT_FOUND', 'DNC_LOG_ACTIVITY_FAILED_NONFATAL',
  'UNCERTAIN_SEND_SKIP_CLIENT', 'SEND_NOT_CONFIRMED', 'SEND_BUTTON_NOT_FOUND',
  'DNC_WITHHELD_UNVERIFIED',
  'SEND_CONFIRMATION_TIMEOUT', 'SMS_SEND_BLOCKED_SELECTOR_UNCERTAIN',
]);

// One account can have both a confirmed send and an uncertain second line.
// Missing/disabled controls, recovery on recheck, and ordinary protections
// are useful context but are not on their own a reason to flag a success.
const REVIEW_SIGNALS = new Set([
  'line_uncertain', 'send_target_changed', 'send_ambiguous', 'composer_mismatch', 'identity_block', 'recovery_failed',
]);

export function needsLineReview(diagnostics: ReturnType<typeof runDiagnostics>, log: string | null) {
  if (diagnostics.some(item => REVIEW_SIGNALS.has(item.signal))) return true;
  // A composer timeout can precede a protected skip or a successful fallback.
  // Seeing only processed cards is not by itself a failed navigation.
  if (diagnostics.some(item => ['legacy_send_ready_then_missing', 'legacy_activity_form_timeout',
    'legacy_everyone_reference_error', 'legacy_navigation_abort'].includes(item.signal))) return true;
  // Historical clients had no counters. Match explicit line-level warnings
  // at the start of an event only, not a marker quoted in user content.
  return /^\[(?:INFO|WARN|ERROR)\] \[(?:UNCERTAIN_SEND_SKIP_CLIENT|SEND_NOT_CONFIRMED|SEND_CONFIRMATION_TIMEOUT|SMS_LINE_UNCERTAIN_SKIP_NO_DNC|SMS_SEND_BLOCKED_SELECTOR_UNCERTAIN)\]/m.test(log || '');
}

/** Older logs can contain customer text even on diagnostic lines. Rebuild a
 * small event excerpt from known markers and booleans, never the full line. */
export function skipEventExcerpt(log: string | null) {
  const events = new Map<string, number>();
  for (const line of (log || '').split('\n')) {
    const marker = line.match(/^\[(?:INFO|WARN|ERROR)\] \[([A-Z0-9_]+)\]/)?.[1];
    if (!marker) continue;
    let event = marker;
    if (marker === 'SMS_LINE_COMPOSE_PROBE') {
      const probe = line.match(/\btextArea=(true|false) premade=(true|false)\b/);
      if (!probe) continue;
      event += ` textArea=${probe[1]} premade=${probe[2]}`;
    } else if (!SKIP_MARKERS.has(marker)) continue;
    events.set(event, (events.get(event) || 0) + 1);
  }
  return [...events].map(([event, count]) => `${event} × ${count}`).join('\n') || null;
}
