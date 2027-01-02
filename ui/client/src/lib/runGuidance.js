const LABELS = {
  SKIPPED_MATCHING_MESSAGE: 'Latest outbound message already matches',
  SKIPPED_DRAFT_CHANGED: 'Draft changed or unavailable · not sent',
  SKIPPED_HOLD_UNVERIFIED: 'Hold On notice — restriction not confirmed',
  SKIPPED_COMPOSER_TIMEOUT: 'Message box did not load',
  SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE: 'Normal skip: this line was already messaged recently',
  SKIPPED_ALL_LINES_RECENTLY_MESSAGED: 'Normal skip: all checked lines were already messaged recently',
  SKIPPED_ALL_LINES_DNC: 'DNC on all checked lines · account-wide status unverified',
  SKIPPED_ALL_LINES_SMS_DNC: 'Every listed line marked DNC for texts · no activity added',
  SKIPPED_ALL_SMS_DISABLED: 'SMS disabled on every listed line · text DNC inferred, no activity added',
  SKIPPED_DNC_SAVED: 'Full account DNC successfully logged',
  SKIPPED_DNC_SAVE_UNVERIFIED: 'DNC save not confirmed · do not retry; check Statflo',
  SKIPPED_DNC_NOT_LOGGED: 'DNC activity not submitted · review in Statflo',
  SKIPPED_MIXED_LINE_BLOCKS: 'Different restrictions on different lines · skipped',
  SKIPPED_DNC_UNVERIFIED: 'No usable SMS controls · line eligibility unverified',
  SKIPPED_SEND_STATE_UNCERTAIN: 'Send not confirmed · check the conversation before retrying',
  SKIPPED_NO_ELIGIBLE_LINE: 'Could not verify an eligible SMS line',
  SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE: 'Message composer unavailable',
  SKIPPED_LINES_NOT_FULLY_ATTEMPTED: 'Not all phone lines could be checked',
  SKIPPED_ACCOUNT_VIEW_UNAVAILABLE: 'Account view unavailable',
  SKIPPED_UNKNOWN_RESULT: 'Unrecognized result',
};

const TECHNICAL_REASONS = new Set([
  'LEGACY_RESTRICTION',
  'INCONSISTENT_RESTRICTION',
  'SKIPPED_DNC_SAVE_UNVERIFIED',
  'SKIPPED_DNC_NOT_LOGGED',
  'SKIPPED_HOLD_UNVERIFIED',
  'SKIPPED_COMPOSER_TIMEOUT',
  'SKIPPED_DNC_UNVERIFIED',
  'SKIPPED_ALL_SMS_DISABLED',
  'SKIPPED_DRAFT_CHANGED',
  'SKIPPED_NO_ELIGIBLE_LINE',
  'SKIPPED_SEND_STATE_UNCERTAIN',
  'SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE',
  'SKIPPED_LINES_NOT_FULLY_ATTEMPTED',
  'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE',
  'SKIPPED_UNKNOWN_RESULT',
]);

export function skipReasonLabel(reason) {
  // An unrecognized or legacy code cannot verify an account update.
  return Object.hasOwn(LABELS, reason) ? LABELS[reason] : 'Skip reason unverified';
}

// Render only explicit recent-message events as normal skips. A detection
// error, a generic hold or a marker embedded in another event is not proof.
export function recentMessageLog(text) {
  const event = String(text ?? '').replace(/^\[(?:INFO|WARN)\]\s+(?:\d{4}-\d\d-\d\dT\S+\s+)?/, '');
  if (!/^\[(?:SMS_COOLDOWN_DETECTED|SMS_LINE_COOLDOWN_SKIP_NO_DNC|EVERYONE_LINE_COOLDOWN_SKIPPED|SMS_SEND_BLOCKED_COOLDOWN_DETECTED)\](?: |$)/.test(event)) return null;
  const line = event.match(/\bline=(\d{1,4})\b/)?.[1];
  return line ? `Normal skip: line ${line} was already messaged recently.`
    : LABELS.SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE + '.';
}

// Live counters separate historical restrictions; cloud totals already include them.
export function skippedTotal(run) {
  return Number(run?.skipped_count ?? (Number(run?.skipped || 0) + Number(run?.dnc || 0))) || 0;
}

