import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient, getAuthUser } from '@/lib/supabase/server';
import { isAdminEmail, isOwnerEmail } from '@/lib/admin';
import { classifyReliabilityLog, classifySkips, comparePageChecks, isReportableFailure, needsLineReview, runDiagnostics, runPositions, runEvidence, skipEventExcerpt } from '@/lib/reliability';
import { compareVersions, getPublicAppVersion, sanitizeSupportDiagnosticText } from '@/lib/supportReports';
import { loadOwnerSkipFeedback } from '@/lib/ownerSkipFeedback';
import { runInterruption } from '@/lib/runInterruption';
import { outcomeBreakdown } from '../../../../lib/runOutcomes.js';

export const dynamic = 'force-dynamic';
const HISTORY_DAYS = 30;
const HISTORY_LIMIT = 500;

type ReliabilityRunRow = {
  id: string;
  user_id: string;
  created_at: string;
  list_name: string | null;
  mode: string | null;
  status: string;
  sent_count: number;
  skipped_count: number;
  failed_count: number;
  dnc_count: number;
  duplicate_skipped_count: number;
  skip_reasons: Record<string, number>;
  raw_log_sanitized: string | null;
  app_version: string | null;
  platform: string | null;
};

/**
 * GET /api/admin/reliability
 * Fleet-wide, owner-only run activity and reliability review. Account identity
 * is returned only to the verified owner so they can tell who is actively using
 * the product; customer/contact data from Statflo and message content remain
 * excluded. Diagnostic text was sanitized before bot_runs insert.
 */
