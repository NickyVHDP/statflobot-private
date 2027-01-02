'use strict';

// Closed vocabulary shared by the desktop recorder, local review and offline
// tools. Never serialize arguments, result objects, exception messages, or
// selectors supplied by the document. A new locator must be reviewed here.
const s = require('./selectors');
const { snapshot, cleanSnapshot } = require('./selector-snapshot');

const inputs = ['#message-input', ...s.messageInput.split(', '),
  'textarea[placeholder*="reply" i]', 'input[placeholder*="message" i]'];
const fields = inputs.join(', ');
const premade = s.premadeCardItem.join(', ');
const buttons = 'button, [role="button"], input[type="submit"], input[type="button"]';
const notices = '[role="alert"], [role="alertdialog"], [data-testid="toast"], [data-testid="messaging-restriction"], [aria-live="assertive"], [role="dialog"], dialog[open]';
const receiptSelector = '[aria-label="Sending" i], [data-status="sending" i], [role="status"], [data-testid="sending"], [data-testid="message-status"]';
const explicit = 'button[data-testid="btn"], button[aria-label="Send" i], button[aria-label="Send message" i]';
const sendFields = '#message-input, textarea[placeholder*="message" i], textarea[placeholder*="reply" i], textarea.message-compose, input[placeholder*="message" i], [data-testid="inline-field"][contenteditable="true"], div[contenteditable="true"][data-placeholder]';
const activity = {
  open: 'button,[role="button"]', interaction: s.customerInteractionDropdown, outcome: s.outcomeDropdown,
  channel: s.dncAllChannelsRadio, note: s.activityNoteTextarea, save: s.activityConfirmButton,
  receipt: '[role="status"],[role="alert"],[data-testid="toast"]',
};
const options = ['1st Attempt', '2nd Attempt', '3rd Attempt'].flatMap(label =>
  ['[role="option"]:has-text','li:has-text','button:has-text',':text'].map(prefix => prefix+'("'+label+'")'));
const catalog = {
  composer: [...inputs, fields, sendFields, s.messageInput, s.draftField, '[data-testid="inline-field"]',
    '[data-testid="message-compose"]','[data-testid="compose-area"]','[data-testid="chat-view"]','[data-testid="conversation-panel"]'],
  sms: [s.smsButton,...s.viewAccountLink],
  starter: [s.chatStarterButton], premade: [s.premadeItem,s.premadeOpenButton,premade,...s.premadeCardItem],
  next: [s.chatStarterNextButton, s.premadeNextArrow], send: [buttons,explicit,s.sendButton,fields,sendFields,notices,receiptSelector],
  smartLists: [s.smartListsNav,s.conversationsNav,s.smartListsTab,s.slFilterButton,s.nextActionFilterButton,
    s.nextActionApplyButton,'button[data-testid="btn"]',s.statusDropdown,s.statusFilterApplyButton,
    s.clientNameLink,s.smartListCard,s.paginationNext,s.returnToListButton,'select#filterByDateCall',...options],
  dnc: Object.values(activity),
};
const operations = new Set(('resolve click select fill type inspect open interaction outcome channel note save receipt ' +
  'top starter next item check dispatch acceptance duplicate sms-break wait failure apply settle read thread card').split(' '));
const rationale = new Set(['adapter-index','first-match','bound-line','composer-probe','unique-conversation',
  'scoped-editor','exact-send','pinned-draft','verified-filter','stable-card','stable-activity-control',
  'fresh-receipt','checkpoint','exact-option','selected-entry','restriction']);
const reasons = new Set(('ready disabled hidden covered offscreen detached missing unsettled blocked scope-lost scope_ambiguous ' +
  'multiple_editors multiple_buttons draft_changed mismatch duplicate identity_changed identity dnc cooldown unknown ' +
  'dispatched activated pending accepted unconfirmed changed clicked applied empty populated stale unreadable loading ' +
  'tab_inactive missing_panel auth_transition filter_mismatch filter_unverified conflict unstable card_changed ' +
  'no_empty_proof waiting wait saved done submitted timeout renderer_error composer_missing premadeCards chatStarter ' +
  'control_missing scope_changed guard_failed change_observed ambiguous option-unavailable').split(' '));