export function skipBreakdown(run) {
  const counts = run?.skip_reasons || run?.skipReasons || {};
  const dnc = Math.max(0, Number(run?.dnc_count ?? run?.dnc) || 0);
  const saved = Math.max(0, Number(counts.SKIPPED_DNC_SAVED) || 0);
  // New saves count in both the DNC counter and the reason map. A legacy
  // counter alone, or a reason without its matching count, is not proof.
  const inconsistent = saved > 0 && (!Number.isSafeInteger(saved) || saved > dnc || saved > skippedTotal(run));
  const reasons = Object.entries(counts)
    .filter(([reason]) => reason !== 'SKIPPED_DNC_SAVED' || !inconsistent)
    .map(([reason, count]) => ({ reason, label: skipReasonLabel(reason), count: Math.max(0, Number(count) || 0) }))
    .filter(item => item.count > 0)
    .sort((a, b) => b.count - a.count);
  if (inconsistent) reasons.push({ reason: 'INCONSISTENT_RESTRICTION', label: 'Account update unverified · check Statflo', count: saved });
  else if (dnc > saved) reasons.push({ reason: 'LEGACY_RESTRICTION', label: 'Legacy restriction · account-wide status unverified', count: dnc - saved });
  return reasons;
}

// History receives the public status and counts, not the local stop details.
export function runIncomplete(run) {
  return run?.status === 'incomplete' || run?.status === 'sign_in_required';
}

export function incompleteSummary(run) {
  if (!runIncomplete(run)) return null;
  const sent = Math.max(0, Number(run.sent_count ?? run.messaged) || 0);
  return `${sent} sent; completion could not be verified.`;
}

export function runFailed(run) {
  return !runIncomplete(run) && (Boolean(run?._runError) || run?.status === 'failed' || run?.status === 'error');
}

export function completionStatus(stats, exitCode) {
  if (runIncomplete(stats)) return stats.status;
  if (exitCode !== 0 || runFailed(stats)) return 'error';
  if (stats?.status === 'browser_closed' || stats?.status === 'stopped') return 'stopped';
  return 'complete';
}

export function runNeedsReview(run) {
  if (runIncomplete(run) || runFailed(run) || ['browser_closed', 'stopped', 'completed_with_errors'].includes(run?.status)) return true;
  const breakdown = skipBreakdown(run);
  if (breakdown.some(item => TECHNICAL_REASONS.has(item.reason))) return true;
  const failed = Number(run?.failed_count ?? run?.failed) || 0;
  const sent = Number(run?.sent_count ?? run?.messaged) || 0;
  const skipped = skippedTotal(run);
  if (failed > 0) return true;
  if (run?.status !== 'completed_no_sends' && (sent > 0 || !skipped)) return false;
  // A zero-send run is normal only when every skip is accounted for.
  return !skipped || breakdown.some(({ reason }) =>
    reason !== 'SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE' && reason !== 'SKIPPED_ALL_LINES_RECENTLY_MESSAGED' &&
    reason !== 'SKIPPED_MIXED_LINE_BLOCKS' && reason !== 'SKIPPED_ALL_LINES_SMS_DNC' && reason !== 'SKIPPED_DNC_SAVED'
  ) || breakdown.reduce((sum, item) => sum + item.count, 0) !== skipped;
}

