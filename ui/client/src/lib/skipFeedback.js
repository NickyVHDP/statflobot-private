// Feedback is an observation, never permission to send or a new run outcome.
export const SKIP_FEEDBACK_CHOICES = [
  { value: 'yes', label: 'Yes, for the skipped contacts' },
  { value: 'some', label: 'For some, but not all' },
  { value: 'no', label: 'No, I didn’t see that notice' },
  { value: 'unsure', label: 'I’m not sure / didn’t check' },
];

const UNCLEAR_REASONS = new Set([
  'SKIPPED_DNC_UNVERIFIED',
  'SKIPPED_COMPOSER_TIMEOUT',
  'SKIPPED_HOLD_UNVERIFIED',
  'SKIPPED_DRAFT_CHANGED',
  'SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE',
  'SKIPPED_NO_ELIGIBLE_LINE',
  'SKIPPED_LINES_NOT_FULLY_ATTEMPTED',
  'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE',
  'SKIPPED_UNKNOWN_RESULT',
]);

export function needsSkipFeedback(run) {
  const reasons = run?.skip_reasons || run?.skipReasons || {};
  return Object.entries(reasons).some(([reason, count]) => UNCLEAR_REASONS.has(reason) && Number(count) > 0);
}
