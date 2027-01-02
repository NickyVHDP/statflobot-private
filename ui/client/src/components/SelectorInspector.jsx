import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, ScanSearch, X } from 'lucide-react';
import { getAccessToken } from '../lib/cloudApi.js';
import { compareSelection, referenceStep, summarizeChecks } from '../lib/selector-comparison.js';

const secondary = 'rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50';

function download(json, name) {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// Keep the full export available to read without creating multi-megabyte DOM
// text nodes.
function JsonPreview({ json }) {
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

function describe(node) {
  if (!node) return 'None';
  const label = node.attrs['aria-label'] || node.attrs['data-testid'] || node.attrs.role || node.attrs.id;
  return '#' + node.id + ' ' + node.tag + (label ? ' · ' + label : '');
}

function pretty(value) {
  return value ? String(value).replace(/[_-]/g, ' ') : 'unknown';
}

function timing(event) {
  const ms = value => value >= 1000 ? (value / 1000).toFixed(2) + ' s' : value + ' ms';
  return [
    event.atMs != null && '+' + ms(event.atMs),
    event.elapsedMs != null && 'duration ' + ms(event.elapsedMs),
  ].filter(Boolean).join(' · ') || 'Timing unavailable';
}

function outcome(event) {
  const { transition, reason, gate, followUp } = event;
  return pretty(transition) + ' · ' + pretty(reason) + (gate ? ' · ' + pretty(gate) : '') +
    (followUp ? ' → ' + pretty(followUp.expected) + ': ' + pretty(followUp.transition) +
      (followUp.step ? ' #' + followUp.step : '') : '');
}

function filtered(event) {
  return Object.entries(event.rejected || {}).map(([reason, count]) => pretty(reason) + ': ' + count).join(' · ');
}

function CheckSummary({ events, summary, index, onJump }) {
  const { focus, blocked, notObserved, uncertain, sendClicks, linkedSignals } = summary;
  const first = events[focus];
  return (
    <section aria-label="Verification summary" className="space-y-1 rounded-lg border border-slate-700 bg-slate-950/50 p-3 leading-relaxed">
      <h3 className="font-semibold">Recorded checks · {blocked} blocked · {notObserved} not observed · {uncertain} uncertain</h3>
      {first && (
        <button type="button" className="text-left text-amber-300 hover:underline" onClick={() => onJump(focus)}>
          {blocked + notObserved ? 'First blocked or unobserved check' : 'First uncertain check'}:
          {' #'}{first.step} {first.action} / {pretty(first.operation)} · {outcome(first)}
        </button>
      )}
      <p>Send clicks captured: {sendClicks} · With a linked acceptance signal: {linkedSignals}</p>
      <p className="text-slate-400">Checks can be transient or incomplete. Missing evidence does not rule out an action. A click alone does not show acceptance; neither signal proves delivery.</p>
      <details>
        <summary className="cursor-pointer text-indigo-300">Step timeline</summary>
        <p className="my-1 text-slate-400">Offsets from recorder start and action durations are rounded to 50 ms. Select a step to inspect it.</p>
        <ol aria-label="Recorded steps" className="max-h-48 divide-y divide-slate-800 overflow-auto">
          {events.map((entry, i) => (
            <li key={entry.step}>
              <button type="button" aria-current={index === i ? 'step' : undefined} onClick={() => onJump(i)}
                className="w-full rounded p-2 text-left hover:bg-slate-800 focus-visible:-outline-offset-2 aria-[current=step]:bg-indigo-950">
                <span className="flex flex-wrap justify-between gap-x-2">
                  <span>#{entry.step} {entry.action} / {pretty(entry.operation)}</span>
                  <span className="text-slate-300 tabular-nums">{timing(entry)}</span>
                </span>
                <span className={['blocked', 'not_observed'].includes(entry.transition) ? 'text-amber-300' : 'text-slate-300'}>
                  {outcome(entry)}
                </span>
              </button>
            </li>
          ))}
        </ol>
      </details>
    </section>
  );
}

function snapshotFacts(snapshot) {
  if (!snapshot) return 'No snapshot';
  const target = snapshot.nodes.find(node => node.id === snapshot.selected);
  const matches = snapshot.matchState === 'unsupported' ? 'Selector not evaluated'
    : snapshot.matchCount + ' ' + (snapshot.matchState === 'css' ? 'CSS' : 'resolver') +
      ' matches · ' + snapshot.scopeCount + ' in scope';
  return matches + (snapshot.busy ? ' · loading indicator visible' : '') + (snapshot.limited ? ' · partial' : '') + (target
    ? ' · chose ' + target.tag + ' · ' + target.hit + (target.enabled ? ' · enabled' : ' · disabled') +
      (target.attached ? '' : ' · detached')
    : ' · no choice recorded');
}

function SameRunComparison({ event, phase, reference, onJump }) {
  if (!reference) return <p className="mb-3 text-slate-400">No observed comparison for this action was captured in this run.</p>;
  const otherPhase = reference[phase] ? phase : reference.before ? 'before' : 'after';
  return (
    <section aria-label="Same-run comparison" className="mb-3 rounded-lg border border-slate-700 p-3">
      <h4 className="font-semibold">Same run · {event.action} · {event.selector === reference.selector ? 'same' : 'different'} selector</h4>
      <div className="my-2 grid gap-3 sm:grid-cols-2">
        {[event, reference].map((entry, i) => {
          const side = i ? otherPhase : phase;
          return (
            <div key={entry.step}>
              <p className="font-semibold">{i ? 'Observed' : 'Selected'} #{entry.step} · {pretty(entry.operation)} · {side}</p>
              <p>{outcome(entry)}</p>
              <p>{snapshotFacts(entry[side])}</p>
              {entry.rejected && <p>Filtered Send candidates · {filtered(entry)}</p>}
            </div>
          );
        })}
      </div>
      <p className="text-slate-400">Steps may involve different clients, scopes or controls. This is context, not a verified fix.</p>
      <button type="button" className="mt-1 text-indigo-300 hover:underline" onClick={() => onJump(otherPhase)}>
        Inspect observed step #{reference.step}
      </button>
    </section>
  );
}

// Only UI primitives in the local desktop renderer. Never render recorded
// HTML, replay events, or apply stored attributes or selectors to live nodes.
function ControlMap({ snapshot, intended, onPick }) {
  const { nodes, candidates, selected } = snapshot;
  const controls = new Set(candidates);
  const choose = id => e => {
    e.preventDefault();
    e.stopPropagation();
    onPick(id);
  };
  return (
    <div className="mt-3">
      <p className="mb-2 text-slate-300">
        Choose a possible alternative in this frozen layout or the list below. This is your hypothesis, not a live action or a verified fix.
      </p>
      <div className="mb-2 flex flex-wrap gap-x-4 text-[11px]">
        <span className="text-indigo-300">Candidate</span><span className="text-amber-300">Bot choice</span>
        <span className="text-emerald-300">Your choice</span>
      </div>
      <div className="relative aspect-video overflow-hidden rounded-lg border border-slate-700 bg-slate-950"
        role="group" aria-label="Offline control map">
        {nodes.map(node => {
          const [x, y, w, h] = node.box;
          if (!node.visible || !w || !h || node.hit === 'offscreen') return null;
          const style = { left: x / 10 + '%', top: y / 10 + '%', width: w / 10 + '%', height: h / 10 + '%' };
          if (!controls.has(node.id)) {
            return <div key={node.id} style={style} className="absolute pointer-events-none border border-slate-800" />;
          }
          const tone = node.id === intended ? 'border-emerald-400 bg-emerald-950 text-emerald-200 z-20'
            : node.id === selected ? 'border-amber-400 bg-amber-950 text-amber-200 z-10'
              : 'border-indigo-400 bg-indigo-950 text-indigo-200';
          return (
            <button type="button" key={node.id} aria-label={'Choose ' + describe(node)} aria-pressed={node.id === intended}
              title={describe(node)} onClick={choose(node.id)} style={style}
              className={'absolute min-h-[16px] min-w-[16px] rounded border text-[10px] leading-none hover:brightness-150 ' + tone}>
              {node.id}
            </button>
          );
        })}
      </div>
      <label className="mt-2 block text-slate-300">
        Compare with (includes hidden and unmatched controls)
        <select className="mt-1 w-full rounded border border-slate-700 bg-slate-950 p-2" value={intended ?? ''}
          onChange={e => onPick(e.target.value ? Number(e.target.value) : null)}>
          <option value="">No selection</option>
          {nodes.filter(node => controls.has(node.id)).map(node => (
            <option key={node.id} value={node.id}>
              {describe(node)} · {node.hit}{!node.enabled && ' · disabled'}{!node.attached && ' · detached'}
              {node.id === selected && ' · bot choice'}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

function Comparison({ comparison }) {
  const { chosen, intended, selectors, verdict } = comparison;
  return (
    <section aria-label="Control comparison" className="mt-3 space-y-1 rounded-lg border border-emerald-900 bg-emerald-950/20 p-3">
      <p className="font-semibold text-emerald-300">{pretty(verdict)}</p>
      <p>Bot: {describe(chosen)} &nbsp;·&nbsp; Your choice: {describe(intended)}</p>
      <p className="pt-1 text-slate-400">Suggestions only. These never change how the bot clicks.</p>
      {selectors.length ? selectors.map((item, index) => (
        <div key={index} className="flex flex-wrap justify-between gap-2 border-t border-slate-800 py-1">
          <code className="break-all text-indigo-200">{item.selector}</code>
          <span>{item.scopeCount} in scope · {item.documentCount} in root{item.limited ? ' · limited' : ''}</span>
        </div>
      )) : <p>No specific selector could be verified.</p>}
    </section>
  );
}

function SnapshotDetails({ event, phase, onPhase, comparison, onPick, children }) {
  const snapshot = event[phase];
  const chosen = snapshot?.nodes.find(node => node.id === snapshot.selected);
  return (
    <div className="rounded-xl border border-slate-800 bg-[#0b0b12] p-4 leading-relaxed">
      <p className="mb-1 break-words font-medium">#{event.step} {event.action} · {pretty(event.operation)}
        {event.checkpoint && ' · ' + event.checkpoint} · {timing(event)}</p>
      <code className="block break-all text-indigo-200">{event.selector || 'No static selector available'}</code>
      <p className="mt-2 text-slate-300">Click: {event.dispatched == null ? 'unverified' : event.dispatched ? 'dispatched' : 'not observed'}
        {' · Transition: '}{pretty(event.transition)}
      </p>
      <p className="text-slate-400">Reason: {pretty(event.reason)} · Selection: {pretty(event.rationale)}</p>
      {event.gate && <p className="text-amber-300">Gate: {pretty(event.gate)}</p>}
      {event.rejected && <p>Filtered Send candidates · {filtered(event)}</p>}
      {event.followUp && <p className="text-slate-300">
        Expected {pretty(event.followUp.expected)}: {pretty(event.followUp.transition)}
        {event.followUp.step && ' · #' + event.followUp.step + ' ' + pretty(event.followUp.reason)}
      </p>}
      <div className="my-3 flex gap-2">
        {['before', 'after'].map(key => (
          <button type="button" key={key} aria-pressed={phase === key} onClick={() => onPhase(key)}
            className={secondary + (phase === key ? ' bg-indigo-900' : '')}>
            {key === 'before' ? 'Before' : 'After'}
          </button>
        ))}
      </div>
      {children}
      {snapshot?.busy != null && <p>Visible loading indicator in scope: {snapshot.busy ? 'yes' : 'none observed'}</p>}
      {!snapshot ? <p className="text-slate-400">No structure captured at this point.</p> : (
        <>
          <p>{snapshot.matchState === 'unsupported' ? 'Selector could not be evaluated' :
            snapshot.matchCount + ' matches · ' + snapshot.scopeCount + ' in scope'}
            {' · Bot choice: '}{describe(chosen)}</p>
          <p className="text-slate-400">Scope: {snapshot.scope == null ? 'document' : '#' + snapshot.scope}
            {snapshot.scopeSource && ' (' + pretty(snapshot.scopeSource) + ')'}{snapshot.limited && ' · partial snapshot'}</p>
          {snapshot.cssCounts && <p className="text-slate-400">Before filtering: {snapshot.cssCounts.documentCount} CSS matches
            {' · '}{snapshot.cssCounts.scopeCount} in scope</p>}
          <details className="mt-2">
            <summary className="cursor-pointer text-indigo-300">Controls and alternatives ({snapshot.candidates.length})</summary>
            <ul className="mt-1 max-h-40 overflow-auto text-slate-300">
              {snapshot.nodes.filter(node => snapshot.candidates.includes(node.id) || snapshot.matches.includes(node.id)).map(node => (
                <li key={node.id}>
                  {describe(node)} · {snapshot.matches.includes(node.id) ? 'match' : 'alternative'} · {node.hit}
                  {!node.enabled && ' · disabled'}{!node.attached && ' · detached'}
                </li>
              ))}
            </ul>
          </details>
          <ControlMap snapshot={snapshot} intended={comparison?.intended?.id} onPick={onPick} />
          {comparison && <Comparison comparison={comparison} />}
        </>
      )}
    </div>
  );
}

function OwnerReview({ bundle, onClose }) {
  const { events } = bundle;
  const summary = useMemo(() => summarizeChecks(events), [events]);
  const stepSelect = useRef(null);
  const [index, setIndex] = useState(() => summary.focus < 0 ? Math.max(0, events.length - 1) : summary.focus);
  const [phase, setPhase] = useState(events[index]?.before ? 'before' : 'after');
  const [comparisons, setComparisons] = useState([]);
  const event = events[index];
  const reference = referenceStep(events, index, phase);
  const isCurrent = item => item.step === event?.step && item.phase === phase;
  const json = useMemo(() => JSON.stringify({ ...bundle, comparisons }, null, 2), [bundle, comparisons]);

  function jump(next, side = events[next].before ? 'before' : 'after') {
    setIndex(next);
    setPhase(side);
    stepSelect.current.focus();
  }

  function pick(id) {
    const others = comparisons.filter(item => !isCurrent(item));
    const comparison = id == null ? null : compareSelection(event, phase, id);
    setComparisons(comparison ? [...others, comparison] : others);
  }

  return (
    <div className="space-y-4">
      <p className="break-all text-slate-400">
        {bundle.localOnly ? 'Local run ' : 'Run '}{bundle.runId} · v{bundle.version} · {events.length} recorded steps
        {bundle.attempt && ' · ' + bundle.attempt + ' Attempt'}{bundle.everyone && ' · Everyone Mode'}
        {bundle.platform && ' · ' + ({darwin:'Mac',win32:'Windows',linux:'Linux'})[bundle.platform]}
      </p>
      {bundle.dropped > 0 && (
        <p className="text-amber-300">Partial capture: {bundle.dropped} steps could not be retained.</p>
      )}
      {event ? (
        <>
          <CheckSummary events={events} summary={summary} index={index} onJump={jump} />
          <label className="block">
            Step
            <select ref={stepSelect} className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 p-2"
              value={index} onChange={e => jump(Number(e.target.value))}>
              {events.map((entry, i) => (
                <option key={entry.step} value={i}>
                  {entry.step} · {entry.action} / {pretty(entry.operation)} · {pretty(entry.reason)}
                </option>
              ))}
            </select>
          </label>
          <SnapshotDetails event={event} phase={phase} onPhase={setPhase}
            comparison={comparisons.find(isCurrent)} onPick={pick}>
            {reference !== null && <SameRunComparison event={event} phase={phase} reference={events[reference]}
              onJump={side => jump(reference, side)} />}
          </SnapshotDetails>
          {!!comparisons.length && (
            <p className="text-slate-300">
              {comparisons.length} comparisons included. Your selections are local and are cleared when you close this window.
            </p>
          )}
        </>
      ) : <p>No supported controls were captured. Your original run report is unchanged.</p>}
      <JsonPreview json={json} />
      <div className="flex flex-wrap justify-between gap-3">
        <button type="button" className={secondary} onClick={onClose}>Close</button>
        <button type="button" className="rounded-lg bg-indigo-600 px-4 py-2 font-semibold text-white"
          onClick={() => download(json, 'StatfloBot-selector-analysis.json')}>
          <Download className="mr-1 inline" size={14} /> Export analysis
        </button>
      </div>
    </div>
  );
}

function AnalysisDialog({ bundle, onClose, fromRun }) {
  const dialog = useRef(null);
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog ref={dialog} aria-labelledby="analysis-title" onCancel={onClose}
      className="m-auto max-h-[90vh] w-[94vw] max-w-3xl overflow-y-auto rounded-2xl border border-slate-700 bg-[#13131a] p-5 text-xs text-slate-200 shadow-2xl backdrop:bg-black/80">
      <div className="mb-4 flex items-center justify-between gap-2">
        <h2 id="analysis-title" className="flex items-center gap-2 text-base font-semibold">
          <ScanSearch size={18} className="text-indigo-300" /> Selector Inspector
        </h2>
        <button type="button" aria-label="Close inspector" className={secondary} onClick={onClose}><X size={16} /></button>
      </div>
      <p className="mb-3 text-slate-400">{fromRun
        ? 'Saved control checks for this run. Reviewing them cannot change the original run or contact anyone.'
        : 'Local file · Match the run ID before drawing conclusions. This analysis isn’t attached to the selected ticket.'}</p>
      <OwnerReview bundle={bundle} onClose={onClose} />
    </dialog>
  );
}

// The parent keys the details pane by run and the Admin view by account.
// Evidence stays local to this view, outside the bulk run export and AI summary.
export default function SelectorInspector({ runId }) {
  const fromRun = runId !== undefined;
  const input = useRef(null);
  const pending = useRef(null);
  const [loading, setLoading] = useState(false);
  const [bundle, setBundle] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  async function open(file) {
    if (pending.current || (!fromRun && !file)) return;
    if (!fromRun && (!file.size || file.size > 48 * 1024 * 1024)) {
      setError('Choose a nonempty support JSON file up to 48 MB.');
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError('');
    try {
      const token = await getAccessToken();
      if (!token || controller.signal.aborted) throw Error();
      const options = {
        cache:'no-store', redirect:'error', headers:{ Authorization:'Bearer ' + token },
        signal:AbortSignal.any([controller.signal, AbortSignal.timeout(25000)]),
      };
      const response = fromRun
        ? await fetch('/api/proxy/admin/selector-evidence?runId=' + encodeURIComponent(runId), options)
        : await fetch('/api/admin/selector-inspector/import', {
          ...options, method:'POST', body:file,
          headers:{ ...options.headers, 'Content-Type':'application/octet-stream' },
        });
      if (controller.signal.aborted) return;
      if (fromRun && response.status === 404) return setError('No saved control checks were found for this run.');
      if (!fromRun && [400,413,415,422].includes(response.status)) return setError('This file is not a valid StatfloBot support bundle.');
      if ([401,403].includes(response.status)) return setError('The owner account could not be verified.');
      if (!response.ok) throw Error();
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!data.ok || data.bundle?.schema !== 'statflobot.selector.v1' || !Array.isArray(data.bundle.events)) throw Error();
      if (fromRun && (data.bundle.runId !== runId || data.bundle.localOnly !== false)) {
        return setError('The control checks could not be matched to this run.');
      }
      setBundle(data.bundle);
    } catch {
      if (!controller.signal.aborted) setError(fromRun
        ? 'Could not load control checks. Try again shortly.'
        : 'Could not open this file. Check your sign-in and try again.');
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setLoading(false);
      }
    }
  }
  if (fromRun) return (
    <div>
      <button type="button" className={secondary} onClick={() => open()} disabled={loading || !runId}>
        <ScanSearch size={14} className="mr-1.5 inline text-indigo-300" />
        {loading ? 'Loading checks…' : 'Inspect controls'}
      </button>
      {error && <p role="status" className="mt-2 text-xs text-slate-400">{error}</p>}
      {bundle && <AnalysisDialog fromRun bundle={bundle} onClose={() => setBundle(null)} />}
    </div>
  );
  return (
    <div className="mb-4 rounded-lg border border-[#29293b] bg-[#0e0e14] px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="flex items-center gap-1.5 font-semibold text-slate-200">
            <ScanSearch size={14} className="text-indigo-300" /> Selector Inspector
          </h4>
          <p className="mt-1 text-slate-400">For new runs, use Inspect controls under User Runs. You can still open an older support file here.</p>
        </div>
        <input ref={input} type="file" accept=".json,application/json" hidden aria-label="Support JSON file"
          onChange={event => { open(event.target.files?.[0]); event.target.value = ''; }} />
        <button type="button" disabled={loading} className={secondary} onClick={() => input.current?.click()}>
          {loading ? 'Checking file…' : 'Open support file'}
        </button>
      </div>
      {error && <p role="alert" className="mt-2 text-amber-300">{error}</p>}
      {bundle && <AnalysisDialog bundle={bundle} onClose={() => setBundle(null)} />}
    </div>
  );
}
