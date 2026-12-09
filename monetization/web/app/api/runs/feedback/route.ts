import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient, getAuthUser } from '@/lib/supabase/server';
import { isUuid } from '@/lib/supportReports';
import { FEEDBACK_ANSWERS, feedbackDescription, needsSkipFeedback } from '@/lib/skipFeedback';
import { POST as submitSupportReport } from '@/app/api/support/report/route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Use the existing private support queue and provider idempotency. No new
// migration, automatic sends, run-outcome writes, or customer diagnostic access.
export async function POST(req: NextRequest) {
  const user = await getAuthUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Not authenticated' }, { status: 401 });
  let body: any;
  try { body = await req.json(); }
  catch { return NextResponse.json({ ok: false, error: 'Invalid JSON' }, { status: 400 }); }
  if (!body || !isUuid(body.runId) || typeof body.answer !== 'string' ||
      !Object.hasOwn(FEEDBACK_ANSWERS, body.answer) ||
      (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 1000))) {
    return NextResponse.json({ ok: false, error: 'Choose an answer and keep the optional explanation under 1,000 characters.' }, { status: 400 });
  }
  const { data: run, error } = await createServiceClient().from('bot_runs')
    .select('id, list_name, mode, status, sent_count, skipped_count, failed_count, skip_reasons, app_version, platform')
    .eq('id', body.runId).eq('user_id', user.id).maybeSingle();
  if (error) return NextResponse.json({ ok: false, error: 'This run is temporarily unavailable. Try again shortly.' }, { status: 503 });
  if (!run) return NextResponse.json({ ok: false, error: 'Run not found for this account.' }, { status: 404 });
  if (!needsSkipFeedback(run)) return NextResponse.json({ ok: false, error: 'This run does not need skip feedback.' }, { status: 409 });
  if (!user.email) return NextResponse.json({ ok: false, error: 'An account email is required to send feedback.' }, { status: 400 });

  // All context comes from the owned cloud row. A replay for this run reuses the
  // same support submission id and cannot create a second ticket or email.
  const report = {
    historyRunId: run.id,
    submissionId: run.id,
    contactEmail: user.email,
    accountEmail: user.email,
    subject: `Run skip feedback — ${run.list_name || 'Unknown list'}`,
    description: feedbackDescription(run, body.answer, (body.note || '').trim()),
    version: run.app_version,
    runStatus: run.status,
    platform: run.platform,
    timestamp: new Date().toISOString(),
  };
  return submitSupportReport(new NextRequest(req.url, {
    method: 'POST', headers: req.headers, body: JSON.stringify(report),
  }));
}
