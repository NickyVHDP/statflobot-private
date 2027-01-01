'use strict';

// Never retain the log text, customer keys, free-form reasons or phone numbers.
// Positions are the bot's processed counter, not row indexes or SMS lines.
const LIMIT = 512;
const { isEvidenceCode, isStopReason } = require('./diagnostic-privacy');
const EVENTS = new Map(Object.entries({
  NEXT_ACTION_SHARED_FALLBACK_START: 'profile_fallback',
  SEND_BUTTON_CLICKED: 'send_clicked',
  SEND_STARTED_FAST: 'send_accepted',
  SEND_CONFIRMATION_SUCCESS: 'send_accepted',
  SEND_CONFIRMATION_TIMEOUT: 'send_uncertain',
  UNCERTAIN_SEND_SKIP_CLIENT: 'send_uncertain',
  SMS_LINE_DNC_DETECTED: 'dnc_detected',
  DNC_WITHHELD_UNVERIFIED: 'dnc_withheld',
  SMS_COOLDOWN_DETECTED: 'cooldown_signal',
  DUPLICATE_PROTECTION: 'duplicate_block',
  RUN_ABORT_NAVIGATION_RECOVERY_FAILED: 'recovery_failed',
}));
const SKIP_CODES = new Map([
  ['SKIPPED_ALL_LINES_DNC', 'D'],
  ['SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE', 'C'],
  ['SKIPPED_ALL_LINES_RECENTLY_MESSAGED', 'C'],
  ['cooldown-skipped', 'C'],
  ['SKIPPED_MIXED_LINE_BLOCKS', 'B'],
  ['SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE', 'M'],
  ['SKIPPED_COMPOSER_TIMEOUT', 'T'],
  ['SKIPPED_HOLD_UNVERIFIED', 'H'],
  ['SKIPPED_DNC_UNVERIFIED', 'U'],
  ['SKIPPED_NO_ELIGIBLE_LINE', 'U'],
  ['SKIPPED_LINES_NOT_FULLY_ATTEMPTED', 'U'],
  ['SKIPPED_ACCOUNT_VIEW_UNAVAILABLE', 'A'],
  ['SKIPPED_SEND_STATE_UNCERTAIN', 'X'],
  ['SKIPPED_MATCHING_MESSAGE', 'R'],
]);

class OutcomeTrace {
  #steps = [];
  #last = 0;
  #line = 0;
  #events = [];
  #omitted = 0;
  #stop;

  // The second number is the ordinal probe, never a phone/line identifier.
  // Position zero denotes a list/session action between customer outcomes.
  #event(msg) {
    if (msg === '[SMS_PROBE_START]') {
      this.#line = Math.min(999999, this.#line + 1);
      return;
    }
    const result = msg.match(/^\[RUN_RESULT\] status=[a-z_]+ reason=([a-z-]+)$/);
    if (result) {
      this.#stop = isStopReason(result[1]) ? result[1] : 'unknown';
      return;
    }
    const observed = msg.match(/^\[CONTROL_OBSERVATION\] ([a-z_]+)$/)?.[1];
    const code = observed || EVENTS.get(msg.match(/^\[([A-Z_]+)\](?: |$)/)?.[1]);
    if (!code || !isEvidenceCode(code)) return;
    const run = /^(?:list_|session_|sign_in_required|transition_timeout|recovery_failed)/.test(code);
    const pos = run ? 0 : Math.min(999999, this.#last + 1);
    const line = run ? 0 : this.#line;
    const prev = this.#events.at(-1);
    if (prev && prev[0] === pos && prev[1] === line && prev[2] === code) return;
    // Preserve the beginning and the last observations ahead of noisy tails.
    if (this.#events.length >= 60) {
      this.#events.splice(12, 1);
      this.#omitted = Math.min(999999, this.#omitted + 1);
    }
    this.#events.push([pos, line, code]);
  }

  evidence() {
    if (!this.#events.length && !this.#stop) return undefined;
    return { v: 1, stop: this.#stop || 'unknown', events: this.#events.slice(), omitted: this.#omitted };
  }

  record(msg) {
    if (typeof msg !== 'string' || msg.length > 2048 || /[\r\n]/.test(msg)) return;
    if (!msg.startsWith('[RUN_CLIENT_DONE] ')) return this.#event(msg);
    if (msg.includes('[RUN_CLIENT_DONE]', 1)) return;

    // Both loop formats carry these fields, but in different orders. Never
    // infer an outcome from a running total or count a duplicate-visible row.
    const positions = msg.match(/ processed=\S+/g);
    const results = msg.match(/ result=\S+/g);
    if (positions?.length !== 1 || results?.length !== 1) return;
    const index = positions[0].match(/^ processed=([1-9]\d{0,5})(?:\/(?:\d+|∞))?$/);
    if (!index) return;
    const position = Number(index[1]);

    let code;
    switch (results[0]) {
      case ' result=messaged': code = 'S'; break;
      case ' result=dnc': code = 'D'; break;
      case ' result=failed': code = 'F'; break;
      case ' result=cooldown-skipped': code = 'C'; break;
      case ' result=skipped':
        code = SKIP_CODES.get(msg.match(/ reason=(\S+)/)?.[1]) ?? 'K';
        break;
      default: return;
    }

    this.#line = 0;
    this.#last = Math.max(this.#last, position);
    if (position > LIMIT) return;
    const previous = this.#steps[position - 1];
    // Repeated markers must not shift later positions. Conflicts stay unknown.
    this.#steps[position - 1] = previous && previous !== code ? 'G' : code;
  }

  snapshot() {
    if (!this.#last) return undefined;
    const length = Math.min(LIMIT, this.#last);
    const steps = Array.from({ length }, (_, i) => this.#steps[i] ?? 'G').join('');
    return { steps, omitted: this.#last - length };
  }
}

module.exports = { OutcomeTrace };
