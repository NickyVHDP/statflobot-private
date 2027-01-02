import privacy from './diagnosticPrivacy.cjs';
import { outcomeBreakdown } from './runOutcomes.js';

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
    'failed', 'error', 'completed_with_errors',
  ].includes(status);
}

/** Only recorded final outcomes determine skip categories. Neither a page
 * probe nor a customer's observation proves a cooldown or delivery. */
export function classifySkips(run: {
  skipped_count: number;
  dnc_count: number;
  skip_reasons: Record<string, number>;
}) {
  const outcomes = outcomeBreakdown(run);
  if (!run.skipped_count && !outcomes.inconsistent) return null;
  const reasons = run.skip_reasons || {};
  const count = (reason: string) => Number(reasons[reason]) || 0;
  if (count('SKIPPED_SEND_STATE_UNCERTAIN') > 0) {
    return { category: 'uncertain_send', categoryLabel: 'Send state uncertain', needsReview: true };
  }
  if (count('SKIPPED_DNC_SAVE_UNVERIFIED') > 0) {
    return { category: 'dnc_save_unverified', categoryLabel: 'DNC save not confirmed · do not retry; check Statflo', needsReview: true };
  }
  if (count('SKIPPED_DNC_NOT_LOGGED') > 0) {
    return { category: 'dnc_not_logged', categoryLabel: 'DNC activity not submitted · review in Statflo', needsReview: true };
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
  if (count('SKIPPED_ALL_SMS_DISABLED') > 0) {
    return { category: 'all_sms_disabled', categoryLabel: 'All SMS buttons disabled · text DNC inferred', needsReview: true };
  }
  for (const [reason, categoryLabel] of Object.entries({
    SKIPPED_ACCOUNT_VIEW_UNAVAILABLE: 'Account view unavailable',
    SKIPPED_LINES_NOT_FULLY_ATTEMPTED: 'Not all phone lines could be checked',
    SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE: 'Message composer unavailable',
    SKIPPED_NO_ELIGIBLE_LINE: 'Could not verify an eligible SMS line',
  })) {
    if (count(reason) > 0) return { category: 'technical_skip', categoryLabel, needsReview: true };
  }

  // Only a corroborated save is an account-wide result. Restriction badges
  // or an older standalone counter do not verify a submitted activity.
  if (count('SKIPPED_DNC_SAVED') > outcomes.dncSaved) {
    return { category: 'dnc_save_unverified', categoryLabel: 'Account update unverified · check Statflo', needsReview: true };
  }
  if (run.dnc_count > outcomes.dncSaved) {
    return { category: 'unclear_skip', categoryLabel: 'Legacy restriction · account-wide status unverified', needsReview: true };
  }
  const total = run.skipped_count;
  if (outcomes.inconsistent || !total) {
    return { category: 'unclear_skip', categoryLabel: 'Skip counts do not match recorded reasons', needsReview: true };
  }
  if (count('SKIPPED_ALL_LINES_DNC')) {
    return { category: 'dnc', categoryLabel: 'DNC on all checked lines · account-wide status unverified', needsReview: true };
  }
  if (outcomes.reviewSkips) {
    return { category: 'unclear_skip', categoryLabel: 'Skip reason unclear', needsReview: true };
  }
  const cooldown = count('SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE') + count('SKIPPED_ALL_LINES_RECENTLY_MESSAGED');
  const marked = count('SKIPPED_ALL_LINES_SMS_DNC');
  const matching = count('SKIPPED_MATCHING_MESSAGE');
  const saved = outcomes.dncSaved;
  if (matching === total) return { category: 'matching_message', categoryLabel: 'Existing message matched', needsReview: false };
  if (cooldown === total) {
    const categoryLabel = total === 1 && count('SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE') === 1
      ? 'Normal skip: this line was already messaged recently'
      : 'Normal skips: the checked lines were already messaged recently';
    return { category: 'cooldown', categoryLabel, needsReview: false };
  }
  if (marked === total) return { category: 'all_lines_sms_dnc', categoryLabel: 'Every listed line marked DNC for texts', needsReview: false };
  if (saved === total) return { category: 'dnc_saved', categoryLabel: 'Full account DNC successfully logged', needsReview: false };
  if (saved > 0) return { category: 'protected_skip', categoryLabel: 'Protected skips and confirmed DNC activities', needsReview: false };
  if (matching > 0) return { category: 'protected_skip', categoryLabel: 'Protected skips', needsReview: false };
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
  // Older probes used the same result for competing editors and buttons.
  send_ambiguous: 'Ambiguous Send check · editor or button not identified',
  send_multiple_editors: 'Multiple candidate message editors',
  send_multiple_buttons: 'Multiple visible Send controls in the selected scope',
  send_scope_ambiguous: 'Multiple possible SMS composer scopes',
  send_scope_lost: 'SMS composer or recipient binding lost',
  send_draft_changed: 'Selected draft missing or changed',
  duplicate_block: 'Existing message matched',
  hold_hidden: 'Wait text in hidden content',
  hold_unscoped: 'Wait text outside notice',
  hold_notice: 'Visible wait notice',
  cooldown_signal: 'Statflo showed a recent-message notice',
  dnc_signal: 'Line restriction observed',
  dnc_unverified: 'No usable SMS controls · eligibility unverified',
  dnc_saved: 'Full account DNC successfully logged',
  dnc_save_unknown: 'DNC save not confirmed · do not retry; check Statflo',
  dnc_not_logged: 'DNC activity not submitted · review in Statflo',
  dnc_identity_changed: 'Account changed before DNC submission',
  dnc_form_unavailable: 'DNC activity form unavailable',
  dnc_guard_blocked: 'DNC safety check blocked submission',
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

// The count of rendered controls is not necessarily the account total. A
// disabled control, without an explicit badge, has no known reason yet.
function profileInventory(input: unknown) {
  const inventory = privacy.cleanLineInventory(input);
  if (!inventory) return undefined;
  const rows = inventory.rows.map(([client, observed, reported, dnc, candidates, disabled, callOnly, unspecified, coverage]:
    [number, number, number, number, number, number, number, number, string]) => {
    const details = [];
    const lines = (n: number) => n === 1 ? 'line' : 'lines';
    const unit = coverage === 'complete' ? lines(observed) : observed === 1 ? 'visible row' : 'visible rows';
    if (!observed) details.push('No SMS controls visible');
    else if (disabled) {
      details.push(`${dnc + disabled} of ${observed} ${unit} blocked for texting`);
      if (dnc) details.push(`${dnc} marked DNC for texts`);
      details.push(coverage === 'complete'
        ? `${disabled} text DNC inferred from disabled SMS`
        : `${disabled} disabled SMS ${disabled === 1 ? 'button' : 'buttons'} without a confirmed text opt-out`);
    } else details.push(`${dnc} of ${observed} ${unit} marked DNC for texts`);
    if (coverage !== 'complete') {
      details.push(reported ? `${reported} ${lines(reported)} reported` : 'account total unknown');
      if (coverage === 'loading') details.push('still loading');
      if (coverage === 'partial') details.push('partial view');
      if (coverage === 'ambiguous') details.push('line identities unclear');
      if (coverage === 'unknown' && reported) details.push('coverage unverified');
    }
    if (candidates) details.push(`${candidates} SMS ${candidates === 1 ? 'option' : 'options'} to check`);
    const unknown = observed - dnc - candidates - disabled;
    if (unknown) details.push(`${unknown} unverified`);
    if (callOnly) details.push(`${callOnly} call-only DNC`);
    if (unspecified) details.push(`${unspecified} DNC with channel unclear`);
    return { client, label: details.join(' · ') };
  });
  return { rows, omitted: inventory.omitted };
}

const PAGE_STAGE_LABELS = new Map(Object.entries({
  sms: 'SMS controls', profile: 'Account view', direct: 'Direct message view',
  composer: 'Message box', send: 'Send check', activity: 'DNC activity',
  list: 'Smart Lists', status: 'Status list',
}));
const PAGE_FIELD_LABELS = new Map(Object.entries({
  busy: 'Loading indicator', dialog: 'Dialog', editor: 'Message box', alternative: 'Other editable field',
  starter: 'Chat Starter', send: 'Send (label or title)', group: 'Labeled Send in editor group',
  actions: 'Buttons in editor group', submit: 'Submit control', sms: 'SMS controls', rows: 'Phone row markers',
  view: 'View Account', interaction: 'Interaction', outcome: 'Outcome', channel: 'Channel',
  note: 'Note', save: 'Save', tab: 'Tab', panel: 'Results panel', filter: 'Filter',
  cards: 'Results', empty: 'Empty-state marker', apply: 'Apply',
  frame: 'Frame element', nav: 'Navigation', next: 'Next Action', selected: 'Selected Smart Lists tab',
  options: 'Options in known dropdowns', native: 'Native dropdown', custom: 'Custom dropdown or listbox',
  grid: 'Table, grid or list', altSms: 'Other SMS-labeled controls', rowActions: 'Buttons in phone rows',
  rich: 'Editable region', chat: 'Chat container', form: 'Form or composer around editor',
  icon: 'Icon buttons in editor group', modalActions: 'Dialog buttons',
}));
const PAGE_STATE_LABELS = new Map(Object.entries({
  absent: 'not found', hidden: 'hidden', disabled: 'disabled', offscreen: 'offscreen',
  covered: 'covered', visible: 'visible', present: 'present', multiple: 'multiple matches',
  limited: 'check limited', unknown: 'unknown',
}));

// Describe only the branch that requested the sample. The page can change
// between the failed condition and our observation; never infer a root cause
// or a contact outcome from a later snapshot.
const CHECK_CONDITIONS = new Map(Object.entries({
  waitForClientListReady: 'The filtered list did not reach a verified populated or empty state in time.',
  navigateToSmartList: 'Smart List navigation or filter selection could not be verified.',
  clickNextActionApply: 'The Apply action was not confirmed.',
  waitForStatusListReady: 'The status list did not settle with verified results or an explicit empty row.',
  selectStatusWhenReady: 'The required status option was not ready.',
  scanSmsControls: 'No usable SMS control was found and the profile could not be verified.',
  clickViewAccount: 'No single usable View Account control was found in time.',
  openSmsControl: 'The SMS control did not pass the final opening check.',
  findDirectComposer: 'The direct message editor was not ready before the account fallback.',
  waitForComposerAfterSmsLineClick: 'The SMS action was followed by a timeout waiting for the editor or a starter.',
  waitForFirstAttemptMessageUiReady: 'No recognized first-attempt message interface appeared in time.',
  finishDisabledProfile: 'An activity form check failed before submission. No save was confirmed.',
  clickSend: 'Send did not pass the final check before timeout. This step did not click Send.',
  runNextActionAttemptShared: 'Send was not ready after the direct editor was refreshed.',
  handleNextActionMultiLineFallback: 'Send was not ready on the fallback line.',
  runNextActionEveryoneMode: 'Send was unavailable with no verified restriction on this check.',
  sendFirstContactPremadeInEveryoneMode: 'The first-contact Send check did not pass.',
  completeChatStarter: 'Chat Starter ran out of steps without a ready Send control.',
  runTopPremadeFlow: 'The premade message flow did not become ready.',
}));

type PageCheck = {
  client: number; attempt: number; stage: string; label: string; checkpoint?: string;
  condition?: string;
  comparison?: { same: number; other: number };
};

// Only compare actual observations, not all runs. Missing diagnostics are
// not successful checks. An SMS retry or repeated poll is not a new run.
export function comparePageChecks(runs: {
  id: string; platform: string | null; app_version: string | null; mode: string | null;
  list_name: string | null; evidence: { structure?: { rows: PageCheck[] } } | null;
}[]) {
  const groups = new Map<string, { ids: Set<string>; byLayout: Map<string, Set<string>> }>();
  const checks: { row: PageCheck; group: Set<string>; same: Set<string> }[] = [];
  for (const run of runs) {
    const { id, app_version, platform, mode, list_name } = run;
    if (!id || !app_version || app_version === 'unknown' || !platform || platform === 'unknown' ||
        !list_name || mode !== 'live') continue;
    for (const row of run.evidence?.structure?.rows ?? []) {
      if (!row.checkpoint) continue;
      const key = JSON.stringify([app_version, platform, list_name, row.checkpoint]);
      const group = groups.get(key) ?? { ids: new Set<string>(), byLayout: new Map<string, Set<string>>() };
      groups.set(key, group);
      group.ids.add(id);
      const same = group.byLayout.get(row.label) ?? new Set<string>();
      group.byLayout.set(row.label, same);
      same.add(id);
      checks.push({ row, group: group.ids, same });
    }
  }
  for (const { row, group, same } of checks) {
    if (group.size > 1) row.comparison = { same: same.size - 1, other: group.size - 1 };
  }
}

function pageStructure(input: unknown) {
  if (input == null) return undefined;
  const structure = privacy.cleanPageStructure(input);
  if (!structure) return undefined;
  const checks: Readonly<Record<string, readonly string[]>> = privacy.PAGE_CHECKS;
  const rows: PageCheck[] = [];
  for (const [index, [client, attempt, stage, ...states]] of structure.rows.entries()) {
    const stageLabel = PAGE_STAGE_LABELS.get(stage);
    if (!stageLabel) return undefined;
    const checkpoint = structure.points?.[index];
    const details = checks[stage].map((field, position) =>
      `${PAGE_FIELD_LABELS.get(field) ?? 'Control'}: ${PAGE_STATE_LABELS.get(states[position]) ?? 'unknown'}`);
    rows.push({ client, attempt, stage: stageLabel, label: details.join(' · '),
      ...(checkpoint && { checkpoint, condition: CHECK_CONDITIONS.get(checkpoint) }) });
  }
  return { rows, omitted: structure.omitted };
}

// Defensive projection: never pass through raw header values or renderer text.
export function runEvidence(log: string | null) {
  const header = log?.match(/^\[INFO\] \[RUN_EVIDENCE\] ([^\r\n]{1,3000})$/m);
  if (!header) return null;
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 999999;
  try {
    const { v, stop, events, omitted, inventory, structure } = JSON.parse(header[1]);
    if (v !== 1 || !valid(omitted) || !Array.isArray(events) || events.length > 60 ||
        typeof stop !== 'string' || !privacy.isStopReason(stop)) return null;
    const rows = [];
    for (const tuple of events) {
      if (!Array.isArray(tuple) || tuple.length !== 3 || !valid(tuple[0]) || !valid(tuple[1])) return null;
      const label = EVIDENCE_LABELS.get(tuple[2]);
      if (!label) return null;
      rows.push({ client: tuple[0], attempt: tuple[1], label });
    }
    const profiles = profileInventory(inventory);
    const pages = pageStructure(structure);
    return { stop, rows, omitted, ...(profiles && { inventory: profiles }), ...(pages && { structure: pages }) };
  } catch { return null; }
}

// Only fixed labels and numeric run positions are exposed, not any
// untrusted field from the header. Trace records clients, not SMS lines.
const TRACE_LABELS = new Map(Object.entries({
  V: DIAGNOSTIC_LABELS.dnc_saved,
  Q: DIAGNOSTIC_LABELS.dnc_save_unknown,
  N: DIAGNOSTIC_LABELS.dnc_not_logged,
  P: 'Every listed line marked DNC for texts · no activity added',
  L: 'SMS disabled on every listed line · text DNC inferred, no activity added',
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
  'DNC_SAVE_UNVERIFIED', 'DNC_NOT_LOGGED',
  'SEND_CONFIRMATION_TIMEOUT', 'SMS_SEND_BLOCKED_SELECTOR_UNCERTAIN',
]);

// One account can have both a confirmed send and an uncertain second line.
// Missing/disabled controls, recovery on recheck, and ordinary protections
// are useful context but are not on their own a reason to flag a success.
const REVIEW_SIGNALS = new Set([
  'line_uncertain', 'send_target_changed', 'send_ambiguous', 'composer_mismatch', 'identity_block', 'recovery_failed',
  'send_multiple_editors', 'send_multiple_buttons', 'send_scope_lost', 'send_draft_changed', 'send_scope_ambiguous',
  'dnc_save_unknown', 'dnc_not_logged', 'dnc_identity_changed', 'dnc_form_unavailable', 'dnc_guard_blocked',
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
    if (marker === 'DNC_NOT_LOGGED') {
      const step = line.match(/\bstep=(identity|blocked|open|interaction|outcome|channel|note|save)$/);
      if (step) event += ' step=' + step[1];
    } else if (marker === 'SMS_LINE_COMPOSE_PROBE') {
      const probe = line.match(/\btextArea=(true|false) premade=(true|false)\b/);
      if (!probe) continue;
      event += ` textArea=${probe[1]} premade=${probe[2]}`;
    } else if (!SKIP_MARKERS.has(marker)) continue;
    events.set(event, (events.get(event) || 0) + 1);
  }
  return [...events].map(([event, count]) => `${event} × ${count}`).join('\n') || null;
}
