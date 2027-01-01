// The owner's next step depends on recorded outcomes. An optional form
// answer never converts an unexplained skip into a verified cooldown.
export function ownerSkipGuidance(run) {
  switch (run.skipCategory) {
    case 'uncertain_send':
      return 'Delivery is uncertain. Ask the user to check the conversation before any retry to avoid sending twice.';
    case 'unverified_dnc':
      return 'Unavailable SMS controls do not establish an opt-out. No DNC was recorded for these skips.';
    case 'unclear_skip':
      return run.skip_reasons?.SKIPPED_HOLD_UNVERIFIED
        ? 'Statflo showed Hold On. This alone does not establish a recent message or opt-out. Compare the user’s observation with the page checks.'
        : 'Some skips lack a clear reason. Check the recorded events and any feedback before retrying.';
    case 'technical_skip':
      if (run.skip_reasons?.SKIPPED_COMPOSER_TIMEOUT > 0) {
        return 'The message box did not load in time. A missing field is not proof of cooldown or DNC. Compare the page checks and any sign-in or list recovery warnings.';
      }
      if (run.skip_reasons?.SKIPPED_DRAFT_CHANGED > 0) {
        return 'The draft was missing or changed before dispatch. The bot did not send those drafts. Ask whether the editor cleared or replaced the text.';
      }
      return 'The bot could not use part of the page or check every line. Compare the recorded checks with the user’s observation before drawing conclusions about a waiting period.';
    case 'cooldown':
      return 'A recent-message restriction was recorded. An immediate retry is not needed.';
    case 'matching_message':
      return 'A matching message was already present. These skips did not send anything new and do not establish a waiting period.';
    case 'protected_skip':
      return 'The bot skipped these contacts to avoid repeat or restricted messages. A match alone does not establish a waiting period.';
    case 'dnc':
      return 'Respect the recorded restrictions. A signal on a checked line does not establish account-wide DNC.';
    default:
      return 'The recorded reasons do not fully explain these skips. Ask what the user saw; a missing control alone does not prove a waiting period.';
  }
}

export function filterOwnerRuns(runs, filter) {
  switch (filter) {
    case 'review': return runs.filter(run => run.needsReview);
    case 'successful': return runs.filter(run => !run.needsReview);
    case 'skipped': return runs.filter(run => run.skipped_count > 0);
    case 'feedback': return runs.filter(run => run.skipFeedback);
    default: return runs;
  }
}

// Keep free-form support notes and ticket references out of repair bundles.
export function exportOwnerRun({ skipFeedback, ...run }) {
  return { ...run, skipFeedback: skipFeedback ? { answer: skipFeedback.answer } : null };
}