const transitions = new Set(['observed','pending','not_observed','blocked','unknown','not_applicable']);
// Only finite decision codes and aggregate filter counts cross the bridge.
// Never accept control labels, run-relative identifiers or an absolute clock.
const gates = new Set(('competing_editors competing_buttons competing_choices other_conversation ' +
  'editor_disabled editor_replaced editor_identity draft_empty draft_mismatch draft_stale draft_changed ' +
  'button_identity button_disabled button_covered button_offscreen button_hidden no_matching_button ' +
  'line_changed route_changed panel_changed ready_target_changed restricted duplicate_history ' +
  'wizard_control_disabled wizard_control_covered wizard_control_offscreen ' +
  'sending_indicator clicked_button_disabled receipt_not_seen').split(' '));
const exclusionKeys = ['link','non_explicit','boundary','form','outside_wizard','conflicting_label','other_label','unrelated'];
function decisionFacts(e) {
  const out = {};
  if (gates.has(e.gate)) out.gate = e.gate;
  const rejected = {};
  for (const key of exclusionKeys) {
    const n = e.rejected?.[key];
    if (Number.isSafeInteger(n) && n > 0 && n <= 10000) rejected[key] = n;
  }
  if (Object.keys(rejected).length) out.rejected = rejected;
  for (const key of ['atMs','elapsedMs']) {
    const n = e[key];
    if (Number.isSafeInteger(n) && n >= 0 && n <= 86400000 && n % 50 === 0) out[key] = n;
  }
  return out;
}
const checkpoints = {
  navigateToSmartList: s.smartListsTab, clickNextActionApply: 'button[data-testid="btn"]',
  waitForClientListReady: s.smartListCard, selectStatusWhenReady:s.statusDropdown, waitForStatusListReady:s.clientNameLink,
  scanSmsControls:s.smsButton, openSmsControl:s.smsButton, clickViewAccount:s.viewAccountLink[0],
  finishDisabledProfile:s.customerInteractionDropdown, waitForComposerAfterSmsLineClick:fields,
  waitForFirstAttemptMessageUiReady:fields, findDirectComposer:fields, runTopPremadeFlow:buttons,
  completeChatStarter:buttons, clickSend:buttons, sendFirstContactPremadeInEveryoneMode:buttons,
  runNextActionEveryoneMode:fields, handleNextActionMultiLineFallback:fields, runNextActionAttemptShared:fields,
};
const actionFor = selector => typeof selector === 'string' && Object.keys(catalog).find(action => catalog[action].includes(selector));
const cap = (n, limit = 1e7) => Number.isSafeInteger(n) && n >= 0 && n <= limit ? n : 0;
function cleanEvent(e) {
  if (!e || !cap(e.step) || typeof e.action !== 'string' || !Object.hasOwn(catalog, e.action) ||
      typeof e.selector !== 'string' || !catalog[e.action].includes(e.selector) ||
      !operations.has(e.operation) || !rationale.has(e.rationale)) return null;
  return {
    step: e.step, action:e.action, operation:e.operation, selector:e.selector, rationale:e.rationale,
    requestedIndex: Number.isSafeInteger(e.requestedIndex) && e.requestedIndex >= 0 ? cap(e.requestedIndex, 10000) : null,
    checkpoint: typeof e.checkpoint === 'string' && Object.hasOwn(checkpoints,e.checkpoint) ? e.checkpoint : null,
    dispatched: typeof e.dispatched === 'boolean' ? e.dispatched : null,
    transition: transitions.has(e.transition) ? e.transition : 'unknown',
    reason: reasons.has(e.reason) ? e.reason : 'unknown',
    ...decisionFacts(e),
    before:e.before ? cleanSnapshot(e.before) : null, after:e.after ? cleanSnapshot(e.after) : null,
  };
}

