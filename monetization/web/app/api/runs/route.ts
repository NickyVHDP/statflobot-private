import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient, getAuthUser } from '@/lib/supabase/server';
import { isAdminEmail } from '@/lib/admin';
import { needsLineReview, runDiagnostics } from '@/lib/reliability';
import { outcomeBreakdown } from '../../../lib/runOutcomes.js';
import { isUuid, redactDiagnosticText, sanitizeSupportDiagnosticText } from '@/lib/supportReports';
import { cleanRunEvidence } from '../../../lib/selectorEvidence.cjs';

// Max length for the sanitized log field (matches the reporter's MAX_LOG_CHARS)
const MAX_LOG_BYTES = 10_000;
const HISTORY_DAYS = 30;
const HISTORY_LIMIT = 100;
// The desktop report handoff times out after eight seconds, including network
// time. Give the primary history write priority and reserve time for its reply.
const EVIDENCE_BUDGET_MS = 6_000;
const EVIDENCE_WRITE_MS = 1_200;

function normalizeStatus(value: unknown): string {
  const requested = String(value ?? 'completed');
  return /^[a-z][a-z0-9_-]{0,49}$/.test(requested) ? requested : 'recorded';
}

function normalizeSkipReasons(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, number> = {};
  for (const [reason, rawCount] of Object.entries(value).slice(0, 50)) {
    if (!/^SKIPPED_[A-Z0-9_]{1,80}$/.test(reason)) continue;
    const count = Math.max(0, Math.floor(Number(rawCount) || 0));
    if (count > 0) result[reason] = count;
  }
  return result;
}

/**
 * GET /api/runs
 * Returns this authenticated user's sanitized cloud run history. The desktop
 * app uses this account-scoped endpoint so history survives restarts and is
 * consistent across the customer's registered computers.
 */
export async function GET(req: NextRequest) {
  const user = await getAuthUser(req);
  if (!user) return NextResponse.json({ ok: false, error: 'Not authenticated' }, { status: 401 });

  const cutoff = new Date(Date.now() - HISTORY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const svc = createServiceClient();
  // Customers receive summaries only. Raw diagnostics remain server-side so a
  // history screen can never expose automation internals or customer data.
  const diagnosticsVisible = isAdminEmail(user.email);
  const summaryColumns = 'id, created_at, list_name, mode, status, sent_count, skipped_count, failed_count, dnc_count, duplicate_skipped_count, skip_reasons, app_version, platform';
  const visibleFields = summaryColumns.split(', ');
  const { data, error, count } = await svc
    .from('bot_runs')
    .select(summaryColumns + ', raw_log_sanitized', { count: 'exact' })
    .eq('user_id', user.id)
    .gte('created_at', cutoff)
    .order('created_at', { ascending: false })
    .limit(HISTORY_LIMIT);

  if (error) {
    console.error('[api/runs] history unavailable');
    return NextResponse.json({ ok: false, error: 'Failed to load run history' }, { status: 500 });
  }

  const runs = (data ?? []).map((run: Record<string, unknown>) => {
    const log = typeof run.raw_log_sanitized === 'string' ? run.raw_log_sanitized : null;
    const accounting = outcomeBreakdown(run);
    // A sent contact can also have an unresolved line. Return a flag, not
    // the underlying evidence or any extra fields from the database.
    return {
      ...Object.fromEntries(visibleFields.map(key => [key, run[key]])),
      accountingMismatch: accounting.inconsistent,
      lineReview: accounting.lineReview || needsLineReview(runDiagnostics(log), log),
      ...(diagnosticsVisible && log ? { raw_log_sanitized: sanitizeSupportDiagnosticText(log) } : {}),
    };
  });
  return NextResponse.json({
    ok: true,
    retentionDays: HISTORY_DAYS,
    totalCount: count ?? runs.length,
    truncated: (count ?? runs.length) > runs.length,
    diagnosticsVisible,
    runs,
  });
}

/**
 * POST /api/runs
 * Called by the desktop bot after every completed/failed/stopped run.
 * Authenticated via Bearer JWT (the user's Supabase access token).
 */
export async function POST(req: NextRequest) {
  const evidenceDeadline = Date.now() + EVIDENCE_BUDGET_MS;
  const user = await getAuthUser(req);
  if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const {
    list_name,
    mode,
    status         = 'completed',
    sent_count     = 0,
    skipped_count  = 0,
    failed_count   = 0,
    dnc_count      = 0,
    duplicate_skipped_count = 0,
    skip_reasons,
    raw_log_sanitized,
    app_version,
    platform,
  } = body;

  const svc = createServiceClient();
  const normalizedStatus = normalizeStatus(status);
  const reportedRuntimeVersion = String(req.headers.get('x-statflobot-version') ?? '').trim();
  const runtimeVersion = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(reportedRuntimeVersion)
    ? reportedRuntimeVersion.slice(0, 50)
    : null;

  const { data: saved, error } = await svc.from('bot_runs').insert({
    user_id:           user.id,
    list_name:         list_name  ? redactDiagnosticText(list_name, { freeText: true }).slice(0, 200)  : null,
    mode:              mode       ? redactDiagnosticText(mode, { freeText: true }).slice(0, 50)        : null,
    status:            normalizedStatus,
    sent_count:        Math.max(0, Number(sent_count)    || 0),
    skipped_count:     Math.max(0, Number(skipped_count) || 0),
    failed_count:      Math.max(0, Number(failed_count)  || 0),
    dnc_count:         Math.max(0, Number(dnc_count) || 0),
    duplicate_skipped_count: Math.max(0, Number(duplicate_skipped_count) || 0),
    skip_reasons:      normalizeSkipReasons(skip_reasons),
    raw_log_sanitized: raw_log_sanitized
      ? sanitizeSupportDiagnosticText(raw_log_sanitized, MAX_LOG_BYTES)
      : null,
    // Current desktop builds send the version Electron is actually running.
    // Keep the body fallback only for historical clients that predate the
    // runtime-version header; never let it override a valid runtime value.
    app_version: runtimeVersion || (app_version ? redactDiagnosticText(app_version, { freeText: true }).slice(0, 50) : null),
    platform:    platform    ? redactDiagnosticText(platform, { freeText: true }).slice(0, 50)    : null,
  }).select('id').single();

  if (error) {
    console.error('[api/runs] run insert failed');
    return NextResponse.json({ error: 'Failed to save run' }, { status: 500 });
  }

  // The caller may only attach evidence to this freshly inserted, authenticated
  // run. Never accept a target run ID, raw trace, or user ID from the bundle.
  // Keep the extra insert short and best-effort: losing evidence must not turn
  // a successful history write into a retry or duplicate a run.
  if (body.selector_evidence != null && isUuid(saved?.id) && Date.now() < evidenceDeadline) {
    try {
      const bundle = cleanRunEvidence(body.selector_evidence, saved.id);
      const remaining = Math.min(EVIDENCE_WRITE_MS, evidenceDeadline - Date.now());
      if (bundle && remaining > 0) {
        const { error: evidenceError } = await svc.from('run_selector_evidence')
          .insert({ run_id: saved.id, bundle })
          .abortSignal(AbortSignal.timeout(remaining));
        if (evidenceError) console.warn('[api/runs] selector evidence unavailable');
      }
    } catch {
      console.warn('[api/runs] selector evidence unavailable');
    }
  }
  return NextResponse.json({ ok: true, runId: saved?.id ?? null });
}
