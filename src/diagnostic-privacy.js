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
  'hold_hidden hold_unscoped hold_notice line_uncertain profile_unavailable ' +
  'visible_seen end_unverified return_deferred cooldown_signal dnc_signal dnc_unverified ' +
  'line_not_opened identity_block recovery_failed duplicate_block sms_offscreen sms_covered ' +
  'sms_detached sms_identity_changed sms_identity_ambiguous sms_unsettled sms_dispatched ' +
  'sms_no_composer sms_blocked sms_dnc sms_cooldown send_clicked send_accepted send_uncertain ' +
  'dnc_detected dnc_saved dnc_withheld profile_fallback list_populated list_empty ' +
  'list_filter_mismatch list_filter_unverified list_missing_panel list_tab_inactive ' +
  'list_loading list_unreadable list_auth_transition list_stale list_unstable ' +
  'list_no_empty_proof list_conflict list_card_changed list_already_seen'
).split(' '));
const STOP = /^(?:none|unknown|uncaught-exception|run-interrupted|statflo-(?:sign-in-required|transition-unresolved)|smartlist-(?:visible-already-processed|exhaustion-unverified)|(?:smart|status)list-recovery-failed-(?:after-outcome|before-exhaustion))$/;
const STATUS = /^(?:completed|completed_no_sends|completed_with_errors|failed|stopped|browser_closed|incomplete|sign_in_required)$/;
const SKIP = /^SKIPPED_(?:ACCOUNT_VIEW_UNAVAILABLE|ALL_LINES_DNC|ALL_LINES_RECENTLY_MESSAGED|COMPOSER_TIMEOUT|DNC_UNVERIFIED|DRAFT_CHANGED|HOLD_UNVERIFIED|LINES_NOT_FULLY_ATTEMPTED|MATCHING_MESSAGE|MIXED_LINE_BLOCKS|NO_ELIGIBLE_LINE|NO_TEXT_AREA_OR_PREMADE_AVAILABLE|RECENTLY_MESSAGED_SINGLE_LINE|SEND_STATE_UNCERTAIN|UNKNOWN_RESULT)$/;
const NUMBER_FIELD = /^(?:client|clientIdx|processed|iter|lines|line|displayLine|index|total|linesDetected|sent|skipped|skip|failed|fail|dnc|duplicateSkipped|dupSkip|consErr|consecutive|visible|cards|attempt|lineAttempts|recentlyMessaged|unavailable|attempted|uncertain|elapsedMs|timeoutMs|count|remaining)$/;
const validCount = n => Number.isInteger(n) && n >= 0 && n <= 999999;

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
      return JSON.stringify({ v: 1, stop, events, omitted });
    }
    const counts = {};
    for (const [name, count] of Object.entries(data.counts ?? {})) {
      if (COUNTERS.has(name) && validCount(count) && count > 0) counts[name] = count;
    }
    const { steps, omitted } = data.outcomes ?? {};
    const outcomes = typeof steps === 'string' && /^[FXTHMAUBCDRKSG]{1,512}$/.test(steps) &&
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
  isPrivateDiagnostic, redactDiagnosticLine, redactDiagnosticText, redactDiagnosticField,
  isEvidenceCode: code => COUNTERS.has(code),
  isStopReason: value => typeof value === 'string' && STOP.test(value),
};
