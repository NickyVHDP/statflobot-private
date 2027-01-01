'use strict';

// Never retain the log text, customer keys, free-form reasons or phone numbers.
// Positions are the bot's processed counter, not row indexes or SMS lines.
const LIMIT = 512;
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

  record(msg) {
    if (typeof msg !== 'string' || !msg.startsWith('[RUN_CLIENT_DONE] ') ||
        msg.length > 2048 || /[\r\n]/.test(msg) || msg.includes('[RUN_CLIENT_DONE]', 1)) return;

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
