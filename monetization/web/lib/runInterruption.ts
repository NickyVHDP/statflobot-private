// Both statuses survive the normal customer projection, even when no log
// was captured. Do not infer an interruption from a count or a log warning.
export function runInterruption(run: { status?: string; sent_count?: number }) {
  const auth = run.status === 'sign_in_required';
  if (!auth && run.status !== 'incomplete') return null;
  const count = run.sent_count;
  const summary = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
    ? `${count} sent; completion could not be verified.`
    : 'Completion could not be verified.';
  return {
    category: auth ? 'session_login' : 'list_recovery',
    categoryLabel: auth ? 'Sign-in required' : 'List incomplete',
    summary,
  };
}
