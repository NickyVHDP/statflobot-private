import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient, getAuthUser } from '@/lib/supabase/server';
import { isOwnerEmail } from '@/lib/admin';
import { DASHBOARD_RETENTION_DAYS } from '@/lib/dashboardRetention';
import { isUuid } from '@/lib/supportReports';
import { cleanRunEvidence } from '../../../../lib/selectorEvidence.cjs';

export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store' };
const fail = (status: number) => NextResponse.json({ ok: false }, { status, headers });

// Owner only, one exact run at a time. Never search by email, fall back to
// nearby runs, or put this data into the bulk history or support responses.
export async function GET(req: NextRequest) {
  const user = await getAuthUser(req);
  if (!user) return fail(401);
  if (!isOwnerEmail(user.email)) return fail(403);
  const ids = new URL(req.url).searchParams.getAll('runId');
  if (ids.length !== 1 || !isUuid(ids[0])) return fail(400);
  const runId = ids[0].trim().toLowerCase();
  const cutoff = new Date(Date.now() - DASHBOARD_RETENTION_DAYS * 86_400_000).toISOString();

  try {
    // Use the parent timestamp so expired history is unavailable even before
    // the next scheduled cleanup deletes the run and cascades to this row.
    const { data, error } = await createServiceClient().from('run_selector_evidence')
      .select('run_id, bundle, bot_runs!inner(created_at)')
      .eq('run_id', runId)
      .gte('bot_runs.created_at', cutoff)
      .maybeSingle();
    if (error) return fail(503);
    if (data?.run_id !== runId || data.bundle?.runId !== runId) return fail(404);
    const bundle = cleanRunEvidence(data.bundle, runId);
    if (!bundle) return fail(404);
    return NextResponse.json({ ok: true, bundle }, { headers });
  } catch {
    return fail(503);
  }
}
