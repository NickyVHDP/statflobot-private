/**
 * src/logger.js
 * Structured logger — writes timestamped output to console and to a log file.
 *
 * Usage:
 *   const logger = require('./logger');
 *   logger.info('[CLIENT_LINE_SCAN] linesDetected=2');
 *   logger.warn('[SMS_LINE_CLICK_ERROR] line=2');
 *   logger.error('[DNC_MENU_NOT_FOUND]');
 *   logger.success('[SMS_SENT]');
 *   logger.summary({ processed: 5, messaged: 3, dnc: 1, skipped: 1, failed: 0 });
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const chalk = require('chalk');

const config = require('./config');
const { redactDiagnosticLine } = require('./diagnostic-privacy');
const { normalizeAppVersion } = require('./run-version');
const { outcomeBreakdown } = require('./runOutcomes');
const runAppVersion = normalizeAppVersion(process.env.STATFLOBOT_APP_VERSION) || 'unknown';

// Ensure the logs directory exists
fs.mkdirSync(config.logsDir, { recursive: true });

// One log file per run, named by start timestamp
const runTimestamp = new Date().toISOString().replace(/[:.]/g, '-');
const logFilePath  = path.join(config.logsDir, `run-${runTimestamp}.log`);
// One worker process owns one run log. A sent contact can still have an
// unchecked second line; retain that fact without incrementing client totals.
let lineReview = false;

// ─── Internal helpers ───────────────────────────────────────────────────────

function ts() {
  return new Date().toISOString();
}

// A single sanitized record goes to both destinations. Error stacks and
// arbitrary objects (including their property names) are not log fields.
function write(level, message) {
  const msg = redactDiagnosticLine(message);
  if (msg === '[CONTROL_OBSERVATION] line_uncertain') lineReview = true;
  const record = { ts: ts(), appVersion: runAppVersion, level, msg };
  fs.appendFileSync(logFilePath, JSON.stringify(record) + '\n', 'utf8');
  return record;
}

function emit(level, label, color, message) {
  const record = write(level, message);
  if (level === 'debug' && !process.env.DEBUG) return;
  const output = color('[' + label + '] ' + record.ts) + ' ' + record.msg;
  if (level === 'error') console.error(output);
  else console.log(output);
}

// ─── Public API ─────────────────────────────────────────────────────────────

const logger = {
  /** Current log file path — handy to print at run start */
  logFile: logFilePath,

  info(msg)    { emit('info', 'INFO', chalk.cyan, msg); },
  warn(msg)    { emit('warn', 'WARN', chalk.yellow, msg); },
  error(msg)   { emit('error', 'ERROR', chalk.red, msg); },
  success(msg) { emit('success', 'OK', chalk.green, msg); },
  debug(msg)   { emit('debug', 'DEBUG', chalk.gray, msg); },

  // ─── Run-level summaries ──────────────────────────────────────────────────

  banner(title) {
    const line = '─'.repeat(60);
    console.log(chalk.bold.blue(`\n${line}`));
    console.log(chalk.bold.blue(`  ${redactDiagnosticLine(title)}`));
    console.log(chalk.bold.blue(`${line}\n`));
    write('banner', title);
  },

  /**
   * Print and log a structured run summary.
   * @param {object} stats
   * @param {string} stats.list         - Selected list name
   * @param {string} stats.mode         - 'live'
   * @param {number} stats.processed    - Total clients visited
   * @param {number} stats.messaged     - Clients a message was sent to
   * @param {number} stats.dnc          - Clients logged as DNC
   * @param {number} stats.skipped      - Clients skipped (no action needed)
   * @param {number} stats.failed       - Clients where the script errored
   */
  summary(stats, status = 'completed') {
    const line = '─'.repeat(60);
    console.log(chalk.bold(`\n${line}`));
    console.log(chalk.bold('  RUN SUMMARY'));
    console.log(chalk.bold(`${line}`));
    const list = /^(?:1st|2nd|3rd)(?: Attempt)?$/.test(stats.list) ? stats.list : 'unknown';
    console.log(`  List      : ${chalk.cyan(list)}`);
    console.log(`  Mode      : ${chalk.red('LIVE')}`);
    console.log(`  Processed : ${stats.processed}`);
    console.log(`  Messaged  : ${chalk.green(stats.messaged)}`);
    const outcome = outcomeBreakdown(stats);
    console.log(`  Safe skips: ${outcome.safeSkips}`);
    console.log(`  DNC saved : ${outcome.dncSaved}`);
    console.log(`  Skips to review: ${outcome.reviewSkips}`);
    if (outcome.inconsistent) console.log('  Counts need review: run totals do not agree');
    const unresolved = lineReview || outcome.lineReview;
    const assessment = ['failed', 'error'].includes(status) ? 'run_failed'
      : ['stopped', 'browser_closed'].includes(status) ? 'stopped'
      : ['incomplete', 'sign_in_required'].includes(status) ? 'incomplete'
      : outcome.failed || status === 'completed_with_errors' ? 'client_errors'
      : !['completed', 'completed_no_sends'].includes(status) || unresolved || outcome.reviewSkips || outcome.inconsistent ? 'review'
      : outcome.sent || outcome.safeSkips || outcome.dncSaved ? 'clean' : 'no_contacts';
    console.log('  Assessment: ' + assessment.replaceAll('_', ' '));
    write('info', `[RUN_ACCOUNTING] sent=${outcome.sent} safeSkips=${outcome.safeSkips} dncSaved=${outcome.dncSaved} reviewSkips=${outcome.reviewSkips} failed=${outcome.failed} duplicateSkipped=${outcome.duplicates} inconsistent=${outcome.inconsistent} lineReview=${unresolved} assessment=${assessment}`);
    // Break skips down by cause so DNC / already-messaged clients are readable
    // at a glance instead of looking like unexplained non-sends.
    for (const [reason, count] of Object.entries(stats.skipReasons ?? {})) {
      console.log(redactDiagnosticLine(`[RUN_SKIP_REASON] reason=${reason} total=${count}`));
    }
    if ((stats.duplicateSkipped ?? 0) > 0) {
      console.log(`  Dup. Rows : ${stats.duplicateSkipped} (already handled this run — not re-sent)`);
    }
    console.log(`  Failed    : ${stats.failed > 0 ? chalk.red(stats.failed) : stats.failed}`);
    console.log(chalk.bold(`${line}\n`));
    console.log(`  Log file  : ${path.basename(logFilePath)}`);
    console.log(chalk.bold(`${line}\n`));
    write('summary', status === 'completed' ? 'run complete' : 'run ' + status);
  },
};

module.exports = logger;