export async function GET(req: NextRequest) {
  const user = await getAuthUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Not authenticated' }, { status: 401 });
  if (!isAdminEmail(user.email)) {
    return NextResponse.json({ ok: false, error: 'Admin access required' }, { status: 403 });
  }
  // Extra support admins are not owners of the fleet-wide activity view.
  if (!isOwnerEmail(user.email)) {
    return NextResponse.json({ ok: false, error: 'Owner access required' }, { status: 403 });
  }

  const cutoff = new Date(Date.now() - HISTORY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const svc = createServiceClient();
  const projection = 'id, user_id, created_at, list_name, mode, status, sent_count, skipped_count, failed_count, dnc_count, duplicate_skipped_count, skip_reasons, raw_log_sanitized, app_version, platform';
  const { data, error, count } = await svc
    .from('bot_runs')
    .select(projection, { count: 'exact' })
    .gte('created_at', cutoff)
    .order('created_at', { ascending: false })
    .limit(HISTORY_LIMIT);

  if (error) {
    console.error('[api/admin/reliability] query failed:', error.message);
    return NextResponse.json({ ok: false, error: 'Failed to load reliability review' }, { status: 500 });
  }

  const rows = (data ?? []) as ReliabilityRunRow[];
  const userIds = [...new Set(rows.map((run) => run.user_id).filter(Boolean))];
  const [{ data: profiles, error: profilesError }, feedback] = await Promise.all([
    userIds.length
      ? svc.from('profiles').select('id, email, full_name').in('id', userIds)
      : { data: [], error: null },
    loadOwnerSkipFeedback(svc, rows),
  ]);
  if (profilesError) {
    console.warn(`[api/admin/reliability] profile lookup failed: ${profilesError.message}`);
  }
  const profilesById = new Map<string, any>((profiles ?? []).map((profile: any) => [profile.id, profile]));
  const authEmailsById = new Map<string, string>();
  await Promise.all(userIds.map(async (userId) => {
    if (profilesById.get(userId)?.email) return;
    const { data: authData } = await svc.auth.admin.getUserById(userId);
    if (authData?.user?.email) authEmailsById.set(userId, authData.user.email);
  }));

  const runs = rows.map((run) => {
    const reportableFailure = isReportableFailure(run);
    const skip = classifySkips(run);
    const diagnostics = runDiagnostics(run.raw_log_sanitized);
    const accounting = outcomeBreakdown(run);
    const lineReview = accounting.lineReview || needsLineReview(diagnostics, run.raw_log_sanitized);
    const interruption = runInterruption(run);
    const completed = ['completed', 'completed_no_sends'].includes(run.status);
    const unverified = (!completed && run.status !== 'stopped') ||
      (run.status === 'completed_no_sends' && run.sent_count !== 0);
    const needsReview = !!interruption || reportableFailure || unverified || !!skip?.needsReview || lineReview || accounting.inconsistent;
    // Preserve the reason independently of the terminal status. An intentional
    // stop or a list with no work is neither a failure nor a clean run.
    const neutral = run.status === 'stopped' ? { category: 'stopped', categoryLabel: 'Stopped' }
      : run.status === 'browser_closed' ? { category: 'browser_closed', categoryLabel: 'Browser closed' }
      : unverified ? { category: 'unverified', categoryLabel: 'Run status unverified' }
      : !needsReview && !run.sent_count && !run.skipped_count
        ? { category: 'empty', categoryLabel: 'No contact outcomes' }
        : null;
    const classification = interruption
      ? { ...interruption, markers: classifyReliabilityLog(run.raw_log_sanitized).markers }
      : reportableFailure
        ? classifyReliabilityLog(run.raw_log_sanitized)
        : neutral ? { ...neutral, markers: [] }
          : accounting.inconsistent ? { category: 'count_mismatch', categoryLabel: 'Recorded counts disagree', markers: [] }
          : lineReview && !skip?.needsReview
            ? { category: 'line_review', categoryLabel: 'Check line activity', markers: [] }
            : { category: skip?.category ?? 'successful', categoryLabel: skip?.categoryLabel ?? 'Completed run', markers: [] };
    const profile: any = profilesById.get(run.user_id);
    const { user_id: _userId, raw_log_sanitized, ...safeRun } = run;
    // Never return arbitrary structured header values, even inside a failure log.
    const excerpt = reportableFailure || interruption
      ? sanitizeSupportDiagnosticText(raw_log_sanitized?.replace(/^.*\[RUN_(?:DIAGNOSTICS|EVIDENCE)\].*$/gm, ''), 10_000).trim()
      : skip?.needsReview || lineReview ? skipEventExcerpt(raw_log_sanitized) : null;
    return {
      ...safeRun,
      ...classification,
      reportableFailure,
      needsReview,
      skipCategory: skip?.category ?? null,
      skipFeedback: feedback?.get(run.id) ?? null,
      diagnostics,
      positions: runPositions(raw_log_sanitized),
      evidence: runEvidence(raw_log_sanitized),
      lineReview,
      accountingMismatch: accounting.inconsistent,
      actorEmail: profile?.email ?? authEmailsById.get(run.user_id) ?? 'Unknown account',
      actorName: profile?.full_name || null,
      raw_log_sanitized: excerpt || null,
    };
  });
  comparePageChecks(runs);
  const failureRuns = runs.filter((run) => run.reportableFailure);
  const reviewRuns = runs.filter((run) => run.needsReview);

  const categories: Record<string, number> = failureRuns.reduce((summary: Record<string, number>, run) => {
    summary[run.category] = (summary[run.category] ?? 0) + 1;
    return summary;
  }, {});
  const versions: Record<string, number> = failureRuns.reduce((summary: Record<string, number>, run) => {
    const version = run.app_version || 'unknown';
    summary[version] = (summary[version] ?? 0) + 1;
    return summary;
  }, {});
  const latestVersions: Record<string, number> = {};
  const seenActors = new Set<string>();
  for (const run of rows) {
    const actor = run.user_id;
    if (!actor || seenActors.has(actor)) continue;
    seenActors.add(actor);
    const version = run.app_version || 'unknown';
    latestVersions[version] = (latestVersions[version] ?? 0) + 1;
  }
  const publicAppVersion = await getPublicAppVersion();
  const outdatedUsers = publicAppVersion
    ? Object.entries(latestVersions).reduce(
        (total, [version, users]) => total + (compareVersions(version, publicAppVersion) === -1 ? users : 0),
        0,
      )
    : 0;

  return NextResponse.json({
    ok: true,
    generatedAt: new Date().toISOString(),
    retentionDays: HISTORY_DAYS,
    totalCount: count ?? runs.length,
    failureCount: failureRuns.length,
    needsReviewCount: reviewRuns.length,
    feedbackAvailable: feedback !== null,
    truncated: (count ?? runs.length) > runs.length,
    privacy: 'owner-only account identity; Statflo customer identities and message content omitted; diagnostics sanitized',
    categories,
    versions,
    latestVersions,
    publicAppVersion,
    outdatedUsers,
    runs,
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}
