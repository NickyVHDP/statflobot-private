import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Loader2, RefreshCw, Send } from 'lucide-react';
import { fetchAdminSupportReports, fetchAdminSupportDiagnostics, resolveAdminSupportReport } from '../lib/cloudApi.js';
import { summarizeSupportReports } from '../lib/ownerAttention.js';
import SelectorInspector from './SelectorInspector.jsx';

function date(value) {
  return value ? new Date(value).toLocaleString() : '—';
}

export default function AdminSupportReports({ onLoaded, refreshToken = 0, canInspect = false }) {
  const [reports, setReports] = useState([]);
  const [range, setRange] = useState('recent');
  const [selected, setSelected] = useState(null);
  const [message, setMessage] = useState('');
  const [version, setVersion] = useState(typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(null);
  const [diagnostics, setDiagnostics] = useState(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState(null);

  // Held in a ref so a new callback identity from the parent can never restart
  // the fetch that produces the value it is being handed.
  const onLoadedRef = useRef(onLoaded);
  const loadId = useRef(0);
  const diagnosticsId = useRef(0);
  onLoadedRef.current = onLoaded;

  const load = useCallback(async () => {
    const id = ++loadId.current;
    setLoading(true);
    setError(null);
    try {
      const [data, recent] = await Promise.all([
        fetchAdminSupportReports(range),
        range === 'older' ? fetchAdminSupportReports('recent') : Promise.resolve(null),
      ]);
      if (id !== loadId.current) return;
      const next = data.reports ?? [];
      if (data.publicAppVersion) setVersion(data.publicAppVersion);
      setReports(next);
      setSelected(current => current ? next.find(r => r.id === current.id) ?? null : null);
      onLoadedRef.current?.(summarizeSupportReports(recent?.reports ?? next));
    } catch (err) {
      if (id !== loadId.current) return;
      setError(err.status === 403 ? 'Owner account required.' : 'Support reports are temporarily unavailable.');
      onLoadedRef.current?.(null);
    } finally {
      if (id === loadId.current) setLoading(false);
    }
  }, [range]);

  useEffect(() => { load(); return () => { loadId.current++; }; }, [load, refreshToken]);

  function changeRange(next) {
    loadId.current++;
    diagnosticsId.current++;
    setRange(next);
    setReports([]);
    setSelected(null);
    setDiagnostics(null);
    setDiagnosticsLoading(false);
    setDiagnosticsError(null);
    setSuccess(null);
  }

  async function loadDiagnostics() {
    if (!selected?.reference) return;
    const id = ++diagnosticsId.current;
    setDiagnosticsLoading(true);
    setDiagnosticsError(null);
    try {
      const result = await fetchAdminSupportDiagnostics(selected.reference);
      if (id !== diagnosticsId.current) return;
      setDiagnostics(result);
    } catch (err) {
      if (id !== diagnosticsId.current) return;
      setDiagnosticsError(err.message ?? 'Private diagnostics could not be loaded.');
    } finally {
      if (id === diagnosticsId.current) setDiagnosticsLoading(false);
    }
  }

  function selectReport(report) {
    diagnosticsId.current++;
    setSelected(report);
    setMessage(report.resolution_message ?? '');
    setVersion(report.fixed_in_version ?? version);
    setSuccess(null);
    setDiagnostics(null);
    setDiagnosticsLoading(false);
    setDiagnosticsError(null);
  }

  const supportEmailLabel = selected?.support_email_status === 'sent'
    ? 'Accepted by email service (delivery not confirmed)'
    : selected?.support_email_status ?? 'unknown';

  async function resolve() {
    if (!selected || !message.trim() || !version.trim()) return;
    if (!window.confirm(`Send the resolution email for ${selected.reference}? This customer communication cannot be recalled.`)) return;
    setSending(true);
    setError(null);
    setSuccess(null);
    try {
      const result = await resolveAdminSupportReport(selected.reference, message.trim(), version.trim());
      if (!result.ok) throw new Error(result.error ?? 'Could not resolve this report.');
      setSuccess(result.duplicate ? 'The customer had already been notified.' : 'Resolution saved and customer notified.');
      setMessage('');
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="rounded-xl p-5" style={{ background: '#13131a', border: '1px solid #1e1e2e' }}>
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <div className="flex items-center gap-2"><Send size={16} style={{ color: '#a78bfa' }} /><h3 className="text-sm font-semibold text-white">Customer Support Reports</h3></div>
          <p className="text-xs mt-1" style={{ color: '#64748b' }}>Owner-only queue. Resolving explicitly sends one email and creates one private in-app notice.</p>
        </div>
        <button onClick={load} disabled={loading} className="p-2 rounded-lg disabled:opacity-50" style={{ color: '#94a3b8', background: '#1e1e2e' }}><RefreshCw size={14} className={loading ? 'animate-spin' : ''} /></button>
      </div>
      {canInspect && <SelectorInspector />}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        {['recent', 'older'].map(value => <button key={value} type="button" onClick={() => changeRange(value)} disabled={sending || range === value} aria-pressed={range === value} className="px-3 py-1.5 rounded-lg text-xs disabled:cursor-default" style={{ color: range === value ? '#c4b5fd' : '#94a3b8', background: range === value ? '#25213c' : '#1a1a27' }}>{value === 'recent' ? 'Last 30 days' : 'Older reports'}</button>)}
        <p className="text-[10px]" style={{ color: '#64748b' }}>Older reports stay out of your working queue; viewing them does not delete or notify anyone.</p>
      </div>
      {error && <div className="rounded-lg px-3 py-2 text-xs mb-3" style={{ color: '#fca5a5', background: 'rgba(239,68,68,0.08)' }}>{error}</div>}
      {success && <div className="rounded-lg px-3 py-2 text-xs mb-3 flex gap-2" style={{ color: '#86efac', background: 'rgba(34,197,94,0.08)' }}><CheckCircle2 size={14} />{success}</div>}
      {loading && reports.length === 0 ? (
        <div className="h-24 flex items-center justify-center gap-2 text-sm" style={{ color: '#64748b' }}><Loader2 size={15} className="animate-spin" /> Loading reports…</div>
      ) : (
        <div className="grid lg:grid-cols-[0.8fr_1.2fr] gap-3">
          <div className="rounded-lg border max-h-[420px] overflow-y-auto" style={{ borderColor: '#222233', background: '#0e0e14' }}>
            {reports.length === 0 && <div className="p-5 text-xs" style={{ color: '#64748b' }}>{range === 'older' ? 'No older support reports.' : 'No support reports in the last 30 days.'}</div>}
            {reports.map(report => (
              <button key={report.id} onClick={() => selectReport(report)} className="w-full text-left p-3 border-b" style={{ borderColor: '#1e1e2e', background: selected?.id === report.id ? 'rgba(99,102,241,0.09)' : 'transparent' }}>
                <div className="flex justify-between gap-2"><span className="text-xs font-mono" style={{ color: '#818cf8' }}>{report.reference}</span><span className="text-[10px] uppercase" style={{ color: report.status === 'resolved' ? '#86efac' : '#fbbf24' }}>{report.status}</span></div>
                <div className="text-sm text-white mt-1 truncate">{report.subject || 'No subject'}</div>
                <div className="text-[11px] mt-1" style={{ color: '#475569' }}>{date(report.created_at)}</div>
              </button>
            ))}
          </div>
          <div className="rounded-lg border p-4" style={{ borderColor: '#222233', background: '#0e0e14' }}>
            {!selected ? <div className="h-full min-h-40 flex items-center justify-center text-xs" style={{ color: '#64748b' }}>Select a report to review.</div> : (
              <div className="space-y-3">
                <div><div className="text-[11px]" style={{ color: '#64748b' }}>Customer report</div><p className="text-sm mt-1 whitespace-pre-wrap" style={{ color: '#cbd5e1' }}>{selected.description}</p></div>
                <div className="text-xs" style={{ color: '#c7d2fe' }}>Reported app / run version: {selected.app_version || 'Unknown (not recorded)'} · Platform: {selected.platform || 'Unknown'}</div>
                <div className="text-xs" style={{ color: '#64748b' }}>Log attached privately: {selected.log_attached ? 'Yes' : 'No'} · Support email: {supportEmailLabel}</div>
                {selected.log_attached && (
                  <button onClick={loadDiagnostics} disabled={diagnosticsLoading} className="w-full rounded-lg py-2 text-xs font-medium disabled:opacity-50" style={{ color: '#c4b5fd', border: '1px solid #29293b' }}>
                    {diagnosticsLoading ? 'Loading private diagnostics…' : diagnostics ? 'Refresh private diagnostics' : 'View private diagnostics'}
                  </button>
                )}
                {diagnosticsError && <div className="rounded-lg px-3 py-2 text-xs" style={{ color: '#fca5a5', background: 'rgba(239,68,68,0.08)' }}>{diagnosticsError}</div>}
                {diagnostics?.log && (
                  <div className="rounded-lg p-3" style={{ background: '#09090d', border: '1px solid #222233' }}>
                    <div className="flex flex-wrap justify-between gap-2 mb-2 text-[10px]" style={{ color: '#64748b' }}>
                      <span>Private sanitized run diagnostics</span>
                      <span>Run version: {diagnostics.appVersion || 'Unknown (not recorded)'}</span>
                      <span>{date(diagnostics.runCreatedAt)} · {diagnostics.source === 'linked-run' ? 'linked run' : 'recovered nearby run'}</span>
                    </div>
                    <pre className="text-[10px] leading-relaxed whitespace-pre-wrap max-h-72 overflow-y-auto" style={{ color: '#94a3b8' }}>{diagnostics.log}</pre>
                  </div>
                )}
                <textarea value={message} onChange={e => setMessage(e.target.value)} disabled={selected.resolution_email_status === 'sent'} maxLength={1000} rows={4} placeholder="Customer-friendly explanation of what was fixed" className="w-full rounded-lg p-3 text-sm outline-none disabled:opacity-60" style={{ background: '#171722', color: '#e2e8f0', border: '1px solid #29293b' }} />
                <label className="block text-[11px]" htmlFor="support-fixed-version" style={{ color: '#94a3b8' }}>Fixed in released version (not the customer’s run version)</label>
                <input id="support-fixed-version" value={version} onChange={e => setVersion(e.target.value)} disabled={selected.resolution_email_status === 'sent'} placeholder="Released version, e.g. 1.5.60" className="w-full rounded-lg px-3 py-2 text-sm outline-none disabled:opacity-60" style={{ background: '#171722', color: '#e2e8f0', border: '1px solid #29293b' }} />
                <div className="text-[10px] -mt-2" style={{ color: '#475569' }}>Filled from the verified Windows and Mac public updater feeds—no manual PUBLIC_APP_VERSION update needed.</div>
                <button onClick={resolve} disabled={sending || selected.resolution_email_status === 'sent' || !message.trim() || !version.trim()} className="w-full rounded-lg py-2.5 text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-40" style={{ color: '#fff', background: '#4f46e5' }}>
                  {sending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}{selected.resolution_email_status === 'sent' ? 'Customer notified' : 'Resolve & notify customer'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
