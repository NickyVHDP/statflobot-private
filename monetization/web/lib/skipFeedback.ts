export const FEEDBACK_ANSWERS: Record<string, string> = {
  yes: 'Customer saw a Statflo waiting-period notice for the skipped contacts.',
  some: 'Customer saw a Statflo waiting-period notice for some, but not all, skipped contacts.',
  no: 'Customer did not see a Statflo waiting-period notice.',
  unsure: 'Customer is not sure or did not check the skipped contacts.',
};

const UNCLEAR_REASONS = new Set([
  'SKIPPED_DRAFT_CHANGED',
  'SKIPPED_DNC_UNVERIFIED',
  'SKIPPED_COMPOSER_TIMEOUT',
  'SKIPPED_HOLD_UNVERIFIED',
  'SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE',
  'SKIPPED_NO_ELIGIBLE_LINE',
  'SKIPPED_LINES_NOT_FULLY_ATTEMPTED',
  'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE',
  'SKIPPED_UNKNOWN_RESULT',
]);

export function needsSkipFeedback(run: any): boolean {
  return Object.entries(run?.skip_reasons || {}).some(([reason, count]) => UNCLEAR_REASONS.has(reason) && Number(count) > 0);
}

// Persisted support-ticket format. Keep existing descriptions readable.
const OBSERVATION = 'CUSTOMER OBSERVATION — not a verified eligibility decision';
const NOTE_PREFIX = 'Customer explanation:\n';
const NO_NOTE = 'No additional explanation provided.';
const OUTCOMES = 'RECORDED BOT OUTCOMES — unchanged by this feedback';

export function parseFeedbackDescription(text: string, runId: string) {
  const [heading, answer] = text.split('\n\n', 2);
  if (heading !== OBSERVATION || !Object.values(FEEDBACK_ANSWERS).includes(answer)) return null;
  const start = `${OBSERVATION}\n\n${answer}\n\n`.length;
  const end = text.indexOf(`\n\n${OUTCOMES}\n\nRun ID: ${runId}\n`, start);
  if (end < 0) return null;
  const explanation = text.slice(start, end);
  if (explanation === NO_NOTE) return { answer, note: null };
  if (!explanation.startsWith(NOTE_PREFIX)) return null;
  const note = explanation.slice(NOTE_PREFIX.length);
  return note.length <= 1000 ? { answer, note } : null;
}

export function feedbackDescription(run: any, answer: string, note: string): string {
  const count = (value: unknown) => Math.max(0, Math.floor(Number(value) || 0));
  const reasons = Object.entries(run.skip_reasons || {})
    .filter(([reason, value]) => /^SKIPPED_[A-Z0-9_]{1,80}$/.test(reason) && count(value) > 0)
    .map(([reason, value]) => `${reason}: ${count(value)}`).join('\n');
  return [
    OBSERVATION,
    FEEDBACK_ANSWERS[answer],
    note ? NOTE_PREFIX + note : NO_NOTE,
    OUTCOMES,
    `Run ID: ${run.id}`,
    `List: ${run.list_name || 'unknown'} · Mode: ${run.mode || 'unknown'}`,
    `Sent: ${count(run.sent_count)} · Skipped: ${count(run.skipped_count)} · Failed: ${count(run.failed_count)}`,
    reasons,
    'Feedback does not override cooldown, DNC, duplicate-message, or uncertain-send protection.',
  ].filter(Boolean).join('\n\n');
}
