import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, FileText, Trash2, X } from 'lucide-react';
import { getAccessToken } from '../lib/cloudApi.js';

const endpoint = '/api/selector-inspector';
const secondary = 'rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50';
const checkbox = 'mt-0.5 shrink-0 accent-indigo-500';

export function SupportCapture({ enabled, requested, disabled, onChange, onReview }) {
  return (
    <section className="rounded-xl border border-[#1e1e2e] bg-[#13131a] px-4 py-3 text-xs">
      <div className="flex items-center gap-2 text-slate-200">
        <FileText size={15} className="text-indigo-300" />
        <h2 className="font-semibold">Support details</h2>
        <span className="ml-auto text-[11px] text-slate-400">Optional</span>
      </div>
      <label className="mt-3 flex items-start gap-2 text-slate-200">
        <input type="checkbox" className={checkbox} checked={enabled} disabled={disabled}
          onChange={e => onChange(e.target.checked)} />
        Save extra details for my next run only
      </label>
      <p className="mt-1.5 leading-relaxed text-slate-400">
        Helps support understand which buttons were available. No messages or screenshots. This extra file stays on your device unless you share it.
        {enabled && ' Start Run still performs live actions. Do not start outreach just to diagnose an issue.'}
      </p>
      {!disabled && (
        <button type="button" onClick={onReview} className="mt-2 font-medium text-indigo-300 hover:underline">
          {requested ? 'Review support details' : 'Review saved details'}
        </button>
      )}
      {requested && <p className="mt-1 text-[11px] text-slate-400">If you need the file, download it before starting another run or quitting.</p>}
    </section>
  );
}

async function requestBundle(signal, discardId) {
  const token = await getAccessToken();
  if (!token || signal.aborted) throw new Error();
  return fetch(endpoint, {
    method: discardId ? 'DELETE' : 'GET', signal, cache: 'no-store', redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, ...(discardId ? { 'X-Selector-Run': discardId } : {}) },
  });
}

export function download(json, name = 'StatfloBot-support-details.json') {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// Keep the full export available to read without creating multi-megabyte DOM
// text nodes.
export function JsonPreview({ json }) {
  const [page, setPage] = useState(0);
  const size = useMemo(() => Math.ceil(new Blob([json]).size / 1024), [json]);
  const pageSize = 8192;
  const pages = Math.ceil(json.length / pageSize);
  const current = Math.min(page, pages - 1);
  return (
    <details className="rounded-lg border border-slate-800 p-3">
      <summary className="cursor-pointer text-indigo-300">Preview exact JSON · {size} KB</summary>
      {pages > 1 && (
        <div className="mt-2 flex items-center gap-3">
          <button type="button" className={secondary} disabled={!current} onClick={() => setPage(current - 1)}>Previous</button>
          {current + 1} / {pages}
          <button type="button" className={secondary} disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>Next</button>
        </div>
      )}
      <pre key={current} tabIndex={0} className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-all text-[11px] text-slate-300">
        {json.slice(current * pageSize, (current + 1) * pageSize)}
      </pre>
    </details>
  );
}

// This is only a privacy review and file handoff. No analysis, element
// selection, suggested targets or CRM operations are exposed to a customer.
function BundleReview({ bundle, onDiscard }) {
  const [reviewed, setReviewed] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [error, setError] = useState('');
  const json = useMemo(() => JSON.stringify(bundle, null, 2), [bundle]);

  async function discard() {
    setDiscarding(true);
    try {
      const response = await requestBundle(AbortSignal.timeout(20000), bundle.runId);
      if (!response.ok) throw new Error();
      onDiscard();
    } catch {
      setError('Could not confirm removal. Close and reopen to check this capture.');
      setDiscarding(false);
    }
  }


  return (
    <div className="space-y-4">
      <p className="break-all text-slate-400">
        {bundle.localOnly ? 'Local run ' : 'Run '}{bundle.runId} · v{bundle.version}
      </p>
      {bundle.events.length ? (
        <>
          <p className="leading-relaxed text-slate-300">
            This file includes the run ID, app and device type, and how the screen’s controls
            responded during {bundle.events.length} recorded steps. It excludes message text,
            usernames, phone numbers and screenshots.
          </p>
          {bundle.dropped > 0 && <p className="text-amber-300">Some steps could not be saved.</p>}
          <JsonPreview json={json} />
          <p className="leading-relaxed text-slate-400">
            This file is separate from your usual support report. If support requests it,
            download it and share it privately. You can discard it instead.
          </p>
          <label className="flex items-start gap-2">
            <input type="checkbox" className={checkbox} checked={reviewed} onChange={e => setReviewed(e.target.checked)} />
            I’ve reviewed these details.
          </label>
        </>
      ) : <p>No extra details were saved. Your usual support report is still available.</p>}
      {error && <p role="alert" className="text-amber-300">{error}</p>}
      <div className="flex flex-wrap justify-between gap-3">
        <button type="button" className={secondary} disabled={discarding} onClick={discard}>
          <Trash2 className="mr-1 inline" size={14} /> Discard details
        </button>
        <button type="button" className="rounded-lg bg-indigo-600 px-4 py-2 font-semibold text-white disabled:opacity-40"
          disabled={!reviewed || discarding} onClick={() => download(json)}>
          <Download className="mr-1 inline" size={14} /> Download support file
        </button>
      </div>
    </div>
  );
}

export default function SupportDetails({ expectedRunId, onClose, onDiscard }) {
  const dialog = useRef(null);
  const [bundle, setBundle] = useState(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    setBundle(null);
    setError('');
    (async () => {
      const response = await requestBundle(signal);
      if (controller.signal.aborted) return;
      if (response.status === 404) return setError('No saved details. You can opt in before a run.');
      if (response.status === 409) return setError('The run is still finishing. Please check again shortly.');
      if (!response.ok) throw new Error();
      const { bundle: data } = await response.json();
      if (controller.signal.aborted) return;
      if (data?.schema !== 'statflobot.selector.v1' || !Array.isArray(data.events) || !data.runId) throw new Error();
      if (expectedRunId && data.runId !== expectedRunId) return setError('These details belong to a different run.');
      setBundle(data);
    })().catch(() => {
      if (!controller.signal.aborted) setError('Unable to read saved details. Check your sign-in and try again.');
    });
    return () => controller.abort();
  }, [reload, expectedRunId]);

  return (
    <dialog ref={dialog} aria-labelledby="selector-title" onCancel={onClose}
      className="m-auto max-h-[90vh] w-[94vw] max-w-2xl overflow-y-auto rounded-2xl border border-slate-700 bg-[#13131a] p-5 text-xs text-slate-200 shadow-2xl backdrop:bg-black/80">
      <div className="mb-4 flex items-center justify-between">
        <h2 id="selector-title" className="flex items-center gap-2 text-base font-semibold">
          <FileText size={18} className="text-indigo-300" /> Support details
        </h2>
        <button type="button" aria-label="Close support details" className={secondary} onClick={onClose}><X size={16} /></button>
      </div>
      {error ? (
        <div role="alert"><p className="mb-3">{error}</p>
          <button type="button" className={secondary} onClick={() => setReload(v => v + 1)}>Check again</button>
        </div>
      ) : bundle ? <BundleReview bundle={bundle} onDiscard={onDiscard} /> : <p role="status">Reading saved details…</p>}
    </dialog>
  );
}