// Only correlate contiguous, compatible probes. Never infer a transition from
// an unrelated future success, node number, or mere disappearance of a button.
function followUp(events, i) {
  const e = events[i];
  const expected = e.action === 'send' && e.operation === 'dispatch' ? 'send_acceptance'
    : e.action === 'sms' && e.operation === 'open' ? 'message_ui'
    : ['starter','top','item','next'].includes(e.operation) ? 'wizard_or_send_ready'
    : e.action === 'dnc' && e.operation === 'save' ? 'activity_receipt'
    : e.action === 'dnc' && e.operation === 'open' ? 'interaction_dropdown'
    : e.operation === 'apply' ? 'verified_list'
    : e.operation === 'card' ? 'thread_change' : null;
  if (!expected || e.dispatched !== true) return null;
  const result = {expected, step:null, transition:'unknown', reason:'unconfirmed'};
  for (let j=i+1; j<events.length && events[j].step === e.step+j-i; j++) {
    const p = events[j];
    if (p.dispatched || p.reason === 'renderer_error') break;
    let observed = false;
    if (expected === 'send_acceptance' || expected === 'activity_receipt') {
      const send = expected === 'send_acceptance';
      if (p.action !== e.action || p.operation !== (send ? 'acceptance' : 'receipt')) break;
      observed = p.transition === 'observed' && p.reason === (send ? 'accepted' : 'saved');
      if (!observed && (p.transition !== 'unknown' || p.reason !== 'unconfirmed')) break;
    } else if (expected === 'verified_list') {
      if (p.action !== 'smartLists' || !['read','settle','failure'].includes(p.operation)) break;
      observed = p.operation === 'settle' && ['empty','populated'].includes(p.reason);
    } else if (expected === 'interaction_dropdown') {
      if (p.action !== 'dnc' || p.operation !== 'interaction') break;
      observed = p.reason === 'done';
    } else if (expected === 'thread_change') {
      if (p.operation !== 'thread') break;
      observed = p.reason === 'changed';
    } else {
      if (!['inspect','check','failure','sms-break'].includes(p.operation)) break;
      observed = ['premadeCards','chatStarter'].includes(p.reason) ||
        (p.reason === 'ready' && (p.operation === 'check' ||
          (expected === 'message_ui' && p.rationale === 'composer-probe')));
    }
    result.step = p.step;
    result.reason = p.reason;
    result.transition = observed ? 'observed' : p.transition === 'blocked' ? 'blocked'
      : p.operation === 'failure' ? 'not_observed' : 'unknown';
    if (result.transition !== 'unknown') break;
  }
  return result;
}

const RUN = /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|run-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)$/i;
function buildBundle({runId,events,dropped,version,localOnly,attempt,everyone,platform}) {
  if (typeof runId !== 'string' || !RUN.test(runId) || !Array.isArray(events)) throw Error('Invalid inspection');
  const clean = events.map(cleanEvent).filter(Boolean);
  clean.forEach((e,i) => { e.followUp = followUp(clean,i); });
  return { schema:'statflobot.selector.v1', runId, localOnly:localOnly === true,
    attempt:['1st','2nd','3rd'].includes(attempt) ? attempt : null,
    everyone:typeof everyone === 'boolean' ? everyone : null,
    platform:['darwin','win32','linux'].includes(platform) ? platform : null,
    version:typeof version === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,5}$/.test(version) ? version : 'unknown',
    dropped:cap(dropped) + events.length - clean.length, events:clean,
    summary:clean.map(e => {
      const snap = e.before || e.after;
      const click = e.dispatched === true ? 'click seen' : e.dispatched === false ? 'no click' : 'click unknown';
      return '#' + e.step + ' ' + e.action + '/' + e.operation + ': ' +
        (snap ? snap.matchCount + ' matches, target ' + (snap.selected || 'none') : 'no snapshot') +
        '; ' + click + '; ' + e.transition + ' (' + e.reason + ')' +
        (e.followUp ? '; ' + e.followUp.expected + ': ' + e.followUp.transition + ' (' + e.followUp.reason + ')' : '');
    }) };
}


