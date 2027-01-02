import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, CheckCircle2, Download, Loader2, RefreshCw, Trash2, Users } from 'lucide-react';
import { cleanExpiredDashboardHistory, fetchReliabilityReview } from '../lib/cloudApi.js';
import { summarizeReliability } from '../lib/ownerAttention.js';
import { incompleteSummary, runIncomplete, skipBreakdown } from '../lib/runGuidance.js';
import { exportOwnerRun, filterOwnerRuns, ownerRunResult, ownerSkipGuidance } from '../lib/ownerRunReview.js';
import RunFollowupThread from './RunFollowupThread.jsx';
import SelectorInspector from './SelectorInspector.jsx';

function formatDate(value) {
  return value ? new Date(value).toLocaleString() : 'Unknown date';
}

function RunTotals({ run, result, compact = false }) {
  const { counts, clean, review, label } = result;
  const items = [incompleteSummary(run) || `${counts.sent} sent`];
  // Cloud skipped_count already includes saved DNCs. Split it, don't add to it.
  if (counts.inconsistent) items.push('Counts disagree — review original record');
  else {
    if (!compact || counts.safeSkips) items.push(`${counts.safeSkips} safe skips`);
    if (!compact || counts.dncSaved) items.push(`${counts.dncSaved} DNCs saved`);
    if (!compact || counts.reviewSkips) items.push(`${counts.reviewSkips} skips to review`);
  }
  items.push(`${counts.failed} failed clients`);
  if (counts.duplicates) items.push(`${counts.duplicates} duplicate rows`);
  const tone = review ? '#fbbf24' : clean ? '#86efac' : '#94a3b8';
  return (
    <div className="text-[11px] mt-1 leading-relaxed">
      <div className="flex items-center gap-1 font-medium" style={{ color: tone }}>
        {review ? <AlertTriangle size={11} /> : clean ? <CheckCircle2 size={11} /> : null}
        {label}
      </div>
      <div className="text-slate-400 tabular-nums">{items.join(' · ')}</div>
    </div>
  );
}

function SkipObservation({ feedback }) {
  if (!feedback) return <p className="text-[11px]" style={{ color: '#94a3b8' }}>No optional skip feedback saved for this run.</p>;
  return (
    <div className="rounded-lg p-3 text-[11px] leading-relaxed" style={{ background: 'rgba(124,58,237,0.09)', border: '1px solid rgba(167,139,250,0.22)' }}>
      <div className="font-semibold mb-1" style={{ color: '#c4b5fd' }}>Customer observation · not verified by the bot</div>
      <p style={{ color: '#e2e8f0' }}>{feedback.answer}</p>
      {feedback.note && <blockquote className="whitespace-pre-wrap break-words mt-1" style={{ color: '#cbd5e1' }}>“{feedback.note}”</blockquote>}
      <div className="text-[10px] mt-1" style={{ color: '#94a3b8' }}>{formatDate(feedback.createdAt)}{feedback.reference && ` · ${feedback.reference}`}</div>
    </div>
  );
}

// Group only the selected run's fixed "Control: state" labels. Keep the
// original ordered labels in the export and avoid duplicating every check
// across the entire run history. Older label formats can render as-is.
function PageCheckGroups({ label }) {
  if (typeof label !== 'string') return null;
  const groups = new Map();
  for (const check of label.split(' · ')) {
    const separator = check.lastIndexOf(': ');
    if (separator < 1) return label;
    const state = check.slice(separator + 2);
    if (!groups.has(state)) groups.set(state, []);
    groups.get(state).push(check.slice(0, separator));
  }
  return (
    <dl className="mt-1 space-y-1">
      {[...groups].map(([state, controls]) => (
        <div key={state} className="flex gap-2">
          <dt className="w-24 shrink-0 font-medium text-slate-400">{state.charAt(0).toUpperCase() + state.slice(1)}</dt>
          <dd className="min-w-0 break-words">{controls.join(' · ')}</dd>
        </div>
      ))}
    </dl>
  );
}

