// ESM mirror of src/runOutcomes.js for the web service and desktop UI.
// All counts are per contact except duplicate rows. Cloud skipped_count
// includes DNC; live skipped excludes it. Never infer a verified save from a
// badge or a counter alone. Keep this projection separate from send decisions.
function outcomeBreakdown(run) {
  run = run || {};
  let inconsistent = run.accountingMismatch === true;
  const count = value => {
    if (value == null) return 0;
    if (Number.isSafeInteger(value) && value >= 0) return value;
    inconsistent = true;
    return 0;
  };
  const sent = count(run.sent_count ?? run.messaged);
  const failed = count(run.failed_count ?? run.failed);
  const duplicates = count(run.duplicate_skipped_count ?? run.duplicateSkipped);
  const dnc = count(run.dnc_count ?? run.dnc);
  const cloud = run.skipped_count != null;
  const total = cloud ? count(run.skipped_count) : count(run.skipped) + dnc;
  const reasons = run.skip_reasons ?? run.skipReasons ?? {};
  let safeSkips = 0, saved = 0, explained = 0;
  for (const [reason, value] of Object.entries(reasons)) {
    const n = count(value);
    explained += n;
    switch (reason) {
      case 'SKIPPED_DNC_SAVED': saved = n; break;
      case 'SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE':
      case 'SKIPPED_ALL_LINES_RECENTLY_MESSAGED':
      case 'SKIPPED_MATCHING_MESSAGE':
      case 'SKIPPED_MIXED_LINE_BLOCKS':
      case 'SKIPPED_ALL_LINES_SMS_DNC':
        safeSkips += n;
    }
  }
  // Older histories can lack reasons. An unexplained remainder is review,
  // never an invented opt-out, safe skip or failed contact.
  if (dnc > total || saved > dnc || explained > total ||
      explained - saved > total - dnc || !Number.isSafeInteger(total + sent + failed) ||
      (run.processed != null && count(run.processed) !== sent + failed + total) ||
      (run.status === 'completed_no_sends' && sent > 0)) inconsistent = true;
  // The engine knows the processed count, which cloud history does not store.
  // Read only the exact machine record; never return the underlying line.
  const receipt = typeof run.raw_log_sanitized === 'string' &&
    run.raw_log_sanitized.match(/^\[INFO\] \[RUN_ACCOUNTING\] sent=(\d{1,6}) safeSkips=(\d{1,6}) dncSaved=(\d{1,6}) reviewSkips=(\d{1,6}) failed=(\d{1,6}) duplicateSkipped=(\d{1,6}) inconsistent=(true|false) lineReview=(true|false) assessment=(run_failed|stopped|incomplete|client_errors|review|clean|no_contacts)$/m);
  if (receipt) {
    const expected = [sent, safeSkips, saved, total - safeSkips - saved, failed, duplicates];
    if (receipt[7] === 'true' || expected.some((n, i) => Number(receipt[i + 1]) !== n)) inconsistent = true;
  }
  const dncSaved = !inconsistent && saved === dnc ? saved : 0;
  if (inconsistent) safeSkips = 0;
  return {
    sent, safeSkips, dncSaved, reviewSkips: total - safeSkips - dncSaved, failed,
    duplicates, inconsistent, lineReview: run.lineReview === true || !!(receipt && receipt[8] === 'true'),
  };
}

export { outcomeBreakdown };