// The hooks are passed only to the reviewed, named adapter operations below.
// A plain page.evaluate (login, arbitrary script, etc.) is never recorded.
function plan(fn, args) {
  const [p, index, source, params] = args;
  const hint = (selector, operation, why, action = actionFor(selector), extra) =>
    action && catalog[action]?.includes(selector) && operations.has(operation)
      ? { action,selector,operation,rationale:why,...extra } : null;
  switch (fn.name) {
    case 'inspectSend': {
      if (p === 'notice') return hint(notices,'sms-break','restriction');
      if (p === 'probe' || p === 'accepted') return hint(receiptSelector,'acceptance','fresh-receipt');
      if (p?.action && p.action !== 'duplicate')
        return hint(p.selector,p.action,'unique-conversation');
      const op = p?.action === 'duplicate' ? 'duplicate' : !p || p.probeOnly ? 'check' : 'dispatch';
      return hint(buttons,op,op === 'dispatch' ? 'pinned-draft' : 'exact-send');
    }
    case 'inspectSmartList': {
      const op = p.action || 'read';
      return hint(op === 'apply' ? 'button[data-testid="btn"]' : s.smartListCard,
        op === 'click' ? 'card' : op, op === 'click' ? 'stable-card' : 'verified-filter','smartLists',{ requestedIndex:p.index });
    }
    case 'activityStep':
      return hint(activity[p.step],p.step,p.step === 'receipt' ? 'fresh-receipt' : 'stable-activity-control',
        'dnc',{finalProbe:p.finalProbe === true});
    case 'dropdownState':
      return hint(p.selector,'inspect','verified-filter');
    case 'adapterResolve': {
      const sms = p === s.smsButton && source.startsWith('function inspectSms(');
      const control = source.startsWith('function controlState(');
      const choice = options.includes(p);
      if (source.startsWith('function refreshComposer(') && actionFor(p) === 'composer')
        return hint(p,'fill','scoped-editor','composer',{requestedIndex:index});
      const focus = source.startsWith('function focusComposer(') && actionFor(p) === 'composer';
      if (!sms && !control && !choice && !focus) return null;
      return hint(p,sms && params?.[0]?.token ? 'open' : focus || choice || (control && params?.[0] === 'activate') ? 'click' : 'inspect',
        sms ? 'bound-line' : choice ? 'exact-option' : control && params?.[0] === 'composer' ? 'composer-probe' : 'adapter-index',
        actionFor(p),{requestedIndex:index});
    }
    case 'adapterClick':
    case 'adapterSelect':
    case 'adapterFill':
    case 'adapterType':
      return hint(p,fn.name.slice(7).toLowerCase(), index == null ? 'first-match':'adapter-index',
        actionFor(p),{requestedIndex:index});
    case 'inspectionCheckpoint':
      return hint(p,'failure','checkpoint',actionFor(p),{checkpoint:index});
    case 'statusResults':
      return hint(s.clientNameLink,'settle','verified-filter');
    default: return null;
  }
}