function DiagnosticChecks({ run }) {
  if (!run.evidence && !run.positions && !run.diagnostics?.length && !run.raw_log_sanitized && !run.reportableFailure && !run.lineReview) return null;
  return (
    <div className="space-y-2 text-[11px]" style={{ color: '#cbd5e1' }}>
      {run.lineReview && (
        <p style={{ color: '#fbbf24' }}>A line check was blocked or uncertain. A recorded send on one line doesn’t confirm the others. Ask the user to check the conversation in Statflo.</p>
      )}
      {run.positions?.groups?.length > 0 && (
        <details>
          <summary className="cursor-pointer font-semibold text-white">Client outcomes by run position</summary>
          <p className="my-1" style={{ color: '#94a3b8' }}>Numbers follow processing order, not list rows. Marked sent doesn’t confirm delivery.</p>
          <dl className="space-y-1">
            {run.positions.groups.map(({ label, positions, count }) => (
              <div key={label} className="flex items-start gap-2">
                <dt className="w-1/2 shrink-0">{label} ({count})</dt>
                <dd className="break-words min-w-0">{positions}</dd>
              </div>
            ))}
          </dl>
          {run.positions.omitted > 0 && <p>Another {run.positions.omitted} positions are outside the saved trace.</p>}
        </details>
      )}
      {!!run.evidence?.inventory?.rows?.length && (
        <details>
          <summary className="cursor-pointer text-white">Account line checks</summary>
          <p className="my-1 text-slate-400">These are SMS observations, not save confirmations. Check client outcomes for any account changes.</p>
          <ul className="space-y-1">
            {run.evidence.inventory.rows.map(({ client, label }) => (
              <li key={client}><span className="text-slate-400">Client {client} — </span>{label}</li>
            ))}
          </ul>
          {run.evidence.inventory.omitted > 0 && <p>{run.evidence.inventory.omitted} other line checks omitted.</p>}
        </details>
      )}
      {run.evidence && (!!run.evidence.rows.length || run.evidence.stop !== 'none') && (
        <details>
          <summary className="cursor-pointer text-white">Run sequence{run.evidence.stop !== 'none' && ' · ' + run.evidence.stop.replaceAll('-', ' ')}</summary>
          <p className="my-1 text-slate-400">SMS checks are attempts, not verified distinct numbers. Acceptance does not confirm delivery.</p>
          <ol className="space-y-1">
            {run.evidence.rows.map(({ client, attempt, label }, i) => (
              <li key={i}>
                {i === 12 && run.evidence.omitted > 0 && <p>{run.evidence.omitted} intervening events omitted</p>}
                <span className="text-slate-400">{client ? 'Client ' + client : 'Run'}{attempt ? ' · SMS check ' + attempt : ''} — </span>{label}
              </li>
            ))}
          </ol>
        </details>
      )}
      {!!run.evidence?.structure?.rows?.length && (
        <details>
          <summary className="cursor-pointer text-white">Page structure</summary>
          <p className="my-1 text-slate-400">These checks don’t prove the cause. Matches can be in other panels. “Present” doesn’t confirm visibility. “Not found” means no known match. Frame contents aren’t inspected.</p>
          {run.evidence.structure.rows.some(row => row.comparison) && (
            <p className="mb-1 text-slate-400">Comparisons use other loaded live runs with this check, app version, platform and attempt list. A repeated pattern can include a successful recovery.</p>
          )}
          <ol className="divide-y divide-slate-800 leading-relaxed">
            {run.evidence.structure.rows.map(({ client, attempt, stage, checkpoint, condition, label, comparison }, i) => (
              <li key={i} className="py-2">
                <div className="font-medium text-white">
                  {client ? 'Client ' + client : 'Run'}{attempt ? ' · SMS check ' + attempt : ''} · {stage}
                </div>
                {condition && <p>{condition}</p>}
                {checkpoint && <div className="text-slate-400">Bot check: <code className="break-all text-slate-200">{checkpoint}</code></div>}
                {comparison && <div className="text-indigo-300">Same pattern in {comparison.same} of {comparison.other} other comparable {comparison.other === 1 ? 'run' : 'runs'}</div>}
                <PageCheckGroups label={label} />
              </li>
            ))}
          </ol>
          {run.evidence.structure.omitted > 0 && <p className="mt-1 text-slate-400">Other checks omitted: {run.evidence.structure.omitted}</p>}
        </details>
      )}
      {!!run.diagnostics?.length && (
        <>
          <div className="font-semibold text-white">Recorded page checks</div>
          <p style={{ color: '#94a3b8' }}>Checks can repeat. Counts don’t represent unique contacts or confirm delivery.</p>
          <dl className="space-y-1">
            {run.diagnostics.map(({ signal, label, count }) => (
              <div className="flex justify-between gap-3" key={signal}><dt>{label}</dt><dd>{count}</dd></div>
            ))}
          </dl>
        </>
      )}
      {!!run.markers?.length && (
        <div className="flex flex-wrap gap-1.5">
          {run.markers.map(marker => <span key={marker} className="text-[10px] px-2 py-1 rounded" style={{ color: '#fbbf24', background: 'rgba(245,158,11,0.10)' }}>{marker}</span>)}
        </div>
      )}
      {run.raw_log_sanitized ? (
        <details open={!run.diagnostics?.length}>
          <summary className="cursor-pointer">{runIncomplete(run) ? 'Sanitized interruption excerpt' : run.reportableFailure ? 'Sanitized failure excerpt' : 'Line events in the saved excerpt'}</summary>
          <pre className="mt-2 text-[10px] leading-relaxed whitespace-pre-wrap break-words" style={{ color: '#94a3b8' }}>{run.raw_log_sanitized}</pre>
        </details>
      ) : run.reportableFailure && <p>No diagnostic excerpt was captured.</p>}
    </div>
  );
}

