import { parseFeedbackDescription } from '@/lib/skipFeedback';
import { isValidReportReference, MAX_DESCRIPTION_CHARS, redactDiagnosticText } from '@/lib/supportReports';
import type { createServiceClient } from '@/lib/supabase/server';

type Run = { id: string; user_id: string; skipped_count: number };
type FeedbackReport = {
  user_id: string;
  bot_run_id: string;
  submission_id: string;
  subject: string;
  description: string;
  created_at: string;
  reference: string;
};

// Read only the observation written by feedbackDescription(). The support
// queue also accepts ordinary free-form tickets; never echo those or use the
// embedded totals as a substitute for the run's recorded outcomes.
function readObservation(report: FeedbackReport) {
  if (!report.subject?.startsWith('Run skip feedback — ') ||
      report.submission_id !== report.bot_run_id ||
      typeof report.description !== 'string') return null;

  const text = report.description.slice(0, MAX_DESCRIPTION_CHARS).replace(/\r\n/g, '\n');
  const observation = parseFeedbackDescription(text, report.bot_run_id);
  if (!observation) return null;
  return {
    answer: observation.answer,
    note: redactDiagnosticText(observation.note, { freeText: true, maskContact: true }).trim().slice(0, 1000) || null,
    reference: isValidReportReference(report.reference) ? report.reference.trim() : null,
    createdAt: report.created_at,
  };
}

export async function loadOwnerSkipFeedback(svc: ReturnType<typeof createServiceClient>, runs: Run[]) {
  const owners = new Map(runs.filter(run => run.skipped_count > 0).map(run => [run.id, run.user_id]));
  const ids = [...owners.keys()];
  const feedback = new Map<string, NonNullable<ReturnType<typeof readObservation>>>();
  // Keep PostgREST URLs bounded even for a full history window. The form
  // reserves one submission per (account, run). Never guess by date or list.
  const batchSize = 80;
  try {
    for (let index = 0; index < ids.length; index += batchSize) {
      const batch = ids.slice(index, index + batchSize);
      const { data, error } = await svc.from('support_reports')
        .select('user_id, bot_run_id, submission_id, subject, description, reference, created_at')
        .in('bot_run_id', batch)
        .like('subject', 'Run skip feedback — %')
        .limit(batchSize + 1);
      if (error || !data || data.length > batchSize) return null;
      for (const report of data as FeedbackReport[]) {
        if (!report.user_id || owners.get(report.bot_run_id) !== report.user_id) continue;
        const observation = readObservation(report);
        if (observation) feedback.set(report.bot_run_id, observation);
      }
    }
  } catch {
    // Optional support data must never take the run history offline.
    return null;
  }
  return feedback;
}