// Serialized along with the operation. No DOM prototype patching, second
// lookup for dispatch, blocking event handlers, or navigation. Errors in
// observing a control must not replay or replace the underlying operation.
function observeInteraction(execute, inspect, spec) {
  let before = null, selected = null, scope = null;
  let receiptMatches;
  const receipt = spec.operation === 'acceptance' || spec.operation === 'receipt';
  let listening = false, dispatched = false, change = false;
  const seen = ev => {
    try {
      if (!selected || ev.target !== selected) return;
      if (ev.type === 'click') dispatched = true;
      else change = true;
    } catch { /* observation only */ }
  };
  const trace = (node, region, selector, matches, why) => {
    try {
      selected = node || null;
      scope = region || null;
      if (selector) spec.selector = selector;
      if (why) spec.rationale = why;
      // Finish checking the real receipt before sampling the surrounding UI.
      if (receipt) { receiptMatches = matches; return; }
      before = inspect(spec, selected, scope, matches);
      if (before && selected && !listening) {
        window.addEventListener('click',seen,true);
        window.addEventListener('change',seen,true);
        window.addEventListener('input',seen,true);
        listening = true;
      }
    } catch { /* no evidence */ }
  };
  let gate;
  const rejected = Object.create(null);
  trace.guard = value => { gate = value; };
  trace.exclude = key => { rejected[key] = Math.min((rejected[key] || 0) + 1, 10000); };
  function remove() {
    try {
      window.removeEventListener('click',seen,true);
      window.removeEventListener('change',seen,true);
      window.removeEventListener('input',seen,true);
    } catch { /* no evidence */ }
  }
  function finish(value, failed = false) {
    remove();
    // Do not insert a full scan between Send and the fast receipt probe.
    // The receipt carries the post-dispatch state, even on a remount.
    let after = null;
    if (!failed && spec.operation === 'sms-break' && !value) return {value};
    const defer = !failed && spec.operation === 'dispatch' && dispatched;
    const read = ['inspect','check','acceptance','receipt','settle','duplicate'].includes(spec.operation);
    if (!defer && (!before || !read || failed || dispatched || change)) {
      try { after = inspect(spec, selected, scope?.isConnected ? scope : null, receiptMatches); } catch { /* best effort */ }
    }
    const evidence = { before,after,dispatched:dispatched || (selected && !listening ? null : false),
      change, gate, rejected, selector:spec.selector, rationale:spec.rationale };
    return {value, evidence, failed};
  }
  const failure = () => finish(null, true);
  try {
    const value = execute(trace);
    if (value && typeof value.then === 'function') return value.then(finish, failure);
    return finish(value);
  } catch { return failure(); }
}


function classify(spec, value, evidence) {
  const state = typeof value === 'string' ? value : value?.reason || value?.state;
  const op = spec.operation;
  if (spec.finalProbe && state === 'wait') return ['not_observed','timeout'];
  if (op === 'failure') return ['not_observed',spec.checkpoint === 'waitForComposerAfterSmsLineClick'
    ? 'composer_missing' : spec.checkpoint ? 'guard_failed' : 'timeout'];
  if (op === 'acceptance') return value?.sendingActive || value?.sendBtnDisabled || state === 'accepted'
    ? ['observed','accepted'] : ['unknown','unconfirmed'];
  if (op === 'receipt') return state === 'saved' ? ['observed','saved'] : ['unknown','unconfirmed'];
  if (['dnc','cooldown','identity','identity_changed','duplicate','blocked','disabled','mismatch',
       'scope-lost','multiple_buttons','multiple_editors','scope_ambiguous','draft_changed'].includes(state)) return ['blocked',state];
  if (['applied','clicked','dispatched','activated','submitted'].includes(state) || evidence.dispatched)
    return ['pending',state === 'ready' || !state ? 'dispatched' : state];
  if (state === 'done' || evidence.change) return ['observed',state === 'done' ? 'done' : 'change_observed'];
  if (['ready','changed','populated','empty','premadeCards','chatStarter','rows'].includes(state))
    return ['observed',state === 'rows' ? 'populated' : state];
  if (['loading','waiting','wait','stale','unsettled'].includes(state)) return ['pending',state];
  if (state && reasons.has(state)) return ['not_observed',state];
  if (value === false) return ['blocked','guard_failed'];
  if (op === 'inspect' && !state && evidence.before?.selected) return ['not_applicable','unknown'];
  return ['unknown',evidence.after?.matchCount === 0 ? 'control_missing' : 'unknown'];
}

