const LABELS = {
  SKIPPED_MATCHING_MESSAGE: 'Latest outbound message already matches',
  SKIPPED_DRAFT_CHANGED: 'Draft changed or unavailable · not sent',
  SKIPPED_HOLD_UNVERIFIED: 'Hold On notice — restriction not confirmed',
  SKIPPED_COMPOSER_TIMEOUT: 'Message box did not load',
  SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE: 'Recently messaged',
  SKIPPED_ALL_LINES_RECENTLY_MESSAGED: 'Recent-message notice on checked lines',
  SKIPPED_ALL_LINES_DNC: 'DNC signal on checked lines',
  SKIPPED_MIXED_LINE_BLOCKS: 'Recent-message and DNC signals on different lines',
  SKIPPED_DNC_UNVERIFIED: 'No usable SMS controls · DNC not recorded',
  SKIPPED_SEND_STATE_UNCERTAIN: 'Send status uncertain',
  SKIPPED_NO_ELIGIBLE_LINE: 'No eligible line confirmed',
  SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE: 'Message composer unavailable',
  SKIPPED_LINES_NOT_FULLY_ATTEMPTED: 'Not all phone lines could be checked',
  SKIPPED_ACCOUNT_VIEW_UNAVAILABLE: 'Account view unavailable',
  SKIPPED_UNKNOWN_RESULT: 'Unrecognized result',
};

const TECHNICAL_REASONS = new Set([
  'SKIPPED_HOLD_UNVERIFIED',
  'SKIPPED_COMPOSER_TIMEOUT',
  'SKIPPED_DNC_UNVERIFIED',
  'SKIPPED_DRAFT_CHANGED',
  'SKIPPED_NO_ELIGIBLE_LINE',
  'SKIPPED_SEND_STATE_UNCERTAIN',
  'SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE',
  'SKIPPED_LINES_NOT_FULLY_ATTEMPTED',
  'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE',
  'SKIPPED_UNKNOWN_RESULT',
]);

export function skipReasonLabel(reason) {
  if (LABELS[reason]) return LABELS[reason];
  return String(reason || 'Unknown reason')
    .replace(/^SKIPPED_/, '')
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/^./, value => value.toUpperCase());
}

export function skipBreakdown(run) {
  const reasons = Object.entries(run?.skip_reasons || run?.skipReasons || {})
    .map(([reason, count]) => ({ reason, label: skipReasonLabel(reason), count: Math.max(0, Number(count) || 0) }))
    .filter(item => item.count > 0)
    .sort((a, b) => b.count - a.count);
  const dnc = Math.max(0, Number(run?.dnc_count ?? run?.dnc) || 0);
  if (dnc > 0) reasons.push({ reason: 'DNC_LOGGED', label: 'Do-not-contact protected', count: dnc });
  return reasons;
}

// A list/navigation interruption is a run failure, not another failed client.
// History carries the status but not the private logs or local reason code.
export function runFailed(run) {
  return Boolean(run?._runError) || run?.status === 'failed' || run?.status === 'error';
}

export function completionStatus(stats, exitCode) {
  if (exitCode !== 0 || runFailed(stats)) return 'error';
  if (stats?.status === 'browser_closed' || stats?.status === 'stopped') return 'stopped';
  return 'complete';
}

export function runNeedsReview(run) {
  if (runFailed(run) || ['browser_closed', 'stopped', 'completed_with_errors', 'completed_no_sends'].includes(run?.status)) return true;
  if (skipBreakdown(run).some(item => TECHNICAL_REASONS.has(item.reason))) return true;
  const failed = Number(run?.failed_count ?? run?.failed) || 0;
  const sent = Number(run?.sent_count ?? run?.messaged) || 0;
  const skipped = Number(run?.skipped_count ?? ((run?.skipped || 0) + (run?.dnc || 0))) || 0;
  return failed > 0 || (
    sent === 0 && skipped > 0
  );
}

export function runGuidance(run) {
  if (runFailed(run)) {
    switch (run?._runError) {
      case 'statflo-sign-in-required':
        return 'Sign in to Statflo and wait for the selected list to load. Check which clients were already contacted before retrying.';
      case 'smartlist-visible-already-processed':
        return 'All visible clients were already handled. StatfloBot stopped to avoid repeats, but could not verify the end of the list. Wait for Statflo to refresh and check for remaining clients.';
      case 'smartlist-exhaustion-unverified':
      case 'smartlist-recovery-failed-before-exhaustion':
      case 'smartlist-recovery-failed-after-outcome':
      case 'statflo-transition-unresolved':
      case 'statuslist-recovery-failed-after-outcome':
      case 'statuslist-recovery-failed-before-exhaustion':
        return 'StatfloBot could not confirm the end of the list. Check your Statflo sign-in and wait for the list to load. Verify earlier sends before retrying any remaining clients.';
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

  const reasons = skipBreakdown(run).map(item => item.reason);
  if (reasons.length === 0 && Number(run?.dnc_count ?? run?.dnc ?? 0) === 0) {
    return 'This run sent no messages, but this older report did not save the skip breakdown. Confirm the contacts were not messaged in Statflo before rerunning.';
  }
  if (reasons.includes('SKIPPED_HOLD_UNVERIFIED')) {
    return 'Statflo showed “Hold On” without a confirmed restriction. Wait for the notice to clear and check message history in Statflo before retrying.';
  }
  if (reasons.includes('SKIPPED_COMPOSER_TIMEOUT')) {
    return 'Wait for the message box to load in Statflo. Check for earlier sends before retrying any skipped client.';
  }
  if (reasons.some(reason => TECHNICAL_REASONS.has(reason))) {
    return 'Some contacts were blocked by a safety or page-access condition. Check any uncertain sends in Statflo, then retry only after confirming no message was delivered.';
  }
  if (reasons.includes('SKIPPED_MATCHING_MESSAGE')) {
    return 'The latest message already matched the draft for one or more contacts. No new message was sent to those contacts. Review the breakdown before retrying.';
  }
  return 'No automation failure was recorded. These contacts were protected by recent-message or DNC rules, so another immediate run is not needed.';
}
