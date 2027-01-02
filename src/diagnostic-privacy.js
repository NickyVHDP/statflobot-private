'use strict';

// Deliberately reject a whole line, before path shortening or length caps.
// A legacy "[.../callback?...]" no longer has a parseable URL or origin.
// Keep this list in sync across the independently packaged desktop and web.
const PRIVATE_DIAGNOSTIC = [
  /[?#]\S|%(?:25)*(?:3f|23|3d)|\\u00(?:3f|23|3d)|&(?:amp;)?[\w.-]+=/i,
  /\b(?:https?|wss?):(?:\/|\\)|\b(?:cachedUrl|liveHref|redirectUri|callbackUrl)\b/i,
  /(?:^|[^a-z0-9])(?:oauth2?|oidc|saml2?|samlresponse|samlrequest|relaystate|sso|authorize|callback|okta[-_]token[-_]storage)(?:$|[^a-z0-9])/i,
  /(?:^|[^a-z0-9])(?:authorization|bearer|cookie|password|secret|nonce|api[_ -]?key|client[_ -]?secret|(?:access|refresh|session|id|auth|oauth|security)[_ -]?token|(?:auth|authorization)[_ -]?code|code[_ -]?(?:verifier|challenge)|redirect[_ -]?uri|session[_ -]?state|token[_ -]?type|jwt)(?:$|[^a-z0-9])/i,
  /\b(?:token|assertion|signature|session[_-]?id|ticket|code|state)["'\\]*\s*[:=]\s*(?!(?:rows|empty|attached|detached|visible|hidden|dnc|eligible|no-compose|recently-messaged|holdOn|0|1|2|null)(?=\s|$))/i,
  /\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.|\bRUFLO-[a-z0-9]{4,}|supabase.*key/i,
];

// Only these literal selectors in known wait/selector syntax are CSS, not
// URL fragments. Keep checking the rest of the line for credential material.
function isPrivateDiagnostic(line) {
  const inspected = line.includes('#') ? line.replace(
    /(?:\bsel(?:ector)?=|\b(?:locator|waitForSelector)\(|\bwaiting for )\\?["']?(?:select#conversationSelectType|(?:textarea|input)?#message-input)(?=$|[\s,"'\\)])/g,
    '[selector]',
  ) : line;
  return PRIVATE_DIAGNOSTIC.some(pattern => pattern.test(inspected));
}

// Rebuild diagnostic events using machine fields only. In particular, a login
// identifier need not contain an @, a dot, or even a digit. Treat error text,
// page/DOM fragments, labels, client keys and structured metadata as opaque.
const COUNTERS = new Set((
  'sms_missing sms_hidden sms_disabled sms_ready sms_recovered sms_ambiguous ' +
  'session_transition sign_in_required transition_timeout composer_timeout ' +
  'composer_late send_late send_lookup_timeout composer_extended send_target_changed ' +
  'composer_missing composer_hidden composer_disabled composer_ready composer_mismatch ' +
  'send_missing send_hidden send_disabled send_ready send_ambiguous ' +
  'send_multiple_editors send_multiple_buttons send_scope_lost send_draft_changed send_scope_ambiguous ' +
  'hold_hidden hold_unscoped hold_notice line_uncertain profile_unavailable ' +
  'visible_seen end_unverified return_deferred cooldown_signal dnc_signal dnc_unverified ' +
  'line_not_opened identity_block recovery_failed duplicate_block sms_offscreen sms_covered ' +
  'sms_detached sms_identity_changed sms_identity_ambiguous sms_unsettled sms_dispatched ' +
  'sms_no_composer sms_blocked sms_dnc sms_cooldown send_clicked send_accepted send_uncertain ' +
  'dnc_detected dnc_saved dnc_withheld profile_fallback list_populated list_empty ' +
  'dnc_save_unknown dnc_not_logged dnc_identity_changed dnc_form_unavailable dnc_guard_blocked ' +
  'list_filter_mismatch list_filter_unverified list_missing_panel list_tab_inactive ' +
  'list_loading list_unreadable list_auth_transition list_stale list_unstable ' +
  'list_no_empty_proof list_conflict list_card_changed list_already_seen'
).split(' '));
const STOP = /^(?:none|unknown|stop-requested|browser-closed|login-cancelled|all-clients-failed|client-errors|uncaught-exception|run-interrupted|statflo-(?:sign-in-required|transition-unresolved)|smartlist-(?:visible-already-processed|exhaustion-unverified)|(?:smart|status)list-recovery-failed-(?:after-outcome|before-exhaustion))$/;
const STATUS = /^(?:completed|completed_no_sends|completed_with_errors|failed|stopped|browser_closed|incomplete|sign_in_required)$/;
const SKIP = /^SKIPPED_(?:ACCOUNT_VIEW_UNAVAILABLE|ALL_LINES_DNC|ALL_LINES_RECENTLY_MESSAGED|ALL_LINES_SMS_DNC|ALL_SMS_DISABLED|COMPOSER_TIMEOUT|DNC_NOT_LOGGED|DNC_SAVED|DNC_SAVE_UNVERIFIED|DNC_UNVERIFIED|DRAFT_CHANGED|HOLD_UNVERIFIED|LINES_NOT_FULLY_ATTEMPTED|MATCHING_MESSAGE|MIXED_LINE_BLOCKS|NO_ELIGIBLE_LINE|NO_TEXT_AREA_OR_PREMADE_AVAILABLE|RECENTLY_MESSAGED_SINGLE_LINE|SEND_STATE_UNCERTAIN|UNKNOWN_RESULT)$/;
const NUMBER_FIELD = /^(?:client|clientIdx|processed|iter|lines|line|displayLine|index|total|linesDetected|sent|skipped|skip|failed|fail|dnc|duplicateSkipped|dupSkip|consErr|consecutive|visible|cards|attempt|lineAttempts|recentlyMessaged|unavailable|attempted|uncertain|elapsedMs|timeoutMs|count|remaining)$/;
const validCount = n => Number.isInteger(n) && n >= 0 && n <= 999999;

// Numeric observations from the profile only, never phone numbers, line keys,
// page labels, consent decisions or CRM save outcomes. Reported=0 is unknown.
const INVENTORY_LIMIT = 96;
const INVENTORY_LINE = /^\[SMS_LINE_INVENTORY\] observed=(\d{1,3}) reported=(\d{1,3}) dnc=(\d{1,3}) candidates=(\d{1,3}) disabled=(\d{1,3}) callOnly=(\d{1,3}) unspecified=(\d{1,3}) coverage=([a-z]+)$/;
const COVERAGES = new Set(['complete', 'partial', 'unknown', 'ambiguous', 'loading']);
function validInventoryFields(values) {
  // dnc is SMS-specific. A call-only or unscoped badge annotates an
  // existing row; it isn't an extra line or proof of an SMS opt-out.
  const [observed, reported, dnc, candidates, disabled, callOnly, unspecified, coverage] = values;
  return values.length === 8 && values.slice(0, 7).every(n => validCount(n) && n <= 999) &&
    dnc + candidates + disabled <= observed && dnc + callOnly + unspecified <= observed &&
    COVERAGES.has(coverage) &&
    (coverage !== 'complete' || (observed > 0 && observed === reported));
}
function parseLineInventory(msg) {
  const match = INVENTORY_LINE.exec(msg);
  if (!match) return null;
  const values = [...match.slice(1, -1).map(Number), match.at(-1)];
  return validInventoryFields(values) ? values : null;
}
function cleanLineInventory(input) {
  if (!Array.isArray(input?.rows) || !input.rows.length || input.rows.length > INVENTORY_LIMIT ||
      !validCount(input.omitted)) return undefined;
  let previous = 0;
  for (const row of input.rows) {
    if (!Array.isArray(row) || !validCount(row[0]) || row[0] <= previous ||
        !validInventoryFields(row.slice(1))) return undefined;
    previous = row[0];
  }
  return { rows: input.rows, omitted: input.omitted };
}

// A page sample is a closed vocabulary, never attributes, strings from the
// page, selectors, coordinates or identifiers. Order also defines the wire format.
const PAGE_LIMIT = 8;
const PAGE_CHECKS = Object.freeze({
  sms: ['busy', 'dialog', 'frame', 'sms', 'rows', 'altSms', 'rowActions', 'modalActions'],
  profile: ['busy', 'dialog', 'frame', 'sms', 'rows', 'view', 'altSms', 'rowActions', 'chat', 'nav'],
  direct: ['busy', 'dialog', 'frame', 'chat', 'editor', 'alternative', 'rich', 'starter', 'send', 'view', 'form'],
  composer: ['busy', 'dialog', 'frame', 'chat', 'editor', 'alternative', 'rich', 'starter', 'send', 'form', 'modalActions'],
  send: ['busy', 'dialog', 'frame', 'chat', 'editor', 'alternative', 'rich', 'form', 'send', 'group', 'actions', 'submit', 'icon'],
  activity: ['busy', 'dialog', 'frame', 'interaction', 'outcome', 'channel', 'note', 'save', 'native', 'options', 'custom', 'modalActions'],
  list: ['busy', 'dialog', 'frame', 'nav', 'tab', 'selected', 'panel', 'filter', 'next', 'cards', 'empty', 'custom', 'grid'],
  status: ['busy', 'dialog', 'frame', 'nav', 'filter', 'apply', 'cards', 'empty', 'native', 'options', 'custom', 'grid'],
});
for (const fields of Object.values(PAGE_CHECKS)) Object.freeze(fields);
const PAGE_STATES = new Set(['absent', 'hidden', 'disabled', 'offscreen', 'covered',
  'visible', 'multiple', 'limited', 'unknown', 'present']);
// Fixed bot call sites only. No runtime paths, stack traces or remote code.
const PAGE_POINTS = Object.freeze({
  waitForClientListReady: 'list', navigateToSmartList: 'list', clickNextActionApply: 'list',
  waitForStatusListReady: 'status', selectStatusWhenReady: 'status',
  scanSmsControls: 'profile', clickViewAccount: 'profile', openSmsControl: 'sms',
  findDirectComposer: 'direct', waitForComposerAfterSmsLineClick: 'composer',
  waitForFirstAttemptMessageUiReady: 'composer', finishDisabledProfile: 'activity',
  clickSend: 'send', runNextActionAttemptShared: 'send', handleNextActionMultiLineFallback: 'send',
  runNextActionEveryoneMode: 'send', sendFirstContactPremadeInEveryoneMode: 'send',
  completeChatStarter: 'send', runTopPremadeFlow: 'send',
});
function validPoint(point, stage) {
  return typeof point === 'string' && Object.hasOwn(PAGE_POINTS, point) && PAGE_POINTS[point] === stage;
}
function validPageSample(stage, states) {
  return typeof stage === 'string' && Object.hasOwn(PAGE_CHECKS, stage) &&
    Array.isArray(states) && states.length === PAGE_CHECKS[stage].length &&
    Array.from(states).every(state => PAGE_STATES.has(state));
}
function parsePageStructure(msg) {
  if (typeof msg !== 'string' || msg.length > 224 || !msg.startsWith('[PAGE_STRUCTURE] ')) return;
  const [, stage, ...states] = msg.split(' ');
  const point = validPoint(states[0], stage) ? states.shift() : null;
  if (validPageSample(stage, states)) return { point, fields: [stage, ...states] };
}
// Numeric enum positions keep a long run's event history intact. Version
// the mapping so a future selector change cannot relabel past snapshots.
const PAGE_ENUM = [...PAGE_STATES];
function packPageStructure({ rows, points, omitted }) {
  return { v: 1, points, rows: rows.map(([client, attempt, stage, ...states]) =>
    [client, attempt, stage, ...states.map(state => PAGE_ENUM.indexOf(state))]), omitted };
}
function cleanPageStructure(input) {
  if (!Array.isArray(input?.rows) || !input.rows.length || input.rows.length > PAGE_LIMIT ||
      !validCount(input.omitted) || (input.v !== undefined && input.v !== 1)) return;
  const rows = [];
  for (const row of input.rows) {
    if (!Array.isArray(row) || row.length > 16) return;
    const [client, attempt, stage, ...values] = row;
    const states = input.v === 1 ? values.map(n => Number.isInteger(n) ? PAGE_ENUM[n] : undefined) : values;
    if (!validCount(client) || !validCount(attempt) || !validPageSample(stage, states)) return;
    if (stage === 'list' || stage === 'status' ? client !== 0 || attempt !== 0 : client === 0) return;
    rows.push([client, attempt, stage, ...states]);
  }
  if (input.points !== undefined && (!Array.isArray(input.points) || input.points.length !== rows.length ||
      !input.points.every((point, i) => point === null || validPoint(point, rows[i][2])))) return;
  return { rows, points: input.points?.slice(), omitted: input.omitted };
}

function cleanHeader(event, payload) {
  if (payload.length > (event === 'RUN_EVIDENCE' ? 3000 : 2048)) return null;
  try {
    const data = JSON.parse(payload);
    if (data?.v !== 1) return null;
    if (event === 'RUN_EVIDENCE') {
      const { stop, events, omitted } = data;
      if (typeof stop !== 'string' || !STOP.test(stop) || !validCount(omitted) ||
          !Array.isArray(events) || events.length > 60 || !events.every(row =>
            Array.isArray(row) && row.length === 3 && validCount(row[0]) &&
            validCount(row[1]) && COUNTERS.has(row[2]))) return null;
      const structure = cleanPageStructure(data.structure);
      return JSON.stringify({ v: 1, stop, events, omitted, inventory: cleanLineInventory(data.inventory),
        structure: structure && packPageStructure(structure) });
    }
    const counts = {};
    for (const [name, count] of Object.entries(data.counts ?? {})) {
      if (COUNTERS.has(name) && validCount(count) && count > 0) counts[name] = count;
    }
    const { steps, omitted } = data.outcomes ?? {};
    const outcomes = typeof steps === 'string' && /^[FXTHMAUBCDPLRKSGVQN]{1,512}$/.test(steps) &&
      validCount(omitted) && (!omitted || steps.length === 512) ? { steps, omitted } : undefined;
    return JSON.stringify({ v: 1, counts, outcomes });
  } catch { return null; }
}

function safeField(field) {
  const pair = field.match(/^(\w+)=(\S+)$/);
  if (!pair) return false;
  const [, key, value] = pair;
  if (NUMBER_FIELD.test(key) && /^\d{1,6}(?:\/(?:\d{1,6}|∞))?$/.test(value)) return true;
  if (key === 'status') return STATUS.test(value);
  if (key === 'reason' || key === 'error') {
    return STOP.test(value) || SKIP.test(value) ||
      /^(?:send_multiple_editors|send_multiple_buttons|send_scope_ambiguous)$/.test(value) ||
      /^(?:timeout|profile-timeout|bot-error|failure-[a-z]{1,8}|cooldown-skipped|no-option-clicked|not-confirmed|send-not-enabled|automation-send-failed|mismatch|local-mismatch|no-email-detected|smartlist-nav-failed)$/.test(value);
  }
  if (key === 'result' || key === 'outcome') return /^(?:messaged|sent|dnc|skipped|cooldown-skipped|failed|duplicate-skipped|uncertain-send|error)$/.test(value);
  if (key === 'identity') return /^(?:mismatch|unknown)$/.test(value);
  if (key === 'state') return /^(?:rows|empty|attached|detached|visible|hidden|dnc|eligible|no-compose|recently-messaged|holdOn)$/.test(value);
  if (key === 'path') return /^(?:sendAreaReady|topPremade|chatStarter)$/.test(value);
  return /^(?:textArea|premade|composerFound|sent|dncLogged|allowed|detected|locked|persisted|ready|enabled|visible|disabled|covered|attached|offscreen|anySent)$/.test(key) &&
    /^(?:true|false)$/.test(value);
}

const LEVEL = /^\[(?:INFO|WARN|ERROR|OK|SUCCESS|SUMMARY|BANNER|DEBUG)\]\s+(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\s+)?/;
const EVENT = /^\[([A-Z][A-Z0-9_]{1,64})\](?=\s|$)/;
const EVENT_FAMILY = /^(?:(?:ACTIVITY|ADMIN|API|APP|AUTH|AUTO|AUTOMATION|BACKEND|BEFORE|BOOT|BOT|BOTTOM|BRIDGE|BROWSER|CHROMIUM|CLIENT|COMPOSER|CONTROL|CONVERSATIONS|DASHBOARD|DEBUG|DESKTOP|DEV|DEVICE|DIAGNOSTICS|DIRECT|DNC|DUPLICATE|EMBEDDED|ENV|EVERYONE|FAILURE|FINAL|FIRST|FRESH|IDENTITY|LAUNCH|LOAD|LOCAL|LOG|LOGIN|MAC|MAIN|MONTH|NETWORK|NEXT|NEXTACTION|NORMAL|ONESIGNAL|PAGE|PATH|PLATFORM|PORT|POST|PREMADE|PROFILE|RENDERER|REPORT|REQUEST|RETURNING|RETURNTOLIST|RUN|SELECTOR|SEND|SERVER|SESSION|SMARTLIST|SMS|SOCKET|SPAWN|STATFLO|STATUS|STOP|STOPPED|SUPPORT|UI|UNCAUGHT|UNCERTAIN|UNHANDLED|UPDATE|UPDATER|USER|VERIFY|WIN|WINDOWS)_|(?:BRIDGE|IDENTITY|LIFECYCLE|MODE|SPAWN)$)/;
const FILE = /^Log file\s*:\s*(?:.*[/\\])?(run-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.log)$/i;
const SAFE_SELECTOR = /^(?:\[EMBEDDED_ADAPTER\] (?:page\.waitForSelector|locator\.waitFor) sel="(?:select#conversationSelectType|(?:textarea|input)?#message-input)"(?: idx=\d{1,4})? state=(?:visible|attached)|waiting for locator\(['"](?:textarea|input)?#message-input['"]\)|\[SMS_LINE_COMPOSER_FOUND\] selector=#message-input)$/;

function redactDiagnosticLine(input) {
  const line = String(input ?? '').replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!line) return '';
  if (line.startsWith('{')) {
    try {
      const entry = JSON.parse(line);
      if (typeof entry.msg === 'string' && /^(?:info|warn|error|success|summary|banner)$/.test(entry.level)) {
        return redactDiagnosticLine('[' + entry.level.toUpperCase() + '] ' + entry.msg.replace(/[\r\n]+/g, ' '));
      }
    } catch { /* malformed historical record */ }
    return '[REDACTED]';
  }
  const prefix = line.match(LEVEL)?.[0] ?? '';
  const msg = line.slice(prefix.length);
  const file = msg.match(FILE);
  if (file) return prefix + 'Log file: ' + file[1];
  if (SAFE_SELECTOR.test(msg)) return line;
  if (/^\[RUN_INCOMPLETE\] \d{1,6} sent; completion could not be verified\.$/.test(msg)) return line;
  if (/^\[ACTIVITY_DROPDOWN_CHECK\] (?:Interaction|Outcome): (?:ready|missing|unreadable|ambiguous|hidden|disabled|option-unavailable|unstable) \(read only\)$/.test(msg)) return line;
  if (/^\[SMARTLIST_EXHAUSTION_UNVERIFIED\] condition=[a-z_]+$/.test(msg) && COUNTERS.has('list_' + msg.split('=')[1])) return line;
  if (/^(?:Navigating to smart list: (?:1st|2nd|3rd) Attempt|Loaded smart list: (?:1st|2nd|3rd) Attempt state=(?:rows|populated|empty)|Clicked (?:Conversations nav|Smart Lists tab|Filters button|Next Action filter button|View Account|SMS line button)|Send clicked|Waiting for client detail view to fully load|Client detail ready)$/.test(msg)) return line;
  const event = msg.match(EVENT)?.[1];
  if (event === 'RUN_ACCOUNTING') {
    return /^\[RUN_ACCOUNTING\] sent=\d{1,6} safeSkips=\d{1,6} dncSaved=\d{1,6} reviewSkips=\d{1,6} failed=\d{1,6} duplicateSkipped=\d{1,6} inconsistent=(true|false) lineReview=(true|false) assessment=(run_failed|stopped|incomplete|client_errors|review|clean|no_contacts)$/.test(msg) ? line : '[REDACTED]';
  }
  if (event === 'SMS_LINE_INVENTORY') return parseLineInventory(msg) ? line : '[REDACTED]';
  if (event === 'PAGE_STRUCTURE') return parsePageStructure(msg) ? line : '[REDACTED]';
  if (msg === '[DNC_ACTIVITY_SAVED] Full account DNC successfully logged.' ||
      msg === '[DNC_SAVE_UNVERIFIED] Check Statflo before retrying.' ||
      /^\[DNC_NOT_LOGGED\] step=(?:identity|blocked|open|interaction|outcome|channel|note|save)$/.test(msg)) return line;
  if (event === 'RUN_DIAGNOSTICS' || event === 'RUN_EVIDENCE') {
    const clean = cleanHeader(event, msg.slice(event.length + 3));
    return clean ? prefix + '[' + event + '] ' + clean : '[REDACTED]';
  }
  if (event === 'RUN_VERSION' && /^\[RUN_VERSION\] appVersion=(?:unknown|v?\d{1,5}(?:\.\d{1,5}){1,3}(?:-(?:beta|alpha|rc)(?:\.\d{1,4})?)?)$/.test(msg)) return line;
  if (event === 'CONTROL_OBSERVATION') return COUNTERS.has(msg.slice('[CONTROL_OBSERVATION] '.length)) ? line : '[REDACTED]';
  if (event === 'LOG_EXCERPT' && /^\[LOG_EXCERPT\] \d{1,7} sanitized entries omitted$/.test(msg)) return line;
  if (event === 'MODE' && msg === '[MODE] LIVE') return line;
  if (/^\[RUN_INCOMPLETE\] \d{1,6} sent; completion could not be verified\.$/.test(msg)) return line;
  if (event && EVENT_FAMILY.test(event) && !/\d{7}/.test(event)) {
    if (/^(?:DEBUG_(?:VISIBLE_TEXT|COMPOSER_STATE|CLICKABLE_SMS_LINES)|SMS_LINE_KEYS|SESSION_CLIENT_REMEMBERED|SESSION_CLIENT_ALREADY_SEEN|SESSION_MEMORY_COOLDOWN_CLIENT_SKIPPED|CLIENT_CARD_(?:SELECTED|CLICK_STALE|SKIPPED_ALREADY_SEEN))$/.test(event)) return '[REDACTED]';
    const marker = prefix + '[' + event + ']';
    const payload = msg.slice(event.length + 2).trim();
    if (!payload) return marker;
    const fields = payload.split(/\s+/).filter(safeField).slice(0, 24);
    if (event === 'RUN_RESULT' && !fields.some(field => field.startsWith('reason='))) fields.push('reason=unknown');
    if (event === 'RUN_ABORT_NAVIGATION_RECOVERY_FAILED' && /^failure-[a-z]{1,8}$/.test(payload)) fields.push(payload);
    return marker + ' ' + (fields.join(' ') || '[REDACTED]');
  }
  // Known unstructured messages from older builds and the live progress UI.
  if (msg.startsWith('Opening client:')) return prefix + 'Opening client: [REDACTED]';
  if (/^saved .*[/\\]run\.log$/.test(msg)) return prefix + 'saved [.../run.log]';
  if (/^client=["']/.test(msg)) {
    const email = msg.includes('@') ? ' [REDACTED_EMAIL]' : '';
    const phone = /\d[\d ().+-]{8,}\d/.test(msg) ? ' [REDACTED_PHONE]' : '';
    return prefix + 'client="[REDACTED]"' + email + phone;
  }
  const action = msg.match(/: (trying SMS line \d{1,4}\/\d{1,4}|SMS line \d{1,4} failed|Message SENT|DNC activity logged|No active SMS lines|skipped|send area already ready complete — Send button confirmed enabled)(?:\s|$)/);
  if (action) return prefix + '[REDACTED]: ' + action[1];
  const ordinal = msg.match(/^(?:event|failure)=\d{1,6}(?=\s|$)/);
  if (ordinal) return prefix + ordinal[0] + ' [REDACTED]';
  if (/^(?:starting run|run (?:complete|completed_with_errors|failed|stopped|incomplete|sign_in_required)|recovery succeeded|1st Attempt list recovered successfully state=(?:rows|empty)|failure-[a-z]{1,8}|(?:actual |previous |older )?(?:local |run |page )?(?:failure|failed)|1st Attempt: (?:top premade|bottom Chat Starter) flow|(?:Top premade|Bottom Chat Starter): Send enabled)$/.test(msg)) return line;
  return prefix + '[REDACTED]';
}

// Non-log fields (support form text, feedback, list/version metadata) are
// not diagnostic events. Keep ordinary prose while filtering pasted logs,
// credentials and identity fields. Do not use this exception on log content.
function redactDiagnosticText(value, { freeText = false, maskContact = false } = {}) {
  return String(value ?? '').split(/\r\n?|\n/).map(line => {
    if (freeText && !LEVEL.test(line.trimStart()) && !EVENT.test(line.trimStart()) &&
        !line.trimStart().startsWith('{') && !isPrivateDiagnostic(line) &&
        !/\b(?:user(?:name)?|login|identityKey|detectedRaw|raw|lockedKey|statfloEmail|client|name|messageBody|outerHTML|innerHTML|screenshot)["'\\]*\s*[:=]/i.test(line)) {
      if (!maskContact) return line;
      return line
        .replace(/\b[\w.%+-]+@[\w.-]+\.[a-z]+\b/gi, '[REDACTED_EMAIL]')
        .replace(/(?:\+?\d[\s.()-]*){9,14}\d\b/g, '[REDACTED_PHONE]');
    }
    return redactDiagnosticLine(line);
  }).join('\n');
}

// Keep complete, already projected records. Retain whole-run metadata and the
// stop reason even when old noisy uploads exceed the admin/email text budget.
function boundedDiagnostics(text, maxChars) {
  if (text.length <= maxChars) return text;
  const lines = text.split('\n');
  const header = ['RUN_VERSION', 'RUN_DIAGNOSTICS', 'RUN_EVIDENCE']
    .map(key => lines.find(line => line.startsWith('[INFO] [' + key + '] ')))
    .filter(Boolean).join('\n');
  const notice = '[INFO] [LOG_EXCERPT] earlier entries omitted';
  const start = (header ? header + '\n' : '') + notice + '\n';
  let remaining = maxChars - start.length;
  const keep = new Set();
  function retain(index) {
    if (index < 0 || keep.has(index)) return true;
    const size = lines[index].length + (keep.size ? 1 : 0);
    if (size > remaining) return false;
    remaining -= size;
    keep.add(index);
    return true;
  }
  // A long unfinished contact can separate the final counters from Stop.
  retain(lines.findLastIndex(line => /^\[(?:INFO|ERROR|WARN)\] \[RUN_RESULT\] /.test(line)));
  retain(lines.findLastIndex(line => /^\[INFO\] \[RUN_ACCOUNTING\] /.test(line)));
  retain(lines.findLastIndex(line => /^\[INFO\] \[RUN_(?:CLIENT_DONE|SUMMARY)\] .*\bprocessed=\d+/.test(line)));
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (/^\[INFO\] \[RUN_(?:VERSION|DIAGNOSTICS|EVIDENCE)\] /.test(line)) continue;
    if (!retain(index)) break;
  }
  return (start + [...keep].sort((a, b) => a - b).map(i => lines[i]).join('\n')).slice(0, maxChars);
}

// Cached desktop failure bundles can contain older JSONL and nested console
// messages. Do not echo unrecognized metadata or raw exception strings.
function redactDiagnosticField(key, value) {
  if (!key || value == null) return value;
  if (/^(?:username|identityKey|raw|key|locked|current|detected|detectedRaw|name|client|message|body|html|dom|text|screenshot|data|stack)$/i.test(key) ||
      isPrivateDiagnostic(key + '=')) return '[REDACTED]';
  if (typeof value === 'number') return Number.isSafeInteger(value) && Math.abs(value) <= 9999999 ? value : null;
  if (typeof value !== 'string') return value;
  if (key === 'serverInstanceId' && /^[a-f0-9]{16}$/.test(value)) return value;
  if (/^(?:createdAt|serverStartedAt|runId)$/.test(key) && /^(?:run-)?\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d[.-]\d{3}Z$/.test(value)) return value;
  if (key === 'appVersion' && /^\d{1,5}(?:\.\d{1,5}){1,3}$/.test(value)) return value;
  if (key === 'runStatus' && (STATUS.test(value) || /^(?:error|complete)$/.test(value))) return value;
  if (key === 'selectedList' && /^(?:1st|2nd|3rd)(?: Attempt)?$/.test(value)) return value;
  if (key === 'mode' && value === 'live') return value;
  if (key === 'serverSource' && /^(?:server-manager|manual-dev)$/.test(value)) return value;
  return redactDiagnosticText(value);
}

module.exports = {
  PAGE_CHECKS, PAGE_POINTS, PAGE_LIMIT, validPageSample, parsePageStructure, cleanPageStructure, packPageStructure,
  INVENTORY_LIMIT, parseLineInventory, cleanLineInventory,
  isPrivateDiagnostic, redactDiagnosticLine, redactDiagnosticText, redactDiagnosticField, boundedDiagnostics,
  isEvidenceCode: code => COUNTERS.has(code),
  isStopReason: value => typeof value === 'string' && STOP.test(value),
};