export function runGuidance(run) {
  if (runIncomplete(run)) {
    const detail = run.status === 'sign_in_required'
      ? 'Sign in to Statflo to check the selected list and message history.'
      : run._runError === 'smartlist-visible-already-processed'
        ? 'All visible clients were already handled. Check the list in Statflo for remaining contacts.'
        : 'Check the selected list and message history in Statflo.';
    return `${incompleteSummary(run)} ${detail} Do not resend messages already recorded.`;
  }
  if (runFailed(run)) {
    switch (run?._runError) {
      case 'statflo-sign-in-required':
        return 'Sign in to Statflo and check the selected list and earlier messages. Do not resend messages already recorded.';
      case 'smartlist-visible-already-processed':
        return 'All visible clients were already handled. StatfloBot stopped to avoid repeats, but could not verify the end of the list. Wait for Statflo to refresh and check for remaining clients.';
      case 'smartlist-exhaustion-unverified':
      case 'smartlist-recovery-failed-before-exhaustion':
      case 'smartlist-recovery-failed-after-outcome':
      case 'statflo-transition-unresolved':
      case 'statuslist-recovery-failed-after-outcome':
      case 'statuslist-recovery-failed-before-exhaustion':
        return 'StatfloBot could not confirm the end of the list. Check your Statflo sign-in and the selected list. Do not resend messages already recorded.';
      default:
        return 'The run failed. Check your Statflo sign-in, wait for the list to load and verify any earlier sends before retrying. Send a report to support if the problem continues.';
    }
  }
  if (run?.status === 'browser_closed' || run?.status === 'stopped') {
    return 'This run stopped early. Check which clients were already contacted in Statflo before continuing.';
  }
  if (run?.status === 'completed_with_errors' || Number(run?.failed_count ?? run?.failed) > 0) {
    return 'One or more clients failed. Check their message history in Statflo before retrying or send this run to support.';
  }
  if (!runNeedsReview(run)) return null;

  const breakdown = skipBreakdown(run);
  const reasons = breakdown.map(item => item.reason);
  if (reasons.includes('SKIPPED_DNC_SAVE_UNVERIFIED') || reasons.includes('INCONSISTENT_RESTRICTION')) {
    return 'The account update could not be confirmed. Do not retry the save. Check the activity history in Statflo first.';
  }
  if (reasons.includes('SKIPPED_DNC_NOT_LOGGED')) {
    return 'StatfloBot stopped before submitting the DNC activity. Review the account and its restrictions in Statflo.';
  }
  if (reasons.length === 0 && Number(run?.dnc_count ?? run?.dnc ?? 0) === 0) {
    return 'This run sent no messages, but this older report did not save the skip breakdown. Confirm the contacts were not messaged in Statflo before rerunning.';
  }
  if (reasons.includes('SKIPPED_HOLD_UNVERIFIED')) {
    return 'Statflo showed “Hold On” without a confirmed restriction. Wait for the notice to clear and check message history in Statflo before retrying.';
  }
  if (reasons.includes('SKIPPED_COMPOSER_TIMEOUT')) {
    return 'Wait for the message box to load in Statflo. Check for earlier sends before retrying any skipped client.';
  }
  if (reasons.includes('SKIPPED_SEND_STATE_UNCERTAIN')) {
    return 'Statflo did not confirm the send. Check the conversation before retrying to avoid a duplicate.';
  }
  if (reasons.includes('SKIPPED_DNC_UNVERIFIED')) {
    return 'The SMS controls were unavailable. That does not establish an opt-out. Check the contact’s lines in Statflo.';
  }
  if (reasons.includes('SKIPPED_ALL_SMS_DISABLED')) {
    return 'Every listed text button stayed disabled. No text was sent to those contacts. Check the restrictions in Statflo before changing an account.';
  }
  if (reasons.includes('LEGACY_RESTRICTION')) {
    return 'This older record does not confirm an account-wide update. Check the account in Statflo.';
  }
  if (reasons.some(reason => TECHNICAL_REASONS.has(reason))) {
    return 'Some contacts were blocked by a safety or page-access condition. Check any uncertain sends in Statflo, then retry only after confirming no message was delivered.';
  }
  const skipped = skippedTotal(run);
  if (breakdown.reduce((sum, item) => sum + item.count, 0) !== skipped) {
    return 'The recorded reasons do not account for every skip. Check the message history in Statflo before retrying.';
  }
  if (reasons.includes('SKIPPED_MATCHING_MESSAGE')) {
    return 'The latest message already matched the draft for one or more contacts. No new message was sent to those contacts. Review the breakdown before retrying.';
  }
  if (reasons.includes('SKIPPED_ALL_LINES_DNC')) {
    return 'All checked lines for those skipped contacts showed an opt-out. This does not confirm an account-wide update.';
  }
  return 'The reason for each skip could not be verified. Check the contact history in Statflo.';
}
