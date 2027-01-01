import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient, getAuthUser } from '@/lib/supabase/server';
import { runInterruption } from '@/lib/runInterruption';
import {
  clampText,
  diagnosticRunVersion,
  generateReportReference,
  isUuid,
  normalizeVersion,
  safeLogReference,
  redactDiagnosticText,
  sanitizeSupportDiagnosticText,
  versionedSupportDiagnostics,
  MAX_DESCRIPTION_CHARS,
  MAX_SUBJECT_CHARS,
} from '@/lib/supportReports';

/**
 * POST /api/support/report
 *
 * Delivers a desktop support report to the support inbox, and records a private
 * ticket owned by the reporting account so the owner can resolve it later.
 *
 * Email is sent from here — never from the desktop app — because the provider
 * key must not ship inside an Electron bundle that customers can unpack.
 * The desktop server (ui/server/index.js) forwards the report to this route
 * with the user's Bearer token.
 *
 * Always responds JSON, including on failure, and only reports emailSent:true
 * when the provider actually accepted the message.
 *
 * ── Persistence and delivery are independent ────────────────────────────────
 * The ticket is written before the provider is called, and a write failure does
 * not block the email. That gives four outcomes, all reported honestly:
 *
 *   row saved  + email sent   → 200 ok:true  emailSent:true  + reference
 *   row saved  + email failed → 502 ok:false emailSent:false + reference
 *                               (retriable: support_email_status='failed')
 *   row failed + email sent   → 200 ok:true  emailSent:true  cloudReportPersisted:false
 *   row failed + email failed → 502 ok:false emailSent:false
 *
 * `submissionId` deduplicates client retries: a submission whose email already
 * went out returns the original reference instead of filing a second ticket and
 * emailing support twice.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SUPPORT_EMAIL_TO_DEFAULT = 'nickymccracken159@gmail.com';
// Resend's shared sender works without a verified domain; override in prod env.
const SUPPORT_EMAIL_FROM_DEFAULT = 'StatfloBot Support <onboarding@resend.dev>';

// Resend caps request bodies. Keep the tail — that is where failures appear.
const MAX_LOG_CHARS = 250_000;

function escapeHtml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export async function POST(req: NextRequest) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { ok: false, emailSent: false, error: 'Request body was not valid JSON.' },
      { status: 400 },
    );
  }

  // Auth: reports are tied to an account so this cannot be used as an open relay.
  const user = await getAuthUser(req);
  if (!user) {
    console.warn('[REPORT_EMAIL_SEND_FAILED] reason=unauthenticated');
    return NextResponse.json(
      { ok: false, emailSent: false, error: 'Not authenticated — sign in before sending a support report.' },
      { status: 401 },
    );
  }

  const contactEmail = String(body.contactEmail ?? body.email ?? '').trim();
  const subject      = redactDiagnosticText(body.subject, { freeText: true }).trim();
  const description  = redactDiagnosticText(body.description, { freeText: true }).trim();
  const botErrorSummary = sanitizeSupportDiagnosticText(body.botErrorSummary);
  body = { ...body, runStatus: redactDiagnosticText(body.runStatus, { freeText: true }), platform: redactDiagnosticText(body.platform, { freeText: true }) };

  const fieldErrors: Record<string, string> = {};
  if (!contactEmail) fieldErrors.email = 'Please enter your email address.';
  else if (!isValidEmail(contactEmail)) fieldErrors.email = 'Please enter a valid email address.';
  if (!subject) fieldErrors.subject = 'Please enter a subject.';
  if (!description) fieldErrors.description = 'Please describe what happened.';

  if (Object.keys(fieldErrors).length > 0) {
    return NextResponse.json(
      { ok: false, emailSent: false, error: 'Please correct the highlighted fields.', fieldErrors },
      { status: 400 },
    );
  }

  const supportEmailTo = process.env.SUPPORT_EMAIL_TO || SUPPORT_EMAIL_TO_DEFAULT;
  const supportEmailFrom = process.env.SUPPORT_EMAIL_FROM || SUPPORT_EMAIL_FROM_DEFAULT;
  const resendApiKey = process.env.RESEND_API_KEY;

  const svc = createServiceClient();

  // ── Log inclusion — degrade to an explicit notice, never silently drop ─────
  // A customer can select a run by ID without ever receiving its diagnostic
  // log. Resolve the log here, scoped to the authenticated account, and attach
  // it directly to the private support email.
  let historyLog = '';
  let historyLogFile = '';
  // Only ever set from a row that matched BOTH the run id and this user, so a
  // client-supplied id can never link someone else's run to this ticket.
  let ownedRunId: string | null = null;
  let attachedRunVersion: string | null = null;
  const historyRunId = typeof body.historyRunId === 'string' ? body.historyRunId.trim() : '';
  let runSentCount: number | undefined = historyRunId ? undefined : body.runSentCount;
  if (historyRunId && /^[0-9a-f-]{36}$/i.test(historyRunId)) {
    const { data: run, error: runError } = await svc
      .from('bot_runs')
      .select('id, raw_log_sanitized, app_version, status, sent_count')
      .eq('id', historyRunId)
      .eq('user_id', user.id)
      .maybeSingle();
    if (runError) console.warn(`[support/report] history lookup failed userId=${user.id}: ${runError.message}`);
    if (run?.id) {
      ownedRunId = String(run.id);
      attachedRunVersion = normalizeVersion(run.app_version);
      body.runStatus = redactDiagnosticText(run.status, { freeText: true });
      runSentCount = run.sent_count;
    }
    if (run?.raw_log_sanitized) {
      historyLog = String(run.raw_log_sanitized);
      historyLogFile = `cloud-run-${run.id}.txt`;
    }
  }

  // The automatic post-run prompt historically sent the latest local log but
  // not its cloud run id. Link it to the nearest matching account-owned run so
  // the owner dashboard can retrieve the already-sanitized diagnostics even if
  // the support email is filtered or never delivered. The tight time window,
  // verified user id, status and platform make this a conservative match.
  if (!ownedRunId && !historyRunId) {
    const localRunVersion = diagnosticRunVersion(body.logContent) || normalizeVersion(body.runVersion);
    const submittedAt = new Date(body.timestamp ?? Date.now());
    const submittedMs = Number.isFinite(submittedAt.getTime()) ? submittedAt.getTime() : Date.now();
    const windowStart = new Date(submittedMs - 30 * 60 * 1000).toISOString();
    const windowEnd = new Date(submittedMs + 5 * 60 * 1000).toISOString();
    let recentQuery = svc
      .from('bot_runs')
      .select('id, created_at, raw_log_sanitized, app_version, status, sent_count')
      .eq('user_id', user.id)
      .gte('created_at', windowStart)
      .lte('created_at', windowEnd)
      .not('raw_log_sanitized', 'is', null);
    if (body.runStatus) recentQuery = recentQuery.eq('status', String(body.runStatus).slice(0, 50));
    if (body.platform) recentQuery = recentQuery.eq('platform', String(body.platform).slice(0, 50));
    // A previous run from another build must not replace the log/version the
    // desktop just supplied, even when its timestamp happens to be nearby.
    if (localRunVersion) recentQuery = recentQuery.eq('app_version', localRunVersion);
    const { data: recentRuns, error: recentRunError } = await recentQuery
      .order('created_at', { ascending: false })
      .limit(5);
    if (recentRunError) {
      console.warn(`[support/report] recent run lookup failed userId=${user.id}: ${recentRunError.message}`);
    } else {
      const nearest = (recentRuns ?? [])
        .sort((a: any, b: any) =>
          Math.abs(new Date(a.created_at).getTime() - submittedMs) -
          Math.abs(new Date(b.created_at).getTime() - submittedMs)
        )[0];
      if (nearest?.id && nearest.raw_log_sanitized) {
        ownedRunId = String(nearest.id);
        attachedRunVersion = normalizeVersion(nearest.app_version);
        body.runStatus = redactDiagnosticText(nearest.status, { freeText: true });
        runSentCount = nearest.sent_count;
        historyLog = String(nearest.raw_log_sanitized);
        historyLogFile = `cloud-run-${nearest.id}.txt`;
        console.log(`[SUPPORT_REPORT_RECENT_RUN_ATTACHED] ref=pending user=${user.id} run=${nearest.id}`);
      }
    }
  }

  const rawLog = sanitizeSupportDiagnosticText(
    historyLog || (typeof body.logContent === 'string' ? body.logContent : ''),
  );
  const logAvailable = rawLog.length > 0;
  const logUnavailableReason = redactDiagnosticText(body.logUnavailableReason ?? 'no log content supplied', { freeText: true });
  const installedVersion = normalizeVersion(body.version);
  const runVersion = attachedRunVersion || diagnosticRunVersion(rawLog) ||
    (!historyRunId ? normalizeVersion(body.runVersion) : null);
  // A current app version cannot identify an older run. Preserve "unknown"
  // rather than mislabeling an old report as a failure in the newest release.
  const hasRunContext = Boolean(ownedRunId || historyRunId || logAvailable || body.runStatus || body.logFile);
  const reportVersion = runVersion || (hasRunContext ? null : installedVersion);

  let logText: string;
  let logTruncated = Boolean(body.logTruncated);
  if (logAvailable) {
    if (rawLog.length > MAX_LOG_CHARS) {
      logText = `…[truncated ${rawLog.length - MAX_LOG_CHARS} earlier characters]…\n` + rawLog.slice(-MAX_LOG_CHARS);
      logTruncated = true;
    } else {
      logText = rawLog;
    }
  } else {
    logText = `Run logs unavailable — ${logUnavailableReason}`;
  }
  if (logAvailable) logText = versionedSupportDiagnostics(logText, runVersion);

  // ── Persist the ticket before the provider is called ──────────────────────
  // Written after the scoped run lookup so the stored metadata describes what
  // the support email will actually carry, and before the send so a delivery
  // failure still leaves the owner a report to work from.
  const submissionId = isUuid(body.submissionId) ? String(body.submissionId).trim() : null;
  let reportReference: string | null = null;
  let reportId: string | null = null;

  if (submissionId) {
    const { data: existing } = await svc
      .from('support_reports')
      .select('id, reference, support_email_status, log_attached, log_unavailable_reason')
      .eq('user_id', user.id)
      .eq('submission_id', submissionId)
      .maybeSingle();

    if (existing) {
      reportId = String(existing.id);
      reportReference = String(existing.reference);
      const alreadyDelivered = existing.support_email_status === 'sent';
      if (alreadyDelivered) {
        // A retry of a submission whose email already went out. Returning the
        // original outcome keeps one report and one support email per attempt.
        console.log(`[SUPPORT_REPORT_DUPLICATE_SUBMISSION] ref=${reportReference} user=${user.id}`);
        return NextResponse.json({
          ok: true,
          emailSent: alreadyDelivered,
          duplicateSubmission: true,
          reportReference,
          cloudReportPersisted: true,
          providerId: null,
          logIncluded: existing.log_attached === true,
          logUnavailableReason: redactDiagnosticText(existing.log_unavailable_reason, { freeText: true }) || null,
          logTruncated: false,
        });
      }
    }
  }

  if (!reportId) {
    const candidate = generateReportReference();
    const { data: inserted, error: insertError } = await svc
      .from('support_reports')
      .insert({
        reference: candidate,
        user_id: user.id,
        bot_run_id: ownedRunId,
        submission_id: submissionId,
        status: 'received',
        subject: clampText(subject, MAX_SUBJECT_CHARS),
        description: clampText(description, MAX_DESCRIPTION_CHARS),
        contact_email: contactEmail,
        app_version: clampText(reportVersion, 50),
        platform: clampText(body.platform, 50),
        run_status: clampText(body.runStatus, 50),
        log_attached: logAvailable,
        log_reference: safeLogReference(historyLogFile || body.logFile),
        log_unavailable_reason: logAvailable ? null : String(logUnavailableReason).slice(0, 500),
        support_email_status: 'pending',
      })
      .select('id, reference')
      .single();

    if (insertError?.code === '23505' && submissionId) {
      // A simultaneous retry won the unique (user_id, submission_id) insert.
      // Reuse that row; the provider idempotency key below guarantees one email.
      const { data: raced } = await svc
        .from('support_reports')
        .select('id, reference')
        .eq('user_id', user.id)
        .eq('submission_id', submissionId)
        .maybeSingle();
      if (raced) {
        reportId = String(raced.id);
        reportReference = String(raced.reference);
      }
    } else if (insertError || !inserted) {
      // Never block delivery on our own bookkeeping — support still gets the
      // email, and the response says the ticket is missing rather than lying.
      console.error(`[SUPPORT_REPORT_PERSIST_FAILED] userId=${user.id} error=${insertError?.message ?? 'no row returned'}`);
    } else {
      reportId = String(inserted.id);
      reportReference = String(inserted.reference);
      console.log(`[SUPPORT_REPORT_PERSISTED] ref=${reportReference} user=${user.id} runAttached=${ownedRunId ? 'yes' : 'no'}`);
    }
  }

  const cloudReportPersisted = Boolean(reportId);

  /** Record the outcome of the support-inbox send against the ticket. */
  async function recordSupportEmailOutcome(outcome:
    | { sent: true; providerId: string | null }
    | { sent: false; error: string }) {
    if (!reportId) return;
    const patch = outcome.sent
      ? {
          support_email_status: 'sent',
          support_email_sent_at: new Date().toISOString(),
          support_email_provider_id: outcome.providerId,
          support_email_error: null,
        }
      : { support_email_status: 'failed', support_email_error: outcome.error.slice(0, 500) };
    const { error } = await svc.from('support_reports').update(patch).eq('id', reportId);
    if (error) console.warn(`[SUPPORT_REPORT_STATUS_WRITE_FAILED] id=${reportId} error=${error.message}`);
  }

  if (!resendApiKey) {
    // Misconfiguration must be loud and must NOT look like a success to the user.
    console.error('[REPORT_EMAIL_SEND_FAILED] reason=missing-provider-key env=RESEND_API_KEY');
    await recordSupportEmailOutcome({ sent: false, error: 'provider-not-configured' });
    return NextResponse.json(
      {
        ok: false,
        emailSent: false,
        error: 'Support email is not configured on the server. Please email support directly.',
        reason: 'provider-not-configured',
        reportReference,
        cloudReportPersisted,
      },
      { status: 500 },
    );
  }

  const interruption = runInterruption({ status: body.runStatus, sent_count: runSentCount });
  const meta: Array<[string, string]> = [
    ['Report reference', reportReference ?? 'not recorded — ticket write failed'],
    ['Name',           redactDiagnosticText(body.name ?? 'not provided', { freeText: true })],
    ['Contact email',  contactEmail],
    ['Account email',  String(body.accountEmail ?? user.email ?? 'unknown')],
    ['Account ID',     user.id],
    ['Subject',        subject],
    ['Run app version', runVersion ?? 'Unknown (not recorded in this run)'],
    ['App version when report sent', installedVersion ?? 'unknown'],
    ['Platform / OS',  body.platform || 'unknown'],
    ['Run status',     interruption ? `${interruption.categoryLabel} · ${interruption.summary}` : body.runStatus || 'none'],
    ['Log file',       safeLogReference(historyLogFile || body.logFile) || 'none'],
    ['Logs included',  logAvailable ? (logTruncated ? 'yes (truncated)' : 'yes') : `no — ${logUnavailableReason}`],
    ['Timestamp',      redactDiagnosticText(body.timestamp ?? new Date().toISOString(), { freeText: true })],
  ];

  const html = [
    '<h2>StatfloBot Support Report</h2>',
    '<table cellpadding="4" style="border-collapse:collapse;font-family:sans-serif;font-size:13px">',
    ...meta.map(([k, v]) => `<tr><td style="color:#666">${escapeHtml(k)}</td><td><strong>${escapeHtml(v)}</strong></td></tr>`),
    '</table>',
    '<hr/>',
    '<h3>What happened</h3>',
    `<pre style="background:#f4f4f4;padding:12px;border-radius:4px;white-space:pre-wrap">${escapeHtml(description)}</pre>`,
    ...(botErrorSummary
      ? ['<h3>Recent bot error summary</h3>',
         `<pre style="background:#fff4f4;padding:12px;border-radius:4px;white-space:pre-wrap">${escapeHtml(botErrorSummary)}</pre>`]
      : []),
    `<h3>Run log${logTruncated ? ' (truncated)' : ''}</h3>`,
    `<pre style="background:#f4f4f4;padding:12px;border-radius:4px;font-size:11px;white-space:pre-wrap">${escapeHtml(logText)}</pre>`,
  ].join('\n');

  console.log(`[REPORT_EMAIL_SEND_ATTEMPT] to=${supportEmailTo} from=${supportEmailFrom} user=${user.id} logIncluded=${logAvailable}`);

  try {
    const providerRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resendApiKey}`,
        'Idempotency-Key': `support-report-${user.id}-${submissionId ?? reportId ?? reportReference ?? 'untracked'}`,
      },
      body: JSON.stringify({
        from: supportEmailFrom,
        to: [supportEmailTo],
        reply_to: contactEmail,
        subject: `[StatfloBot Support] ${subject}`,
        html,
      }),
      signal: AbortSignal.timeout(15000),
    });

    const providerBody = await providerRes.json().catch(() => ({} as any));

    if (!providerRes.ok) {
      // Full provider response server-side only — never returned to the client.
      console.error(
        `[REPORT_EMAIL_SEND_FAILED] status=${providerRes.status} provider=resend response=${JSON.stringify(providerBody)}`,
      );
      await recordSupportEmailOutcome({ sent: false, error: `provider-http-${providerRes.status}` });
      return NextResponse.json(
        {
          ok: false,
          emailSent: false,
          error: `Email provider rejected the report (HTTP ${providerRes.status}). Support has been notified.`,
          reason: 'provider-error',
          reportReference,
          cloudReportPersisted,
        },
        { status: 502 },
      );
    }

    console.log(`[REPORT_EMAIL_SEND_SUCCESS] id=${providerBody?.id ?? 'unknown'} to=${supportEmailTo} user=${user.id}`);
    await recordSupportEmailOutcome({ sent: true, providerId: providerBody?.id ?? null });
    return NextResponse.json({
      ok: true,
      emailSent: true,
      providerId: providerBody?.id ?? null,
      reportReference,
      cloudReportPersisted,
      logIncluded: logAvailable,
      logUnavailableReason: logAvailable ? null : logUnavailableReason,
      logTruncated,
    });
  } catch (err: any) {
    console.error(`[REPORT_EMAIL_SEND_FAILED] reason=transport error=${err?.message ?? 'unknown'}`);
    await recordSupportEmailOutcome({ sent: false, error: 'provider-unreachable' });
    return NextResponse.json(
      {
        ok: false,
        emailSent: false,
        error: 'Could not reach the email provider. Please try again shortly.',
        reason: 'provider-unreachable',
        reportReference,
        cloudReportPersisted,
      },
      { status: 502 },
    );
  }
}
