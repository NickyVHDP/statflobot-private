'use strict';

// Never retain the log text, customer keys, free-form reasons or phone numbers.
// Positions are the bot's processed counter, not row indexes or SMS lines.
const LIMIT = 512;
const { isEvidenceCode, isStopReason, INVENTORY_LIMIT, parseLineInventory,
  PAGE_LIMIT, parsePageStructure, packPageStructure } = require('./diagnostic-privacy');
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
  ['SKIPPED_DNC_NOT_LOGGED', 'N'],
  ['SKIPPED_DNC_SAVE_UNVERIFIED', 'Q'],
  ['SKIPPED_ALL_LINES_SMS_DNC', 'P'],
  ['SKIPPED_ALL_SMS_DISABLED', 'L'],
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
  #inventory = [];
  #inventoryOmitted = 0;
  #structure = [];
  #structureOmitted = 0;
  #stop;

  // The second number is the ordinal probe, never a phone/line identifier.
  // Position zero denotes a list/session action between customer outcomes.
  #event(msg) {
    if (msg.startsWith('[PAGE_STRUCTURE] ')) {
      const sample = parsePageStructure(msg);
      if (!sample) return;
      const [stage] = sample.fields;
      const list = stage === 'list' || stage === 'status';
      if (this.#structure.length >= PAGE_LIMIT) {
        this.#structure.splice(2, 1);
        this.#structureOmitted = Math.min(999999, this.#structureOmitted + 1);
      }
      this.#structure.push({ point: sample.point,
        row: [list ? 0 : Math.min(999999, this.#last + 1), list ? 0 : this.#line, ...sample.fields] });
      return;
    }
    if (msg.startsWith('[SMS_LINE_INVENTORY] ')) {
      const fields = parseLineInventory(msg);
      const client = this.#last + 1;
      // Only the initial profile view is a snapshot. Restores/re-probes
      // must never inflate totals or be counted as different accounts.
      if (!fields || client > 999999 || this.#inventory.at(-1)?.[0] === client) return;
      if (this.#inventory.length >= INVENTORY_LIMIT) {
        this.#inventory.splice(4, 1);
        this.#inventoryOmitted++;
      }
      this.#inventory.push([client, ...fields]);
      return;
    }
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
    if (!this.#events.length && !this.#stop && !this.#inventory.length && !this.#structure.length) return undefined;
    const base = { v: 1, stop: this.#stop || 'unknown', events: this.#events.slice(), omitted: this.#omitted };
    if (!this.#inventory.length && !this.#structure.length) return base;
    // The optional snapshots share the existing 3,000-character budget.
    // Sacrifice middle snapshots first, never the event trace or stop.
    const result = { ...base };
    if (this.#inventory.length) result.inventory = { rows: this.#inventory.slice(), omitted: this.#inventoryOmitted };
    if (this.#structure.length) result.structure = packPageStructure({
      rows: this.#structure.map(item => item.row),
      points: this.#structure.some(item => item.point) ? this.#structure.map(item => item.point) : undefined,
      omitted: this.#structureOmitted,
    });
    while ((result.inventory || result.structure) && JSON.stringify(result).length > 3000) {
      const key = (result.inventory?.rows.length || 0) >= (result.structure?.rows.length || 0)
        ? 'inventory' : 'structure';
      const group = result[key];
      const index = Math.min(4, Math.floor(group.rows.length / 2));
      group.rows.splice(index, 1);
      group.points?.splice(index, 1);
      group.omitted = Math.min(999999, group.omitted + 1);
      if (!group.rows.length) delete result[key];
    }
    return result;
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
      case ' result=dnc': code = / reason=SKIPPED_DNC_SAVED(?: |$)/.test(msg) ? 'V' : 'D'; break;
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