// Structural observations use a dedicated bounded pipe, never console.log
// or raw log text. The worker can exit with no reader; fail quietly.
const {pipeWriter} = require('./selector-pipe');

function createInspector({origin, write, nowMs = () => performance.now()}) {
  const expected = new URL(origin);
  if (expected.protocol !== 'https:') return null;
  let step = 0, last = '';
  const start = nowMs();
  const rounded = ms => Math.round(ms / 50) * 50;
  const seen = new Map();
  const prefix = '(' + observeInteraction.toString() + ')';
  const capture = '(' + snapshot.toString() + ')';
  function record(spec, value, evidence, failed, started) {
    try {
      if (!failed && !evidence?.before && !evidence?.after) return;
      const [transition,reason] = failed ? ['unknown','renderer_error'] : classify(spec,value,evidence);
      const event = cleanEvent({...spec, step:step+1, reason,transition,
        gate:evidence?.gate, rejected:evidence?.rejected,
        atMs:rounded(started-start), elapsedMs:rounded(nowMs()-started),
        action:evidence?.rationale === 'selected-entry' ? actionFor(evidence.selector) : spec.action,
        selector:evidence?.selector || spec.selector, rationale:evidence?.rationale || spec.rationale,
        before:evidence?.before, after:evidence?.after, dispatched:evidence?.dispatched});
      if (!event) return;
      const snap = event.before || event.after;
      const key = [event.action,event.operation,event.selector,event.requestedIndex,event.reason,
        event.gate,JSON.stringify(event.rejected),event.transition,event.dispatched,
        snap?.scope,snap?.selected,snap?.matchCount,snap?.scopeCount,snap?.busy,event.after?.busy,
        snap?.nodes.filter(n => snap.candidates.includes(n.id)).map(n =>
          [n.id,n.parent,n.tag,n.hit,n.enabled,n.attached,n.visible,n.attrs['aria-busy'],n.attrs['data-state']].join(':')).join(',')].join('|');
      if (!failed && !event.dispatched && spec.operation !== 'failure' && key === last) return;
      last = key;
      write(event);
      step++;
    } catch { /* never let capture failures affect the bot */ }
  }
  return {
    checkpoints,
    allows:selector => !!actionFor(selector),
    wrap(fn,args,preamble) {
      try {
        const spec = plan(fn,args);
        if (!spec) return null;
        const key = spec.operation + '|' + spec.selector + '|' + spec.requestedIndex;
        // Limit repetitive read-only scans. Never throttle actions or final
        // checkpoints. A send receipt must be probed without a before scan.
        if (['inspect','read'].includes(spec.operation)) {
          const now = Date.now();
          if (seen.has(key) && now - seen.get(key) < 300) return null;
          if (seen.size > 128) seen.clear();
          seen.set(key,now);
        }
        const context = JSON.stringify({...spec,origin:expected.origin});
        const source = '(function(..._args_){\n' + preamble +
          '\nreturn ' + prefix + '(trace=>(' + fn.toString() +
          ')(...(_args_.length ? _args_ : [undefined]),trace),' + capture + ',' + context + ');\n})';
        const started = nowMs();
        return {source, timeout:spec.operation === 'failure' ? 650 : undefined,
          complete:r=>record(spec,r?.value,r?.evidence,!!r?.failed,started), failed:()=>record(spec,null,null,true,started)};
      } catch { return null; }
    },
  };
}

function forDesktop() {
  if (process.env.STATFLOBOT_SELECTOR_CAPTURE !== '1' || process.env.STATFLOBOT_DESKTOP !== 'true' ||
      process.env.EMBEDDED_BROWSER_MODE !== 'true') return null;
  return createInspector({origin:process.env.STATFLO_BASE_URL || 'https://csok.app.us.statflo.com',write:pipeWriter()});
}

module.exports = {cleanEvent,buildBundle,createInspector,forDesktop};