function exportBundle(payload) {
  const safeBundle = {
    generatedAt: payload.generatedAt,
    retentionDays: payload.retentionDays,
    privacy: payload.privacy,
    categories: payload.categories,
    versions: payload.versions,
    latestVersions: payload.latestVersions,
    publicAppVersion: payload.publicAppVersion,
    outdatedUsers: payload.outdatedUsers,
    feedbackAvailable: payload.feedbackAvailable,
    runs: payload.runs.map(exportOwnerRun),
  };
  const blob = new Blob([JSON.stringify(safeBundle, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `statflobot-owner-runs-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export default function ReliabilityReview({ onLoaded, refreshToken = 0, canInspect = false }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState('all');
  const [selectedId, setSelectedId] = useState(null);
  const [cleaning, setCleaning] = useState(false);
  const [cleanupNotice, setCleanupNotice] = useState(null);

  // Ref, not a dependency: the parent re-renders whenever this panel reports in,
  // and a changed callback identity must not retrigger the fetch.
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchReliabilityReview();
      setData(next);
      if (!next.feedbackAvailable) setFilter(current => current === 'feedback' ? 'all' : current);
      onLoadedRef.current?.(summarizeReliability(next));
    } catch (err) {
      setData(null);
      setSelectedId(null);
      setError(err.status === 403 ? 'This activity view is restricted to the verified owner account.' : 'User run activity is temporarily unavailable.');
      onLoadedRef.current?.(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load, refreshToken]);

  const cleanExpired = useCallback(async () => {
    setCleaning(true);
    setCleanupNotice(null);
    try {
      const result = await cleanExpiredDashboardHistory();
      setCleanupNotice(`Removed ${result.deletedRuns} expired run${result.deletedRuns === 1 ? '' : 's'} and ${result.deletedReports} resolved support report${result.deletedReports === 1 ? '' : 's'}.`);
      setSelectedId(null);
      await load();
    } catch {
      setCleanupNotice('Cleanup could not be completed. No current records were changed.');
    } finally {
      setCleaning(false);
    }
  }, [load]);

  const runs = useMemo(() => filterOwnerRuns(data?.runs || [], filter), [data, filter]);
  const selected = runs.find(run => run.id === selectedId);
  const result = selected && ownerRunResult(selected);
  const breakdown = skipBreakdown(selected);
  const health = useMemo(() => summarizeReliability(data), [data]);

  return (
    <section className="rounded-xl p-5" style={{ background: '#13131a', border: '1px solid #1e1e2e' }}>
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <div className="flex items-center gap-2">
            <Users size={16} style={{ color: '#a78bfa' }} />
            <h3 className="text-sm font-semibold text-white">User Runs</h3>
            <span className="text-[10px] px-2 py-0.5 rounded-full" style={{ color: '#a78bfa', background: 'rgba(167,139,250,0.12)' }}>Owner only</span>
          </div>
          <p className="text-xs mt-1 max-w-xl" style={{ color: '#64748b' }}>
            See which account ran StatfloBot, when it ran, and whether it completed cleanly. Statflo customer names and message content remain private.
          </p>
        </div>
        <div className="flex gap-2">
          <button onClick={cleanExpired} disabled={loading || cleaning} className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs disabled:opacity-40" style={{ color: '#fca5a5', background: 'rgba(239,68,68,0.08)' }} title="Delete run history and resolved support reports older than 30 days">
            {cleaning ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />} Clean 30+ days
          </button>
          <button onClick={load} disabled={loading} className="p-2 rounded-lg disabled:opacity-50" style={{ color: '#94a3b8', background: '#1e1e2e' }} title="Refresh">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
          <button onClick={() => data && exportBundle(data)} disabled={!data?.runs?.length} className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs disabled:opacity-40" style={{ color: '#c4b5fd', background: 'rgba(124,58,237,0.13)' }}>
            <Download size={13} /> Export
          </button>
        </div>
      </div>

      {error && <div className="rounded-lg px-3 py-2 text-xs mb-3" style={{ color: '#fca5a5', background: 'rgba(239,68,68,0.08)' }}>{error}</div>}
      {cleanupNotice && <div className="rounded-lg px-3 py-2 text-xs mb-3" style={{ color: '#c4b5fd', background: 'rgba(124,58,237,0.10)' }}>{cleanupNotice}</div>}
      {loading && !data ? (
        <div className="h-28 flex items-center justify-center gap-2 text-sm" style={{ color: '#64748b' }}><Loader2 size={15} className="animate-spin" /> Loading user runs…</div>
      ) : (
        <>
          {health && (
            <div className="rounded-lg p-3 mb-4" style={{ background: '#0e0e14', border: '1px solid #222233' }}>
              <div className="flex items-center gap-2 mb-2.5">
                <Activity size={13} style={{ color: '#a78bfa' }} />
                <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: '#94a3b8' }}>Usage and run health</span>
              </div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div>
                  <div className="text-[11px]" style={{ color: '#64748b' }}>Runs · last 24h</div>
                  <div className="text-lg font-semibold" style={{ color: '#e2e8f0' }}>{health.runsLast24h}</div>
                  <div className="text-[10px]" style={{ color: '#475569' }}>{health.totalRuns} retained</div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: '#64748b' }}>Active users · 7 days</div>
                  <div className="text-lg font-semibold" style={{ color: '#c4b5fd' }}>{health.activeUsers7d}</div>
                  <div className="text-[10px]" style={{ color: '#475569' }}>Accounts with a run</div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: '#64748b' }}>Messages sent · 24h</div>
                  <div className="text-lg font-semibold" style={{ color: '#86efac' }}>{health.sentLast24h}</div>
                  <div className="text-[10px]" style={{ color: '#475569' }}>Across recorded runs</div>
                </div>
                <div>
                  <div className="text-[11px]" style={{ color: '#64748b' }}>Runs with errors · 24h</div>
                  <div className="text-lg font-semibold" style={{ color: health.trendRatio > 1.5 ? '#f87171' : '#e2e8f0' }}>
                    {health.last24h}
                  </div>
                  <div className="text-[10px]" style={{ color: '#475569' }}>
                    {health.trendRatio === null
                      ? health.trendReason
                      : `${health.trendRatio >= 1 ? '↑' : '↓'} ${health.trendRatio.toFixed(1)}× the usual day`}
                  </div>
                </div>
              </div>
              {health.cleanLiveRuns && (
                <div className="mt-3 pt-3 border-t border-slate-800">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-slate-300">Clean live runs · v{health.publicAppVersion} · 7 days</span>
                    <span className="text-white tabular-nums">
                      {health.cleanLiveRuns.clean} of {health.cleanLiveRuns.total} · {health.cleanLiveRuns.percent}%
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">
                    Completed without errors or unresolved checks. Confirmed opt-outs and cooldowns are normal.
                    Excludes manual stops and empty lists. Not a delivery rate.
                    {health.truncated && ' Only loaded runs are counted.'}
                  </p>
                </div>
              )}
              {health.latestVersions.length > 0 && (
                <div className="mt-3 pt-3" style={{ borderTop: '1px solid #1a1a27' }}>
                  <div className="text-[11px] mb-1.5" style={{ color: '#64748b' }}>
                    Latest version seen per user{health.publicAppVersion ? ` · current release ${health.publicAppVersion}` : ''}
                  </div>
                  <div className="space-y-1">
                    {health.latestVersions.slice(0, 4).map(entry => (
                      <div key={entry.version} className="flex items-center justify-between gap-3 text-[11px]">
                        <span className="font-mono" style={{ color: '#c4b5fd' }}>{entry.version}</span>
                        <span style={{ color: '#64748b' }}>
                          {entry.count} user{entry.count === 1 ? '' : 's'}
                        </span>
                      </div>
                    ))}
                  </div>
                  {health.outdatedUsers > 0 && (
                    <p className="text-[10px] mt-2" style={{ color: '#fbbf24' }}>
                      {health.outdatedUsers} user{health.outdatedUsers === 1 ? '' : 's'} most recently reported an older build. Historical runs remain listed below for audit purposes.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap gap-2 mb-3">
            {[
              ['all', `All runs (${data?.runs?.length ?? 0})`],
              ['successful', 'Completed cleanly'],
              ['review', `Needs review (${filterOwnerRuns(data?.runs || [], 'review').length})`],
              ['skipped', `Skips or DNC (${filterOwnerRuns(data?.runs || [], 'skipped').length})`],
              ...(data?.feedbackAvailable ? [['feedback', `With feedback (${filterOwnerRuns(data.runs, 'feedback').length})`]] : []),
            ].map(([value, label]) => (
              <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)} className="rounded-lg px-3 py-1.5 text-xs" style={{ color: filter === value ? '#ddd6fe' : '#94a3b8', background: filter === value ? 'rgba(124,58,237,0.14)' : '#0e0e14', border: '1px solid #222233' }}>{label}</button>
            ))}
          </div>

          {data?.feedbackAvailable === false && <p role="status" className="text-[11px] mb-3" style={{ color: '#fbbf24' }}>Skip feedback is temporarily unavailable. Refresh to check again.</p>}
          {data?.truncated && <p className="text-[11px] mb-3" style={{ color: '#fbbf24' }}>Showing the newest {data.runs.length} runs. Export is bounded for safety.</p>}
          <div className="grid lg:grid-cols-[0.85fr_1.15fr] gap-3 min-h-[300px]">
            <div className="rounded-lg border overflow-y-auto max-h-[480px]" style={{ borderColor: '#222233', background: '#0e0e14' }}>
              {runs.length === 0 ? (
                <div className="h-32 flex items-center justify-center text-xs" style={{ color: '#64748b' }}>No matching runs.</div>
              ) : runs.map(run => (
                <button key={run.id} onClick={() => setSelectedId(run.id)} className="w-full text-left p-3 border-b" style={{ borderColor: '#1e1e2e', background: selected?.id === run.id ? 'rgba(99,102,241,0.09)' : 'transparent' }}>
                  <div className="flex justify-between gap-2">
                    <span className="text-xs font-medium truncate" style={{ color: '#e2e8f0' }}>{run.actorName || run.actorEmail}</span>
                    <span className="text-[10px] whitespace-nowrap" style={{ color: '#64748b' }}>{formatDate(run.created_at)}</span>
                  </div>
                  {run.actorName && <div className="text-[10px] truncate" style={{ color: '#64748b' }}>{run.actorEmail}</div>}
                  <RunTotals run={run} result={ownerRunResult(run)} compact />
                  {run.skipFeedback && <div className="mt-1 text-[11px]" style={{ color: '#c4b5fd' }}>Skip feedback received</div>}
                </button>
              ))}
            </div>
            <div key={selected?.id} className="rounded-lg border p-3 overflow-auto max-h-[480px]" style={{ borderColor: '#222233', background: '#0a0a0f' }}>
              {!selected ? (
                <div className="h-full min-h-[180px] flex flex-col items-center justify-center text-center gap-2">
                  <Activity size={22} style={{ color: '#333345' }} />
                  <p className="text-xs" style={{ color: '#64748b' }}>Select a run to see its owner-safe details.</p>
                </div>
              ) : (
                <div className="space-y-3">
                  <div>
                    <div className="text-sm font-medium text-white">{selected.actorName || selected.actorEmail}</div>
                    {selected.actorName && <div className="text-[11px]" style={{ color: '#64748b' }}>{selected.actorEmail}</div>}
                    <div className="text-[11px] mt-1 break-words" style={{ color: '#cbd5e1' }}>
                      {selected.list_name || 'Unknown list'} · {selected.mode || 'Unknown mode'}
                      {selected.categoryLabel && selected.categoryLabel !== result.label && selected.category !== 'successful' && ` · ${selected.categoryLabel}`}
                    </div>
                    <div className="text-[11px] mt-1" style={{ color: '#64748b' }}>{formatDate(selected.created_at)} · Runtime app {selected.app_version || 'unknown'} · {selected.platform || 'unknown platform'}</div>
                    <RunTotals run={selected} result={result} />
                  </div>
                  {canInspect && <SelectorInspector runId={selected.id} />}
                  {selected.skipped_count > 0 && data.feedbackAvailable && <SkipObservation feedback={selected.skipFeedback} />}
                  {selected.skipped_count > 0 && (
                    <div className="rounded-lg p-3" style={{ background: 'rgba(245,158,11,0.07)', border: '1px solid rgba(245,158,11,0.18)' }}>
                      <div className="text-[11px] font-semibold mb-2" style={{ color: result.review ? '#fbbf24' : '#cbd5e1' }}>Skip breakdown · includes DNC</div>
                      {breakdown.length > 0 ? breakdown.map(item => (
                        <div key={item.reason} className="flex justify-between gap-3 text-[11px] mb-1">
                          <span style={{ color: '#cbd5e1' }}>{item.label}</span><span className="tabular-nums text-slate-200">{item.count}</span>
                        </div>
                      )) : <div className="text-[11px]" style={{ color: '#94a3b8' }}>No breakdown saved for this run.</div>}
                      {!runIncomplete(selected) && !result.counts.inconsistent && <p className="text-[11px] mt-2 pt-2" style={{ color: '#cbd5e1', borderTop: '1px solid rgba(245,158,11,0.14)', lineHeight: 1.5 }}>{ownerSkipGuidance(selected)}</p>}
                    </div>
                  )}
                  <DiagnosticChecks run={selected} />
                  <RunFollowupThread run={selected} owner />
                </div>
              )}
            </div>
          </div>
          <p className="text-[10px] mt-3" style={{ color: '#475569' }}>
            Run history and resolved support reports are deleted automatically after 30 days. Unresolved support requests, billing, referral, and payout records are preserved. Account identity is visible only to the owner.
          </p>
        </>
      )}
    </section>
  );
}
