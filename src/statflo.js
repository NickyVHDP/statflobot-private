/**
 * src/statflo.js
 * Core Statflo automation logic.
 *
 * Exported functions:
 *   navigateToSmartList(page, listName)
 *   getClientRows(page)
 *   processClient(page, rowIndex, runConfig)
 *   runDoctor(page)
 *
 * runConfig shape:
 *   {
 *     list:         '1st Attempt' | '2nd Attempt' | '3rd Attempt',
 *     mode:         'dry' | 'live',
 *     delayProfile: 'safe' | 'normal' | 'fast',
 *   }
 */

'use strict';

const dns       = require('dns');
const config    = require('./config');
const SELECTORS = require('./selectors');
const logger    = require('./logger');
const { readState, inspectSend } = require('./control-readiness');

function observe(key) {
  logger.info('[CONTROL_OBSERVATION] ' + key);
}

// Only after a failed check, outside polling/dispatch. The result must never
// authorize a click, a retry, a DNC action, or a change to a recorded outcome.
async function recordPageStructure(page, checkpoint) {
  if (page && 'selectorCheckpoint' in page) {
    try { await page.selectorCheckpoint(checkpoint); } catch { /* optional */ }
  }
  try {
    await require('./page-structure').recordStructure(page, checkpoint, logger, config.accountsUrl);
  } catch { /* diagnostics unavailable: preserve the original control flow */ }
}

// ─── Safe JSON serialiser ────────────────────────────────────────────────────
// Prevents "Converting circular structure to JSON" crashes when logging
// objects that unexpectedly carry Playwright internal references.

function safeJson(val) {
  try { return JSON.stringify(val); } catch { return String(val); }
}

// ─── Timing helpers ─────────────────────────────────────────────────────────

async function humanDelay(page, profile = 'normal') {
  const { min, max } = config.delayProfiles[profile] || config.delayProfiles.normal;
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  logger.debug(`Waiting ${ms} ms`);
  await page.waitForTimeout(ms);
}

async function spaSettle(page) {
  await page.waitForTimeout(config.spaSettleWait);
}

/**
 * Shorter settle for 1st Attempt — gives the SPA enough time to react to a
 * click without the full 1500 ms spaSettle.  Used only on confirmed transitions
 * where the next step has its own readiness check.
 */
async function quickSettle(page, ms = 400) {
  await page.waitForTimeout(ms);
}

/**
 * Short post-send settle after a send-accepted/queued signal.
 * The send is already queued by Statflo — no need for a full humanDelay.
 */
async function applyFastReturnDelay(page) {
  const ms = config.postSendReturnDelayMs;
  logger.info(`[POST_SEND_RETURN_DELAY] ms=${ms}`);
  logger.info('[RETURNING_AFTER_SEND_ACCEPTED]');
  await safeWait(page, ms);
}

/**
 * Scroll an element into the automation viewport center before interacting.
 * Retries up to 3× until the bounding rect confirms the element is in-viewport.
 */
async function ensureVisibleForAutomation(page, selector) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.evaluate((sel) => {
        const el = _resolve(sel, null);
        if (el) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      }, selector);
      await page.waitForTimeout(150);
      const inViewport = await page.evaluate((sel) => {
        const el = _resolve(sel, null);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 &&
               r.top >= 0 && r.left >= 0 &&
               r.bottom <= (window.innerHeight || document.documentElement.clientHeight) &&
               r.right  <= (window.innerWidth  || document.documentElement.clientWidth);
      }, selector);
      if (inViewport) {
        logger.info(`[SELECTOR_VISIBLE_CONFIRMED] selector="${selector}"`);
        return;
      }
      if (attempt < 2) logger.info(`[SELECTOR_NOT_IN_VIEWPORT_RETRY] selector="${selector}" attempt=${attempt + 1}`);
    } catch (err) {
      logger.warn(`[SELECTOR_SCROLL_INTO_VIEW_FAILED] selector="${selector}" err=${err.message}`);
      return;
    }
  }
}

// ─── Network resilience ──────────────────────────────────────────────────────

const NETWORK_ERROR_PATTERNS = [
  'ERR_NETWORK_CHANGED',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_NAME_RESOLUTION_FAILED',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_REFUSED',
  'ERR_EMPTY_RESPONSE',
  'ERR_TIMED_OUT',
  'net::ERR_',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNABORTED',
  'socket hang up',
];

function isNetworkError(err) {
  if (!err?.message) return false;
  const msg = err.message;
  return NETWORK_ERROR_PATTERNS.some(p => msg.includes(p));
}

function checkNetworkConnectivity() {
  return new Promise(resolve => {
    dns.lookup('accounts.statflo.com', err => resolve(!err));
  });
}

async function waitForNetworkRecovery(page, label) {
  logger.warn(`[NETWORK_OFFLINE_DETECTED] operation="${label}" — pausing until network returns`);
  logger.info('[RUN_PAUSED_NETWORK]');

  const MAX_WAIT_MS    = 10 * 60 * 1000; // 10 minutes
  const POLL_INTERVAL  = 15000;
  const start          = Date.now();

  while (Date.now() - start < MAX_WAIT_MS) {
    await page.waitForTimeout(POLL_INTERVAL);
    const elapsed = Math.round((Date.now() - start) / 1000);
    logger.info(`[NETWORK_ERROR_RETRY] checking connectivity... elapsed=${elapsed}s`);

    const online = await checkNetworkConnectivity();
    if (online) {
      logger.info('[NETWORK_RECOVERED] connectivity restored — resuming run');
      logger.info('[RUN_RESUMED_NETWORK]');
      return true;
    }
  }

  logger.error('[NETWORK_TIMEOUT] network did not recover within 10 minutes — aborting');
  return false;
}

async function navigationWithNetworkRetry(page, url, options, label) {
  logger.info(`[NETWORK_CHECK_START] navigating to "${label ?? url}"`);
  const MAX_RETRIES = 3;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      await page.goto(url, options);
      return;
    } catch (err) {
      if (!isNetworkError(err)) throw err;

      if (attempt < MAX_RETRIES) {
        const backoff = 2000 * (attempt + 1);
        logger.warn(`[NETWORK_ERROR_RETRY] attempt=${attempt + 1}/${MAX_RETRIES} label="${label}" backoff=${backoff}ms error="${err.message}"`);
        await page.waitForTimeout(backoff);
      } else {
        const recovered = await waitForNetworkRecovery(page, label ?? url);
        if (recovered) {
          await page.goto(url, options);
          return;
        }
        throw err;
      }
    }
  }
}

/**
 * Poll for any one of the given selectors to appear.
 * Phase 1 — fast: polls every fastInterval ms for up to fastMs.
 * Phase 2 — slow: polls every slowInterval ms for up to slowMs if phase 1 fails.
 * Returns the element handle on success, null on timeout.
 */
async function pollForElement(page, selectors, {
  fastMs       = 1200,
  fastInterval = 100,
  slowMs       = 3000,
  slowInterval = 300,
} = {}) {
  const sels = Array.isArray(selectors) ? selectors : [selectors];

  const check = async () => {
    for (const sel of sels) {
      try {
        const el = await page.$(sel);
        if (el) return el;
      } catch { /* invalid selector — skip */ }
    }
    return null;
  };

  // Phase 1 — fast
  const fastEnd = Date.now() + fastMs;
  while (Date.now() < fastEnd) {
    const el = await check();
    if (el) return el;
    await page.waitForTimeout(fastInterval);
  }

  // Phase 2 — slow
  const slowEnd = Date.now() + slowMs;
  while (Date.now() < slowEnd) {
    const el = await check();
    if (el) return el;
    await page.waitForTimeout(slowInterval);
  }

  return null;
}

// ─── Readiness gates ─────────────────────────────────────────────────────────

// One renderer probe is used at Apply, readiness, restore, rescan and the
// final click. Renderer errors and DOM gaps are never translated to zero.
async function probeSmartList(page, label, options = {}) {
  const { inspectSmartList } = require('./smartlist-state');
  try {
    const result = await page.evaluate(inspectSmartList, { selectors: SELECTORS, label, ...options });
    if (result?.state) return result;
  } catch { /* no renderer exception content belongs in diagnostics */ }
  return { state: 'unknown', reason: 'unreadable' };
}

function listVerificationError(reason) {
  const error = new Error('Smart Lists could not be verified (' + reason + ')');
  error.runReason = 'smartlist-exhaustion-unverified';
  logger.warn('[SMARTLIST_EXHAUSTION_UNVERIFIED] condition=' + reason);
  return error;
}

async function waitForClientListReady(page, mode, listName = '1st Attempt', timeout = 10000) {
  if (mode === 'statusFilter') return waitForStatusListReady(page, listName);
  const label = config.lists[listName]?.label || listName;
  const until = Date.now() + timeout;
  let previous, lastReason, stableSince;
  do {
    await waitForSessionTransition(page);
    const result = await probeSmartList(page, label);
    if (result.reason !== lastReason) observe('list_' + result.reason);
    lastReason = result.reason;
    if (result.state === 'populated' || result.state === 'empty') {
      if (previous?.state !== result.state || previous.revision !== result.revision ||
          previous.count !== result.count) stableSince = Date.now();
      // Empty needs a longer quiet window than populated. Neither a zero
      // count nor a minimum delay is sufficient evidence by itself.
      if (Date.now() - stableSince >= (result.state === 'empty' ? 800 : 250)) {
        const final = await probeSmartList(page, label, { action: 'settle', revision: result.revision });
        if (final.state === result.state && final.revision === result.revision) return final;
        observe('list_' + final.reason);
        previous = null;
        lastReason = final.reason;
        await page.waitForTimeout(200);
        continue;
      }
    }
    previous = result;
    await page.waitForTimeout(200);
  } while (Date.now() < until);
  if (previous?.state === 'empty' || previous?.state === 'populated') {
    lastReason = 'unstable';
    observe('list_unstable');
  }
  if (timeout > 1800) await recordPageStructure(page, 'waitForClientListReady');
  return { state: 'unknown', reason: lastReason };
}

async function readVerifiedCardNames(page, label, snapshot, processedClients) {
  const result = await probeSmartList(page, label, { action: 'names', revision: snapshot.revision });
  // Only unseen cards need their current primary key for click verification.
  // Keep the run's client memory local; never send it to the page.
  return (result.names || []).map((key, index) =>
    result.aliases?.[index]?.find(alias => processedClients?.has(alias)) || key);
}

async function clickVerifiedSmartCard(page, label, snapshot, index, key) {
  const result = await probeSmartList(page, label, { action: 'click', revision: snapshot.revision, index, key });
  if (result.state !== 'clicked') return false;
  if (!result.checkThread) return result;
  // Do not retry the click. Bind both direct and View Account flows to a
  // stable, changed owner, or skip this card without touching the draft.
  let previous;
  const until = Date.now() + 5000;
  do {
    const probe = await probeSmartList(page, label, { action: 'thread', revision: snapshot.revision });
    if (probe.state === 'auth') await waitForSessionTransition(page);
    if (probe.state === 'changed' && previous && previous.account === probe.target.account &&
        previous.contact === probe.target.contact) return { ...result, target: probe.target };
    previous = probe.target;
    await page.waitForTimeout(200);
  } while (Date.now() < until);
  return { ...result, blocked: true };
}
/**
 * Wait for the client detail view to be ready after navigating into a client.
 *
 * mode 'statusFilter'     → waits for SMS buttons to be visible (1st Attempt).
 *                           SMS buttons visible = profile page fully rendered.
 *                           Falls back to broader signals (viewAccountLink area).
 * mode 'nextActionFilter' → waits for message textarea to be visible (2nd/3rd).
 *
 * Stage A: 3 s, 150 ms.  Stage B: 4 s, 300 ms.
 * Never fails hard — logs a warning and lets the next step's own gate handle it.
 */
async function waitForClientDetailReady(page, mode) {
  logger.info('Waiting for client detail view to fully load');

  const signals = mode === 'nextActionFilter'
    ? [
        'textarea#message-input',
        'textarea[placeholder="Write a message"]',
        SELECTORS.sendButton,
      ]
    : [
        SELECTORS.smsButton,
        SELECTORS.smsButtonDisabled,    // disabled = no SMS lines, still confirms load
        SELECTORS.viewAccountLink,       // View Account fallback area
      ];

  const check = async () => {
    for (const sel of signals) {
      if (!sel) continue;
      try {
        const el = await page.$(Array.isArray(sel) ? sel[0] : sel);
        if (el && await el.isVisible().catch(() => false)) return true;
      } catch { /* skip */ }
    }
    return false;
  };

  // Stage A — fast
  const stageAEnd = Date.now() + 3000;
  while (Date.now() < stageAEnd) {
    if (await check()) { logger.info('Client detail ready'); return; }
    await page.waitForTimeout(150);
  }

  // Stage B — extended
  logger.info('Client detail slow to load — extending wait');
  const stageBEnd = Date.now() + 4000;
  while (Date.now() < stageBEnd) {
    if (await check()) { logger.info('Client detail ready'); return; }
    await page.waitForTimeout(300);
  }

  logger.warn('Client detail view may not be fully loaded — proceeding with caution');
}

/**
 * Verify an element is stable (visible, attached, non-zero bbox, position unchanged).
 *
 * Takes two bbox readings 150 ms apart and checks that:
 *   - element is visible
 *   - bbox is non-zero
 *   - top/left position shifted < 2 px between readings (not mid-reflow)
 *
 * Returns true if stable, false otherwise.
 * Used before clicking major targets to avoid clicking during page transitions.
 */
async function isElementStable(el) {
  try {
    if (!await el.isVisible().catch(() => false)) return false;
    const b1 = await el.boundingBox();
    if (!b1 || b1.width === 0 || b1.height === 0) return false;
    await el.evaluateHandle(() => new Promise(r => setTimeout(r, 150)));
    const b2 = await el.boundingBox();
    if (!b2) return false;
    return Math.abs(b2.x - b1.x) < 2 && Math.abs(b2.y - b1.y) < 2;
  } catch {
    return false;
  }
}


// ─── Session memory helpers ──────────────────────────────────────────────────

/**
 * Normalize a client display name for session-memory comparisons.
 * Trims leading/trailing whitespace, collapses internal whitespace/newlines,
 * and lowercases so "John Smith " and "john smith" map to the same key.
 */
function normalizeClientName(name) {
  if (!name) return '';
  return name.replace(/\s+/g, ' ').trim().toLowerCase();
}

// ─── Page liveness helpers ───────────────────────────────────────────────────

/**
 * Returns true if page is open and safe to interact with.
 * Playwright throws "Target page, context or browser has been closed" errors
 * when issuing commands against a closed page — this guard lets callers bail
 * out before reaching those throws.
 */
function isPageAlive(page) {
  try {
    return page && !page.isClosed();
  } catch {
    return false;
  }
}

/**
 * page.waitForTimeout() that is a no-op when the page is already closed.
 * Prevents "Target closed" errors in teardown paths.
 */
async function safeWait(page, ms) {
  if (!isPageAlive(page)) return;
  try { await page.waitForTimeout(ms); } catch { /* page closed mid-wait */ }
}

// ─── Retry wrapper ───────────────────────────────────────────────────────────

async function retry(label, fn, retries = config.maxRetries) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      logger.warn(`${label} — attempt ${attempt}/${retries} failed`, err);
      if (err.runReason || attempt === retries) throw err;
      await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
}

// Use the live document, not the embedded adapter's cached URL. A callback
// can linger on a working page: it is a reason to wait, not proof of logout.
// This function runs in the renderer. Return only fixed categories.
function inspectSession(selectors) {
  if (typeof location === 'undefined') return 'normal';
  const visible = el => !!el?.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  if (Array.from(document.querySelectorAll('input[type="password"], form#kc-form-login, form#okta-signin-form')).some(visible)) {
    return 'signin';
  }
  if (/^(?:sso|login|auth)\./i.test(location.hostname) || /(?:^|\.)okta\.com$/i.test(location.hostname)) return 'redirect';
  const callback = /[?&#](?:code|session_state|id_token|access_token|error_description)=/i.test(location.search + location.hash) ||
    /\/(?:callback|signin-oidc)(?:\/|$)/i.test(location.pathname);
  if (!callback) {
    return /\/(?:login|sign-in|signin|authorize|oauth2?|auth|sso)(?:\/|$)/i.test(location.pathname)
      ? 'redirect' : 'normal';
  }
  const settled = document.readyState === 'complete' && [selectors.statusDropdown, selectors.smartListsNav,
    selectors.smartListsTab, selectors.smartListCard].some(selector => visible(document.querySelector(selector)));
  return settled ? 'callback-with-controls' : 'callback';
}

async function waitForSessionTransition(page, timeoutMs = 8000) {
  const until = Date.now() + timeoutMs;
  let previous;
  do {
    const state = await page.evaluate(inspectSession, SELECTORS).catch(() => 'transition');
    if (state === 'transition' && previous !== state) observe('list_unreadable');
    if (state === 'normal') return;
    if (state === 'callback-with-controls' && previous === state) return;
    if (!previous) observe('session_transition');
    if (state === 'signin' && previous === state) {
      observe('sign_in_required');
      const err = new Error('Statflo sign-in screen detected; run stopped before further actions');
      err.runReason = 'statflo-sign-in-required';
      throw err;
    }
    previous = state;
    await page.waitForTimeout(250);
  } while (Date.now() < until);
  observe('transition_timeout');
  const err = new Error('Navigation did not settle on a verified Statflo page');
  err.runReason = 'statflo-transition-unresolved';
  throw err;
}

// A return failure must never undo a customer outcome, or allow a stale
// account link to become the next client. Retry navigation, never the send.
const pendingReturns = new WeakMap();
async function verifyPendingReturn(page, listName) {
  const prior = pendingReturns.get(page);
  if (!prior) return;
  if (prior.runReason) throw prior;
  await navigateToSmartList(page, listName);
  const state = await waitForStatusListReady(page, listName);
  pendingReturns.delete(page);
  return state;
}

// Poll without mutating the form. "Visible" alone is not sufficient: late
// options, disabled optgroups, duplicate widgets, and busy modals must settle.
async function waitForDropdown(page, selector, value, timeoutMs) {
  let previous;
  const deadline = Date.now() + timeoutMs;
  do {
    const state = await page.evaluate(function dropdownState({ selector, value }, trace) {
      const controls = Array.from(document.querySelectorAll(selector));
      trace?.(controls.length === 1 ? controls[0] : null, null, selector, controls);
      if (controls.length !== 1) return controls.length ? 'ambiguous' : 'missing';
      const el = controls[0];
      const style = getComputedStyle(el);
      if (!el.getClientRects().length || style.visibility !== 'visible' || style.opacity === '0' ||
          el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return 'hidden';
      if (el.matches(':disabled') || el.closest('[inert],[hidden],[aria-hidden="true"],[aria-disabled="true"],[aria-busy="true"]')) return 'disabled';
      const options = Array.from(el.options).filter(opt => opt.value === value);
      if (options.length !== 1 || options[0].matches(':disabled, [hidden], [aria-disabled="true"]')) return 'option-unavailable';
      return 'ready';
    }, { selector, value: String(value) }).catch(() => 'unreadable');
    if (state === 'ready' && previous === state) return state;
    previous = state;
    await page.waitForTimeout(150);
  } while (Date.now() < deadline);
  return previous === 'ready' ? 'unstable' : previous;
}

async function selectStatusWhenReady(page, statusValue, timeout) {
  const state = await waitForDropdown(page, SELECTORS.statusDropdown, statusValue, timeout);
  if (state !== 'ready') {
    await waitForSessionTransition(page);
    logger.warn('[STATUS_FILTER_NOT_READY] ' + state);
    await recordPageStructure(page, 'selectStatusWhenReady');
    throw new Error('Status filter not ready: ' + state);
  }
  await page.selectOption(SELECTORS.statusDropdown, { value: statusValue });
}

// ─── Safe element helpers ────────────────────────────────────────────────────

/**
 * Try each selector in order and return the first visible element found.
 * Accepts a string (single selector) or an array of selectors.
 * Returns null if nothing is found within the timeout.
 */
async function findFirst(page, selectors, timeout = 5000) {
  const list = Array.isArray(selectors) ? selectors : [selectors];
  for (const sel of list) {
    if (!sel) continue;
    try {
      const el = await page.waitForSelector(sel, { state: 'visible', timeout });
      if (el) return el;
    } catch (_) {
      // Not found — try next selector
    }
  }
  return null;
}

/**
 * Ensure selector is in viewport then click.  Retries on failure.
 */
async function safeClick(page, selector, label = 'element') {
  return retry(`click ${label}`, async () => {
    await ensureVisibleForAutomation(page, selector);
    const el = await page.waitForSelector(selector, { state: 'visible', timeout: config.defaultTimeout });
    await el.click();
  });
}

/**
 * Select an option in a <select> or custom dropdown by visible text.
 * Tries native selectOption first, then click-the-container + click-the-option.
 */
async function selectDropdownOption(page, containerSel, optionText, label = 'dropdown') {
  return retry(`select ${label}`, async () => {
    const container = await page.waitForSelector(containerSel, { state: 'visible', timeout: config.defaultTimeout });
    await container.scrollIntoViewIfNeeded();

    const tag = await container.evaluate(el => el.tagName.toLowerCase());
    if (tag === 'select') {
      await container.selectOption({ label: optionText });
      return;
    }

    // Custom dropdown: click to open
    await container.click();
    await page.waitForTimeout(500);

    const optionSel = [
      `[role="option"]:has-text("${optionText}")`,
      `li:has-text("${optionText}")`,
      `.option:has-text("${optionText}")`,
      `:text("${optionText}")`,
    ].join(', ');
    const option = await page.waitForSelector(optionSel, { state: 'visible', timeout: 5000 });
    await option.click();
  });
}

// ─── Next Action filter Apply helper ────────────────────────────────────────

// Never infer "applied" from the continued presence of a filter button.
// The renderer checks the selected Next Action and clicks one exact Apply.
async function clickNextActionApply(page, label) {
  const until = Date.now() + 3500;
  let result;
  do {
    result = await probeSmartList(page, label, { action: 'apply' });
    if (result.state === 'applied') return;
    // A bridge interruption could follow a successful dispatch.
    if (result.reason === 'unreadable') break;
    if (result.state === 'auth') await waitForSessionTransition(page);
    await page.waitForTimeout(150);
  } while (Date.now() < until);
  observe('list_' + result.reason);
  await recordPageStructure(page, 'clickNextActionApply');
  throw listVerificationError(result.reason);
}
/**
 * Shared (Mac + Windows): select the newest available month from #filterByDateCall.
 *
 * Reads all <option> values, picks the highest YYYY-MM, selects it, and fires
 * the change event so the page registers the update.
 *
 * Returns the selected value string, or null if the dropdown is absent.
 */
async function selectNewestMonthFilter(page) {
  const SEL = 'select#filterByDateCall';

  const el = await page.$(SEL).catch(() => null);
  if (!el) {
    logger.debug('[MONTH_FILTER_CHECK] #filterByDateCall not present — skipping month filter');
    return null;
  }

  // Read current value and all options
  const { current, options } = await page.evaluate((sel) => {
    const dropdown = document.querySelector(sel);
    if (!dropdown) return { current: null, options: [] };
    return {
      current: dropdown.value,
      options: Array.from(dropdown.options).map(o => o.value).filter(v => v),
    };
  }, SEL);

  logger.info(`[MONTH_FILTER_CHECK] current=${current ?? '(none)'} options=${options.join(',')}`);

  if (options.length === 0) return null;

  // Pick the highest YYYY-MM value (lexicographic sort is correct for ISO dates)
  const newest = options.slice().sort().reverse()[0];

  if (newest === current) {
    logger.info(`[MONTH_FILTER_SUCCESS] already on newest month selected=${newest}`);
    return newest;
  }

  logger.info(`[MONTH_FILTER_SELECT_NEWEST] newest=${newest} — selecting`);
  await page.selectOption(SEL, { value: newest });

  // Fire change/input events in case the SPA listens to them directly
  await page.evaluate((sel) => {
    const dropdown = document.querySelector(sel);
    if (!dropdown) return;
    dropdown.dispatchEvent(new Event('change', { bubbles: true }));
    dropdown.dispatchEvent(new Event('input',  { bubbles: true }));
  }, SEL);

  await page.waitForTimeout(150);

  // Verify the dropdown actually reflects the new value before returning.
  const verified = await page.$eval(SEL, el => el.value).catch(() => null);
  if (verified !== newest) {
    logger.warn(`[MONTH_FILTER_VERIFY_FAILED] expected=${newest} actual=${verified} — retrying selectOption`);
    await page.selectOption(SEL, { value: newest });
    await page.waitForTimeout(200);
  }

  logger.info(`[MONTH_FILTER_SUCCESS] selected=${newest}`);
  return newest;
}

/**
 * Navigate to the correct filtered smart list.
 *
 * navMode determines the flow:
 *
 *   'statusFilter'     — 1st Attempt
 *     1. Click a#nav-smart-lists
 *     2. Set select#filterByCompletedCall to listConfig.statusValue ("1")
 *     3. Click a#applySmartListFilters
 *
 *   'nextActionFilter' — 2nd / 3rd Attempt
 *     1. Conversations nav → Smart Lists tab → Filters button
 *     2. Next Action filter → pick and verify the label → Apply
 *     3. Require stable filtered results or explicit empty evidence.
 */
async function navigateToSmartList(page, listName) {
  logger.info(`Navigating to smart list: ${listName}`);

  const listConfig = config.lists[listName];
  if (!listConfig) throw new Error(`Unknown list: "${listName}"`);

  const navMode = listConfig.navMode || 'nextActionFilter';

  const snapshot = await retry('navigate to smart list', async () => {
    await waitForSessionTransition(page);

    if (navMode === 'statusFilter') {
      // ── 1st Attempt: Smart Lists nav → Status dropdown → Apply ─────────────
      await safeClick(page, SELECTORS.smartListsNav, 'Smart Lists nav');
      // Gate: wait for the status dropdown — confirms the accounts filter page is loaded.
      await selectStatusWhenReady(page, listConfig.statusValue || '1', config.defaultTimeout);
      logger.debug(`Status dropdown set to "${listConfig.statusValue || '1'}"`);
      // 200 ms: selectOption is sync once resolved; let the DOM register the change.
      await page.waitForTimeout(200);

      // Always select the newest available month before applying.
      await selectNewestMonthFilter(page);

      await safeClick(page, SELECTORS.statusFilterApplyButton, 'Apply filter (status)');
      // Gate: wait for the client list to be visible and stable.
      return waitForClientListReady(page, 'statusFilter', listName);

    } else {
      // ── 2nd / 3rd Attempt: Conversations → Smart Lists tab → Filters → Next Action → Apply ──
      const label = listConfig.label; // "2nd Attempt" or "3rd Attempt"

      // Step 1: Open Conversations. The sidebar item can be mounted but hidden
      // after returning from an account profile (especially in the Windows
      // embedded browser). If the UI route does not expose the Smart Lists tab,
      // navigate to the same trusted Statflo route directly instead of retrying
      // a hidden element until the run is stranded on the profile page.
      try {
        await page.locator(SELECTORS.conversationsNav).first().click();
        logger.info('Clicked Conversations nav');
        await page.locator(SELECTORS.smartListsTab).waitFor({ state: 'visible', timeout: config.defaultTimeout });
      } catch (navErr) {
        await waitForSessionTransition(page);
        const conversationsUrl = new URL('/t/conversations', config.accountsUrl).href;
        logger.warn(`[CONVERSATIONS_NAV_UI_FAILED] ${navErr.message} — using trusted direct-route fallback`);
        await page.goto(conversationsUrl, { waitUntil: 'domcontentloaded', timeout: config.defaultTimeout });
        await waitForSessionTransition(page);
        await page.locator(SELECTORS.smartListsTab).waitFor({ state: 'visible', timeout: config.defaultTimeout });
        logger.info(`[CONVERSATIONS_NAV_ROUTE_FALLBACK_SUCCESS] url=${conversationsUrl}`);
      }

      // Step 2: Click Smart Lists tab
      // Gate: wait for the Filters button — confirms Smart Lists panel is loaded.
      await page.locator(SELECTORS.smartListsTab).click();
      logger.info('Clicked Smart Lists tab');
      await page.locator(SELECTORS.slFilterButton).first().waitFor({ state: 'visible', timeout: config.defaultTimeout });

      const existing = await probeSmartList(page, label);
      if (existing.state === 'populated' && existing.activeFilter) {
        const settled = await waitForClientListReady(page, 'nextActionFilter', listName, 1800);
        if (settled.state === 'populated' && settled.activeFilter) return settled;
      }

      // Step 3: Click Filters button
      // Gate: wait for the Next Action filter button — confirms filter panel is open.
      await page.locator(SELECTORS.slFilterButton).first().click();
      logger.info('Clicked Filters button');
      await page.locator(SELECTORS.nextActionFilterButton).waitFor({ state: 'visible', timeout: config.defaultTimeout });

      // Step 4: Click Next Action filter button
      // Gate: findFirst for options below is the readiness check — no blind wait.
      await page.locator(SELECTORS.nextActionFilterButton).click();
      logger.info('Clicked Next Action filter button');

      // Step 5: Select the option whose visible text matches the list label
      // findFirst polls for up to 5 s — covers the dropdown open animation.
      const optionCandidates = [
        `[role="option"]:has-text("${label}")`,
        `li:has-text("${label}")`,
        `button:has-text("${label}")`,
        `:text("${label}")`,
      ];
      const option = await findFirst(page, optionCandidates, 5000);
      if (!option) {
        throw new Error(
          `Could not find Next Action option for "${label}".\n` +
          `Tried: ${optionCandidates.join(', ')}`
        );
      }
      await option.scrollIntoViewIfNeeded();
      // Text selectors may also match a card preview or the filter trigger
      // itself. Validate the intended option at dispatch, including in the
      // embedded adapter where handles are re-resolved by index.
      const chosen = await option.evaluate((el, { label, selectors }) => {
        if (!el?.isConnected || el.closest(selectors.smartListCard) || el.closest(selectors.nextActionFilterButton) ||
            el.closest('[inert],[aria-hidden="true"],[aria-disabled="true"],:disabled') ||
            el.innerText.trim().replace(/\s+/g, ' ') !== label) return false;
        const rect = el.getBoundingClientRect();
        if (!el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))) return false;
        el.click();
        return true;
      }, { label, selectors: SELECTORS });
      if (!chosen) {
        observe('list_filter_unverified');
        await recordPageStructure(page, 'navigateToSmartList');
        throw listVerificationError('filter_unverified');
      }
      logger.info(`Selected "${label}" in Next Action filter`);
      // 150 ms: click registered, clickNextActionApply owns the settle from here.
      await page.waitForTimeout(150);

      await clickNextActionApply(page, label);
      const state = await waitForClientListReady(page, 'nextActionFilter', listName);
      if (state.state === 'unknown') throw listVerificationError(state.reason);
      return state;
    }
  }).catch(async err => {
    if (navMode !== 'nextActionFilter' || err.runReason || page.isClosed()) throw err;
    await waitForSessionTransition(page);
    observe('list_unreadable');
    await recordPageStructure(page, 'navigateToSmartList');
    throw listVerificationError('unreadable');
  });

  logger.success('Loaded smart list: ' + listName + ' state=' + (snapshot.state || snapshot));
  return snapshot;
}
// ─── Client list helpers ─────────────────────────────────────────────────────

// The legacy one-client entrypoint uses the same verified snapshot. Never
// fall back to an unscoped card-0 if a list changes while it is opening.
async function openSmartListClient(page, runConfig) {
  const snapshot = await assertCorrectListContext(page, runConfig.list);
  if (snapshot.state === 'empty') return false;
  const label = config.lists[runConfig.list].label || runConfig.list;
  const keys = await readVerifiedCardNames(page, label, snapshot, runConfig.processedClients);
  const index = keys.findIndex(key => key && !runConfig.processedClients?.has(key));
  const clicked = index >= 0 && await clickVerifiedSmartCard(page, label, snapshot, index, keys[index]);
  if (!clicked || clicked.aliases?.some(alias => runConfig.processedClients?.has(alias))) {
    observe('list_card_changed');
    return false;
  }
  for (const alias of clicked.aliases || []) runConfig.processedClients?.add(alias);
  runConfig.processedClients?.add(keys[index]);
  return clicked.blocked ? false : clicked;
}
async function getClientRows(page) {
  // clientRow is derived from the confirmed clientNameLink — wait for
  // the links first (reliable), then resolve their containing rows.
  await page.waitForSelector(SELECTORS.clientNameLink, {
    state: 'visible',
    timeout: config.defaultTimeout,
  });
  const rows = await page.$$(SELECTORS.clientRow);
  if (rows.length > 0) return rows;
  // Fallback: treat each clientNameLink as its own "row" handle so the
  // rest of processClient can still call row.$(clientNameLink) on it.
  return page.$$(SELECTORS.clientNameLink);
}

// Low-level selector inventory only, not readiness or permission to click.
async function getSmartListCards(page) {
  return page.$$(SELECTORS.smartListCard).catch(() => []);
}

/** Confirm the 1st Attempt filter and either rendered rows or an explicit empty table. */
async function waitForStatusListReady(page, listName, timeoutMs = config.defaultTimeout) {
  const statusValue = config.lists[listName]?.statusValue || '1';
  const deadline = Date.now() + timeoutMs;
  let previous = null;
  do {
    const state = await page.evaluate(function statusResults({ selectors, expectedStatus }) {
      const visible = el => !!(el && el.getClientRects().length &&
        getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none');
      const filter = document.querySelector(selectors.statusDropdown);
      const apply = document.querySelector(selectors.statusFilterApplyButton);
      if (!visible(filter) || String(filter.value) !== String(expectedStatus) || !visible(apply)) return null;
      if (Array.from(document.querySelectorAll('.dataTables_processing, .dt-processing')).some(visible)) return null;
      if (Array.from(document.querySelectorAll(selectors.clientNameLink)).some(visible)) return 'rows';
      // DataTables' explicit empty row is evidence; an absent/unloaded table is not.
      const empty = Array.from(document.querySelectorAll('table td.dataTables_empty, table td.dt-empty'))
        .some(el => visible(el) && /no (?:matching )?(?:records|accounts|clients|data)\b/i.test(el.textContent || ''));
      return empty ? 'empty' : null;
    }, { selectors: SELECTORS, expectedStatus: statusValue }).catch(() => null);
    if (state && state === previous) return state;
    previous = state;
    await page.waitForTimeout(200);
  } while (Date.now() < deadline);
  if (timeoutMs > 800) await recordPageStructure(page, 'waitForStatusListReady');
  throw new Error('First Attempt list could not be verified after recovery');
}

// ─── Line / SMS inspection ───────────────────────────────────────────────────

// Serialized into the page. Match the actual controls from this scan, rather
// than searching the account body (which can contain other accounts or notes).
// A number of buttons is never itself evidence of an account's line total.
function readLineScope({ selector, tokens }, recheck = false) {
  const controls = Array.from(document.querySelectorAll(selector));
  const bindings = document[Symbol.for('statflobot.sms-lines')];
  if (!controls.length || controls.length !== tokens.length ||
      controls.some((el, i) => bindings?.get(el)?.token !== tokens[i])) return null;
  const visible = el => el.getClientRects().length > 0 &&
    !el.closest('[hidden], [aria-hidden="true"]') && getComputedStyle(el).visibility === 'visible' &&
    el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false;
  const root = controls[0].closest('[data-account-id], [data-contact-id]') ||
    controls[0].closest('main, [role="main"], section');
  if (!root || !controls.every(el => root.contains(el))) return null;
  const busy = document.readyState === 'loading' || !!root.closest('[aria-busy="true"]') ||
    Array.from(root.querySelectorAll('[aria-busy="true"], [role="progressbar"], [data-testid*="loading"]')).some(visible);
  const totals = new Set();
  // Recognize only explicit line counts, e.g. "4 lines", "Lines (4)",
  // "Phone lines: 4". Do not collect text, identifiers or attributes.
  for (const el of root.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"],legend,caption,[data-line-count],.line-count')) {
    if (!visible(el) || el.closest('nav, aside, [role="log"], [role="menu"], [contenteditable], [data-testid="message-bubble"]')) continue;
    const scope = el.closest('section, fieldset, table, [role="region"], [data-account-id], [data-contact-id]');
    if (scope && !controls.every(btn => scope.contains(btn))) continue;
    const label = (el.innerText || '').trim().replace(/\s+/g, ' ');
    const count = label.match(/^([1-9]\d{0,2}) (?:phone )?lines?$/i) ||
      label.match(/^(?:phone )?lines?\s*:?\s*\(([1-9]\d{0,2})\)$/i) ||
      label.match(/^(?:phone )?lines?\s*:\s*([1-9]\d{0,2})$/i);
    if (count) totals.add(Number(count[1]));
  }
  const extraRow = Array.from(root.querySelectorAll('[data-phone-row], [data-testid="phone-row"], .phone-row, .phone-number-row, a[href^="tel:"]'))
    .some(el => visible(el) && !controls.some(btn => bindings.get(btn)?.row?.contains(el)));
  const rows = controls.map(btn => bindings.get(btn).row);
  // Retain only on the original node in the page. Recheck the same scope
  // synchronously with the final button click, not via a second bridge call.
  // A total on a nested contact is not the total on the parent account.
  const accountScope = root.matches('[data-account-id]') &&
    !root.querySelector('[data-account-id],[data-contact-id]') &&
    !root.parentElement?.closest('[data-account-id]');
  if (accountScope && !recheck && controls.every(btn => bindings.get(btn).checkOptOut)) {
    bindings.get(controls[0]).checkScope = () => readLineScope({ selector, tokens }, true);
  }
  return { reported: totals.size === 1 ? [...totals][0] : 0, busy, accountScope,
    conflict: totals.size > 1 || extraRow || rows.some(row => !row || !visible(row)) ||
      new Set(rows).size !== controls.length };
}

// Observation only. A potentially clickable row still has to pass every
// existing click, recipient, messaging and duplicate check before Send.
async function profileLineInventory(page, snapshots, enabled, context) {
  const rows = snapshots.filter(s => s.state !== 'hidden' && s.state !== 'detached');
  const counts = {
    observed: rows.length, reported: 0,
    dnc: rows.filter(s => s.markedDnc).length, candidates: enabled.length,
    // Count a disabled SMS control, never a covered button, a disabled
    // parent during loading, or the state of the neighboring call button.
    disabled: rows.filter(s => !s.markedDnc && s.smsDisabled).length,
    callOnly: rows.filter(s => s.channel === 'call').length,
    unspecified: rows.filter(s => s.channel === 'unspecified').length,
  };
  if (!rows.length || snapshots.length > 999) return { ...counts, coverage: 'unknown' };
  let scope;
  try {
    scope = await page.evaluate(readLineScope, {
      selector: SELECTORS.smsButton, tokens: snapshots.map(s => s.token),
    });
  } catch { /* An unavailable heading cannot break the existing line walk. */ }
  counts.reported = scope?.reported || 0;
  const unique = rows.every(s => s.key && s.singleRow) && new Set(rows.map(s => s.key)).size === rows.length;
  const bound = unique && bindSmsProfile(rows, context.intent, context.cardTarget);
  let coverage = 'unknown';
  if (scope?.busy || rows.some(s => s.state === 'unsettled')) coverage = 'loading';
  else if (counts.reported > rows.length) coverage = 'partial';
  else if (!bound || !scope || scope.conflict || rows.length !== snapshots.length ||
      (counts.reported && counts.reported < rows.length) || rows.some(s => s.markedDnc && !s.smsDisabled))
    coverage = 'ambiguous';
  else if (counts.reported === rows.length) coverage = 'complete';
  return { ...counts, coverage, accountScope: scope?.accountScope === true };
}

// A summary or a replayed log is never a write capability. Keep the ephemeral
// bindings out of telemetry, serialized run state and customer-facing logs.
const dncProofs = new WeakMap();
const dncAttempts = new WeakMap();

// Recheck one time if the profile arrives before its controls become usable.
// Do not delay a normal, already actionable account.
async function scanSmsControls(page, timeout, context) {
  let prior;
  for (let pass = 0; pass < 2; pass++) {
    await page.waitForSelector(SELECTORS.smsButton, { state: 'attached', timeout }).catch(() => {});
    const all = await page.$$(SELECTORS.smsButton);
    const snapshots = [];
    const states = new Set();
    for (const btn of all) {
      const snapshot = await captureSmsControl(btn, page);
      snapshots.push(snapshot);
      const { state } = snapshot;
      if (!['covered', 'offscreen', 'unsettled'].includes(state)) states.add(state);
    }
    const restricted = new Set(snapshots.filter(s => s.markedDnc && s.key).map(s => s.key));
    const enabled = all.filter((btn, index) => {
      // A scroll or a short transition can make these actionable. They still
      // have to pass the final hit test; scanning alone never authorizes a click.
      const { state, key } = snapshots[index];
      return !restricted.has(key) && ['ready', 'covered', 'offscreen', 'unsettled'].includes(state);
    });
    if (!all.length) states.add('missing');
    for (const state of states) observe('sms_' + state);
    const inventory = context && await profileLineInventory(page, snapshots, enabled, context);
    if (enabled.length || pass || (!all.length && timeout === 8000)) {
      if (pass && enabled.length) observe('sms_recovered');
      logger.info(`[SMS_LINE_SCAN_RESULT] total=${all.length} enabled=${enabled.length}`);
      if (inventory) {
        // Never promote a single transient all-gray view to an account verdict.
        if (inventory.coverage === 'complete' && inventory.dnc + inventory.disabled === inventory.observed &&
            (!prior || prior.inventory.coverage !== 'complete' || prior.rows.length !== snapshots.length ||
              !snapshots.every(s => prior.rows.some(p => p.key === s.key && p.smsDisabled &&
                p.channel === s.channel && sameSmsProfile(p.profile, s.profile))))) {
          inventory.coverage = 'ambiguous';
        }
        const { observed, reported, dnc, candidates, disabled, callOnly, unspecified, coverage } = inventory;
        if (pass && coverage === 'complete' && observed && dnc === observed && !candidates &&
            inventory.accountScope && prior.inventory.accountScope &&
            [...prior.rows, ...snapshots].every(s => s.smsDisabled && s.explicitStatus && !s.alreadySuppressed)) {
          const { profile } = snapshots[0];
          const account = profile.account;
          // Require an independent pre-navigation target, not a URL read
          // after loading a possibly stale profile. Never infer it from a name.
          if (account && sameSmsContact(context.intent, profile) &&
              (context.intent?.account || smsRouteAccount(context.intent?.url)) === account &&
              (!context.cardTarget || sameSmsContact(context.cardTarget, profile))) {
            dncProofs.set(inventory, { account, tokens: snapshots.map(s => s.token) });
          }
        }
        logger.info(`[SMS_LINE_INVENTORY] observed=${observed} reported=${reported} dnc=${dnc} candidates=${candidates} disabled=${disabled} callOnly=${callOnly} unspecified=${unspecified} coverage=${coverage}`);
      }
      if (context && !enabled.length && (!all.length || inventory?.coverage !== 'complete')) {
        await recordPageStructure(page, 'scanSmsControls');
      }
      return { total: all.length, enabled, inventory };
    }
    prior = { rows: snapshots, inventory };
    await page.waitForTimeout(1000);
  }
}

async function inspectLines(page, intent) {
  const { total, enabled, inventory } = await scanSmsControls(page, 8000, { intent });
  if (total) return { hasActiveSms: enabled.length > 0, profileReady: true, inventory };

  // Distinguish missing account content from a rendered profile without SMS.
  let profileReady = false;
  for (const selector of [SELECTORS.accountDetailsButton, 'button:has-text("Log an Activity")']) {
    const control = await page.$(selector).catch(() => null);
    if (control && await control.isVisible().catch(() => false)) {
      profileReady = true;
      break;
    }
  }
  logger.warn(`[SMS_SCAN_NO_BUTTONS] profileReady=${profileReady}`);
  return { hasActiveSms: false, profileReady };
}

async function getEnabledSmsButtons(page) {
  return (await scanSmsControls(page, 8000)).enabled;
}

/**
 * Keep only verified, unique numbers as walkable line identities. A button with
 * no number can still be opened once in-place, never reidentified by position.
 */
async function getEnabledSmsLines(page) {
  return keySmsLineHandles(await getEnabledSmsButtons(page));
}

const smsSnapshots = new WeakMap();
let smsSequence = 0;

// Serialized for both Playwright and the embedded bridge. A bridge handle is an
// index, not a node. Bind this scan to a particular live node and row, without
// putting a marker in the DOM or copying any row text into diagnostics.
function inspectSms(el, request = {}) {
  if (!el || el.isConnected === false) return { state: 'detached' };
  const doc = el.ownerDocument;
  const attr = name => el.getAttribute?.(name);
  const rowSelector = 'li, tr, [role="row"], [role="listitem"], [data-phone-row], [data-testid="phone-row"], .phone-row, .phone-number-row';
  let row = el.closest(rowSelector);
  // Some profiles use plain div wrappers. Accept a local tel: link or an
  // explicitly labelled number only inside a single-action container.
  let parent = el.parentElement;
  for (let depth = 0; !row && request.selector && parent && depth < 3; depth++, parent = parent.parentElement) {
    if (parent === doc.body || parent.querySelectorAll(request.selector).length !== 1) break;
    if (parent.querySelector('a[href^="tel:"], .phone-number, [data-phone-number]')) row = parent;
  }
  const owner = name => el.closest('[' + name + ']')?.getAttribute(name) || '';
  const profile = {
    url: doc?.location?.href || request.url || '',
    account: owner('data-account-id'),
    contact: owner('data-contact-id'),
  };
  const evidence = [
    attr('data-phone'), attr('data-number'), attr('data-phone-number'), attr('data-to'),
    attr('aria-label'), attr('title'), el.value, el.textContent,
    owner('data-phone'), owner('data-number'), owner('data-phone-number'),
  ];
  // Never borrow another row's number or treat a test id, account id, extension
  // or the last ten digits of a concatenation as a unique phone number.
  const actionsInRow = row?.querySelectorAll?.(request.selector)?.length;
  const singleRow = actionsInRow === 1;
  // Keep the existing identity fallback for handles with row text only.
  // A DNC badge, unlike a number, needs a verified one-action row.
  if (row && !(actionsInRow > 1)) {
    evidence.push(row.innerText ?? row.textContent);
    for (const a of row.querySelectorAll?.('a[href^="tel:"]') || []) evidence.push(a.getAttribute('href'));
    for (const label of row.querySelectorAll?.('[data-phone-number]') || []) evidence.push(label.getAttribute('data-phone-number'));
  }
  const numbers = new Set();
  for (const part of evidence) {
    for (const match of String(part || '').match(/\d[\d\s().+-]{8,}\d/g) || []) {
      const digits = match.replace(/\D/g, '');
      if (/^1?\d{10}$/.test(digits)) numbers.add(digits.slice(-10));
      else if (digits.length > 10) numbers.add('conflict');
    }
  }
  const [number] = numbers;
  const key = numbers.size === 1 && number !== 'conflict' ? 'tel:' + number : null;
  // A gray button, red color, activity history or a "DNC" menu action is
  // not an opt-out. Only a visible, standalone status on this row counts.
  // Re-evaluate before dispatch, including changes to CSS-only visibility.
  // DNC by phone does not determine SMS eligibility. Do not infer a channel
  // from proximity to an icon; a plain DNC badge is diagnostic context only.
  const channelOf = text => {
    const value = (text || '').trim().toLowerCase().replace(/[:()–—-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (/^(?:do not text|do not send (?:texts|sms|text messages)|(?:sms|texts?|text messaging) (?:dnc|opted out|do not contact)|(?:dnc|do not contact|opted out of) (?:via |by )?(?:sms|texts?|text messaging)|(?:dnc|do not contact) all channels)$/.test(value)) return 'sms';
    if (/^(?:do not call|(?:phone|calls?|voice) (?:dnc|opted out)|(?:dnc|do not contact) (?:via |by )?(?:phone|calls?|voice))$/.test(value)) return 'call';
    return /^(?:dnc|do not contact)$/.test(value) ? 'unspecified' : '';
  };
  let channel = '', alreadySuppressed = false, explicitStatus = false;
  if (singleRow) for (const label of row.querySelectorAll(
    'span, small, strong, b, div, td, [role="status"], .badge, .label'
  )) {
    if (!channelOf(label.textContent) ||
        label.closest('button, a, select, label, [role="button"], [role="menu"], [role="menuitem"], [role="log"], [contenteditable], [data-testid="message-bubble"], [hidden], [aria-hidden="true"]') ||
        label.querySelector('button, a, select, input, [role="button"], [role="menuitem"]') ||
        (label.closest(rowSelector) || row) !== row) continue;
    const css = doc.defaultView.getComputedStyle(label);
    if (!label.getClientRects().length || css.visibility !== 'visible' || css.opacity === '0' ||
        label.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue;
    const kind = channelOf(label.innerText);
    if (kind === 'sms') {
      channel = kind;
      if (/\ball[\s:()–—-]+channels\b/i.test(label.innerText)) alreadySuppressed = true;
      // Conservative send blocking is broader than evidence for a write.
      // Ignore a fragment of free text such as "Not <span>SMS DNC</span>".
      if (label.matches('[role="status"],.badge,.label') &&
          !label.closest('aside, [role="note"], .note, .notes, del, s, [data-testid*="note"]') &&
          !Array.from(label.parentNode.childNodes).some(n =>
            n.nodeType === 3 && /\b(?:not|no|formerly|previously|removed|cleared|inactive)\b/i.test(n.textContent))) {
        explicitStatus = true;
      }
    } else if (channel !== 'sms' && (kind === 'call' || !channel)) channel = kind;
  }
  const markedDnc = channel === 'sms';
  const signature = JSON.stringify([profile, evidence, attr('data-testid'), owner('data-line-id'), markedDnc]);
  const bindings = Symbol.for('statflobot.sms-lines');
  if (doc) doc[bindings] ??= new WeakMap();
  if (request.bind) {
    doc?.[bindings].set(el, { token: request.bind, row, signature });
  } else if (request.token) {
    const binding = doc?.[bindings].get(el);
    if (!binding || binding.token !== request.token || binding.row !== row ||
        binding.signature !== signature || binding.dispatched) return { state: 'identity_changed' };
  }

  const snapshot = { profile, key, line: owner('data-line-id'), markedDnc, alreadySuppressed, explicitStatus, channel, singleRow: !!singleRow };
  if (!el.getBoundingClientRect || !doc) return { ...snapshot, state: 'detached' };
  const view = doc.defaultView;
  const style = view.getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height || style.visibility !== 'visible' || style.display === 'none' ||
      style.opacity === '0' || el.closest('[hidden], [aria-hidden="true"]') ||
      el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false)
    return { ...snapshot, state: 'hidden' };
  if (el.disabled || el.matches('.disabled, [aria-disabled="true"]')) {
    if (request.bind && markedDnc && explicitStatus && singleRow && key && !alreadySuppressed) {
      doc[bindings].get(el).checkOptOut = () => {
        const now = inspectSms(el, { selector: request.selector, token: request.bind });
        return now.smsDisabled && now.explicitStatus && !now.alreadySuppressed && now.key === key;
      };
    }
    return { ...snapshot, state: 'disabled', smsDisabled: true };
  }
  if (el.readOnly || el.matches(':disabled') ||
      el.closest('[inert], [aria-disabled="true"]') || style.pointerEvents === 'none')
    return { ...snapshot, state: 'disabled' };
  if (markedDnc) return { ...snapshot, state: 'dnc' };
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  let state = 'ready';
  if (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight) state = 'offscreen';
  else if (el.closest('[aria-busy="true"]') || doc.readyState === 'loading') state = 'unsettled';
  else if (doc.elementFromPoint) {
    const hit = doc.elementFromPoint(x, y);
    if (!hit || !el.contains(hit)) {
      state = 'covered';
      // A nested scroller can clip a center point inside the window itself.
      for (let node = el.parentElement; node && node !== doc.body; node = node.parentElement) {
        const bounds = node.getBoundingClientRect();
        const css = view.getComputedStyle(node);
        if ((css.overflowX !== 'visible' && (x < bounds.left || x >= bounds.right)) ||
            (css.overflowY !== 'visible' && (y < bounds.top || y >= bounds.bottom))) {
          state = 'offscreen';
          break;
        }
      }
    }
  }
  const geometry = [x, y, rect.width, rect.height].join(',');
  if (request.scroll) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  } else if (request.token && state === 'ready' && request.stable === geometry) {
    if (!doc.elementFromPoint) return { state: 'unsettled' };
    // A composer still visible from the previous thread is not evidence that
    // this click opened a new thread. Refuse it before dispatch.
    if (request.selectors && Array.from(doc.querySelectorAll(request.selectors)).some(field =>
      field.getClientRects().length && !field.closest('[hidden], [aria-hidden="true"]') &&
      field.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false))
      return { state: 'identity_changed' };
    if (request.remember) {
      const visible = Array.from(doc.querySelectorAll(request.remember)).filter(node =>
        node.getClientRects().length && !node.closest('[hidden], [aria-hidden="true"]') &&
        node.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false);
      doc[Symbol.for('statflobot.sms-origin')] = { token: request.token, previous: new WeakSet(visible) };
    }
    doc[bindings].get(el).dispatched = true;
    el.click();
    return { state: 'dispatched' };
  }
  return { ...snapshot, state, geometry };
}

async function captureSmsControl(handle, page) {
  const token = ++smsSequence;
  const snapshot = await handle.evaluate(inspectSms, {
    bind: token, selector: SELECTORS.smsButton, url: page?.url?.(),
  }).catch(() => null);
  const bound = { token, ...snapshot, state: snapshot?.state || 'detached' };
  smsSnapshots.set(handle, bound);
  return bound;
}

// Two identical, actionable samples AFTER the scroll. Compare the last sample
// and click atomically. Never retry a click if the bridge lost its response.
async function openSmsControl(page, handle, requireFreshComposer = false, remember = false) {
  logger.info('[SMS_PROBE_START]');
  if (requireFreshComposer && await smsNoticeKind(page)) {
    // A notice that predates dispatch cannot establish a verdict for this row.
    observe('sms_blocked');
    throw new Error('SMS control unavailable: existing restriction');
  }
  const expected = smsSnapshots.get(handle);
  let state = 'detached';
  let stable;
  const seen = new Set();
  for (let pass = 0; expected && pass < 8; pass++) {
    if (pass) await page.waitForTimeout(120);
    const result = await handle.evaluate(inspectSms, {
      token: expected.token, selector: SELECTORS.smsButton, url: page.url(),
      selectors: requireFreshComposer && [...COMPOSER_SELECTORS, ...SELECTORS.premadeCardItem, SELECTORS.chatStarterButton].join(', '),
      remember: remember && [...COMPOSER_SELECTORS, ...SELECTORS.premadeCardItem,
        SELECTORS.chatStarterButton, 'button', '[role="button"]', 'input[type="submit"]', 'input[type="button"]'].join(', '),
      scroll: pass === 0, stable,
    }).catch(() => null);
    state = result?.state || 'detached';
    if (state === 'dispatched') {
      observe('sms_dispatched');
      if (seen.size) observe('sms_recovered');
      return;
    }
    if (state === 'ready' && stable && stable !== result.geometry && !seen.has('unsettled')) {
      seen.add('unsettled');
      observe('sms_unsettled');
    }
    if (state !== 'ready' && !seen.has(state)) {
      seen.add(state);
      observe('sms_' + state);
    }
    if (state === 'detached' || state === 'identity_changed') break;
    stable = pass && state === 'ready' ? result.geometry : undefined;
  }
  if (state === 'ready') state = 'unsettled';
  if (!seen.has(state)) observe('sms_' + state);
  if (state !== 'blocked' && state !== 'identity_changed') await recordPageStructure(page, 'openSmsControl');
  throw new Error('SMS control unavailable: ' + state);
}

async function keySmsLineHandles(handles) {
  const lines = [];
  const counts = new Map();
  for (const handle of handles) {
    const snapshot = smsSnapshots.get(handle) || await captureSmsControl(handle);
    const { key, profile } = snapshot;
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
    lines.push({ handle, key, profile });
  }
  // Flag BOTH sides of every collision. A positional token names a selection
  // in this scan only; it deliberately cannot match a line after a restore.
  for (const line of lines) {
    line.ambiguous = !line.key || counts.get(line.key) !== 1;
    if (line.ambiguous) line.key = 'pos:' + smsSnapshots.get(line.handle).token;
  }
  const ambiguous = lines.filter(l => l.ambiguous).length;
  logger.info('[SMS_LINE_KEYS] count=' + lines.length + ' ambiguous=' + ambiguous);
  if (ambiguous) observe('sms_identity_ambiguous');
  return lines;
}

/** True when any line in a collected set lacks a unique identity. */
function hasAmbiguousLineKeys(lines) {
  return lines.some(l => l.ambiguous);
}

/**
 * True only when EVERY line is identified by its phone number.
 *
 * Required before walking multiple lines that each send a message. A unique
 * `label:` key is not proof of a line-bound identity: labels like "Line 1" /
 * "Line 2" are unique yet describe position, so after a reorder "Line 2" can
 * resolve to the line already messaged — texting one customer twice and missing
 * the other. Only a number ties an identity to a physical line.
 *
 */
function hasLineBoundIdentity(lines) {
  return lines.length > 0 && lines.every(l => !l.ambiguous && l.key.startsWith('tel:'));
}

async function querySmsLinesGlobally(page) {
  return (await scanSmsControls(page, 4000)).enabled;
}

// A menu label, another row or an old message does not establish opt-out.
async function detectSmsBlockedOrCooldownState(page) {
  const kind = await smsNoticeKind(page);
  if (kind === 'dnc' || kind === 'cooldown') {
    recordLineRestriction(kind);
    return { blocked: true, kind, reason: kind === 'dnc' ? 'dnc' : 'recent-contact', details: 'visible restriction' };
  }
  return { blocked: false, kind: 'none', reason: 'none', details: '' };
}

// ─── Per-client skip reasons ─────────────────────────────────────────────────
// These are *skips*, not failures. A client is only "failed" when the bot or
// the Statflo UI actually broke — never because a line was DNC or already
// messaged recently.
const SKIP_REASONS = {
  HOLD_UNVERIFIED:                    'SKIPPED_HOLD_UNVERIFIED',
  COMPOSER_TIMEOUT:                   'SKIPPED_COMPOSER_TIMEOUT',
  DRAFT_CHANGED:                     'SKIPPED_DRAFT_CHANGED',
  MATCHING_MESSAGE:                  'SKIPPED_MATCHING_MESSAGE',
  RECENTLY_MESSAGED_SINGLE_LINE:      'SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE',
  ALL_LINES_RECENTLY_MESSAGED:        'SKIPPED_ALL_LINES_RECENTLY_MESSAGED',
  ALL_LINES_DNC:                      'SKIPPED_ALL_LINES_DNC',
  ALL_LINES_SMS_DNC:                  'SKIPPED_ALL_LINES_SMS_DNC',
  ALL_SMS_DISABLED:                   'SKIPPED_ALL_SMS_DISABLED',
  DNC_SAVED:                          'SKIPPED_DNC_SAVED',
  DNC_NOT_LOGGED:                     'SKIPPED_DNC_NOT_LOGGED',
  DNC_SAVE_UNVERIFIED:                'SKIPPED_DNC_SAVE_UNVERIFIED',
  MIXED_LINE_BLOCKS:                  'SKIPPED_MIXED_LINE_BLOCKS',
  DNC_UNVERIFIED:                     'SKIPPED_DNC_UNVERIFIED',
  SEND_STATE_UNCERTAIN:               'SKIPPED_SEND_STATE_UNCERTAIN',
  NO_ELIGIBLE_LINE:                   'SKIPPED_NO_ELIGIBLE_LINE',
  NO_TEXT_AREA_OR_PREMADE_AVAILABLE:  'SKIPPED_NO_TEXT_AREA_OR_PREMADE_AVAILABLE',
  // The walk could not reach every line it detected on the account. Distinct
  // from NO_ELIGIBLE_LINE, which means there was nothing to try in the first
  // place: this one says we ran out of reach, so the client must not be DNC'd.
  LINES_NOT_FULLY_ATTEMPTED:          'SKIPPED_LINES_NOT_FULLY_ATTEMPTED',
};

function matchingMessageSkip() {
  return { result: 'skipped', reason: SKIP_REASONS.MATCHING_MESSAGE };
}

// Both checks must cover the same complete profile. Disabled SMS is a
// line-level block, not evidence of a call opt-out or a successful save.
function noUsableLinesSkip(inventory) {
  if (inventory?.coverage === 'complete' && inventory.observed > 0 &&
      inventory.reported === inventory.observed && inventory.dnc + inventory.disabled === inventory.observed) {
    const reason = inventory.disabled ? SKIP_REASONS.ALL_SMS_DISABLED : SKIP_REASONS.ALL_LINES_SMS_DNC;
    logger.info(`[SMS_ALL_DISABLED] lines=${inventory.observed} reason=${reason} dncLogged=false`);
    return { result: 'skipped', reason };
  }
  logger.warn('[DNC_WITHHELD_UNVERIFIED] No usable SMS controls; cannot verify every line opted out');
  return { result: 'skipped', reason: SKIP_REASONS.DNC_UNVERIFIED };
}

// Only an initial, fully bound profile can enter this path. Never reach it
// from a line walk, composer failure after typing, or an uncertain send.
async function finishDisabledProfile(page, inventory, runConfig) {
  if (runConfig?.mode !== 'live' || runConfig.logAllChannelsDnc !== true ||
      inventory?.coverage !== 'complete' || !inventory.observed ||
      inventory.dnc !== inventory.reported || inventory.dnc !== inventory.observed ||
      inventory.candidates || inventory.disabled) return noUsableLinesSkip(inventory);

  const proof = dncProofs.get(inventory);
  const attempts = dncAttempts.get(runConfig) || new Set();
  let state = 'identity';
  if (proof && !attempts.has(proof.account)) {
    dncProofs.delete(inventory);
    attempts.add(proof.account);
    dncAttempts.set(runConfig, attempts);
    state = 'blocked';
    if (await smsNoticeKind(page, 'unreadable') === '') {
      const { submitActivity } = require('./dnc-activity');
      state = await submitActivity(page, SELECTORS, proof);
    }
  }
  if (state === 'saved') {
    observe('dnc_saved');
    logger.success('[DNC_ACTIVITY_SAVED] Full account DNC successfully logged.');
    return { result: 'dnc', reason: SKIP_REASONS.DNC_SAVED };
  }
  if (state === 'unknown') {
    observe('dnc_save_unknown');
    logger.warn('[DNC_SAVE_UNVERIFIED] Check Statflo before retrying.');
    return { result: 'skipped', reason: SKIP_REASONS.DNC_SAVE_UNVERIFIED };
  }
  observe(state === 'identity' ? 'dnc_identity_changed' :
    state === 'blocked' ? 'dnc_guard_blocked' : 'dnc_form_unavailable');
  observe('dnc_not_logged');
  logger.warn('[DNC_NOT_LOGGED] step=' + state);
  if (state !== 'identity' && state !== 'blocked') await recordPageStructure(page, 'finishDisabledProfile');
  return { result: 'skipped', reason: SKIP_REASONS.DNC_NOT_LOGGED };
}

/**
 * Decide the final skip reason for a client from its per-line outcomes.
 *
 * Precedence matters: a client whose only blocker was cooldown must report a
 * cooldown reason (never DNC), so that downstream reporting and the operator
 * can tell "come back later" apart from "never contact".
 */
function resolveSkipReason({ totalLines, cooldownCount, dncCount, noComposeCount, lineReport, timeoutCount = 0 }) {
  if (lineReport?.some(line => line.state === 'unverified-hold')) return SKIP_REASONS.HOLD_UNVERIFIED;
  if (timeoutCount > 0) return SKIP_REASONS.COMPOSER_TIMEOUT;
  if (totalLines === 0) return SKIP_REASONS.NO_ELIGIBLE_LINE;
  if (cooldownCount + dncCount + noComposeCount !== totalLines) {
    return SKIP_REASONS.LINES_NOT_FULLY_ATTEMPTED;
  }
  if (cooldownCount > 0 && dncCount > 0 && !noComposeCount) return SKIP_REASONS.MIXED_LINE_BLOCKS;
  if (cooldownCount > 0 && dncCount === 0 && noComposeCount === 0) {
    return totalLines === 1
      ? SKIP_REASONS.RECENTLY_MESSAGED_SINGLE_LINE
      : SKIP_REASONS.ALL_LINES_RECENTLY_MESSAGED;
  }
  if (dncCount > 0 && cooldownCount === 0 && noComposeCount === 0) {
    return SKIP_REASONS.ALL_LINES_DNC;
  }
  if (noComposeCount > 0 && cooldownCount === 0 && dncCount === 0) {
    return SKIP_REASONS.NO_TEXT_AREA_OR_PREMADE_AVAILABLE;
  }
  return SKIP_REASONS.NO_ELIGIBLE_LINE;
}

/**
 * Classify a single SMS line once its composer view is open.
 *
 * Returns { state, details } where state is one of:
 *   'eligible'          — a text area or premade option is usable
 *   'dnc'               — this specific line is opted out
 *   'recently-messaged' — this specific line is in cooldown
 *   'no-compose'        — neither a text box nor premade messages are present
 *
 * Per-line classification is what allows a multi-line account to continue to
 * the next number instead of failing the whole client on the first blocked one.
 */
async function classifyLineState(page, contextLabel) {
  const blockState = await detectSmsBlockedOrCooldownState(page, contextLabel);
  if (blockState.blocked) {
    return {
      state:   blockState.kind === 'dnc' ? 'dnc' : 'recently-messaged',
      details: blockState.details || blockState.reason,
    };
  }

  const probe = await probeComposer(page);
  observe('composer_' + probe.state);
  const composer = { hasTextArea: !!probe.handle };

  let hasPremade = false;
  for (const sel of [...SELECTORS.premadeCardItem, SELECTORS.chatStarterButton]) {
    try {
      const handles = await page.$$(sel);
      for (const h of handles) {
        if (await h.isVisible().catch(() => false)) { hasPremade = true; break; }
      }
      if (hasPremade) break;
    } catch { /* selector not valid in this context */ }
  }

  logger.info(`[SMS_LINE_COMPOSE_PROBE] ctx=${contextLabel} textArea=${composer.hasTextArea} premade=${hasPremade}`);

  if (!composer.hasTextArea && !hasPremade) {
    return { state: 'no-compose', details: 'no text area and no premade message option' };
  }
  return { state: 'eligible', details: composer.hasTextArea ? 'text-area' : 'premade' };
}

// Use the same known inputs for detection, filling and refresh. A message
// wrapper, search field or unrelated notes textarea isn't an SMS composer.
const COMPOSER_SELECTORS = [
  '#message-input', ...SELECTORS.messageInput.split(', '),
  'textarea[placeholder*="reply" i]', 'input[placeholder*="message" i]',
];

async function probeComposer(page, selectors = COMPOSER_SELECTORS) {
  let state = 'missing';
  let unreadable = false;
  for (const selector of selectors) {
    const handles = await page.$$(selector).catch(() => { unreadable = true; return []; });
    for (const handle of handles) {
      const result = await readState(handle, 'composer');
      if (result === 'ready') return { handle, selector, state: result };
      if (result === 'disabled' || state === 'missing') state = result;
    }
  }
  return { state, unreadable };
}

// Bind the new conversation to the selected line wherever Statflo exposes
// recipient attributes. Never let conflicting metadata through to a fill.
async function readSmsDestination(page, element) {
  return element.evaluate((el, url) => {
    if (!el.isConnected) return null;
    const attr = name => el.closest('[' + name + ']')?.getAttribute(name) || '';
    const numbers = ['data-phone', 'data-number', 'data-phone-number', 'data-to']
      .map(attr).filter(Boolean).map(v => v.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''));
    if (new Set(numbers).size > 1) return null;
    const account = attr('data-account-id'), contact = attr('data-contact-id'), number = numbers[0] || '';
    return {
      url: el.ownerDocument.location?.href || url,
      account, contact, number,
      required: { account: !!account, contact: !!contact, number: !!number },
    };
  }, page.url()).catch(() => null);
}

function sameSmsContact(a, b) {
  if (!a || !b) return false;
  const aRoute = smsRouteAccount(a.url), bRoute = smsRouteAccount(b.url);
  const account = a.account || aRoute, other = b.account || bRoute;
  if ((aRoute && a.account && aRoute !== a.account) || (bRoute && b.account && bRoute !== b.account) ||
      (account && other && account !== other) || (a.contact && b.contact && a.contact !== b.contact)) return false;
  return !!((account && account === other) || (a.contact && a.contact === b.contact));
}

async function verifySmsReply(page, element, target) {
  const actual = await readSmsDestination(page, element);
  if (!actual) return false;
  const { profile, key, ambiguous } = target;
  if (!sameSmsContact(profile, actual) ||
      (actual.number && !ambiguous && key !== 'tel:' + actual.number)) return false;
  target.destination = {
    ...actual, account: actual.account || smsRouteAccount(actual.url) || profile.account, contact: actual.contact || profile.contact,
    number: actual.number || (ambiguous ? '' : key.slice(4)),
  };
  return true;
}

// Notices are an explicit stop signal, not a successful composer open. Do not
// classify historic message text, labels on other SMS rows or the account body.
async function smsNoticeKind(page, fallback = '') {
  return page.evaluate(inspectSend, 'notice').catch(() => fallback);
}

async function waitForComposerAfterSmsLineClick(page, timeoutMs = 13000, target) {
  let lastState = 'missing';
  logger.info('[SMS_LINE_STRONG_COMPOSER_WAIT_START]');
  let deadline = Date.now() + timeoutMs;
  let extended = false;
  const firstContact = [...SELECTORS.premadeCardItem, SELECTORS.chatStarterButton];
  while (true) {
    if (page.isClosed()) return { found: false, reason: 'page-closed' };
    const kind = await smsNoticeKind(page);
    if (kind) {
      observe('sms_' + kind);
      return {
        found: false, reason: kind, blockedByRecentContact: kind === 'dnc' || kind === 'cooldown',
        blockKind: kind, blockDetails: 'visible restriction',
      };
    }

    const field = await probeComposer(page);
    lastState = field.state;
    let element = field.handle;
    if (!element) {
      for (const selector of firstContact) {
        const candidates = await page.$$(selector).catch(() => []);
        for (const el of candidates) {
          if (await el.isVisible().catch(() => false)) { element = el; break; }
        }
        if (element) break;
      }
    }
    if (element) {
      if (target && !await verifySmsReply(page, element, target)) {
        observe('sms_identity_changed');
        return { found: false, reason: 'identity-changed' };
      }
      if (extended) observe('composer_late');
      observe('composer_ready');
      logger.info(field.handle ? '[SMS_LINE_COMPOSER_FOUND]' : '[SMS_LINE_FIRST_CONTACT_DETECTED]');
      return { found: true, element, selector: field.selector, type: field.handle ? 'textarea' : 'firstContact' };
    }

    if (Date.now() >= deadline) {
      if (extended) break;
      const loading = await page.evaluate(() =>
        document.readyState === 'loading' || Array.from(document.querySelectorAll(
          '[aria-busy="true"], [role="progressbar"], [data-testid*="loading"]'
        )).some(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible')
      ).catch(() => false);
      if (!loading && lastState !== 'disabled') break;
      extended = true;
      observe('composer_extended');
      deadline = Date.now() + 4000;
    }
    await page.waitForTimeout(200);
  }

  observe('composer_' + lastState);
  observe('composer_timeout');
  observe('sms_no_composer');
  logger.warn('[SMS_LINE_COMPOSER_TIMEOUT] dispatched without a composer or restriction');
  await recordPageStructure(page, 'waitForComposerAfterSmsLineClick');
  return { found: false, reason: 'timeout', blockedByRecentContact: false, blockKind: 'none' };
}

// A bare /accounts or /t/conversations route is shared between clients. It
// cannot establish ownership, nor is it a safe target for direct recovery.
function smsRouteAccount(href) {
  try {
    const url = new URL(href);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
    if (config.accountsUrl && url.origin !== new URL(config.accountsUrl).origin) return '';
    // The status-list client href is also /accounts?client=<id>. Never accept
    // the same parameter from a shared conversation URL or a different origin.
    if (config.accountsUrl && url.pathname === '/accounts' && !url.hash && url.searchParams.size === 1) {
      const client = url.searchParams.get('client');
      if (client && /^[a-z0-9_-]{1,128}$/i.test(client)) return client;
    }
    return url.pathname.match(/\/accounts\/([^/]+)(?:\/|$)/i)?.[1] ||
      url.searchParams.get('account_id') || url.searchParams.get('accountId') || '';
  } catch { return ''; }
}

function sameSmsProfile(a, b) {
  return !!a && !!b && a.url === b.url && a.account === b.account && a.contact === b.contact;
}

function bindSmsProfile(lines, intent, cardTarget) {
  const profile = lines[0]?.profile;
  const route = smsRouteAccount(profile?.url);
  const intentRoute = smsRouteAccount(intent?.url);
  const expected = intent?.account || intentRoute;
  if (!profile || !(route || profile.account || profile.contact) ||
      ((cardTarget?.account || cardTarget?.contact) && !sameSmsContact(cardTarget, profile)) ||
      (intentRoute && intent.account && intentRoute !== intent.account) ||
      (route && profile.account && route !== profile.account) ||
      (expected && expected !== (profile.account || route)) ||
      (intent?.contact && intent.contact !== profile.contact) ||
      lines.some(line => !sameSmsProfile(profile, line.profile))) {
    if (lines.length) observe('sms_identity_changed');
    return null;
  }
  return { profile, keys: new Set(lines.filter(l => !l.ambiguous).map(l => l.key)) };
}

// Verify the profile on *every* requery. Never recover by clicking an unrelated
// breadcrumb, an index or the first account that happens to expose SMS controls.
async function restoredSmsControls(page, binding) {
  if (!binding?.keys.size || binding.invalid) return [];
  const handles = await querySmsLinesGlobally(page);
  if (handles.some(h => !sameSmsProfile(binding.profile, smsSnapshots.get(h)?.profile))) {
    binding.invalid = true;
    observe('sms_identity_changed');
    return [];
  }
  // Leave duplicates intact until keySmsLineHandles marks both ambiguous.
  const retained = handles.filter(h => binding.keys.has(smsSnapshots.get(h)?.key));
  if (retained.length < handles.length) observe('sms_identity_changed');
  return retained;
}

async function restoredFirstSmsLines(page, initialLines, clientProfileUrl) {
  const binding = bindSmsProfile(initialLines, { url: clientProfileUrl });
  return keySmsLineHandles(await restoredSmsControls(page, binding));
}

async function restoreProfileAndRequerySmsLines(page, binding, dispatched = true) {
  if (!binding?.keys.size || page.isClosed()) return [];
  logger.info('[SMS_LINE_PROFILE_RESTORE_START]');
  try {
    // An unactionable control never opened a conversation. Going back in that
    // case can take us to a different client or an unrelated list altogether.
    if (dispatched) {
      await page.goBack({ timeout: 4000, waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(500);
    }
    const buttons = await restoredSmsControls(page, binding);
    if (buttons.length) logger.info('[SMS_LINE_PROFILE_RESTORE_SUCCESS]');
    return buttons;
  } catch {
    logger.warn('[SMS_LINE_PROFILE_RESTORE_FAILED]');
    return [];
  }
}

/**
 * Only open the same SMS line we inspected. A stale selector or an overlay
 * must not fall through to a blind coordinate click.
 */
async function clickSmsButton(page, btn, target = {}, clientProfileUrl) {
  const selected = smsSnapshots.get(btn);
  const profile = selected?.profile;
  const account = smsRouteAccount(clientProfileUrl) || profile?.account || smsRouteAccount(profile?.url);
  if (!profile || (account && [profile.account, smsRouteAccount(profile.url)].some(id => id && id !== account))) {
    throw new SendTargetChangedError();
  }
  await openSmsControl(page, btn, false, true);
  logger.info('Clicked SMS line button');
  // A profile may route into a conversation. Only trust controls newly
  // exposed by this exact SMS click. Bind the live URL at chooser/readiness.
  target.destination = {
    account, contact: profile.contact, line: selected.line, number: selected.key?.slice(4) || '', smsToken: selected.token,
  };
  return waitForFirstAttemptMessageUiReady(page, target.destination);
}

/**
 * Click the first enabled SMS button currently visible on the page.
 * Kept for backward compatibility; delegates to getEnabledSmsButtons + clickSmsButton.
 */
async function clickActiveSmsButton(page) {
  const enabled = await getEnabledSmsLines(page);
  if (!enabled.length) {
    throw new Error('All SMS buttons disabled — should have been caught by inspectLines()');
  }
  return clickSmsButton(page, enabled[0].handle);
}

// ─── 1st Attempt message-UI readiness ────────────────────────────────────────

/**
 * Signals that indicate the message/composer panel has loaded after an SMS click.
 * Checked in priority order — first match wins.
 *
 * Strong signals (chat UI fully mounted):
 *   chatStarter, premadeCards, draftField, textarea, sendArea
 *
 * Early/transitional signals (panel mounted, content still loading):
 *   composerRegion — the composer wrapper div that appears before content renders
 *   inlineField    — the inline-field container (parent of contenteditable)
 *   chatPanel      — any data-testid containing "chat" or "conversation"
 *
 * Each entry: { signal: string, selector: string }
 */
const MESSAGE_UI_SIGNALS = [
  // Strong signals — full UI mounted (top premade checked first — strict priority)
  { signal: 'premadeCards',   selector: SELECTORS.premadeCardItem[0] },
  { signal: 'premadeCards',   selector: SELECTORS.premadeCardItem[1] },
  { signal: 'chatStarter',    selector: SELECTORS.chatStarterButton },
  { signal: 'draftField',     selector: SELECTORS.draftField },
  { signal: 'textarea',       selector: 'textarea#message-input' },
  { signal: 'textarea',       selector: 'textarea[placeholder="Write a message"]' },
  { signal: 'sendArea',       selector: SELECTORS.sendButton },
  // Early/transitional — panel mounted, content still loading
  { signal: 'inlineField',    selector: '[data-testid="inline-field"]' },
  { signal: 'composerRegion', selector: '[data-testid="message-compose"]' },
  { signal: 'composerRegion', selector: '[data-testid="compose-area"]' },
  { signal: 'chatPanel',      selector: '[data-testid="chat-view"]' },
  { signal: 'chatPanel',      selector: '[data-testid="conversation-panel"]' },
];

/**
 * Wait for any message-UI signal to appear after clicking an SMS line button.
 *
 * Three-stage strategy:
 *   Stage A — quick:    1500 ms, every 150 ms. Common case.
 *   Stage B — extended: 4000 ms, every 250 ms. Slow SPAs.
 *   Stage C — final:    3500 ms, every 300 ms. Occasional very slow loads.
 *   Hard timeout:       9000 ms total.
 *
 * Returns the signal name so the caller can skip redundant re-detection.
 * Throws on hard timeout. Never "proceeds anyway".
 */
async function waitForFirstAttemptMessageUiReady(page, destination) {
  // Extended timeouts — 15 s total gives Statflo more room on slow loads.
  const STAGE_A_MS  = 2000;  const STAGE_A_INT = 150;
  const STAGE_B_MS  = 6000;  const STAGE_B_INT = 250;
  const STAGE_C_MS  = 7000;  const STAGE_C_INT = 300;

  const HOLD_ON_PATTERNS = [
    'hey, hold on',
    'hold on',
    'waiting for a reply',
    'before you send more messages',
    'best results by waiting',
  ];

  const check = async () => {
    if (!isPageAlive(page)) return 'pageClosed';

    // PRIORITY 1: hold-on / wait-for-reply block — exit immediately, no send.
    stopRestrictedLine(await smsNoticeKind(page));
    try {
      const blocked = await page.evaluate((patterns) => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
        let node;
        while ((node = walker.nextNode())) {
          const t = node.textContent.toLowerCase();
          if (!patterns.some(p => t.includes(p))) continue;
          const el = node.parentElement;
          const visible = el && el.getClientRects().length && !el.closest('[hidden], [aria-hidden="true"]') &&
            el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false;
          if (!visible) return 'hold_hidden';
          return el.closest('[role="alert"], [role="dialog"], [aria-live]') ? 'hold_notice' : 'hold_unscoped';
        }
        return false;
      }, HOLD_ON_PATTERNS);
      if (blocked) {
        // Keep the existing conservative block; report how strong the signal was.
        observe(blocked);
        return 'holdOn';
      }
    } catch { /* non-fatal */ }

    // A stale editor must not redirect a premade or Chat Starter selection.
    const signal = await page.evaluate(inspectSend, {
      destination, probeOnly: true,
      entry: { premadeCards: SELECTORS.premadeCardItem.join(', '), chatStarter: SELECTORS.chatStarterButton },
    }).catch(() => null);
    stopRestrictedLine(signal);
    if (signal === 'premadeCards' || signal === 'chatStarter') return signal;
    if (signal === 'ready') return 'sendEnabled';

    // PRIORITY 3: Normal UI signals (premade cards, Chat Starter, textarea, etc.)
    for (const { signal, selector } of MESSAGE_UI_SIGNALS) {
      if (!selector) continue;
      try {
        const el = await page.$(selector);
        if (el && await el.isVisible().catch(() => false)) return signal;
      } catch { /* invalid selector — skip */ }
    }
    return null;
  };

  logger.info('[FIRST_ATTEMPT_UI_WAIT_START] waiting for 1st Attempt message UI after SMS click');

  // Stage A — quick
  const stageAEnd = Date.now() + STAGE_A_MS;
  while (Date.now() < stageAEnd) {
    const found = await check();
    if (found) {
      logger.info(`[FIRST_ATTEMPT_UI_WAIT_SIGNAL] signal=${found}`);
      logger.info(`1st Attempt message UI ready via: ${found}`);
      return found;
    }
    await page.waitForTimeout(STAGE_A_INT);
  }

  // Stage B — extended
  logger.info('Message UI quick-check not ready — extending wait');
  const stageBEnd = Date.now() + STAGE_B_MS;
  while (Date.now() < stageBEnd) {
    const found = await check();
    if (found) {
      logger.info(`[FIRST_ATTEMPT_UI_WAIT_SIGNAL] signal=${found}`);
      logger.info(`1st Attempt message UI ready via: ${found}`);
      return found;
    }
    await page.waitForTimeout(STAGE_B_INT);
  }

  // Stage C — final push
  logger.info('Message UI still loading after SMS click — continuing extended wait');
  const stageCEnd = Date.now() + STAGE_C_MS;
  while (Date.now() < stageCEnd) {
    const found = await check();
    if (found) {
      logger.info(`[FIRST_ATTEMPT_UI_WAIT_SIGNAL] signal=${found}`);
      logger.info(`1st Attempt message UI ready via: ${found}`);
      return found;
    }
    await page.waitForTimeout(STAGE_C_INT);
  }

  // Hard timeout
  observe('composer_timeout');
  await recordPageStructure(page, 'waitForFirstAttemptMessageUiReady');
  const totalMs = STAGE_A_MS + STAGE_B_MS + STAGE_C_MS;
  throw new Error(
    `1st Attempt message UI did not load after ${totalMs} ms — ` +
    'no hold-on block, Send, Chat Starter, premade cards, textarea, or compose region appeared.'
  );
}

// ─── Chat / compose area ─────────────────────────────────────────────────────

/**
 * Returns true if a Send button is present and not disabled.
 * Checks multiple selectors in priority order so that premade-card and
 * first-contact flows (where .primary may not yet be applied) are not missed.
 */
async function isSendEnabled(page, destination) {
  const state = await page.evaluate(inspectSend, destination ? { destination, probeOnly: true } : false).catch(() => null);
  stopRestrictedLine(state);
  return state === 'ready';
}

// ─── 1st Attempt flow helpers ─────────────────────────────────────────────────

/**
 * Briefly highlight an element with a red outline so SMS line targets are
 * visible in screen recordings / debugging. Non-fatal — never throws.
 */
async function highlightClickTarget(page, element, durationMs = 500) {
  try {
    await page.evaluate((el, ms) => {
      const orig = el.style.cssText;
      el.style.outline = '3px solid #ef4444';
      el.style.boxShadow = '0 0 0 4px rgba(239,68,68,0.4)';
      setTimeout(() => { el.style.cssText = orig; }, ms);
    }, element, durationMs);
  } catch { /* visual-only — swallow */ }
}

/**
 * Poll for Send enabled. Returns true if Send becomes enabled within timeoutMs.
 */
async function pollSendEnabled(page, timeoutMs = 4000, intervalMs = 150, target, intermediate = false) {
  const probe = target?.wizard || target?.destination
    ? { wizard: target.wizard, destination: target.destination, probeOnly: true } : false;
  const deadline = Date.now() + timeoutMs;
  let state;
  while (Date.now() < deadline) {
    state = await page.evaluate(inspectSend, probe).catch(() => null);
    stopRestrictedLine(state);
    if (state === 'scope-lost' || (state === 'draft_changed' && !intermediate)) {
      observe(state === 'scope-lost' ? 'send_scope_lost' : 'send_draft_changed');
      throw new SendTargetChangedError();
    }
    if (state === 'ready') return true;
    if (state === 'multiple_editors' || state === 'multiple_buttons') {
      if (target) {
        await recordPageStructure(page, target.stage || 'clickSend');
        throw new SendConflictError(state);
      }
      break;
    }
    await page.waitForTimeout(intervalMs);
  }
  observe('send_' + (state || 'missing'));
  return false;
}

/**
 * Re-fire richer keyboard/input events on the current composer value.
 *
 * Some embedded Statflo builds visibly accept textarea.value changes but do not
 * flip the Send button enabled until they observe a fuller typing-like event
 * sequence. This helper preserves the exact final text, emits beforeinput/input
 * plus keydown/keypress/keyup for each character, and lets the caller re-check
 * Send without ever clicking it optimistically.
 */
async function refreshComposerInputSignals(page, selector, messageText) {
  if (!messageText || !String(messageText).trim()) return false;
  // Textarea values normalize Windows CRLF to LF. Change no other characters.
  messageText = String(messageText).replace(/\r\n?/g, '\n');
  try {
    const selectors = Array.isArray(selector) ? selector : [...new Set([selector, ...COMPOSER_SELECTORS].filter(Boolean))];
    const { handle: composer, selector: matchedSelector, state } = await probeComposer(page, selectors);
    if (!composer) {
      observe('composer_' + state);
      return false;
    }

    await composer.evaluate(function refreshComposer(el, text) {
      const isTextArea = el.tagName === 'TEXTAREA';
      const isInput = el.tagName === 'INPUT';
      const isEditable = el.isContentEditable;
      const textProto = window.HTMLTextAreaElement.prototype;
      const inputProto = window.HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(isTextArea ? textProto : inputProto, 'value')?.set;
      const setValue = (next) => {
        if (isEditable) {
          el.textContent = next;
          return;
        }
        if (nativeSetter) nativeSetter.call(el, next);
        else el.value = next;
      };
      const emit = (event) => el.dispatchEvent(event);
      const fireInput = (type, data = null) => {
        try {
          emit(new InputEvent(type, { bubbles: true, data, inputType: 'insertText' }));
        } catch {
          emit(new Event(type, { bubbles: true }));
        }
      };

      el.focus();
      setValue('');
      fireInput('input');
      emit(new Event('change', { bubbles: true }));

      let current = '';
      for (const ch of String(text)) {
        emit(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
        fireInput('beforeinput', ch);
        current += ch;
        setValue(current);
        fireInput('input', ch);
        emit(new KeyboardEvent('keypress', { key: ch, bubbles: true }));
        emit(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
      }

      emit(new Event('change', { bubbles: true }));
      if (!isEditable && typeof el.selectionStart === 'number' && typeof el.setSelectionRange === 'function') {
        el.setSelectionRange(current.length, current.length);
      }
    }, messageText);
    const finalValue = await composer.evaluate(el => {
      if (el.isContentEditable) return el.textContent || '';
      return el.value || el.textContent || '';
    });
    if (finalValue !== String(messageText)) {
      logger.warn(`[COMPOSER_SIGNAL_REFRESH_MISMATCH] selector=${matchedSelector ?? selector} expectedLen=${String(messageText).length} actualLen=${finalValue.length}`);
      return false;
    }
    return true;
  } catch (err) {
    logger.warn(`[COMPOSER_SIGNAL_REFRESH_FAILED] selector=${selector} error=${err.message}`);
    return false;
  }
}

async function findReadyControl(page, selectors) {
  for (const selector of selectors) {
    for (const handle of await page.$$(selector).catch(() => [])) {
      if (await readState(handle, 'action') === 'ready') return handle;
    }
  }
  return null;
}

// Navigation and wizard controls only. Send and SMS selection have stricter
// identity and draft checks of their own.
async function activateControl(handle) {
  if (!handle) return false;
  await handle.scrollIntoViewIfNeeded();
  return (await readState(handle, 'activate')) === 'ready';
}

// Scope and activate without selector/index handles. A wizard gets one
// renderer-local binding from the chooser through Next, readiness and Send.
let chooserSequence = 0;
async function selectInConversation(page, target, action, selector, waitMs = 1000) {
  const opening = action === 'starter' || action === 'top';
  const wizard = opening ? String(++chooserSequence) : target.wizard;
  const deadline = Date.now() + waitMs;
  do {
    const state = await page.evaluate(inspectSend, {
      action, wizard, probeOnly: true, selector, destination: target.destination,
      alternative: action === 'top' ? SELECTORS.chatStarterButton :
        action === 'starter' ? SELECTORS.premadeCardItem.join(', ') : undefined,
    }).catch(() => null);
    if (state === 'activated') {
      target.wizard = wizard;
      return true;
    }
    stopRestrictedLine(state);
    if (state === 'scope_ambiguous') throw new SendConflictError(state);
    if (!state || state === 'scope-lost') {
      observe('send_scope_lost');
      throw new SendTargetChangedError();
    }
    if (action === 'top' && state === 'missing') return false;
    await page.waitForTimeout(100);
  } while (Date.now() < deadline);
  return false;
}

async function runTopPremadeFlow(page, target = {}) {
  target.stage = 'runTopPremadeFlow';
  if (!await selectInConversation(page, target, 'top', SELECTORS.premadeCardItem.join(', '))) {
    logger.warn('[PREMADE_FLOW_FAILED] no usable premade card found');
    return false;
  }
  logger.info('[PREMADE_CLICKED]');
  // Observe delayed insertion. Never replay a selection into a remounted UI.
  if (await pollSendEnabled(page, 11000, 150, target)) {
    logger.info('[PREMADE_FLOW_CONFIRMED]');
    return true;
  }
  logger.warn('[PREMADE_FLOW_FAILED] selected draft and Send were not verified');
  await recordPageStructure(page, 'runTopPremadeFlow');
  return false;
}

async function runBottomChatStarterFlow(page, target = {}) {
  if (!await selectInConversation(page, target, 'starter', SELECTORS.chatStarterButton, 5000)) return false;
  return completeChatStarter(page, target);
}

async function completeChatStarter(page, target) {
  target.stage = 'completeChatStarter';
  await quickSettle(page, 600);
  // A previous draft can still be on screen while the wizard awaits Next.
  // It cannot authorize a Send, but the same verified wizard can advance.
  if (await pollSendEnabled(page, 800, 150, target, true)) {
    logger.info('[BOTTOM_PREMADE_FLOW_CONFIRMED] path=immediate');
    return true;
  }
  if (await selectInConversation(page, target, 'item', SELECTORS.premadeItem, 1500)) {
    if (await pollSendEnabled(page, 1600, 150, target, true)) {
      logger.info('[BOTTOM_PREMADE_FLOW_CONFIRMED] path=item-click');
      return true;
    }
  }
  if (await selectInConversation(page, target, 'next', SELECTORS.chatStarterNextButton, 2000)) {
    if (await pollSendEnabled(page, 4000, 150, target)) {
      logger.info('[BOTTOM_PREMADE_FLOW_CONFIRMED] path=next-click');
      return true;
    }
  }
  await recordPageStructure(page, 'completeChatStarter');
  return false;
}

/**
 * Everyone Mode first-contact send helper.
 *
 * When waitForComposerAfterSmsLineClick returns type='firstContact', the UI is
 * showing a premade-card chooser or Chat Starter wizard instead of a textarea.
 * runTopPremadeFlow / runBottomChatStarterFlow only get Send READY — they do not
 * click Send or confirm delivery.  This helper wraps both flows and completes the
 * full send cycle: option click → poll send enabled → clickSend → delivery confirm.
 *
 * Returns false before dispatch if the picker never became ready. Once
 * clicked, missing confirmation must stop the walk to prevent a second send.
 */
async function sendFirstContactPremadeInEveryoneMode(page, clientNum, lineDisplay, destination) {
  logger.info(`[EVERYONE_FIRST_CONTACT_FLOW_START] client=${clientNum} line=${lineDisplay}`);

  const premadeTarget = { destination };
  let optionClicked = false;

  try {
    const premadeOk = await runTopPremadeFlow(page, premadeTarget);
    if (premadeOk) {
      optionClicked = true;
      logger.info(`[EVERYONE_FIRST_CONTACT_OPTION_CLICKED] client=${clientNum} line=${lineDisplay} method=premade`);
    }
  } catch (err) { if (err.isLineRestriction || err.isDraftChanged || err.isSendConflict) throw err; }

  if (!optionClicked && !premadeTarget.wizard) {
    try {
      const chatOk = await runBottomChatStarterFlow(page, premadeTarget);
      if (chatOk) {
        optionClicked = true;
        logger.info(`[EVERYONE_FIRST_CONTACT_OPTION_CLICKED] client=${clientNum} line=${lineDisplay} method=chatStarter`);
      }
    } catch (err) { if (err.isLineRestriction || err.isDraftChanged || err.isSendConflict) throw err; }
  }

  if (!optionClicked) {
    logger.warn(`[EVERYONE_FIRST_CONTACT_SEND_FAILED] client=${clientNum} line=${lineDisplay} reason=no-option-clicked`);
    return false;
  }

  const sendReady = await pollSendEnabled(page, 5000, 150, premadeTarget);
  if (!sendReady) {
    await recordPageStructure(page, 'sendFirstContactPremadeInEveryoneMode');
    logger.warn(`[EVERYONE_FIRST_CONTACT_SEND_FAILED] client=${clientNum} line=${lineDisplay} reason=send-not-enabled`);
    return false;
  }
  logger.info(`[EVERYONE_FIRST_CONTACT_SEND_READY] client=${clientNum} line=${lineDisplay}`);

  await clickSend(page, undefined, premadeTarget, destination);
  logger.info(`[EVERYONE_FIRST_CONTACT_SEND_CLICKED] client=${clientNum} line=${lineDisplay}`);

  const confirmed = await waitForMessageDeliveryConfirmation(page, 10000);
  if (confirmed) {
    logger.success(`[EVERYONE_FIRST_CONTACT_SENT] client=${clientNum} line=${lineDisplay}`);
    logger.info(`[SMS_SENT] mode=everyone-first-contact`);
    return true;
  }

  logger.warn(`[EVERYONE_FIRST_CONTACT_SEND_FAILED] client=${clientNum} line=${lineDisplay} reason=not-confirmed`);
  throw new UncertainSendError();
}


// ─── 1st Attempt: branching wrapper ──────────────────────────────────────────

/**
 * Strict-priority entry point for 1st Attempt flows.
 *
 * Priority:
 *   1. Top premade cards (div.rounded-2xl.bg-blue-100) — runTopPremadeFlow()
 *   2. Bottom Chat Starter wizard — runBottomChatStarterFlow()
 *   3. Throw — caller's SMS-line loop will try the next available line
 *
 * No custom-text fallback. If both UI flows fail on this SMS line, the line is
 * exhausted and the caller moves to the next SMS line on the same client.
 */
async function runFirstAttemptFlow(page, readySignal, premadeTarget, destination) {
  if (destination) premadeTarget.destination = destination;
  logger.info(`[PLATFORM_SHARED_FLOW] platform=${process.platform} attempt=1st engine=runFirstAttemptFlow signal=${readySignal}`);

  // ── PRIORITY 0: page closed ───────────────────────────────────────────────
  if (readySignal === 'pageClosed' || !isPageAlive(page)) {
    logger.warn('[USER_CLOSED_BROWSER_GRACEFUL_STOP] browser closed before 1st Attempt flow');
    throw new Error('Target page, context or browser has been closed');
  }

  // ── PRIORITY 1: hold-on / cooldown block ──────────────────────────────────
  if (readySignal === 'holdOn') {
    logger.warn('[FIRST_ATTEMPT_HOLD_ON_DETECTED] hold-on/cooldown block detected — skipping line');
    throw new HoldOnBlockError();
  }

  // ── PRIORITY 2: Send already enabled ─────────────────────────────────────
  if (readySignal === 'sendEnabled' || readySignal === 'sendArea') {
    logger.info('[FIRST_ATTEMPT_SEND_ALREADY_READY] Send already enabled — skipping premade/Chat Starter');
    const sendReady = readySignal === 'sendEnabled' || await pollSendEnabled(page, 1500, 150, premadeTarget);
    if (sendReady) {
      logger.info('[FIRST_ATTEMPT_DIRECT_SEND] proceeding to click Send immediately');
      logger.info('[FIRST_ATTEMPT_FLOW_CONFIRMED] path=sendAreaReady');
      return 'sendAreaReady';
    }
    logger.info('[FIRST_ATTEMPT_SEND_AREA_NOT_READY] Send not yet enabled — falling through to premade/Chat Starter');
    // Fall through
  }

  // ── PRIORITY 3: top premade cards ─────────────────────────────────────────
  let topCardsExist = readySignal === 'premadeCards';
  if (!topCardsExist && readySignal !== 'chatStarter') {
    for (const sel of SELECTORS.premadeCardItem) {
      try {
        const handles = await page.$$(sel);
        for (const h of handles) {
          if (await h.isVisible().catch(() => false)) { topCardsExist = true; break; }
        }
        if (topCardsExist) break;
      } catch { /* invalid selector */ }
    }
  }

  if (topCardsExist) {
    logger.info('1st Attempt: top premade flow');
    const ok = await runTopPremadeFlow(page, premadeTarget);
    logger.info(`[PREMADE_SHARED_RESULT] platform=${process.platform} result=${ok ? 'confirmed' : 'failed'}`);
    if (ok) return 'topPremade';
    if (premadeTarget.wizard) throw new Error('1st Attempt: top premade flow failed — SMS line unusable');
  }

  // ── PRIORITY 4: bottom Chat Starter wizard ────────────────────────────────
  const chatStarterEl = await page.$(SELECTORS.chatStarterButton);
  const chatStarterVisible = chatStarterEl
    ? await chatStarterEl.isVisible().catch(() => false)
    : false;

  if (chatStarterVisible || readySignal === 'chatStarter') {
    logger.info('1st Attempt: bottom Chat Starter flow');
    const ok = await runBottomChatStarterFlow(page, premadeTarget);
    if (ok) return 'bottomChatStarter';
    throw new Error('1st Attempt: Chat Starter flow failed — SMS line unusable');
  }

  throw new Error(
    `1st Attempt: no usable UI found (signal="${readySignal}") — SMS line unusable.\n` +
    `Premade card selectors: ${SELECTORS.premadeCardItem.join(', ')}\n` +
    `Chat Starter selector: ${SELECTORS.chatStarterButton}`
  );
}

/**
 * Ensure the compose area is open for text / premade modes (2nd & 3rd Attempt).
 *
 * Does NOT click Next — that is exclusively handled by runFirstAttemptChatFlow.
 *
 *   1. If the draft field is already present → done.
 *   2. If Chat Starter button is visible → click it to open the compose area.
 */
async function ensureChatOpen(page) {
  await spaSettle(page);

  // If the compose area is already available, nothing to do.
  if (await findFirst(page, SELECTORS.draftField, 2000)) {
    logger.debug('Draft field already present — compose area ready');
    return;
  }

  // If Chat Starter is present, click it to surface the compose area.
  const chatStarter = await findFirst(page, SELECTORS.chatStarterButton, 5000);
  if (chatStarter) {
    logger.info('Chat Starter found — clicking to open compose area');
    await chatStarter.scrollIntoViewIfNeeded();
    await chatStarter.click();
    await spaSettle(page);
  } else {
    logger.debug('Chat Starter not present — compose area should already be accessible');
  }
}

// ─── Premade message flow ─────────────────────────────────────────────────────

async function openPremadePanel(page) {
  const alreadyVisible = await findFirst(page, SELECTORS.premadeItem, 2000);
  if (alreadyVisible) {
    logger.debug('Premade messages already visible');
    return;
  }

  logger.info('Opening premade messages panel…');
  const openBtn = await findFirst(page, SELECTORS.premadeOpenButton, 5000);
  if (!openBtn) {
    throw new Error(
      'Could not find button to open premade messages panel.\n' +
      'TODO: update SELECTORS.premadeOpenButton in src/selectors.js'
    );
  }
  await openBtn.scrollIntoViewIfNeeded();
  await openBtn.click();
  await spaSettle(page);
  await page.waitForSelector(SELECTORS.premadeItem, { state: 'visible', timeout: config.defaultTimeout });
}

/**
 * Select the configured premade message.
 *
 * Strategy:
 *   1. If premadeKeyword is set, scan visible items for text containing the keyword.
 *   2. Fall back to premadeIndex (0-based).
 *   3. If target is not visible, click the "next" arrow (up to 5 times).
 */
async function selectPremadeMessage(page, listConfig) {
  const keyword = listConfig.premadeKeyword;
  const index   = listConfig.premadeIndex;

  logger.info('Selecting premade message', { keyword, index });

  const getItems = () => page.$$(SELECTORS.premadeItem);

  // ── Keyword-based selection ───────────────────────────────────────────────
  if (keyword) {
    for (let arrowClicks = 0; arrowClicks <= 5; arrowClicks++) {
      const items = await getItems();
      for (const item of items) {
        const text = await item.textContent().catch(() => '');
        if (text.toLowerCase().includes(keyword.toLowerCase())) {
          logger.info(`Premade message matched keyword "${keyword}"`);
          await item.scrollIntoViewIfNeeded();
          await item.click();
          return;
        }
      }
      const nextArrow = await findFirst(page, SELECTORS.premadeNextArrow, 1500);
      if (!nextArrow) break;
      logger.debug('Premade next arrow clicked');
      await nextArrow.click();
      await page.waitForTimeout(600);
    }
    logger.warn(`Keyword "${keyword}" not found — falling back to index ${index}`);
  }

  // ── Index-based selection ─────────────────────────────────────────────────
  for (let arrowClicks = 0; arrowClicks <= 5; arrowClicks++) {
    const items = await getItems();
    if (index < items.length) {
      logger.info(`Selecting premade message at index ${index}`);
      await items[index].scrollIntoViewIfNeeded();
      await items[index].click();
      return;
    }
    const nextArrow = await findFirst(page, SELECTORS.premadeNextArrow, 1500);
    if (!nextArrow) {
      throw new Error(
        `Premade message index ${index} not found (only ${items.length} visible) ` +
        `and no "next" arrow available.`
      );
    }
    await nextArrow.click();
    await page.waitForTimeout(600);
  }

  throw new Error(`Could not select premade message. keyword="${keyword}", index=${index}`);
}

// ─── Direct text mode ────────────────────────────────────────────────────────

/**
 * Type (or fill) exact message text directly into the compose box.
 * Used when messageMode === 'text'.
 *
 * Playwright's fill() replaces the entire content of the field reliably.
 * For contenteditable divs it falls back to triple-click + type.
 */
async function typeDirectMessage(page, text, input) {
  if (!text || text.trim().length === 0) {
    throw new Error(
      'Message text is empty in config.\n' +
      'TODO: Fill in config.lists["<list>"].text before running in live mode.'
    );
  }

  logger.info('Typing direct message text…', { length: text.length });
  if (await readState(input, 'composer') !== 'ready') throw new DncFallbackNeeded();

  await input.scrollIntoViewIfNeeded();
  await input.click();

  // Determine element type and fill accordingly
  const tag = await input.evaluate(el => el.tagName.toLowerCase());
  const isContentEditable = await input.evaluate(el => el.isContentEditable);

  if (tag === 'textarea' || tag === 'input') {
    await input.fill(text);
  } else if (isContentEditable) {
    if (!await refreshComposerInputSignals(page, SELECTORS.draftField, text)) throw new DncFallbackNeeded();
  } else {
    // Fallback: fill (works for most cases)
    await input.fill(text);
  }

  logger.debug('Direct message text entered');
}

// ─── Message input verification ──────────────────────────────────────────────

async function verifyMessagePopulated(page) {
  const input = await findFirst(page, SELECTORS.messageInput, 4000);
  if (!input) {
    logger.warn('Message input not found — cannot verify content');
    return false;
  }
  const value = await input.evaluate(el => {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value;
    return el.textContent || el.innerText || '';
  });
  if (!value || value.trim().length === 0) {
    logger.warn('Message input appears empty');
    return false;
  }
  logger.debug('Message input confirmed populated', { length: value.length });
  return true;
}

// ─── Send ────────────────────────────────────────────────────────────────────

async function clickSend(page, expectedText, premadeTarget, destination) {
  // Premades are chosen by Statflo. For custom messages, require the same
  // exact draft in a single, editable composer at the instant of dispatch.
  const request = premadeTarget
    ? { premade: true, wizard: premadeTarget.wizard, destination: destination ?? premadeTarget.destination }
    : { expectedText, composerSelector: COMPOSER_SELECTORS.join(', '), destination };
  const deadline = Date.now() + 20000;
  logger.info('[SEND_BUTTON_LOOKUP_START]');
  let state;
  let checks = 0;
  do {
    try {
      checks++;
      state = await page.evaluate(inspectSend, request);
    } catch {
      // An interrupted bridge response may have happened AFTER dispatch.
      // Never click a second time or move to another number in this case.
      state = null;
    }
    stopRestrictedLine(state);
    if (state === 'scope-lost') {
      observe('send_scope_lost');
      throw new SendTargetChangedError();
    }
    if (state === 'multiple_editors' || state === 'multiple_buttons' || state === 'scope_ambiguous') {
      await recordPageStructure(page, 'clickSend');
      throw new SendConflictError(state);
    }
    if (state === 'duplicate') {
      logger.warn('[DUPLICATE_PROTECTION] matching draft at dispatch; no click');
      const duplicate = new DraftChangedError();
      duplicate.message = SKIP_REASONS.MATCHING_MESSAGE;
      throw duplicate;
    }
    if (state === 'mismatch' || state === 'draft_changed') {
      observe('send_draft_changed');
      logger.warn('[COMPOSER_SIGNAL_REFRESH_MISMATCH] draft missing, ambiguous or changed; Send not clicked');
      throw new DraftChangedError();
    }
    if (!state) {
      observe('line_uncertain');
      throw new UncertainSendError();
    }
    if (state === 'ready') {
      if (checks > 1) observe('send_late');
      observe('send_ready');
      logger.info('[SEND_BUTTON_CLICKED]');
      // Probe immediately: waiting for the SPA here could miss a brief Sending signal.
      logger.success('Send clicked');
      return;
    }
    await page.waitForTimeout(200);
  } while (Date.now() < deadline);
  observe('send_' + state);
  observe('send_lookup_timeout');
  await recordPageStructure(page, 'clickSend');
  throw new Error('[SEND_BUTTON_NOT_FOUND] No unique, visible and enabled Send button');
}

/**
 * Shared DOM probe — returns an object describing current send state.
 * Used by both the fast-path and the long-wait confirmation phase.
 */
async function probeSendState(page) {
  // The same serialized predicate that clicked Send has the pre-click status
  // snapshot. Never infer acceptance from unrelated page controls or opacity.
  return await page.evaluate(inspectSend, 'probe').catch(() => null) ??
    { sendingActive: false, sendBtnDisabled: false };
}

/**
 * Fast-path: detect that the send action was accepted within a short window.
 *
 * A new Sending status in the same conversation or the exact clicked
 * button becoming disabled. A generic busy screen is not a receipt.
 *
 * Returns true as soon as any signal fires. Does NOT wait for full delivery.
 */
async function waitForSendStarted(page, timeoutMs = 1800) {
  const INTERVAL = 100;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { sendingActive, sendBtnDisabled } = await probeSendState(page) || {};
    if (sendingActive || sendBtnDisabled) return true;
    await page.waitForTimeout(INTERVAL);
  }
  return false;
}

/**
 * Two-phase send confirmation:
 *
 *   Phase 1 (fast, ≤1.8 s): waitForSendStarted — any send-accepted signal.
 *     → If detected: log [SEND_STARTED_FAST], return true immediately.
 *
 *   Phase 2: continue waiting for positive evidence. A missing indicator
 *   that was never seen in the first place cannot establish acceptance.
 */
async function waitForMessageDeliveryConfirmation(page, timeoutMs = 10000) {
  logger.info('[SEND_CONFIRMATION_WAIT_START]');
  logger.info(`[SEND_CONFIRMATION_WAIT] two-phase confirmation (fast≤1.8s, fallback≤${timeoutMs}ms)`);

  // ── Phase 1: fast-path ────────────────────────────────────────────────────
  const FAST_MS = 1800;
  const interrupted = () => { throw new UncertainSendError(); };
  const started = await waitForSendStarted(page, FAST_MS).catch(interrupted);
  if (started) {
    logger.info('[SEND_STARTED_FAST] send-accepted signal detected — moving to next client');
    logger.info('[SEND_CONFIRMED_OR_TIMEOUT] result=confirmed-fast');
    return true;
  }

  if (await waitForSendStarted(page, Math.max(0, timeoutMs - FAST_MS)).catch(interrupted)) {
    logger.info('[SEND_CONFIRMATION_SUCCESS] delayed acceptance signal detected');
    return true;
  }

  logger.warn('[SEND_CONFIRMATION_TIMEOUT] no confirmation signal within timeout');
  logger.warn('[SEND_CONFIRMED_OR_TIMEOUT] result=timeout');
  return false;
}

/**
 * Check whether the last visible outbound message in the conversation
 * already matches our template text. Used to prevent duplicate sends.
 *
 * Returns true if a duplicate is detected.
 */
async function checkForDuplicateMessage(page, messageText, target) {
  if (target?.wizard) {
    const state = await page.evaluate(inspectSend, {
      action: 'duplicate', wizard: target.wizard, destination: target.destination, probeOnly: true,
    }).catch(() => null);
    stopRestrictedLine(state);
    if (state === 'duplicate') return true;
    if (state === 'ready') return false;
    if (state === 'multiple_editors' || state === 'multiple_buttons') throw new SendConflictError(state);
    observe(state === 'scope-lost' || !state ? 'send_scope_lost' : 'send_' + state);
    throw new SendTargetChangedError();
  }
  // Chat Starter chooses the template in Statflo, not in our list config.
  // Compare only a readable draft. Never log its contents.
  if (!messageText) {
    const { handle } = await probeComposer(page);
    messageText = await handle?.evaluate(el => el.value ?? el.textContent ?? '').catch(() => '');
    if (!messageText?.trim()) return false;
  }
  try {
    const lastMsg = await page.evaluate(() => {
      // Look for outbound message bubbles — typically right-aligned or have a specific class
      const candidates = document.querySelectorAll(
        '[class*="outbound"] [class*="text"], [class*="sent"] [class*="text"], ' +
        '[class*="message-out"] p, [class*="message-out"] span, ' +
        '[data-testid*="message-out"], [class*="my-message"] p, ' +
        '.message-content, [class*="outgoing"] [class*="body"]'
      );
      if (candidates.length === 0) return null;
      const last = candidates[candidates.length - 1];
      return last.textContent?.trim() ?? null;
    });
    if (!lastMsg) return false;
    const normalized = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
    const isDupe = normalized(lastMsg) === normalized(messageText);
    if (isDupe) {
      logger.warn(`[DUPLICATE_PROTECTION] last outbound message matches template — skipping send`);
    }
    return isDupe;
  } catch {
    return false; // on any DOM evaluation error, assume not duplicate
  }
}

// ─── Return to list ──────────────────────────────────────────────────────────

/**
 * 1st Attempt: return to the Smart Lists view with a single navigation.
 *
 * Clicks a#nav-smart-lists once and waits for clientNameLink to confirm.
 * If the link is already visible (rare edge case), logs and returns immediately.
 * Falls back to a full navigateToSmartList call ONLY if the link click fails
 * to restore the list — no browser.back(), no multi-step cascade.
 */
async function returnToSmartListsDirect(page, listName) {
  try {
    await restoreStatusList(page, listName);
    pendingReturns.delete(page);
  } catch (err) {
    pendingReturns.set(page, err);
    logger.warn('[STATUS_LIST_RETURN_DEFERRED] Will verify the filtered list before the next account');
    throw err;
  }
}

async function restoreStatusList(page, listName) {
  await waitForSessionTransition(page);
  logger.info('Returning to Smart Lists once');

  // Already on the list? Nothing to do.
  const alreadyOnList = await page.$(SELECTORS.clientNameLink).catch(() => null);
  if (alreadyOnList && await waitForStatusListReady(page, listName, 800).catch(() => false)) {
    logger.info('Already on Smart Lists list — no navigation needed');
    return;
  }

  // Step 1: try a#nav-smart-lists directly (primary path).
  //
  // Use a fresh locator at the moment of return — never a cached handle.
  // The nav link may be briefly hidden right after Send; poll up to 1500 ms
  // for it to become visible before concluding it is unavailable.
  logger.info('1st Attempt return: trying Smart Lists nav');

  const NAV_SEL   = 'a#nav-smart-lists';
  const pollEnd   = Date.now() + 1500;
  let   navVisible = false;

  do {
    try {
      const el = await page.$(NAV_SEL);
      if (el) navVisible = await el.isVisible().catch(() => false);
    } catch { /* transient — keep polling */ }
    if (!navVisible && Date.now() < pollEnd) await page.waitForTimeout(100);
  } while (!navVisible && Date.now() < pollEnd);

  if (navVisible) {
    try {
      // Re-query a fresh handle at click time so it is never stale.
      const navEl = await page.$(NAV_SEL);
      await navEl.scrollIntoViewIfNeeded();
      await navEl.click();
      logger.info('1st Attempt return: Smart Lists nav clicked');

      await waitForSessionTransition(page);
      await waitForStatusListReady(page, listName, 6000);
      logger.info('1st Attempt return: verified filtered list via nav');
      return;
    } catch (navErr) {
      if (navErr.runReason) throw navErr;
      logger.warn(`1st Attempt return: nav click error (${navErr.message}) — falling back to hard recovery`);
    }
  } else {
    logger.warn('1st Attempt return: Smart Lists nav unavailable — using hard recovery');
  }

  // Step 2: hard navigate to the accounts URL + re-apply the New Accounts filter.
  await waitForSessionTransition(page);
  await recover1stAttemptList(page, listName);
}

/**
 * Hard recovery for 1st Attempt: go directly to the accounts URL and
 * re-apply the New Accounts status filter from scratch.
 *
 * Used when Smart Lists nav is not present in the DOM (SPA state lost or
 * mid-transition) and returnToSmartListsDirect cannot recover via a nav click.
 */
async function recover1stAttemptList(page, listName) {
  const listConfig  = config.lists[listName] || {};
  const statusValue = listConfig.statusValue || '1';

  logger.info('1st Attempt recovery: opening accounts page directly');
  await navigationWithNetworkRetry(page, config.accountsUrl, {
    waitUntil: 'domcontentloaded',
    timeout: config.defaultTimeout,
  }, 'recover1stAttemptList');
  await waitForSessionTransition(page);
  // Gate: wait for the status dropdown — confirms the accounts filter UI is loaded.
  // Replaces quickSettle(600) with a real readiness signal.

  // Re-apply the status filter
  logger.info('1st Attempt recovery: reapplying New Accounts filter');

  await selectStatusWhenReady(page, statusValue, 8000);

  // 150 ms: selectOption is synchronous once resolved; just let DOM settle.
  await page.waitForTimeout(150);

  // Always select the newest available month before re-applying.
  await selectNewestMonthFilter(page);

  const applyBtn = await page.waitForSelector(SELECTORS.statusFilterApplyButton, {
    state: 'visible', timeout: config.defaultTimeout,
  });
  await applyBtn.scrollIntoViewIfNeeded();
  await applyBtn.click();

  // Confirm rendered results or a genuine empty state after applying the filter.
  const listState = await waitForStatusListReady(page, listName);

  logger.info(`1st Attempt list recovered successfully state=${listState}`);
}

/**
 * Return from a client profile to the smart list view.
 * For 2nd/3rd Attempt (nextActionFilter) only — 1st Attempt uses returnToSmartListsDirect.
 *
 * Two-step fallback chain:
 *   1. Try browser back() — fast for SPA navigation.
 *   2. Hard navigate to accountsUrl then re-apply the smart list filter.
 */
async function returnToList(page, listName) {
  logger.info('Returning to smart list…');

  // ── Step 1: Browser back() ──────────────────────────────────────────────
  try {
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 });
    await spaSettle(page);
    if (await findFirst(page, SELECTORS.clientNameLink, 4000)) {
      logger.debug('List view restored via browser back()');
      return;
    }
    logger.debug('browser back() did not land on list view — continuing fallback chain');
  } catch (err) {
    logger.debug(`browser back() failed (${err.message}) — continuing fallback chain`);
  }

  // ── Step 2: Hard navigate + re-apply the smart list filter ─────────────
  logger.warn('Falling back to hard navigation — navigating to accounts URL and re-applying filter');
  await page.goto(config.accountsUrl, { waitUntil: 'domcontentloaded', timeout: config.defaultTimeout });
  await spaSettle(page);
  await navigateToSmartList(page, listName);
  logger.debug('List view restored via hard navigation');
}

// ─── Single client processor ─────────────────────────────────────────────────

/**
 * Shared SMS line engine for 1st Attempt (statusFilter lists) — Mac and Windows identical.
 *
 * ctx: { listConfig, mode, delayProfile, clientName, clientProfileUrl, list }
 *
 * Tries each enabled SMS line in order. If a line fails, reloads the profile URL
 * and tries the next. Sends on success. Throws if all lines exhausted.
 */
async function runFirstAttemptShared(page, ctx) {
  const { listConfig, mode, delayProfile, clientName, clientProfileUrl, list } = ctx;
  logger.info(`[PLATFORM_SHARED_FLOW] platform=${process.platform} attempt=1st engine=runFirstAttemptShared client="${clientName}"`);

  const initialLines = await getEnabledSmsLines(page);
  const totalLines = initialLines.length;
  logger.info(`[CLIENT_LINE_SCAN] client="${clientName}" linesDetected=${totalLines}`);
  logger.info(`${clientName}: ${totalLines} enabled SMS line(s) — attempting in order`);

  if (totalLines === 0) {
    logger.warn(`[CLIENT_LINE_SCAN_EMPTY] client="${clientName}" — no enabled SMS lines to attempt`);
    logger.info(`[CLIENT_FINAL_DECISION] client="${clientName}" result=skipped reason=${SKIP_REASONS.NO_ELIGIBLE_LINE}`);
    return { result: 'skipped', reason: SKIP_REASONS.NO_ELIGIBLE_LINE, lineReport: [] };
  }

  let flowSucceeded = false;
  let flowName      = null;
  let sentOnLine    = null;
  // Keyed by stable line identity, not by array position — see getEnabledSmsLines().
  const attemptedLines = new Set();

  // Per-line tallies drive the final skip reason. They are kept separate so a
  // cooldown-only client can never be reported as DNC (or vice versa).
  let cooldownCount  = 0;
  let dncCount       = 0;
  let noComposeCount = 0;
  let errorCount     = 0;
  let lastError      = null;
  const lineReport   = [];

  let premadeTarget;
  /** Record one line's outcome for the run log and the final decision. */
  function recordLine(lineNum, state, details) {
    lineReport.push({ line: lineNum, state, details });
    logger.info(
      `[CLIENT_LINE_RESULT] client="${clientName}" line=${lineNum}/${totalLines} ` +
      `state=${state} dnc=${state === 'dnc'} recentlyMessaged=${state === 'recently-messaged'} details="${details}"`
    );
    if (state === 'dnc')                    dncCount++;
    else if (state === 'recently-messaged') cooldownCount++;
    else if (state === 'no-compose' || state === 'unverified-hold') noComposeCount++;
    else if (state === 'error')             { errorCount++; }
  }

  /** Reload the profile so the next line starts from a clean account view. */
  async function reloadForNextLine(lineNum) {
    const remaining = totalLines - lineNum;
    if (remaining <= 0) {
      logger.info(`[CLIENT_LINE_NO_MORE_LINES] client="${clientName}" after line=${lineNum}`);
      return;
    }
    logger.info(`[CLIENT_LINE_MOVE_NEXT] client="${clientName}" from=${lineNum} remaining=${remaining}`);
    await page.goto(clientProfileUrl, { waitUntil: 'domcontentloaded', timeout: config.defaultTimeout });
    await waitForClientDetailReady(page, 'statusFilter');
  }

  // Walk by stable line identity. Each pass re-reads the live DOM and picks the
  // first line this client has not been tried on yet, so a line vanishing from
  // the enabled set can no longer strand the eligible lines behind it.
  // MAX_PASSES bounds the loop even if the page keeps producing new keys.
  const MAX_PASSES = totalLines * 2 + 2;
  let lineNum = 0;

  for (let pass = 0; pass < MAX_PASSES && !flowSucceeded; pass++) {
    const liveLines = pass === 0 ? initialLines : await restoredFirstSmsLines(page, initialLines, clientProfileUrl);
    const target = liveLines.find(l => initialLines.some(initial => initial.key === l.key) && !attemptedLines.has(l.key));

    if (!target) {
      logger.info(
        `[CLIENT_LINE_ALL_KEYS_ATTEMPTED] client="${clientName}" ` +
        `attempted=${attemptedLines.size} live=${liveLines.length} of ${totalLines} detected`
      );
      // Any line detected up front that never reappeared is reported once, so
      // the tallies still add up against totalLines.
      const missing = totalLines - attemptedLines.size;
      for (let m = 0; m < missing; m++) {
        recordLine(attemptedLines.size + m + 1, 'unavailable', 'line no longer present after reload');
      }
      break;
    }

    attemptedLines.add(target.key);
    lineNum += 1;
    const isFirstAttempt = lineNum === 1;
    const targetButton = target.handle;
    const ctxLabel = `client-${clientName}-line${lineNum}`;
    logger.info(`[CLIENT_LINE_ATTEMPT] client="${clientName}" line=${lineNum}/${totalLines} key=${target.key}`);

    try {
      if (totalLines > 1) {
        logger.info(`${clientName}: trying SMS line ${lineNum}/${totalLines}`);
      }

      let readySignal;
      premadeTarget = {};
      if (isFirstAttempt) {
        // Line 1 gets a full retry before the loop advances to line 2.
        // Sequence: clicked → waited out the full readiness budget → retried the
        // same line once → failed → only then advance to the next line.
        // The budget is 15 s (waitForFirstAttemptMessageUiReady stages
        // 2 s + 6 s + 7 s), so a single line can occupy up to ~30 s across both
        // attempts. The comment here used to claim ≥20 s per wait, which never
        // matched the stage timings.
        logger.info(`[FIRST_ATTEMPT_LINE1_CLICK_TARGET] client="${clientName}" key=${target.key}`);
        await highlightClickTarget(page, targetButton, 600);
        logger.info(`[FIRST_ATTEMPT_LINE1_CLICKED] client="${clientName}"`);
        logger.info(`[FIRST_ATTEMPT_LINE1_WAIT_START] client="${clientName}"`);
        try {
          readySignal = await clickSmsButton(page, targetButton, premadeTarget, clientProfileUrl);
          logger.info(`[FIRST_ATTEMPT_LINE1_UI_READY] client="${clientName}" signal=${readySignal}`);
        } catch (line1Err) {
          if (line1Err.isLineRestriction || line1Err.isDraftChanged) throw line1Err;
          logger.warn(`[FIRST_ATTEMPT_LINE1_RETRY_CLICK] client="${clientName}" first attempt failed (${line1Err.message}) — reloading and retrying line 1`);
          await page.goto(clientProfileUrl, { waitUntil: 'domcontentloaded', timeout: config.defaultTimeout });
          await waitForClientDetailReady(page, 'statusFilter');
          // Re-acquire the SAME line by key. The old code retried whatever
          // landed at index 0 after the reload, which could be a different
          // number entirely if the first line had dropped out of the list.
          const retryLines = await restoredFirstSmsLines(page, initialLines, clientProfileUrl);
          const retryTarget = retryLines.find(l => l.key === target.key) ?? null;
          if (!retryTarget) {
            logger.warn(`[FIRST_ATTEMPT_LINE1_FINAL_SKIP] client="${clientName}" — line ${target.key} not present after retry reload`);
            throw new Error(`Line 1 retry: line ${target.key} not present after profile reload`);
          }
          await highlightClickTarget(page, retryTarget.handle, 600);
          logger.info(`[FIRST_ATTEMPT_LINE1_CLICKED] client="${clientName}" attempt=retry`);
          logger.info(`[FIRST_ATTEMPT_LINE1_WAIT_START] client="${clientName}" attempt=retry`);
          try {
            readySignal = await clickSmsButton(page, retryTarget.handle, premadeTarget, clientProfileUrl);
            logger.info(`[FIRST_ATTEMPT_LINE1_UI_READY] client="${clientName}" signal=${readySignal} attempt=retry`);
          } catch (retryErr) {
            logger.warn(`[FIRST_ATTEMPT_LINE1_FINAL_SKIP] client="${clientName}" — retry also failed: ${retryErr.message}`);
            throw retryErr;
          }
        }
      } else {
        readySignal = await clickSmsButton(page, targetButton, premadeTarget, clientProfileUrl);
      }

      // A hold-on signal means Statflo refused the line up front. Classify it
      // so "already messaged recently" is never confused with a real DNC, then
      // move to the next line on this same account.
      if (readySignal === 'holdOn') {
        const cls = await classifyLineState(page, ctxLabel);
        const state = ['recently-messaged', 'dnc'].includes(cls.state) ? cls.state : 'unverified-hold';
        recordLine(lineNum, state, cls.details);
        await reloadForNextLine(lineNum);
        continue;
      }

      flowName = await runFirstAttemptFlow(page, readySignal, premadeTarget);
      flowSucceeded = true;
      sentOnLine = lineNum;
    } catch (lineErr) {
      if (lineErr.isDraftChanged || lineErr.isUncertainSend || lineErr.isSendConflict) throw lineErr;
      if (!isPageAlive(page) || lineErr.message?.includes('Target page, context or browser has been closed')) {
        logger.warn('[USER_CLOSED_BROWSER_GRACEFUL_STOP] browser closed during 1st Attempt line attempt');
        throw new BrowserClosedError();
      }

      if (lineErr.isLineRestriction) {
        recordLine(lineNum, lineErr.kind === 'dnc' ? 'dnc' : 'recently-messaged', 'visible restriction');
        await reloadForNextLine(lineNum);
        continue;
      }
      if (lineErr.isHoldOnBlock) {
        const cls = await classifyLineState(page, ctxLabel);
        const state = ['recently-messaged', 'dnc'].includes(cls.state) ? cls.state : 'unverified-hold';
        logger.warn(`[FIRST_ATTEMPT_HOLD_ON_DETECTED] client="${clientName}" line=${lineNum} state=${state}`);
        logger.info(`[FIRST_ATTEMPT_LINE_SKIPPED_HOLD_ON] client="${clientName}" line=${lineNum}`);
        recordLine(lineNum, state, cls.details);
        await reloadForNextLine(lineNum);
        continue;
      }

      // The line threw for some other reason. Before calling it a bot failure,
      // check whether the page is simply telling us the line is DNC, in
      // cooldown, or has no way to compose — those are skips, not failures.
      const cls = await classifyLineState(page, ctxLabel).catch(() => ({ state: 'eligible', details: '' }));
      if (cls.state !== 'eligible') {
        logger.warn(`[CLIENT_LINE_BLOCKED] client="${clientName}" line=${lineNum} state=${cls.state} details="${cls.details}"`);
        recordLine(lineNum, cls.state, cls.details);
        await reloadForNextLine(lineNum);
        continue;
      }

      lastError = lineErr;
      recordLine(lineNum, 'error', lineErr.message);
      const remaining = totalLines - lineNum;
      logger.warn(
        `${clientName}: SMS line ${lineNum} failed` +
        (remaining > 0 ? ` — ${remaining} more line(s) to try` : ' — no more lines') +
        `\n  reason: ${lineErr.message}`
      );
      if (remaining > 0) {
        logger.info(`${clientName}: reloading client profile to try next SMS line`);
      }
      await reloadForNextLine(lineNum);
    }
  }

  if (!flowSucceeded) {
    if (!isPageAlive(page)) throw new Error('Target page, context or browser has been closed');

    logger.info(
      `[CLIENT_LINE_SUMMARY] client="${clientName}" lines=${totalLines} attempted=${attemptedLines.size} ` +
      `dnc=${dncCount} recentlyMessaged=${cooldownCount} noCompose=${noComposeCount} errors=${errorCount}`
    );

    // This path used to throw, and processClient's catch did the navigation.
    // Now that it returns normally, it must restore the list itself or the next
    // client would be looked up while still on this client's profile page.
    await returnToSmartListsDirect(page, list)
      .catch(e => logger.warn(`[RETURNTOLIST_AFTER_SKIP_WARN] ${e.message}`));

    // Only a genuine bot/UI error counts as a failure. If any line was blocked
    // for a business reason, the client is skipped — that is what stopped
    // cooldown/DNC clients from inflating the failed count.
    if (errorCount > 0 && cooldownCount === 0 && dncCount === 0 && noComposeCount === 0) {
      logger.error(`[CLIENT_FINAL_DECISION] client="${clientName}" result=failed reason=bot-error error="${lastError?.message ?? 'unknown'}"`);
      return { result: 'failed', reason: 'bot-error', error: lastError, lineReport };
    }

    const reason = resolveSkipReason({ totalLines, cooldownCount, dncCount, noComposeCount, lineReport });
    if (errorCount > 0) {
      logger.warn(`[CLIENT_LINE_MIXED_OUTCOME] client="${clientName}" ${errorCount} line error(s) alongside blocked lines — skipping rather than failing`);
    }
    logger.warn(`[CLIENT_SKIPPED] client="${clientName}" reason=${reason} lines=${totalLines} dnc=${dncCount} recentlyMessaged=${cooldownCount}`);
    logger.info(`[CLIENT_FINAL_DECISION] client="${clientName}" result=skipped reason=${reason}`);
    return { result: 'skipped', reason, lineReport };
  }

  const flowLabel = flowName === 'topPremade'        ? 'top premade flow'
                  : flowName === 'bottomChatStarter' ? 'Chat Starter flow'
                  : flowName === 'sendAreaReady'     ? 'send area already ready'
                  : flowName;
  logger.info(`${clientName}: ${flowLabel} complete — Send button confirmed enabled`);

  logger.info('[MODE] LIVE');
  const isDupe1st = await checkForDuplicateMessage(page, listConfig.text, premadeTarget);
  let sendAccepted = false;
  if (isDupe1st) {
    logger.warn(`[DUPLICATE_PROTECTION] ${clientName}: skipping send — last message already matches template`);
  } else {
    await clickSend(page, undefined, premadeTarget);
    // A click can be accepted without proving final delivery. Without any
    // acceptance signal, preserve the client in run memory and do not resend.
    sendAccepted = await waitForSendStarted(page, 1500).catch(() => false);
    if (!sendAccepted) {
      observe('line_uncertain');
      throw new UncertainSendError();
    }
    logger.info('[SEND_STARTED_FAST] send-accepted signal detected');
    logger.success(`${clientName}: Message SENT`);
    logger.info('[SMS_SENT] mode=normal');
    logger.info(`[CLIENT_REMEMBERED_AFTER_SEND_CLICK] client="${clientName}" — will be skipped if still visible on list return`);
  }

  logger.info(`[POST_SEND_ACCEPTED_FLAG] accepted=${sendAccepted}`);
  try {
    if (sendAccepted) {
      await applyFastReturnDelay(page).catch(() => {});
    } else {
      try { await humanDelay(page, delayProfile); } catch { /* page closed */ }
    }
    await returnToSmartListsDirect(page, list);
  } catch (returnErr) {
    logger.warn(`[POST_SEND_RETURN_WARN] return-to-list after successful send failed (non-fatal): ${returnErr.message}`);
  }

  logger.info(
    `[CLIENT_LINE_SUMMARY] client="${clientName}" lines=${totalLines} attempted=${attemptedLines.size} ` +
    `dnc=${dncCount} recentlyMessaged=${cooldownCount} noCompose=${noComposeCount} errors=${errorCount} sentOnLine=${sentOnLine}`
  );
  if (isDupe1st) return { ...matchingMessageSkip(), lineReport };
  logger.info(`[CLIENT_FINAL_DECISION] client="${clientName}" result=sent reason=sent-line-${sentOnLine}`);
  return { result: 'messaged', reason: `sent-line-${sentOnLine}`, sentOnLine, lineReport };
}

/**
 * DOM-readiness gate for Everyone Mode.
 * Called after sends and page transitions to ensure the SPA has settled
 * before the next action. Waits up to 9s for any known stable element.
 */
async function waitForEveryoneModeReady(page, contextLabel) {
  logger.info(`[EVERYONE_MODE_PAGE_SETTLE_START] context=${contextLabel}`);
  await spaSettle(page);

  const SIGNALS = [
    'button.dialTwilio.js-trigger-twilio-message.row-icon-sms',
    'textarea#message-input',
    'textarea[placeholder*="message" i]',
    'a.crm-list-account-name',
    'button[data-testid^="smartlist-card-"]',
  ];
  const SETTLE_TIMEOUT = 9000;
  const deadline = Date.now() + SETTLE_TIMEOUT;
  let signal = null;

  outer: while (Date.now() < deadline) {
    for (const sel of SIGNALS) {
      try {
        const el = await page.$(sel);
        if (el) { signal = sel; break outer; }
      } catch { /* navigation in progress */ }
    }
    await page.waitForTimeout(200);
  }

  if (signal) {
    logger.info(`[EVERYONE_MODE_PAGE_SETTLE_DONE] context=${contextLabel} signal=${signal}`);
  } else {
    logger.warn(`[EVERYONE_MODE_PAGE_SETTLE_TIMEOUT] context=${contextLabel} — no readiness signal in ${SETTLE_TIMEOUT}ms`);
  }
}

/**
 * Everyone Mode variant of runFirstAttemptShared.
 * Sends to ALL enabled SMS lines instead of stopping at first success.
 */
async function runFirstAttemptEveryoneMode(page, ctx) {
  const { listConfig, mode, delayProfile, clientName, clientProfileUrl, list } = ctx;
  logger.info(`[EVERYONE_MODE_ON] mode=first client="${clientName}"`);
  logger.info(`[EVERYONE_FIRST_START] client="${clientName}" lines=scanning`);

  // Keyed up front so each line is re-found by identity after every reload,
  // rather than by a position that shifts when a line drops out of the list.
  const initialLines = await getEnabledSmsLines(page);
  // Everyone Mode sends to EVERY line, so an unstable identity is a duplicate
  // send waiting to happen: if two buttons key the same and the DOM reorders
  // between lines, the walk re-finds the wrong one and messages a number twice
  // while missing another. When identity is not unique, message only the first
  // line and report the rest — one missed line is recoverable, a second text to
  // the same customer is not.
  const keysAreAmbiguous = !hasLineBoundIdentity(initialLines);
  const lineKeys     = keysAreAmbiguous
    ? initialLines.slice(0, 1).map(l => l.key)
    : initialLines.map(l => l.key);
  const totalLines   = lineKeys.length;
  if (keysAreAmbiguous) {
    logger.warn(
      `[EVERYONE_LINE_WALK_RESTRICTED] client="${clientName}" — SMS lines are not identified by phone number; ` +
      `messaging only line 1 of ${initialLines.length} to rule out a duplicate send`
    );
  }
  logger.info(`[EVERYONE_FIRST_START] ${totalLines} SMS line(s) found`);
  logger.info(`[CLIENT_LINE_SCAN] client="${clientName}" linesDetected=${totalLines} mode=everyone`);

  if (totalLines === 0) {
    logger.warn(`[CLIENT_LINE_SCAN_EMPTY] client="${clientName}" mode=everyone`);
    logger.info(`[CLIENT_FINAL_DECISION] client="${clientName}" result=skipped reason=${SKIP_REASONS.NO_ELIGIBLE_LINE}`);
    return { result: 'skipped', reason: SKIP_REASONS.NO_ELIGIBLE_LINE, lineReport: [] };
  }

  let anySent = false;
  let sentCount = 0;

  // Separate tallies so cooldown is never reported as DNC.
  let cooldownCount  = 0;
  let dncCount       = 0;
  let noComposeCount = 0;
  let errorCount     = 0;
  let lastError      = null;
  const lineReport   = [];

  function recordLine(lineNum, state, details) {
    lineReport.push({ line: lineNum, state, details });
    logger.info(
      `[CLIENT_LINE_RESULT] client="${clientName}" line=${lineNum}/${totalLines} ` +
      `state=${state} dnc=${state === 'dnc'} recentlyMessaged=${state === 'recently-messaged'} details="${details}"`
    );
    if (state === 'dnc')                    dncCount++;
    else if (state === 'recently-messaged') cooldownCount++;
    else if (state === 'no-compose' || state === 'unverified-hold') noComposeCount++;
    else if (state === 'error')             errorCount++;
  }

  for (let lineIdx = 0; lineIdx < totalLines; lineIdx++) {
    const lineKey = lineKeys[lineIdx];
    logger.info(`[EVERYONE_LINE_START] index=${lineIdx} displayLine=${lineIdx + 1} client="${clientName}" key=${lineKey}`);

    // Re-query lines on the current page state — no reload before line 0.
    let targetLine;
    try {
      const freshLines = lineIdx === 0 ? initialLines : await restoredFirstSmsLines(page, initialLines, clientProfileUrl);
      targetLine = freshLines.find(l => l.key === lineKey);
      if (!targetLine) {
        logger.warn(`[EVERYONE_LINE_SKIPPED] index=${lineIdx} displayLine=${lineIdx + 1} reason=not-available key=${lineKey}`);
        recordLine(lineIdx + 1, 'unavailable', `line ${lineKey} no longer present`);
        if (lineIdx < totalLines - 1) {
          await navigationWithNetworkRetry(page, clientProfileUrl, { waitUntil: 'domcontentloaded', timeout: config.defaultTimeout }, 'everyone-mode-1st-reload');
          await waitForClientDetailReady(page, 'statusFilter');
        }
        continue;
      }
    } catch (error) {
      // A later restore cannot undo an accepted send. The final line report
      // flags the incomplete walk without trying another recipient.
      if (!anySent) throw error;
      logger.warn('[SMS_LINE_PROFILE_RESTORE_FAILED] Stopped this account after a confirmed send; remaining lines not attempted');
      break;
    }
    const targetButton = targetLine.handle;

    try {
      let readySignal;
      const premadeTarget = {};
      if (lineIdx === 0) {
        // Everyone Mode: line 1 gets extended wait + one retry before being skipped.
        logger.info(`[FIRST_ATTEMPT_LINE1_CLICK_TARGET] client="${clientName}" key=${lineKey}`);
        await highlightClickTarget(page, targetButton, 600);
        logger.info(`[FIRST_ATTEMPT_LINE1_CLICKED] client="${clientName}"`);
        logger.info(`[FIRST_ATTEMPT_LINE1_WAIT_START] client="${clientName}"`);
        try {
          readySignal = await clickSmsButton(page, targetButton, premadeTarget, clientProfileUrl);
          logger.info(`[FIRST_ATTEMPT_LINE1_UI_READY] client="${clientName}" signal=${readySignal}`);
        } catch (line1Err) {
          if (line1Err.isLineRestriction || line1Err.isDraftChanged) throw line1Err;
          logger.warn(`[FIRST_ATTEMPT_LINE1_RETRY_CLICK] client="${clientName}" first attempt failed (${line1Err.message}) — reloading and retrying`);
          await navigationWithNetworkRetry(page, clientProfileUrl, { waitUntil: 'domcontentloaded', timeout: config.defaultTimeout }, 'everyone-line1-retry');
          await waitForClientDetailReady(page, 'statusFilter');
          // Retry the SAME line by key — retrying whatever landed at index 0
          // could text a different number than the one that just failed.
          const retryLines = await restoredFirstSmsLines(page, initialLines, clientProfileUrl);
          const retryTarget = retryLines.find(l => l.key === lineKey);
          if (!retryTarget) {
            logger.warn(`[FIRST_ATTEMPT_LINE1_FINAL_SKIP] client="${clientName}" — line ${lineKey} not present after retry reload`);
            throw new Error(`Everyone line 1 retry: line ${lineKey} not present after reload`);
          }
          await highlightClickTarget(page, retryTarget.handle, 600);
          logger.info(`[FIRST_ATTEMPT_LINE1_CLICKED] client="${clientName}" attempt=retry`);
          logger.info(`[FIRST_ATTEMPT_LINE1_WAIT_START] client="${clientName}" attempt=retry`);
          try {
            readySignal = await clickSmsButton(page, retryTarget.handle, premadeTarget, clientProfileUrl);
            logger.info(`[FIRST_ATTEMPT_LINE1_UI_READY] client="${clientName}" signal=${readySignal} attempt=retry`);
          } catch (retryErr) {
            logger.warn(`[FIRST_ATTEMPT_LINE1_FINAL_SKIP] client="${clientName}" — retry also failed: ${retryErr.message}`);
            throw retryErr;
          }
        }
      } else {
        readySignal = await clickSmsButton(page, targetButton, premadeTarget, clientProfileUrl);
      }

      await runFirstAttemptFlow(page, readySignal, premadeTarget);

      const isDupe = await checkForDuplicateMessage(page, listConfig.text, premadeTarget);
      if (isDupe) {
        logger.warn(`[DUPLICATE_PROTECTION] ${clientName} line=${lineIdx + 1}: last message already matches template`);
        recordLine(lineIdx + 1, 'matching-message', 'no new send');
      } else {
        await clickSend(page, undefined, premadeTarget);
        const confirmed = await waitForMessageDeliveryConfirmation(page, 10000);
        if (confirmed) {
          logger.success(`[EVERYONE_LINE_SENT] index=${lineIdx} displayLine=${lineIdx + 1} client="${clientName}"`);
          anySent = true;
          sentCount++;
          recordLine(lineIdx + 1, 'sent', 'send accepted');
          await waitForEveryoneModeReady(page, `post-send-line${lineIdx + 1}`);
          const rateDelay = 1200 + Math.floor(Math.random() * 800);
          logger.info(`[EVERYONE_MODE_RATE_LIMIT_DELAY] waiting ${rateDelay}ms between lines`);
          await page.waitForTimeout(rateDelay);
        } else {
          logger.warn(`[EVERYONE_LINE_SKIPPED] index=${lineIdx} displayLine=${lineIdx + 1} reason=delivery-not-confirmed`);
          recordLine(lineIdx + 1, 'uncertain', 'acceptance not confirmed');
          throw new UncertainSendError();
        }
      }
    } catch (lineErr) {
      if (lineErr.isUncertainSend || lineErr.isDraftChanged || lineErr.isSendConflict) {
        if (!anySent) throw lineErr;
        observe('line_uncertain');
        break; // keep earlier confirmed sends, but no further actions on this account
      }
      if (!isPageAlive(page) || lineErr.message?.includes('Target page, context or browser has been closed')) {
        logger.warn(`[USER_CLOSED_BROWSER_GRACEFUL_STOP] browser closed during line ${lineIdx + 1} — stopping Everyone Mode (1st)`);
        break;
      }

      const ctxLabel = `everyone-${clientName}-line${lineIdx + 1}`;
      if (lineErr.isLineRestriction) {
        recordLine(lineIdx + 1, lineErr.kind === 'dnc' ? 'dnc' : 'recently-messaged', 'visible restriction');
      } else if (lineErr.isHoldOnBlock) {
        const cls = await classifyLineState(page, ctxLabel);
        const state = ['recently-messaged', 'dnc'].includes(cls.state) ? cls.state : 'unverified-hold';
        logger.warn(`[FIRST_ATTEMPT_HOLD_ON_DETECTED] client="${clientName}" line=${lineIdx + 1} state=${state}`);
        logger.info(`[FIRST_ATTEMPT_LINE_SKIPPED_HOLD_ON] client="${clientName}" line=${lineIdx + 1}`);
        recordLine(lineIdx + 1, state, cls.details);
      } else {
        const cls = await classifyLineState(page, ctxLabel).catch(() => ({ state: 'eligible', details: '' }));
        if (cls.state !== 'eligible') {
          logger.warn(`[CLIENT_LINE_BLOCKED] client="${clientName}" line=${lineIdx + 1} state=${cls.state} details="${cls.details}"`);
          recordLine(lineIdx + 1, cls.state, cls.details);
        } else {
          lastError = lineErr;
          logger.warn(`[EVERYONE_LINE_SKIPPED] index=${lineIdx} displayLine=${lineIdx + 1} reason=${lineErr.message}`);
          recordLine(lineIdx + 1, 'error', lineErr.message);
        }
      }
    }

    // Reload profile AFTER each line so the next iteration starts clean.
    // This applies to every line including index 0 — never skip.
    if (lineIdx < totalLines - 1) {
      try {
        await navigationWithNetworkRetry(page, clientProfileUrl, { waitUntil: 'domcontentloaded', timeout: config.defaultTimeout }, 'everyone-mode-1st-reload');
        await waitForClientDetailReady(page, 'statusFilter');
        await waitForEveryoneModeReady(page, `profile-reload-line${lineIdx + 1}`);
        const rateDelay = 1200 + Math.floor(Math.random() * 800);
        logger.info(`[EVERYONE_MODE_RATE_LIMIT_DELAY] waiting ${rateDelay}ms before next line`);
        await page.waitForTimeout(rateDelay);
      } catch (error) {
        if (!anySent) throw error;
        logger.warn('[SMS_LINE_PROFILE_RESTORE_FAILED] Stopped this account after a confirmed send; remaining lines not attempted');
        break;
      }
    }
  }

  logger.info(`[EVERYONE_FIRST_COMPLETE] client="${clientName}" anySent=${anySent}`);
  try { await humanDelay(page, delayProfile); } catch { /* page closed */ }
  await returnToSmartListsDirect(page, list).catch(e => logger.warn('[EVERYONE_RETURN_WARN] ' + e.message));

  logger.info(
    `[CLIENT_LINE_SUMMARY] client="${clientName}" mode=everyone lines=${totalLines} sent=${sentCount} ` +
    `dnc=${dncCount} recentlyMessaged=${cooldownCount} noCompose=${noComposeCount} errors=${errorCount}`
  );

  if ((anySent || lineReport.some(line => line.state === 'matching-message')) &&
      (initialLines.length > lineReport.length || lineReport.some(line =>
        !['sent','dnc','recently-messaged','matching-message','uncertain'].includes(line.state)))) {
    observe('line_uncertain');
  }
  if (anySent) {
    logger.info(`[CLIENT_FINAL_DECISION] client="${clientName}" result=sent reason=everyone-sent-${sentCount}-line(s)`);
    return { result: 'messaged', reason: `everyone-sent-${sentCount}-lines`, sentCount, lineReport };
  }

  if (lineReport.some(line => line.state === 'matching-message')) {
    return { ...matchingMessageSkip(), lineReport };
  }

  // Nothing sent — fail only on a genuine bot/UI error, skip otherwise.
  if (errorCount > 0 && cooldownCount === 0 && dncCount === 0 && noComposeCount === 0) {
    logger.error(`[CLIENT_FINAL_DECISION] client="${clientName}" result=failed reason=bot-error error="${lastError?.message ?? 'unknown'}"`);
    return { result: 'failed', reason: 'bot-error', error: lastError, lineReport };
  }

  const reason = resolveSkipReason({ totalLines: initialLines.length, cooldownCount, dncCount, noComposeCount, lineReport });
  if (errorCount > 0) {
    logger.warn(`[CLIENT_LINE_MIXED_OUTCOME] client="${clientName}" ${errorCount} line error(s) alongside blocked lines — skipping rather than failing`);
  }
  logger.warn(`[CLIENT_SKIPPED] client="${clientName}" reason=${reason} lines=${totalLines} dnc=${dncCount} recentlyMessaged=${cooldownCount}`);
  logger.info(`[CLIENT_FINAL_DECISION] client="${clientName}" result=skipped reason=${reason}`);
  return { result: 'skipped', reason, lineReport };
}

/**
 * Everyone Mode variant for 2nd/3rd Attempt.
 * Tries direct composer first, then sends to ALL SMS lines via View Account.
 * Returns 'messaged' if any send succeeded, 'skipped' otherwise.
 */
async function runNextActionEveryoneMode(page, clientNum, listConfig, mode, delayProfile, listName, cardTarget, runConfig) {
  logger.info(`[EVERYONE_MODE_ON] mode=next client=${clientNum}`);
  logger.info(`[EVERYONE_NEXTACTION_START] client=${clientNum} list="${listName}"`);

  let anySent             = false;
  let primaryHandled = false;
  let directMissing = false;
  const primary = { cardTarget };
  let directCooldown = false;
  const directSkip = () => directCooldown
    ? { result: 'skipped', reason: SKIP_REASONS.RECENTLY_MESSAGED_SINGLE_LINE }
    : matchingMessageSkip();
  let matchingMessage = false;
  let cooldownBlockedCount = 0;    // lines skipped due to recent-contact cooldown
  let dncBlockedCount      = 0;    // lines skipped because that line is truly DNC
  let detectedLines = 0;
  let inventory;
  let profileOpened = false;
  let missingComposerCount = 0;
  let timeoutCount = 0;
  let unclearSendCount = 0;
  let unavailableLineCount = 0;    // lines detected up front that vanished before their turn

  // ── Step 1: Try direct composer ────────────────────────────────────────────
  try {
    logger.info(`[EVERYONE_NEXTACTION_DIRECT_TRY] client=${clientNum}`);
    const directResult = await runNextActionAttemptShared(page, clientNum, listConfig, mode, delayProfile, primary);
    primaryHandled = true;
    matchingMessage = directResult?.reason === SKIP_REASONS.MATCHING_MESSAGE;
    if (!matchingMessage) {
      logger.info(`[EVERYONE_NEXTACTION_DIRECT_SENT] client=${clientNum}`);
      anySent = true;
    }
  } catch (directErr) {
    directMissing = directErr.isDncFallback && directErr.directMissing === true;
    if (directErr.isUncertainSend || directErr.isDraftChanged || directErr.isSendConflict) throw directErr;
    if (directErr.kind === 'dnc' && directErr.isLineRestriction) return { result: 'skipped', reason: directErr.message };
    if (directErr.isRecentMessage) {
      // A restriction can disappear on navigation. Exclude this exact line
      // under the same identity requirements as a successful direct Send.
      primaryHandled = true;
      directCooldown = true;
      cooldownBlockedCount++;
    }
    logger.info(`[EVERYONE_NEXTACTION_DIRECT_SKIP] reason=${directErr.message}`);
  }

  // ── Step 2: View Account → send to remaining SMS lines ────────────────────
  // The direct thread is not necessarily the first profile row. No additional
  // sends unless we can identify and exclude that exact recipient.
  const primaryKey = primary.destination?.number && 'tel:' + primary.destination.number;
  if (primaryHandled && !primaryKey) {
    observe('sms_identity_ambiguous');
    observe('line_uncertain');
    return anySent ? 'messaged' : directSkip();
  }

  let remainingAfterLine = 0;
  try {
    await dismissOneSignalOverlay(page);
    const accountIntent = await clickViewAccount(page);
    profileOpened = true;
    await page.waitForTimeout(600);

    // Everyone Mode messages EVERY line, so the walk is driven by the list of
    // line identities captured up front rather than by array positions. After a
    // profile restore the DOM order can change and lines can drop out; looking
    // the line up by key means the right number is always clicked, and a line
    // that vanished is reported as skipped instead of silently shifting a
    // different number into its slot.
    const scan = await scanSmsControls(page, 4000, { intent: accountIntent, cardTarget });
    inventory = scan.inventory;
    if (!scan.enabled.length && !primaryHandled && !anySent && directMissing &&
        cardTarget?.account && runConfig?.logAllChannelsDnc === true) {
      return finishDisabledProfile(page, inventory, runConfig);
    }
    let enabledLines = await keySmsLineHandles(scan.enabled);
    const smsBinding = bindSmsProfile(enabledLines, accountIntent, cardTarget);
    if (enabledLines.length && !smsBinding) {
      if (anySent) observe('line_uncertain');
      return anySent ? 'messaged' : { result: 'skipped', reason: SKIP_REASONS.LINES_NOT_FULLY_ATTEMPTED };
    }
    if (primaryHandled) {
      const { profile } = smsBinding || {};
      if (!sameSmsContact(primary.destination, profile) ||
          !hasLineBoundIdentity(enabledLines) || !smsBinding.keys.has(primaryKey)) {
        observe('sms_identity_ambiguous');
        observe('line_uncertain');
        return anySent ? 'messaged' : directSkip();
      }
      enabledLines = enabledLines.filter(line => line.key !== primaryKey);
    }
    // Same duplicate-send protection as the 1st-attempt Everyone engine: if the
    // lines cannot be told apart reliably, message only the first one.
    detectedLines = enabledLines.length + (directCooldown ? 1 : 0);
    const keysAreAmbiguous = enabledLines.length > 1 && !hasLineBoundIdentity(enabledLines);
    const lineKeys     = keysAreAmbiguous
      ? enabledLines.slice(0, 1).map(l => l.key)
      : enabledLines.map(l => l.key);
    const totalLines   = lineKeys.length;
    if (keysAreAmbiguous && enabledLines.length > 1) {
      observe('line_uncertain');
      logger.warn(
        `[EVERYONE_LINE_WALK_RESTRICTED] client=${clientNum} — SMS lines are not identified by phone number; ` +
        `messaging only line 1 of ${enabledLines.length} to rule out a duplicate send`
      );
    }
    logger.info(`[EVERYONE_NEXTACTION_LINE_SCAN] ${totalLines} SMS line(s) found`);
    let dispatched = false;

    for (let lineIdx = 0; lineIdx < totalLines; lineIdx++) {
      const lineKey = lineKeys[lineIdx];
      remainingAfterLine = totalLines - lineIdx - 1;
      logger.info(`[EVERYONE_LINE_START] index=${lineIdx} displayLine=${lineIdx + 1} client=${clientNum}`);
      logger.info(`[EVERYONE_NEXTACTION_LINE_ATTEMPT] line=${lineIdx + 1}/${totalLines} client=${clientNum}`);
      logger.info(`[SMS_LINE_CLICK_TARGET] index=${lineIdx} displayLine=${lineIdx + 1} total=${totalLines}`);
      logger.info(`[SMS_LINE_ATTEMPT_START] line=${lineIdx + 1} total=${totalLines} client=${clientNum} mode=everyone`);

      if (lineIdx > 0) {
        logger.info(`[EVERYONE_LINE_PROFILE_RESTORE_NEEDED] line=${lineIdx + 1}`);
        if (!isPageAlive(page)) {
          logger.warn('[PAGE_CLOSED_GRACEFUL_STOP] page closed before restore — stopping Everyone Mode');
          observe('line_uncertain');
          break;
        }
        enabledLines = await keySmsLineHandles(await restoreProfileAndRequerySmsLines(page, smsBinding, dispatched));
        dispatched = false;
        if (!hasLineBoundIdentity(enabledLines)) {
          observe('line_uncertain');
          break;
        }
        logger.info(`[EVERYONE_LINE_REQUERY_READY] line=${lineIdx + 1} enabled=${enabledLines.length}`);
        await waitForEveryoneModeReady(page, `profile-restore-line${lineIdx + 1}`);
        const rateDelay = 1200 + Math.floor(Math.random() * 800);
        logger.info(`[EVERYONE_MODE_RATE_LIMIT_DELAY] waiting ${rateDelay}ms before next line`);
        await page.waitForTimeout(rateDelay);
      } else {
        logger.info(`[EVERYONE_LINE_PROFILE_RESTORE_SKIPPED] line=${lineIdx + 1} reason=already-on-profile`);
      }

      const targetLine = enabledLines.find(l => l.key === lineKey);
      if (!targetLine) {
        // Counted so the summary accounts for every line detected up front,
        // instead of silently reporting fewer lines than were scanned.
        unavailableLineCount++;
        logger.warn(`[EVERYONE_LINE_SKIPPED] index=${lineIdx} displayLine=${lineIdx + 1} reason=not-available`);
        logger.warn(`[EVERYONE_NEXTACTION_LINE_SKIP] line=${lineIdx + 1} no longer available`);
        continue;
      }

      const btn = targetLine.handle;
      logger.info(`[EVERYONE_SMS_LINE_CLICK_SAFE_START] line=${lineIdx + 1}`);
      try {
        await openSmsControl(page, btn, true);
        dispatched = true;
        logger.info(`[EVERYONE_SMS_LINE_CLICK_SAFE_DONE] line=${lineIdx + 1}`);
        logger.info(`[EVERYONE_NEXTACTION_LINE_CLICK] line=${lineIdx + 1}`);
      } catch (clickErr) {
        unavailableLineCount++;
        logger.warn(`[EVERYONE_NEXTACTION_LINE_CLICK_ERROR] line=${lineIdx + 1}: ${clickErr.message}`);
        continue;
      }

      // Wait for composer/first-contact UI — do NOT use URL-change as success signal.
      // Statflo SMS line clicks are SPA navigations that may keep the same URL;
      // verifying by URL caused false failures (~7 s wasted restore per line).
      await safeWait(page, 600);
      const urlAfterClick = page.url();
      if (urlAfterClick === smsBinding.profile.url) {
        logger.info(`[SMS_LINE_CLICK_NO_URL_CHANGE_IGNORED] line=${lineIdx + 1} — URL unchanged; verifying by composer UI`);
      }
      logger.info(`[SMS_LINE_CLICK_VERIFY_BY_UI] line=${lineIdx + 1} — waiting for composer/first-contact UI`);

      logger.info(`[EVERYONE_SMS_COMPOSER_WAIT_AFTER_LINE_CLICK_START] line=${lineIdx + 1}`);
      const composerResult = await waitForComposerAfterSmsLineClick(page, 13000, targetLine);
      if (composerResult.reason === 'identity-changed' || composerResult.reason === 'blocked') {
        if (anySent) observe('line_uncertain');
        return anySent ? 'messaged' : { result: 'skipped', reason: composerResult.reason === 'blocked'
          ? SKIP_REASONS.HOLD_UNVERIFIED : SKIP_REASONS.LINES_NOT_FULLY_ATTEMPTED };
      }
      logger.info(`[EVERYONE_SMS_COMPOSER_WAIT_AFTER_LINE_CLICK_RESULT] line=${lineIdx + 1} found=${composerResult.found} blockedByRecentContact=${composerResult.blockedByRecentContact ?? false}`);
      if (!composerResult.found) {
        const cooldown = composerResult.blockedByRecentContact
          ? {
              blocked: true,
              // Preserve the detector's verdict — synthesising this object
              // without `kind` made every timeout block count as a cooldown.
              kind:    composerResult.blockKind ?? 'cooldown',
              details: composerResult.blockDetails || 'detected by composer-timeout',
            }
          : { blocked: false };
        if (cooldown.blocked && cooldown.kind === 'dnc') {
          dncBlockedCount++;
          logger.warn(`[SMS_LINE_DNC_SKIPPED] line=${lineIdx + 1} client=${clientNum} — ${cooldown.details} — skipping this line, checking next`);
        } else if (cooldown.blocked) {
          cooldownBlockedCount++;
          logger.info(`[SMS_LINE_UNAVAILABLE_RECENT_CONTACT] line=${lineIdx + 1} client=${clientNum} — ${cooldown.details}`);
          logger.info(`[SMS_LINE_COOLDOWN_SKIP_NO_DNC] line=${lineIdx + 1} client=${clientNum} cooldownCount=${cooldownBlockedCount}`);
          logger.info(`[EVERYONE_LINE_COOLDOWN_SKIPPED] line=${lineIdx + 1} client=${clientNum}`);
        }
        if (!cooldown.blocked) {
          missingComposerCount++;
          if (composerResult.reason === 'timeout') timeoutCount++;
        }
        logger.warn(`[SMS_LINE_ATTEMPT_RESULT] line=${lineIdx + 1} result=${cooldown.blocked ? cooldown.kind : 'no-composer'} mode=everyone`);
        logger.warn(`[EVERYONE_NEXTACTION_COMPOSER_NOT_FOUND] line=${lineIdx + 1}`);
        continue;
      }

      if (composerResult.type === 'firstContact') {
        logger.info(`[NEXTACTION_FIRST_CONTACT_CHOOSER_DETECTED] line=${lineIdx + 1} — calling sendFirstContactPremadeInEveryoneMode`);
        const sent = await sendFirstContactPremadeInEveryoneMode(page, clientNum, lineIdx + 1, targetLine.destination);
        if (sent) {
          logger.info(`[SMS_LINE_ATTEMPT_RESULT] line=${lineIdx + 1} result=sent mode=everyone-first-contact`);
          logger.success(`[EVERYONE_LINE_SENT] index=${lineIdx} displayLine=${lineIdx + 1} client=${clientNum}`);
          anySent = true;
        } else {
          missingComposerCount++;
          logger.warn(`[SMS_LINE_ATTEMPT_RESULT] line=${lineIdx + 1} result=first-contact-failed mode=everyone`);
          logger.warn(`[NEXTACTION_PREMADE_FALLBACK_SKIPPED] line=${lineIdx + 1} — first-contact send failed`);
        }
        continue;
      }

      try {
        await focusAndFillComposerAfterDnc(page, listConfig.text);
        logger.info(`[EVERYONE_NEXTACTION_FILLED] line=${lineIdx + 1}`);
      } catch (fillErr) {
        if (fillErr.isLineRestriction) throw fillErr;
        missingComposerCount++;
        logger.warn(`[EVERYONE_NEXTACTION_FILL_ERROR] line=${lineIdx + 1}: ${fillErr.message}`);
        continue;
      }

      let sendReady = await pollSendEnabled(page, 3000);
      if (!sendReady) {
        sendReady = await retrySendReadyAfterComposerRefresh(page, lineIdx + 1, listConfig.text);
        if (sendReady) {
          logger.info(`[EVERYONE_SEND_READY_RECOVERED_AFTER_REFRESH] line=${lineIdx + 1}`);
        }
      }
      if (!sendReady) {
        const cooldown = await detectSmsBlockedOrCooldownState(page, `everyone-send-line${lineIdx + 1}`);
        if (cooldown.blocked && cooldown.kind === 'dnc') {
          dncBlockedCount++;
          logger.warn(`[SMS_LINE_DNC_SKIPPED] line=${lineIdx + 1} client=${clientNum} — ${cooldown.details} — skipping this line, checking next`);
        } else if (cooldown.blocked) {
          cooldownBlockedCount++;
          logger.info(`[SMS_LINE_UNAVAILABLE_RECENT_CONTACT] line=${lineIdx + 1} client=${clientNum} — ${cooldown.details}`);
          logger.info(`[SMS_LINE_COOLDOWN_SKIP_NO_DNC] line=${lineIdx + 1} client=${clientNum} cooldownCount=${cooldownBlockedCount}`);
        }
        if (!cooldown.blocked) {
          unclearSendCount++;
          observe('line_uncertain');
          await recordPageStructure(page, 'runNextActionEveryoneMode');
        }
        const reason = cooldown.blocked ? cooldown.kind : 'disabled';
        logger.warn(`[SMS_LINE_ATTEMPT_RESULT] line=${lineIdx + 1} result=${reason} mode=everyone`);
        logger.warn(`[EVERYONE_NEXTACTION_SEND_BLOCKED] line=${lineIdx + 1}: ${reason} — skipping`);
        continue;
      }

      const isDupe = await checkForDuplicateMessage(page, listConfig.text);
      if (isDupe) {
        logger.warn(`[DUPLICATE_PROTECTION] client=${clientNum} line=${lineIdx + 1}: last message already matches template`);
        matchingMessage = true;
      } else {
        await clickSend(page, listConfig.text, undefined, targetLine.destination);
        const confirmed = await waitForMessageDeliveryConfirmation(page, 10000);
        if (confirmed) {
          logger.success(`[EVERYONE_LINE_SENT] index=${lineIdx} displayLine=${lineIdx + 1} client=${clientNum}`);
          logger.success(`[EVERYONE_NEXTACTION_LINE_SENT] client=${clientNum} line=${lineIdx + 1} SENT`);
          logger.info(`[SMS_LINE_ATTEMPT_RESULT] line=${lineIdx + 1} result=sent mode=everyone`);
          anySent = true;
          await waitForEveryoneModeReady(page, `post-send-line${lineIdx + 1}`);
          const rateDelay = 1200 + Math.floor(Math.random() * 800);
          logger.info(`[EVERYONE_MODE_RATE_LIMIT_DELAY] waiting ${rateDelay}ms before next line`);
          await page.waitForTimeout(rateDelay);
        } else {
          logger.warn(`[SMS_LINE_ATTEMPT_RESULT] line=${lineIdx + 1} result=not-confirmed mode=everyone`);
          logger.warn(`[EVERYONE_LINE_SKIPPED] index=${lineIdx} displayLine=${lineIdx + 1} reason=delivery-not-confirmed`);
          logger.warn(`[SEND_NOT_CONFIRMED] client=${clientNum} line=${lineIdx + 1}: delivery not confirmed`);
          throw new UncertainSendError();
        }
      }
    }
  } catch (fallbackErr) {
    if (remainingAfterLine > 0 && (fallbackErr.isLineRestriction || fallbackErr.isRecentMessage)) {
      observe('line_uncertain');
    }
    if (fallbackErr.isLineRestriction && fallbackErr.kind === 'dnc') {
      dncBlockedCount++;
    } else if (fallbackErr.isRecentMessage) {
      cooldownBlockedCount++;
    } else if (fallbackErr.isUncertainSend || fallbackErr.isDraftChanged || fallbackErr.isSendConflict) {
      if (anySent) observe('line_uncertain');
      if (anySent) return 'messaged';
      throw fallbackErr;
    } else if (!isPageAlive(page) || fallbackErr.message?.includes('Target page, context or browser has been closed') || fallbackErr.message?.includes('Target closed')) {
      logger.warn('[USER_CLOSED_BROWSER_GRACEFUL_STOP] browser closed during Everyone Mode — stopping gracefully');
      logger.info(`[RUN_STOPPED_PAGE_CLOSED] client=${clientNum}`);
      if (anySent) observe('line_uncertain');
      return anySent ? 'messaged' : 'skipped';
    } else {
      if (!profileOpened) observe('profile_unavailable');
      else observe('line_uncertain');
      logger.warn(`[EVERYONE_NEXTACTION_FALLBACK_ERROR] ${fallbackErr.message}`);
    }
  }

  logger.info(`[EVERYONE_NEXTACTION_COMPLETE] client=${clientNum} anySent=${anySent} cooldownBlocked=${cooldownBlockedCount} dncBlocked=${dncBlockedCount} unavailable=${unavailableLineCount}`);
  logger.info(`[CLIENT_LINE_SUMMARY] client=${clientNum} mode=everyone-next dnc=${dncBlockedCount} recentlyMessaged=${cooldownBlockedCount} unavailable=${unavailableLineCount}`);

  if ((anySent || matchingMessage) && (!profileOpened || missingComposerCount || unavailableLineCount || timeoutCount)) {
    observe('line_uncertain');
  }
  if (!anySent && matchingMessage) return matchingMessageSkip();
  if (!anySent && directCooldown && !detectedLines) return directSkip();
  if (!anySent && !profileOpened) return { result: 'skipped', reason: 'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE' };
  if (!anySent && !detectedLines) return noUsableLinesSkip(inventory);
  if (!anySent && unclearSendCount) return { result: 'skipped', reason: SKIP_REASONS.SEND_STATE_UNCERTAIN };
  if (!anySent) {
    const reason = resolveSkipReason({
      totalLines: detectedLines, cooldownCount: cooldownBlockedCount,
      dncCount: dncBlockedCount, noComposeCount: missingComposerCount, timeoutCount,
    });
    logger.info(`[CLIENT_FINAL_DECISION] client=${clientNum} result=skipped reason=${reason}`);
    return { result: 'skipped', reason };
  }

  logger.info(`[CLIENT_FINAL_DECISION] client=${clientNum} result=messaged reason=everyone-sent`);
  return 'messaged';
}

/**
 * Process one client at rowIndex.
 * Returns: 'messaged' | 'dnc' | 'skipped' | 'failed'
 */
async function processClient(page, rowIndex, runConfig) {
  const { list, mode, delayProfile } = runConfig;
  const listConfig = config.lists[list];

  const navMode = listConfig.navMode || 'nextActionFilter';

  logger.info(`─── Client ${rowIndex + 1} ───`);

  // Hoisted so catch block can reference them for hold-on / page-closed bookkeeping.
  let clientName = `Client #${rowIndex + 1}`;
  let clientKey  = ''; // populated in the statusFilter branch; '' for nextActionFilter

  try {
    let clientHref = '', selectedCard, selectedAccount = '';

    if (navMode === 'nextActionFilter') {
      // 2nd / 3rd Attempt: clients are in the Conversations Smart Lists view.
      selectedCard = await openSmartListClient(page, runConfig);
      if (!selectedCard) return { result: 'skipped', reason: 'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE' };
      // Gate: wait for the conversation/compose view to be ready before typing.
      await waitForClientDetailReady(page, 'nextActionFilter');
    } else {
      // 1st Attempt (and any future statusFilter lists): clients are in the
      // Accounts page table, opened via a.crm-list-account-name links.
      //
      // Uses a lazy Playwright locator (re-queries DOM at click time) instead of
      // stored element handles to prevent "element not attached to the DOM" errors
      // when the list re-renders between query and click.
      const clientLinks = page.locator(SELECTORS.clientNameLink);
      const linkCount   = await clientLinks.count().catch(() => 0);

      if (rowIndex >= linkCount) {
        logger.info(`Row ${rowIndex} no longer in list — may have been removed`);
        return { result: 'skipped', reason: 'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE' };
      }

      // Read name and href before clicking — locator re-queries DOM each time.
      clientName = await clientLinks.nth(rowIndex)
        .getAttribute('title').then(t => t?.trim() || '').catch(() => '')
        || await clientLinks.nth(rowIndex)
          .textContent().then(t => t?.trim() || `Client #${rowIndex + 1}`).catch(() => `Client #${rowIndex + 1}`);

      // Stable dedup key: prefer href (contains account ID) over display name alone.
      clientHref = await clientLinks.nth(rowIndex)
        .getAttribute('href').then(h => h?.trim() || '').catch(() => '');
      clientKey  = clientHref || normalizeClientName(clientName);
      // Resolve before navigation. A fragment, renderer error or fallback
      // to the post-click URL cannot independently identify the selected row.
      if (runConfig.logAllChannelsDnc === true && clientHref && !clientHref.startsWith('#')) {
        try {
          const selected = new URL(clientHref, config.accountsUrl);
          if (!selected.hash && selected.origin === new URL(config.accountsUrl).origin &&
              (/^\/accounts\/[a-z0-9_-]+\/?$/i.test(selected.pathname) && !selected.search ||
                selected.pathname === '/accounts' && selected.searchParams.size === 1 && selected.searchParams.has('client'))) {
            selectedAccount = smsRouteAccount(selected.href);
          }
        } catch { /* No independent identity; continue the read-only checks. */ }
      }

      // Duplicate-client guard
      if (runConfig.processedClients?.has(clientKey)) {
        logger.warn(`[DUPLICATE_VISIBLE_CLIENT_SKIPPED_THIS_RUN] ${clientName} (key=${clientKey}) already handled this run — skipping`);
        // Return distinct value so the run loop counts this separately from real skips.
        return 'duplicate-skipped';
      }

      logger.info(`Opening client: ${clientName}`);

      // Stability check on a fresh handle (non-stale — just acquired).
      const freshEl    = await clientLinks.nth(rowIndex).elementHandle().catch(() => null);
      const linkStable = freshEl ? await isElementStable(freshEl).catch(() => false) : false;
      logger.info(linkStable ? 'Target visible and stable — clicking' : 'Link stability uncertain — clicking anyway');

      logger.info('Opening client via fresh locator');
      try {
        await clientLinks.nth(rowIndex).scrollIntoViewIfNeeded();
        await clientLinks.nth(rowIndex).click();
      } catch (clickErr) {
        const isDetach = clickErr.message && (
          clickErr.message.includes('not attached') ||
          clickErr.message.includes('detached') ||
          clickErr.message.includes('not connected')
        );
        if (isDetach) {
          logger.warn('Client row handle detached — reacquiring target');
          // Brief settle, then re-wait for list and retry.
          await page.waitForTimeout(300);
          await waitForClientListReady(page, 'statusFilter');
          const freshLinks = page.locator(SELECTORS.clientNameLink);
          const freshCount = await freshLinks.count().catch(() => 0);
          if (rowIndex >= freshCount) {
            logger.info(`Row ${rowIndex} no longer in list after reacquire`);
            return { result: 'skipped', reason: 'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE' };
          }
          logger.info('Reacquired client row successfully');
          await freshLinks.nth(rowIndex).scrollIntoViewIfNeeded();
          await freshLinks.nth(rowIndex).click();
        } else {
          throw clickErr;
        }
      }

      // Gate: wait for SMS buttons (or account content) to be visible before
      // inspectLines() runs. Replaces spaSettle(1500) + humanDelay(2000-4000).
      await waitForClientDetailReady(page, 'statusFilter');
    }

    if (navMode === 'nextActionFilter') {
      // ── 2nd / 3rd Attempt: direct compose flow — no SMS line detection ────────
      // The conversation view is already open after clicking the smartlist card.
      // Do NOT look for SMS buttons. Do NOT run DNC logic.
      logger.info('Using direct-message flow for nextActionFilter');

      // Focus the message textarea using the same fallback ordering as the
      // other composer paths so Mac-specific variants can be handled.
      const { handle: textarea, selector: matchedSelector, destination } =
        await findDirectComposer(page, config.defaultTimeout, selectedCard.target);
      logger.info(`[DIRECT_COMPOSER_FOUND] selector=${matchedSelector}`);
      await textarea.scrollIntoViewIfNeeded();
      await textarea.click();
      await humanDelay(page, delayProfile);

      // Type the configured message
      await typeDirectMessage(page, listConfig.text, textarea);
      logger.info('Typed configured message');
      await humanDelay(page, delayProfile);

      // Verify Send becomes enabled
      let sendReady = await isSendEnabled(page);
      if (!sendReady) {
        sendReady = await retrySendReadyAfterComposerRefresh(page, rowIndex + 1, listConfig.text, matchedSelector);
      }
      if (sendReady) {
        logger.info('Send enabled');
      } else {
        logger.warn('Send button not enabled after typing — textarea may not have registered input');
        throw new HoldOnBlockError('SEND_DISABLED_AFTER_COMPOSER_REFRESH');
      }

      // Send (always live)
      logger.info('[MODE] LIVE');
      const isNavDupe = await checkForDuplicateMessage(page, listConfig.text);
      if (isNavDupe) {
        logger.warn(`[DUPLICATE_PROTECTION] ${clientName}: skipping send — last message already matches template`);
      } else {
        await clickSend(page, listConfig.text, undefined, destination);
        const confirmed = await waitForMessageDeliveryConfirmation(page, 10000);
        if (confirmed) {
          logger.success(`${clientName}: Message SENT`);
          logger.info('[SMS_SENT] mode=normal');
        } else {
          logger.warn(`[SEND_NOT_CONFIRMED] ${clientName}: delivery not confirmed — skipping client to prevent duplicate`);
          logger.info(`[UNCERTAIN_SEND_SKIP_CLIENT] message may have sent, skipping client to prevent duplicate`);
          await humanDelay(page, delayProfile);
          await returnToList(page, list);
          await humanDelay(page, delayProfile);
          throw new UncertainSendError();
        }
      }

      await applyFastReturnDelay(page);
      logger.info('Returning to smart list');
      await returnToList(page, list);
      if (isNavDupe) return matchingMessageSkip();
      // Post-send bookkeeping — wrapped so it never converts a successful send into 'failed'.
      try {
        runConfig.processedClients?.add(normalizeClientName(clientName));
        logger.info(`[CLIENT_SUCCESS_TRACKED] client=${clientName} key=${normalizeClientName(clientName)}`);
      } catch (trackErr) {
        logger.warn(`[CLIENT_TRACK_WARN] bookkeeping error (send succeeded): ${trackErr.message}`);
      }
      return 'messaged';
    }

    // ── 1st Attempt (statusFilter): SMS line detection → Chat Starter / DNC ────
    let clientProfileUrl = page.url();
    if (clientHref) {
      try { clientProfileUrl = new URL(clientHref, page.url()).href; }
      catch { logger.warn('[CLIENT_PROFILE_URL_FALLBACK] invalid row href'); }
    }
    const { hasActiveSms, profileReady, inventory } = await inspectLines(page, { url: clientProfileUrl });

    if (!profileReady) {
      logger.warn(`[CLIENT_PROFILE_UNAVAILABLE_NO_DNC] client=${rowIndex + 1} — account content did not load`);
      if (clientKey) runConfig.processedClients?.add(clientKey);
      await returnToSmartListsDirect(page, list).catch(err => {
        logger.warn(`[CLIENT_PROFILE_UNAVAILABLE_RESTORE_FAILED] ${err.message}`);
      });
      return { result: 'skipped', reason: 'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE' };
    }

    if (!hasActiveSms) {
      // Only the selected row's href, never the URL after navigation,
      // can independently identify the original account for a write.
      if (clientKey) runConfig.processedClients?.add(clientKey);
      const authorized = selectedAccount && selectedAccount === dncProofs.get(inventory)?.account;
      const outcome = await finishDisabledProfile(page, inventory, authorized ? runConfig : null);
      await returnToSmartListsDirect(page, list).catch(e => logger.warn('[RETURNTOLIST_AFTER_SKIP_WARN] ' + e.message));
      return outcome;
    }

    // Statflo opens account detail as SPA state while page.url() can remain the
    // bare /accounts route. Reusing page.url() after a failed SMS line therefore
    // returned to the list instead of reopening this customer, which made every
    // remaining line disappear. The row href carries the stable account id and
    // is the only safe reload target; fall back to page.url() only when Statflo
    // did not provide one.
    const flowCtx = { listConfig, mode, delayProfile, clientName, clientProfileUrl, list };
    const flowOutcome = runConfig.everyoneMode === 'first'
      ? await runFirstAttemptEveryoneMode(page, flowCtx)
      : await runFirstAttemptShared(page, flowCtx);

    // The flow now reports its own verdict. Previously its return value was
    // discarded and every client that reached here was recorded as 'messaged',
    // while blocked lines threw a generic Error and landed in the catch as
    // 'failed' — which is what inflated the failed count for DNC / recently
    // messaged clients.
    const outcome = flowOutcome?.result ?? 'messaged';

    // Bookkeeping is wrapped so it can never convert a real outcome into 'failed'.
    try {
      if (!clientKey) {
        logger.warn('[CLIENT_KEY_MISSING] falling back to clientName for 1st Attempt tracking');
        clientKey = clientName;
      }
      runConfig.processedClients?.add(clientKey);
      logger.info(`[CLIENT_${outcome === 'messaged' ? 'SUCCESS' : 'HANDLED'}_TRACKED] client=${clientName} key=${clientKey} outcome=${outcome}`);
    } catch (trackErr) {
      logger.warn(`[CLIENT_TRACK_WARN] bookkeeping error (outcome=${outcome}): ${trackErr.message}`);
    }

    if (outcome === 'skipped') {
      logger.warn(`[CLIENT_SKIPPED_NOT_FAILED] client=${rowIndex + 1} name="${clientName}" reason=${flowOutcome.reason}`);
      return { result: 'skipped', reason: flowOutcome.reason };
    }
    if (outcome === 'failed') {
      let failUrl = 'unknown';
      try { failUrl = page.url(); } catch { /* page may be gone */ }
      logger.error(`[CLIENT_FAILURE_SUMMARY] client=${rowIndex + 1} list=${list} error=${flowOutcome.error?.message ?? flowOutcome.reason} url=${failUrl}`);
      return { result: 'failed', reason: flowOutcome.reason };
    }
    return 'messaged';

  } catch (err) {
    if (err.isDraftChanged || err.isSendConflict) {
      const key = clientKey || normalizeClientName(clientName);
      if (key) runConfig.processedClients?.add(key);
      await returnToList(page, list).catch(() => {});
      if (err.isSendConflict) return { result: 'failed', reason: err.message };
      return { result: 'skipped', reason: err.message };
    }
    if (err.isUncertainSend) {
      // Send was clicked but delivery unconfirmed — skip safely, do not retry or DNC.
      logger.warn(`[UNCERTAIN_SEND_SKIP_CLIENT] client ${rowIndex + 1}: uncertain send — skipping safely`);
      const key = clientKey || normalizeClientName(clientName);
      if (key) runConfig.processedClients?.add(key);
      await returnToSmartListsDirect(page, list).catch(() => {});
      return { result: 'skipped', reason: SKIP_REASONS.SEND_STATE_UNCERTAIN };
    }
    if (err.isBrowserClosed || !isPageAlive(page) || err.message?.includes('Target page, context or browser has been closed')) {
      logger.warn('[USER_CLOSED_BROWSER_GRACEFUL_STOP] browser closed');
      logger.warn('[RUN_STOPPED_BROWSER_CLOSED] browser was closed — marking run as stopped');
      return 'browser_closed';
    }
    if (err.isLineRestriction) {
      if (clientKey) runConfig.processedClients?.add(clientKey);
      await returnToSmartListsDirect(page, list).catch(() => {});
      return { result: 'skipped', reason: err.message };
    }
    if (err.isHoldOnBlock) {
      logger.warn(`[FIRST_ATTEMPT_CLIENT_SKIPPED_HOLD_ON_NO_DNC] client=${rowIndex + 1} name="${clientName}"`);
      logger.info(`[FIRST_ATTEMPT_PENDING_OR_HOLDON_SKIP_CONTINUE] client="${clientName}" — marked handled for this run, returning to list`);
      logger.info(`[FIRST_ATTEMPT_CLIENT_REMEMBERED] client=${rowIndex + 1} name="${clientName}"`);
      try {
        const remKey = clientKey || normalizeClientName(clientName);
        if (remKey) runConfig.processedClients?.add(remKey);
      } catch { /* non-critical */ }
      return { result: 'skipped', reason: SKIP_REASONS.HOLD_UNVERIFIED };
    }
    // Structured failure summary — makes post-run log inspection actionable
    let lastUrl = 'unknown';
    try { lastUrl = page.url(); } catch { /* page may be gone */ }
    logger.error(`[CLIENT_FAILURE_SUMMARY] client=${rowIndex + 1} list=${list} error=${err.message} url=${lastUrl}`);
    logger.error(`Client ${rowIndex + 1} failed`, err);
    await returnToSmartListsDirect(page, list).catch(() => {});
    return 'failed';
  }
}

// ─── Doctor mode ─────────────────────────────────────────────────────────────

/**
 * Check all selectors against the live page and print a detailed report.
 * Does not click anything destructive.
 *
 * Page context is detected automatically:
 *   - Accounts/list page: checks accounts selectors and smart list sidebar.
 *   - Client profile page: checks SMS, chat, DNC, and modal selectors.
 *   - Unknown page: shows a warning and skips the irrelevant group.
 */
async function runDoctor(page) {
  const chalk = require('chalk');
  logger.banner('Doctor Mode — Selector Check');

  // Never print a live URL: it may still contain a sign-in callback.

  // Detect page context by presence of known confirmed elements.
  const onAccountsList = !!(await page.$(SELECTORS.clientNameLink).catch(() => null));
  const onClientProfile = !!(await page.$(SELECTORS.smsButton).catch(() => null));

  let pageContext;
  if (onClientProfile) {
    pageContext = 'profile';
    console.log(`  Page context: ${chalk.cyan('client profile page')}\n`);
  } else if (onAccountsList) {
    pageContext = 'accounts';
    console.log(`  Page context: ${chalk.green('accounts / smart list page')}\n`);
  } else {
    pageContext = 'unknown';
    console.log(`  Page context: ${chalk.yellow('unknown — navigate to the accounts page or open a client profile')}\n`);
  }

  // ── Navigation selectors (accounts page only) ────────────────────────────
  console.log(chalk.bold('  ── Smart List Navigation Selectors ────────────────────'));
  if (pageContext !== 'accounts') {
    console.log(chalk.yellow('  SKIPPED — navigate to the accounts page to check navigation selectors.\n'));
  } else {
    const navChecks = [
      ['Smart Lists nav',         SELECTORS.smartListsNav,           'accounts page'],
      ['Status dropdown (1st)',   SELECTORS.statusDropdown,          'accounts page'],
      ['Apply btn (status/1st)',  SELECTORS.statusFilterApplyButton, 'accounts page'],
      ['Apply btn (nextAction)',  SELECTORS.nextActionApplyButton,   'accounts page'],
      ['Conversations nav',       SELECTORS.conversationsNav,        'accounts page'],
      ['Smart Lists tab',         SELECTORS.smartListsTab,           'conversations page'],
      ['Filters button (sl)',     SELECTORS.slFilterButton,          'smart lists page'],
      ['Next Action filter btn',  SELECTORS.nextActionFilterButton,  'smart lists filters'],
      ['Smart list card (first)', SELECTORS.smartListCardFirst,      'smart lists results'],
      ['Smart list card (any)',   SELECTORS.smartListCard,           'smart lists results'],
      ['Client name link',        SELECTORS.clientNameLink,          'accounts page'],
      ['Client row (derived)',  SELECTORS.clientRow,               'accounts page'],
      ['Pagination next',       SELECTORS.paginationNext,          'accounts page'],
    ];
    await runSelectorChecks(page, navChecks, chalk);
  }

  // ── Accounts page selectors ───────────────────────────────────────────────
  const accountsChecks = [
    ['Client name link', SELECTORS.clientNameLink, 'accounts page'],
    ['Client row',       SELECTORS.clientRow,      'accounts page'],
    ['Pagination next',  SELECTORS.paginationNext, 'accounts page'],
  ];

  console.log(chalk.bold('  ── Accounts Page Selectors ─────────────────────────────'));
  if (pageContext !== 'accounts') {
    console.log(chalk.yellow('  SKIPPED — not on the accounts page.\n'));
  } else {
    await runSelectorChecks(page, accountsChecks, chalk);
  }

  // ── Client profile selectors ──────────────────────────────────────────────
  const profileChecks = [
    ['SMS button',           SELECTORS.smsButton,                  'profile'],
    ['SMS button (disabled)',SELECTORS.smsButtonDisabled,          'profile'],
    ['Chat Starter',         SELECTORS.chatStarterButton,          'profile (after SMS click)'],
    ['Chat Starter Next',    SELECTORS.chatStarterNextButton,      'profile (chat starter open)'],
    ['Draft field',          SELECTORS.draftField,                 'profile (chat starter open)'],
    ['Message input',        SELECTORS.messageInput,               'profile (chat open)'],
    ['Send button',          SELECTORS.sendButton,                 'profile (message ready)'],
    ['Return to list',       SELECTORS.returnToListButton,         'profile'],
    ['Account details btn',  SELECTORS.accountDetailsButton,       'profile'],
    ['Log Activity button',  SELECTORS.logActivityMenuItem,        'profile'],

    ['All Channels radio',   SELECTORS.dncAllChannelsRadio,        'profile (modal open)'],
    ['Note textarea',        SELECTORS.activityNoteTextarea,       'profile (modal open)'],
    ['DNC Save button',      SELECTORS.activityConfirmButton,      'profile (modal open)'],
  ];

  console.log(chalk.bold('\n  ── Client Profile Selectors ────────────────────────────'));
  if (pageContext !== 'profile') {
    console.log(chalk.yellow('  SKIPPED — open a client profile page, then re-run doctor.\n'));
  } else {
    await runSelectorChecks(page, profileChecks, chalk);
    // Diagnostic only. Never open, fill or save an activity. The outcome
    // dropdown may depend on a manually chosen interaction type.
    for (const [label, selector, value] of [
      ['Interaction', SELECTORS.customerInteractionDropdown, SELECTORS.dncValues.customerInteractionValue],
      ['Outcome', SELECTORS.outcomeDropdown, SELECTORS.dncValues.outcomeValue],
    ]) {
      const readiness = await waitForDropdown(page, selector, value, 3000);
      logger.info('[ACTIVITY_DROPDOWN_CHECK] ' + label + ': ' + readiness + ' (read only)');
    }
  }

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log(chalk.bold('\n  To fix a NOT FOUND selector:'));
  console.log('  1. Keep the browser open (press ENTER when done, not before)');
  console.log('  2. Open Chrome DevTools → Elements tab');
  console.log('  3. Inspect the element you need');
  console.log('  4. Copy the selector into src/selectors.js');
  console.log('  5. Re-run: npm run doctor\n');
}

async function runSelectorChecks(page, checks, chalk) {
  let found = 0, notFound = 0;
  for (const [label, sel] of checks) {
    const selList = Array.isArray(sel) ? sel : [sel];
    let matchedSel = null;
    for (const s of selList) {
      if (!s) continue;
      try {
        const el = await page.$(s);
        if (el) { matchedSel = s; break; }
      } catch (e) {
        // invalid selector — note the error
        console.log(`  ${chalk.red('ERROR').padEnd(18)} ${label}`);
        console.log(`             ${chalk.gray('selector error: ' + e.message.split('\n')[0])}`);
        notFound++;
        continue;
      }
    }
    if (matchedSel) {
      found++;
      console.log(`  ${chalk.green('FOUND').padEnd(18)} ${label}`);
      console.log(`             ${chalk.gray('via: ' + matchedSel)}`);
    } else {
      notFound++;
      const tried = selList.slice(0, 2).join(', ') + (selList.length > 2 ? ', …' : '');
      console.log(`  ${chalk.red('NOT FOUND').padEnd(18)} ${label}`);
      console.log(`             ${chalk.gray('tried: ' + tried)}`);
    }
  }
  console.log(chalk.gray(`\n  ${found} found, ${notFound} not found`));
}

// ─── Dedicated nextActionFilter run path (2nd / 3rd Attempt) ─────────────────

// A failed light probe is not a failed customer. Recover only navigation,
// never the previous card action. Full navigation has its own readiness gate.
async function restoreSmartListsContextIfNeeded(page, listName) {
  let snapshot = await waitForClientListReady(page, 'nextActionFilter', listName, 1800);
  if (snapshot.state === 'unknown' && ['loading', 'unstable'].includes(snapshot.reason)) {
    // Let an actual in-flight list update settle before reapplying the filter.
    snapshot = await waitForClientListReady(page, 'nextActionFilter', listName, 8200);
  }
  if (snapshot.state !== 'unknown') return snapshot;
  logger.info('[NEXT_ACTION_SHARED_RESTORE_SMARTLISTS] verifying filtered list via full navigation');
  const restored = await navigateToSmartList(page, listName);
  if (!restored || restored.state === 'unknown') throw listVerificationError(restored?.reason || 'unreadable');
  logger.info('[NEXT_ACTION_SHARED_RESTORE_SUCCESS] verified ' + restored.state);
  return restored;
}

async function assertCorrectListContext(page, listName) {
  if (config.lists[listName]?.navMode !== 'nextActionFilter') return;
  return restoreSmartListsContextIfNeeded(page, listName);
}
/**
 * Click the "View Account" link/button from a Smart Lists conversation card.
 * Tries stable selectors first; falls back to the DOM-path as a last resort.
 */
async function clickViewAccount(page) {
  const candidates = SELECTORS.viewAccountLink;
  const deadline = Date.now() + 8000;
  do {
    // Prefer explicit View Account controls. Never guess between multiple
    // generic /accounts/ links while a contact panel is still loading.
    for (const selector of candidates) {
      const ready = [];
      for (const el of await page.$$(selector).catch(() => [])) {
        if (await readState(el, 'action') === 'ready') ready.push(el);
      }
      if (ready.length > 1) break;
      if (ready.length === 1) {
        // Keep any explicit account binding private and compare it with the
        // live profile after navigation. The bridge's cached URL may lag a SPA.
        const intent = await ready[0].evaluate(el => ({
          url: el.closest('a[href]')?.href || '',
          account: el.closest('[data-account-id]')?.getAttribute('data-account-id') || '',
          contact: el.closest('[data-contact-id]')?.getAttribute('data-contact-id') || '',
        }));
        if (!await activateControl(ready[0])) throw new Error('View Account is hidden, disabled or covered');
        logger.info('Clicked View Account');
        return intent;
      }
    }
    await page.waitForTimeout(200);
  } while (Date.now() < deadline);
  await recordPageStructure(page, 'clickViewAccount');
  throw new Error('No unique, usable View Account control');
}

/**
 * Shared multi-line SMS fallback for nextActionFilter (2nd AND 3rd Attempt).
 *
 * Called whenever the primary direct-message flow is blocked (no textarea,
 * or Send never enables). Identical behavior for both list types — the only
 * intentional differences (message text, DNC flag) come from listConfig.
 *
 * State machine:
 *   State A — Account profile  (SMS buttons visible, Log Activity reachable)
 *   State B — Single-line SMS composer  (after clicking a line button)
 *
 * After each line click:
 *   - Wait up to 6 s for #message-input (State B)
 *   - If found → focus, fill, verify length, poll Send, click Send
 *   - If not found → page.goBack() → return to State A → re-query → next line
 *
 * Unverified or exhausted lines are skipped, never written as All Channels DNC.
 */
/**
 * Recover only the captured profile. Reopening the first card in a refreshed
 * list can silently select another account.
 */
async function performFullSmsLineRecovery(page, binding) {
  if (!binding?.keys.size || binding.invalid || !smsRouteAccount(binding.profile.url)) return [];
  try {
    await page.goto(binding.profile.url, { waitUntil: 'domcontentloaded', timeout: 8000 });
    await page.waitForTimeout(800);
    return await restoredSmsControls(page, binding);
  } catch { return []; }
}

async function dismissOneSignalOverlay(page) {
  try {
    const removed = await page.evaluate(() => {
      const el = document.querySelector('#onesignal-slidedown-container');
      if (el) { el.remove(); return true; }
      return false;
    });
    if (removed) logger.info('[ONESIGNAL_OVERLAY_DISMISSED]');
  } catch { /* non-fatal — page may not support evaluate */ }
}

async function handleNextActionMultiLineFallback(page, clientNum, listConfig, mode, delayProfile, listName, cardTarget, dncConfig) {
  logger.info(`[NEXT_ACTION_SHARED_FALLBACK_START] listName="${listName}" client=${clientNum}`);
  logger.info('Direct-message flow blocked — opening View Account');
  await dismissOneSignalOverlay(page);
  // A Smart List card can remain mounted while its detail pane is in a
  // transient/error state (for example, Statflo's "We seem to have lost you"
  // screen).  In that state there is no View Account control to click.  Do
  // not turn a missing fallback control into a fatal client failure: restore
  // the list and record a safe, non-DNC skip so the run can continue.
  let accountIntent;
  try {
    accountIntent = await clickViewAccount(page);
  } catch (viewAccountErr) {
    logger.warn(
      `[NEXT_ACTION_ACCOUNT_VIEW_UNAVAILABLE] client=${clientNum} — ${viewAccountErr.message}; restoring Smart Lists and skipping safely`
    );
    await restoreSmartListsContextIfNeeded(page, listName).catch((restoreErr) => {
      logger.warn(`[NEXT_ACTION_ACCOUNT_VIEW_RESTORE_FAILED] client=${clientNum} — ${restoreErr.message}`);
    });
    return { result: 'skipped', reason: 'SKIPPED_ACCOUNT_VIEW_UNAVAILABLE' };
  }
  await page.waitForTimeout(600);

  let lineAttempts       = 0; // number of lines actually entered the attempt body
  let cooldownBlockedCount = 0; // lines skipped because of recent-contact cooldown
  let dncBlockedCount      = 0; // lines skipped because that line is truly DNC
  let uncertainBlockedCount = 0; // Send disabled for an unknown UI reason; never DNC
  let composerFound      = false;
  let fillFailed         = false; // composer was found but fill/send had automation error
  let resultReason       = 'unknown';

  // ── Initial SMS line scan ─────────────────────────────────────────────────
  logger.info('[NEXT_ACTION_SHARED_SMS_SCAN] scanning SMS lines after View Account');
  const scan = await scanSmsControls(page, 4000, { intent: accountIntent, cardTarget });
  const initialLines = await keySmsLineHandles(scan.enabled);
  const smsBinding = bindSmsProfile(initialLines, accountIntent, cardTarget);
  if (initialLines.length && !smsBinding) {
    return { result: 'skipped', reason: SKIP_REASONS.LINES_NOT_FULLY_ATTEMPTED };
  }
  let enabledLines = initialLines;
  const initialTotalLines = initialLines.length;
  const initialKeys = new Set(initialLines.map(line => line.key));
  // Lines we have SELECTED — prevents re-picking the same line and looping.
  const attemptedKeys     = new Set();
  // Require evidence of a composer or line restriction before counting a
  // selected line as inspected. A dispatched click alone isn't sufficient.
  const enteredKeys = new Set();
  let composerTimedOut = false;
  // Set when any collected line lacked a unique identity at any point. Tallies
  // built from ambiguous keys can double-count one physical line, so they are
  // not a sound basis for marking someone Do Not Contact.
  let lineIdentityAmbiguous = hasAmbiguousLineKeys(enabledLines);

  if (initialTotalLines === 0) {
    resultReason = 'no-enabled-lines';
    logger.warn('[NEXT_ACTION_SHARED_SMS_SCAN] no usable SMS controls');
    if (cardTarget?.account && dncConfig?.logAllChannelsDnc === true) {
      const outcome = await finishDisabledProfile(page, scan.inventory, dncConfig);
      await returnToList(page, listName).catch(e => logger.warn('[RETURNTOLIST_AFTER_FALLBACK_WARN] ' + e.message));
      return outcome;
    }
  } else {
    logger.info(`[NEXT_ACTION_SHARED_SMS_SCAN] ${initialTotalLines} enabled SMS line(s) found`);
  }

  // ── Line attempt loop ─────────────────────────────────────────────────────
  //
  // Lines are chosen by STABLE IDENTITY, not by position. `lineAttempts` counts
  // how many lines have been entered; `attemptedKeys` records which ones.
  //
  // The enabled set may shrink or reorder after a reload.
  // Recovery must stay on this profile and use only the original line keys.

  while (attemptedKeys.size < initialTotalLines) {

    // ── Page-closed guard ─────────────────────────────────────────────────────
    if (page.isClosed()) {
      logger.warn('[PAGE_CLOSED_GRACEFUL_STOP] page closed — stopping fallback run');
      break;
    }

    // ── Pick the first line we have not entered yet ──────────────────────────
    let target = enabledLines.find(l => initialKeys.has(l.key) && !attemptedKeys.has(l.key));

    // ── Nothing left in the current list — try full recovery ─────────────────
    if (!target) {
      logger.info(`[SMS_LINE_ATTEMPTED_SET] attempted=${lineAttempts} total=${initialTotalLines}`);
      logger.info('[SMS_LINE_FULL_RECOVERY_START]');

      enabledLines = await keySmsLineHandles(await performFullSmsLineRecovery(page, smsBinding));
      lineIdentityAmbiguous = lineIdentityAmbiguous || hasAmbiguousLineKeys(enabledLines);

      if (enabledLines.length === 0) {
        logger.warn('[SMS_LINE_FULL_RECOVERY_FAILED]');
        break; // cannot reach more lines — exit loop, let the guards below decide
      }

      logger.info(`[SMS_LINE_FULL_RECOVERY_SUCCESS] enabled=${enabledLines.length}`);

      target = enabledLines.find(l => initialKeys.has(l.key) && !attemptedKeys.has(l.key));
      if (!target) {
        logger.warn(`[SMS_LINE_NEXT_AVAILABLE_NONE] recovery surfaced no untried line — attempted=${lineAttempts}/${initialTotalLines}`);
        break;
      }
    }

    // ── Enter attempt for the selected line ──────────────────────────────────
    attemptedKeys.add(target.key);
    lineAttempts++;
    const lineNum = lineAttempts;
    logger.info(`[SMS_LINE_ATTEMPT] line=${lineNum} total=${initialTotalLines}`);
    logger.info(`[SMS_LINE_ATTEMPT_START] line=${lineNum} total=${initialTotalLines} client=${clientNum}`);

    // ── A. Click line button ────────────────────────────────────────────────
    const btn = target.handle;

    logger.info(`[SMS_LINE_CLICK_TARGET] line=${lineNum}`);
    logger.info(`[SMS_LINE_CLICK_SAFE_START] line=${lineNum}`);
    try {
      await openSmsControl(page, btn, true);
      // NOTE: entering the line is confirmed further down, not here. A
      // dispatched click only proves JavaScript fired an event — not that
      // Statflo opened the SMS line.
      logger.info(`[SMS_LINE_CLICK_SAFE_DONE] line=${lineNum}`);
      logger.info(`[SMS_LINE_CLICK_FIRED] line=${lineNum}`);
    } catch (clickErr) {
      logger.warn(`[SMS_LINE_CLICK_ERROR] line=${lineNum}`);
      if (attemptedKeys.size === initialTotalLines || target.ambiguous) break;
      enabledLines = await keySmsLineHandles(await restoreProfileAndRequerySmsLines(page, smsBinding, false));
      lineIdentityAmbiguous = lineIdentityAmbiguous || hasAmbiguousLineKeys(enabledLines);
      logger.info(`[SMS_LINE_REQUERY_AFTER_RESTORE] total=${enabledLines.length} untried=${enabledLines.filter(l => !attemptedKeys.has(l.key)).length}`);
      continue;
    }

    await page.waitForTimeout(400);

    // ── B. Wait for composer ────────────────────────────────────────────────
    logger.info(`[SMS_COMPOSER_WAIT_AFTER_LINE_CLICK_START] line=${lineNum}`);
    logger.info(`[NEXT_ACTION_SHARED_COMPOSER_WAIT] waiting for composer on line ${lineNum}`);
    const composerResult = await waitForComposerAfterSmsLineClick(page, 13000, target);
    if (composerResult.reason === 'identity-changed') break;
    if (composerResult.reason === 'blocked') return { result: 'skipped', reason: SKIP_REASONS.HOLD_UNVERIFIED };
    logger.info(`[SMS_COMPOSER_WAIT_AFTER_LINE_CLICK_RESULT] line=${lineNum} found=${composerResult.found} blockedByRecentContact=${composerResult.blockedByRecentContact ?? false}`);

    // ── Confirm the line actually opened ────────────────────────────────────
    // This, not the click, is what counts toward "every line was tried". A
    // composer means Statflo opened the line; a classified cooldown/DNC means
    // Statflo answered for that line. An unclassified composer timeout is
    // neither — it is automation/UI uncertainty, and treating it as a tried
    // line let a client whose lines all silently failed to open fall through
    // to an account-wide DNC with no positive evidence of anything.
    if (!target.ambiguous && (composerResult.found || composerResult.blockedByRecentContact)) {
      enteredKeys.add(target.key);
    } else {
      if (composerResult.reason === 'timeout') composerTimedOut = true;
      logger.warn(`[SMS_LINE_NOT_CONFIRMED_OPEN] line=${lineNum} — insufficient evidence of a distinct open line`);
    }

    if (!composerResult.found) {
      // Split by the detector's verdict. Counting a positively-identified DNC
      // as a cooldown made resolveSkipReason() report
      // SKIPPED_ALL_LINES_RECENTLY_MESSAGED for lines that are permanently
      // opted out. Either way the client is skipped, never failed and never
      // freshly DNC-logged.
      if (composerResult.blockedByRecentContact && composerResult.blockKind === 'dnc') {
        dncBlockedCount++;
        logger.warn(`[SMS_LINE_DNC_SKIPPED] line=${lineNum} client=${clientNum} — ${composerResult.blockDetails || 'detected by composer wait'} — skipping this line, checking next`);
      } else if (composerResult.blockedByRecentContact) {
        cooldownBlockedCount++;
        logger.info(`[SMS_LINE_UNAVAILABLE_RECENT_CONTACT] line=${lineNum} client=${clientNum} — recent-contact block detected by composer wait`);
        logger.info(`[SMS_LINE_COOLDOWN_SKIP_NO_DNC] line=${lineNum} client=${clientNum} cooldownCount=${cooldownBlockedCount}`);
      }
      logger.warn(`[SMS_LINE_ATTEMPT_RESULT] line=${lineNum} result=${composerResult.blockedByRecentContact ? (composerResult.blockKind === 'dnc' ? 'dnc' : 'cooldown') : 'no-composer'}`);
      logger.warn(`[SMS_LINE_TRY_NEXT] line=${lineNum} — no composer; restoring account profile and trying next line`);
      logger.info(`[SMS_LINE_NEXT_AVAILABLE_SEARCH] line=${lineNum} looking for next enabled line after failure`);
      if (attemptedKeys.size === initialTotalLines || target.ambiguous) break;
      enabledLines = await keySmsLineHandles(await restoreProfileAndRequerySmsLines(page, smsBinding));
      lineIdentityAmbiguous = lineIdentityAmbiguous || hasAmbiguousLineKeys(enabledLines);
      logger.info(`[SMS_LINE_REQUERY_AFTER_RESTORE] total=${enabledLines.length} untried=${enabledLines.filter(l => !attemptedKeys.has(l.key)).length}`);
      if (enabledLines.some(l => !attemptedKeys.has(l.key))) {
        logger.info(`[SMS_LINE_NEXT_AVAILABLE_FOUND] available=${enabledLines.filter(l => !attemptedKeys.has(l.key)).length}`);
      } else {
        logger.warn(`[SMS_LINE_NEXT_AVAILABLE_NONE] no more lines after line=${lineNum}`);
      }
      continue; // loop escalates to full recovery when no untried line remains
    }

    // ── C. Handle composer type ─────────────────────────────────────────────
    composerFound = true;
    const settleMs = config.sendReadySettleMs ?? 1500;
    logger.info(`[NEXT_ACTION_SHARED_COMPOSER_FOUND] composer present on line ${lineNum} type=${composerResult.type}`);

    if (composerResult.type === 'firstContact' && config.usePremadesWhenNoTextbox !== false) {
      // ── C1. First-contact premade flow ──────────────────────────────────────
      // Statflo is showing premade cards or a Chat Starter wizard instead of a
      // regular textarea.  Use the same premade helpers as 1st Attempt / Everyone Mode.
      logger.info(`[SMS_LINE_FIRST_CONTACT_PREMADE_FLOW_START] line=${lineNum} client=${clientNum}`);

      const premadeTarget = { destination: target.destination };
      let premadeOk = false;

      try {
        const topOk = await runTopPremadeFlow(page, premadeTarget);
        if (topOk) {
          logger.info(`[SMS_LINE_PREMADE_TOP_FOUND] line=${lineNum}`);
          premadeOk = true;
        }
      } catch (err) { if (err.isLineRestriction || err.isDraftChanged || err.isSendConflict) throw err; }

      if (!premadeOk && !premadeTarget.wizard) {
        try {
          const botOk = await runBottomChatStarterFlow(page, premadeTarget);
          if (botOk) {
            logger.info(`[SMS_LINE_PREMADE_BOTTOM_FOUND] line=${lineNum}`);
            premadeOk = true;
          }
        } catch (err) { if (err.isLineRestriction || err.isDraftChanged || err.isSendConflict) throw err; }
      }

      if (!premadeOk) {
        logger.warn(`[SMS_LINE_PREMADE_FLOW_FAILED] line=${lineNum} client=${clientNum} — no premade option clicked`);
        if (attemptedKeys.size === initialTotalLines || target.ambiguous) break;
        enabledLines = await keySmsLineHandles(await restoreProfileAndRequerySmsLines(page, smsBinding));
        lineIdentityAmbiguous = lineIdentityAmbiguous || hasAmbiguousLineKeys(enabledLines);
        logger.info(`[SMS_LINE_REQUERY_AFTER_RESTORE] total=${enabledLines.length} untried=${enabledLines.filter(l => !attemptedKeys.has(l.key)).length}`);
        composerFound = false;
        continue;
      }

      logger.info(`[SMS_LINE_PREMADE_CLICKED] line=${lineNum}`);
      logger.info(`[SMS_SEND_READY_WAIT_START] line=${lineNum} settle=${settleMs}ms`);
      await page.waitForTimeout(settleMs);
      const premadeSendReady = await pollSendEnabled(page, config.sendConfirmTimeoutMs ?? 6000, 150, premadeTarget);

      if (!premadeSendReady) {
        await recordPageStructure(page, 'handleNextActionMultiLineFallback');
        logger.warn(`[SMS_LINE_PREMADE_SEND_READY] line=${lineNum} sendReady=false`);
        logger.warn(`[SMS_SEND_READY_FALSE_AFTER_SETTLE] line=${lineNum} client=${clientNum}`);
        if (attemptedKeys.size === initialTotalLines || target.ambiguous) break;
        enabledLines = await keySmsLineHandles(await restoreProfileAndRequerySmsLines(page, smsBinding));
        lineIdentityAmbiguous = lineIdentityAmbiguous || hasAmbiguousLineKeys(enabledLines);
        logger.info(`[SMS_LINE_REQUERY_AFTER_RESTORE] total=${enabledLines.length} untried=${enabledLines.filter(l => !attemptedKeys.has(l.key)).length}`);
        if (enabledLines.some(l => !attemptedKeys.has(l.key))) {
          logger.info(`[SMS_LINE_NEXT_AVAILABLE_FOUND] available=${enabledLines.filter(l => !attemptedKeys.has(l.key)).length}`);
        } else {
          logger.warn(`[SMS_LINE_NEXT_AVAILABLE_NONE] no more lines after line=${lineNum}`);
        }
        composerFound = false;
        continue;
      }

      logger.info(`[SMS_LINE_PREMADE_SEND_READY] line=${lineNum} sendReady=true`);
      logger.info(`[SMS_SEND_READY_TRUE] line=${lineNum}`);
      logger.info(`[POST_DNC_SEND_CLICK] clicking Send (premade) on line ${lineNum}`);
      logger.info('[MODE] LIVE');
      // The selected premade draft is checked for duplicates at dispatch.
      await clickSend(page, undefined, premadeTarget, target.destination);
      logger.info(`[SMS_LINE_PREMADE_SEND_SUCCESS] line=${lineNum}`);
      logger.info(`[SMS_LINE_SEND_CLICKED] line=${lineNum}`);
      const premadeConfirmed = await waitForMessageDeliveryConfirmation(page, 10000);
      if (premadeConfirmed) {
        logger.success(`Client ${clientNum}: Message SENT (first-contact premade) on line ${lineNum}`);
        logger.success(`[NORMAL_MODE_FALLBACK_LINE_SENT] client=${clientNum} line=${lineNum}`);
        logger.info(`[SMS_LINE_MESSAGE_SENT] client=${clientNum} line=${lineNum}`);
        logger.info('[SMS_SENT] mode=normal-first-contact-premade');
      } else {
        logger.warn(`[SEND_NOT_CONFIRMED] client=${clientNum} line=${lineNum}: premade delivery not confirmed`);
        logger.info('[UNCERTAIN_SEND_SKIP_CLIENT] message may have sent, skipping client to prevent duplicate');
        throw new UncertainSendError();
      }

      logger.info(`[SMS_LINE_ATTEMPT_RESULT] line=${lineNum} result=sent-premade`);
      resultReason = `sent-premade-line-${lineNum}`;
      logger.info(`[NEXT_ACTION_SHARED_RESULT] client=${clientNum} list="${listName}" lineAttempts=${lineAttempts} composerFound=true sent=true dncLogged=false reason=${resultReason}`);
      logger.info(`[CLIENT_FINAL_DECISION] client=${clientNum} result=messaged reason=sent-premade-line-${lineNum}`);
      return 'messaged';
    }

    // ── C2. Regular textarea fill ────────────────────────────────────────────
    try {
      await focusAndFillComposerAfterDnc(page, listConfig.text);
      logger.info(`[NEXT_ACTION_SHARED_TEXTAREA_FILLED] message filled on line ${lineNum}`);
      logger.info(`[SMS_LINE_MESSAGE_PASTED] len=${listConfig.text?.length ?? 0} line=${lineNum}`);
    } catch (fillErr) {
      if (fillErr.isLineRestriction) throw fillErr;
      logger.error(`[SMS_FALLBACK_FILL_FAILED] fill failed on line ${lineNum}: ${fillErr.message}`);
      // Composer WAS found — this is an automation error, not a "no SMS lines" condition.
      // Set fillFailed so the post-loop code skips DNC and returns 'skipped' instead.
      fillFailed = true;
      if (attemptedKeys.size === initialTotalLines || target.ambiguous) break;
      enabledLines = await keySmsLineHandles(await restoreProfileAndRequerySmsLines(page, smsBinding));
      lineIdentityAmbiguous = lineIdentityAmbiguous || hasAmbiguousLineKeys(enabledLines);
      logger.info(`[SMS_LINE_REQUERY_AFTER_RESTORE] total=${enabledLines.length} untried=${enabledLines.filter(l => !attemptedKeys.has(l.key)).length}`);
      composerFound = false;
      continue;
    }

    // ── D. Settle + poll Send ───────────────────────────────────────────────
    logger.info(`[SMS_SEND_READY_WAIT_START] line=${lineNum} settle=${settleMs}ms`);
    await page.waitForTimeout(settleMs);
    const sendReady = await pollSendEnabled(page, config.sendConfirmTimeoutMs ?? 6000);
    if (sendReady) {
      logger.info(`[SMS_SEND_READY_TRUE] line=${lineNum}`);
    }
    logger.info(`[NEXT_ACTION_SHARED_SEND_READY] line ${lineNum} sendReady=${sendReady}`);

    if (!sendReady) {
      const recoveredSendReady = await retrySendReadyAfterComposerRefresh(page, lineNum, listConfig.text);
      if (recoveredSendReady) {
        logger.info(`[SMS_SEND_READY_RECOVERED_AFTER_REFRESH] line=${lineNum}`);
        logger.info(`[POST_DNC_SEND_CLICK] clicking Send on line ${lineNum}`);
        logger.info('[MODE] LIVE');
        const isRecoveredDupeFallback = await checkForDuplicateMessage(page, listConfig.text);
        if (isRecoveredDupeFallback) {
          logger.warn(`[DUPLICATE_PROTECTION] client=${clientNum} line=${lineNum}: skipping send — last message already matches template`);
          return matchingMessageSkip();
        } else {
          await clickSend(page, listConfig.text, undefined, target.destination);
          logger.info(`[SMS_LINE_SEND_CLICKED] line=${lineNum}`);
          const confirmed = await waitForMessageDeliveryConfirmation(page, 10000);
          if (confirmed) {
            logger.success(`Client ${clientNum}: Message SENT on line ${lineNum}`);
            logger.success(`[NORMAL_MODE_FALLBACK_LINE_SENT] client=${clientNum} line=${lineNum}`);
            logger.info(`[SMS_LINE_MESSAGE_SENT] client=${clientNum} line=${lineNum}`);
            logger.info('[SMS_SENT] mode=normal');
          } else {
            logger.warn(`[SEND_NOT_CONFIRMED] client=${clientNum} line=${lineNum}: delivery not confirmed — skipping client to prevent duplicate`);
            logger.info('[UNCERTAIN_SEND_SKIP_CLIENT] message may have sent, skipping client to prevent duplicate');
            throw new UncertainSendError();
          }
        }

        logger.info(`[SMS_LINE_ATTEMPT_RESULT] line=${lineNum} result=sent`);
        resultReason = `sent-line-${lineNum}`;
        logger.info(`[NEXT_ACTION_SHARED_RESULT] client=${clientNum} list="${listName}" lineAttempts=${lineAttempts} composerFound=true sent=true dncLogged=false reason=${resultReason}`);
        logger.info(`[CLIENT_FINAL_DECISION] client=${clientNum} result=messaged reason=sent-line-${lineNum}`);
        return 'messaged';
      }

      const cooldown = await detectSmsBlockedOrCooldownState(page, `send-blocked-line${lineNum}`);
      if (cooldown.blocked && cooldown.kind === 'dnc') {
        dncBlockedCount++;
        logger.warn(`[SMS_LINE_DNC_SKIPPED] line=${lineNum} client=${clientNum} — ${cooldown.details} — skipping this line, checking next`);
      } else if (cooldown.blocked) {
        cooldownBlockedCount++;
        logger.info(`[SMS_LINE_UNAVAILABLE_RECENT_CONTACT] line=${lineNum} client=${clientNum} — ${cooldown.details}`);
        logger.info(`[SMS_LINE_COOLDOWN_SKIP_NO_DNC] line=${lineNum} client=${clientNum} cooldownCount=${cooldownBlockedCount}`);
        logger.info(`[SMS_SEND_BLOCKED_COOLDOWN_DETECTED] line=${lineNum}`);
      } else {
        uncertainBlockedCount++;
        await recordPageStructure(page, 'handleNextActionMultiLineFallback');
        logger.warn(`[SMS_SEND_BLOCKED_SELECTOR_UNCERTAIN] line=${lineNum} — Send not enabled but no cooldown block detected`);
        logger.warn(`[SMS_LINE_UNCERTAIN_SKIP_NO_DNC] line=${lineNum} client=${clientNum} uncertainCount=${uncertainBlockedCount}`);
      }
      logger.warn(`[SMS_SEND_READY_FALSE_AFTER_SETTLE] line=${lineNum} client=${clientNum}`);
      logger.warn(`[SMS_LINE_ATTEMPT_RESULT] line=${lineNum} result=${cooldown.blocked ? cooldown.kind : 'disabled'}`);
      logger.warn(`[SMS_LINE_TRY_NEXT] line=${lineNum} — Send unavailable — trying next line`);
      logger.info(`[SMS_LINE_NEXT_AVAILABLE_SEARCH] line=${lineNum} looking for next enabled line after send-blocked`);
      if (attemptedKeys.size === initialTotalLines || target.ambiguous) break;
      enabledLines = await keySmsLineHandles(await restoreProfileAndRequerySmsLines(page, smsBinding));
      lineIdentityAmbiguous = lineIdentityAmbiguous || hasAmbiguousLineKeys(enabledLines);
      logger.info(`[SMS_LINE_REQUERY_AFTER_RESTORE] total=${enabledLines.length} untried=${enabledLines.filter(l => !attemptedKeys.has(l.key)).length}`);
      if (enabledLines.some(l => !attemptedKeys.has(l.key))) {
        logger.info(`[SMS_LINE_NEXT_AVAILABLE_FOUND] available=${enabledLines.filter(l => !attemptedKeys.has(l.key)).length}`);
      } else {
        logger.warn(`[SMS_LINE_NEXT_AVAILABLE_NONE] no more lines after line=${lineNum}`);
      }
      composerFound = false;
      continue;
    }

    // ── E. Send ─────────────────────────────────────────────────────────────
    logger.info(`[POST_DNC_SEND_CLICK] clicking Send on line ${lineNum}`);
    logger.info('[MODE] LIVE');
    const isDupeFallback = await checkForDuplicateMessage(page, listConfig.text);
    if (isDupeFallback) {
      logger.warn(`[DUPLICATE_PROTECTION] client=${clientNum} line=${lineNum}: skipping send — last message already matches template`);
      return matchingMessageSkip();
    } else {
      await clickSend(page, listConfig.text, undefined, target.destination);
      logger.info(`[SMS_LINE_SEND_CLICKED] line=${lineNum}`);
      const confirmed = await waitForMessageDeliveryConfirmation(page, 10000);
      if (confirmed) {
        logger.success(`Client ${clientNum}: Message SENT on line ${lineNum}`);
        logger.success(`[NORMAL_MODE_FALLBACK_LINE_SENT] client=${clientNum} line=${lineNum}`);
        logger.info(`[SMS_LINE_MESSAGE_SENT] client=${clientNum} line=${lineNum}`);
        logger.info('[SMS_SENT] mode=normal');
      } else {
        logger.warn(`[SEND_NOT_CONFIRMED] client=${clientNum} line=${lineNum}: delivery not confirmed — skipping client to prevent duplicate`);
        logger.info('[UNCERTAIN_SEND_SKIP_CLIENT] message may have sent, skipping client to prevent duplicate');
        throw new UncertainSendError();
      }
    }

    logger.info(`[SMS_LINE_ATTEMPT_RESULT] line=${lineNum} result=sent`);
    resultReason = `sent-line-${lineNum}`;
    logger.info(`[NEXT_ACTION_SHARED_RESULT] client=${clientNum} list="${listName}" lineAttempts=${lineAttempts} composerFound=true sent=true dncLogged=false reason=${resultReason}`);
    logger.info(`[CLIENT_FINAL_DECISION] client=${clientNum} result=messaged reason=sent-line-${lineNum}`);
    return 'messaged';
  }

  // ── All lines exhausted or full recovery failed ───────────────────────────
  logger.info(`[SMS_LINE_ATTEMPTED_SET] attempted=${lineAttempts} total=${initialTotalLines}`);
  logger.warn(`[SMS_LINE_EXHAUSTED] client=${clientNum} — ${lineAttempts}/${initialTotalLines} line(s) tried, none succeeded cooldownBlocked=${cooldownBlockedCount} dncBlocked=${dncBlockedCount} uncertainBlocked=${uncertainBlockedCount}`);
  logger.info(`[CLIENT_LINE_SUMMARY] client=${clientNum} lines=${initialTotalLines} attempted=${lineAttempts} dnc=${dncBlockedCount} recentlyMessaged=${cooldownBlockedCount} uncertain=${uncertainBlockedCount}`);
  logger.warn(`[NORMAL_MODE_NO_FALLBACK_AVAILABLE] client=${clientNum}`);
  logger.warn(`[SMS_LINE_ALL_EXHAUSTED] ${lineAttempts}/${initialTotalLines} line attempt(s) completed — no send path for client ${clientNum}`);

  // ── Hard guard: never mark a contact DNC on lines we never tried ──────────
  //
  // Logging DNC writes to the customer's record in Statflo, so it must only
  // happen when every line detected on this account was actually entered. The
  // walk could previously fall short without saying so: a line that dropped out
  // of the enabled list shifted the ones behind it down a slot, the positional
  // lookup ran off the end, the loop broke early — and with no cooldown, DNC or
  // fill error recorded, execution fell straight through to the DNC write. The
  // eligible line was never attempted and the contact was marked Do Not Contact.
  //
  // A zero count is handled separately as an unverified skip.
  // enteredKeys, not lineAttempts: a click that threw on a detached handle
  // still incremented lineAttempts, so two failed clicks satisfied
  // "attempted === detected" and let the DNC write through with neither line
  // ever opened. Ambiguous identity is refused for the same reason — tallies
  // built from colliding keys can count one physical line twice.
  if (initialTotalLines === 1 && cooldownBlockedCount === 1 && lineAttempts === 1) {
    // One response to one fresh click does not require proving distinctness
    // across multiple lines. No retry or account-wide DNC is authorized.
    await returnToList(page, listName).catch(() => {});
    return { result: 'skipped', reason: SKIP_REASONS.RECENTLY_MESSAGED_SINGLE_LINE };
  }
  if (initialTotalLines > 0 && (enteredKeys.size < initialTotalLines || lineIdentityAmbiguous)) {
    resultReason = composerTimedOut && !lineIdentityAmbiguous
      ? SKIP_REASONS.COMPOSER_TIMEOUT : SKIP_REASONS.LINES_NOT_FULLY_ATTEMPTED;
    logger.warn(
      `[SMS_LINE_INCOMPLETE_NO_DNC] client=${clientNum} — entered ${enteredKeys.size}/${initialTotalLines} line(s), ` +
      `selected=${lineAttempts}, identityAmbiguous=${lineIdentityAmbiguous}; ` +
      `refusing to log DNC unless every line was actually opened and uniquely identified`
    );
    logger.info(`[NEXT_ACTION_SHARED_RESULT] client=${clientNum} list="${listName}" lineAttempts=${lineAttempts} composerFound=${composerFound} sent=false dncLogged=false reason=${resultReason}`);
    logger.info(`[CLIENT_FINAL_DECISION] client=${clientNum} result=skipped reason=${resultReason}`);
    await returnToList(page, listName).catch(e => logger.warn('[RETURNTOLIST_AFTER_FALLBACK_WARN] ' + e.message));
    return { result: 'skipped', reason: resultReason };
  }

  // If the composer was reached but fill failed due to an automation error, do NOT
  // log DNC — the SMS line is active and the contact should not be marked Do Not Contact.
  if (fillFailed) {
    resultReason = 'automation-send-failed';
    logger.warn(`[SMS_LINE_FILL_FAILED_NO_DNC] client=${clientNum} — composer found but fill had automation error — skipping without DNC`);
    logger.info(`[NEXT_ACTION_SHARED_RESULT] client=${clientNum} list="${listName}" lineAttempts=${lineAttempts} composerFound=true sent=false dncLogged=false reason=${resultReason}`);
    logger.info(`[CLIENT_FINAL_DECISION] client=${clientNum} result=skipped reason=automation-send-failed`);
    await returnToList(page, listName).catch(e => logger.warn('[RETURNTOLIST_AFTER_FALLBACK_WARN] ' + e.message));
    return { result: 'skipped', reason: SKIP_REASONS.NO_TEXT_AREA_OR_PREMADE_AVAILABLE };
  }

  // A disabled Send button without a positive cooldown or DNC signal is an
  // unknown UI state, not proof the customer has no contactable number. Walk
  // every remaining line first, then skip safely. Historical runs showed this
  // ambiguous state falling through to a new DNC after all lines were tried.
  if (uncertainBlockedCount > 0) {
    resultReason = SKIP_REASONS.SEND_STATE_UNCERTAIN;
    logger.warn(`[CLIENT_SKIPPED_SEND_STATE_UNCERTAIN_NO_DNC] client=${clientNum} uncertain=${uncertainBlockedCount} of ${lineAttempts} line(s) — refusing DNC without a positive DNC signal`);
    logger.info(`[NEXT_ACTION_SHARED_RESULT] client=${clientNum} list="${listName}" lineAttempts=${lineAttempts} composerFound=${composerFound} sent=false dncLogged=false reason=${resultReason}`);
    logger.info(`[CLIENT_FINAL_DECISION] client=${clientNum} result=skipped reason=${resultReason}`);
    await returnToList(page, listName).catch(e => logger.warn('[RETURNTOLIST_AFTER_FALLBACK_WARN] ' + e.message));
    return { result: 'skipped', reason: resultReason };
  }

  // If any line was blocked for a business reason (already messaged recently, or
  // that line is DNC), skip the client cleanly. Never log a NEW DNC in this case:
  // a cooldown means "come back later", and an existing DNC is already recorded.
  if (cooldownBlockedCount > 0 || dncBlockedCount > 0) {
    const reason = resolveSkipReason({
      totalLines:     initialTotalLines,
      cooldownCount:  cooldownBlockedCount,
      dncCount:       dncBlockedCount,
      noComposeCount: 0,
    });
    resultReason = reason;
    logger.warn(`[CLIENT_SKIPPED_LINE_RESTRICTIONS_NO_DNC] client=${clientNum} — cooldown=${cooldownBlockedCount} dnc=${dncBlockedCount} of ${lineAttempts} line(s) — skipping without logging DNC`);
    logger.info(`[NEXT_ACTION_SHARED_RESULT] client=${clientNum} list="${listName}" lineAttempts=${lineAttempts} composerFound=${composerFound} sent=false dncLogged=false reason=${resultReason}`);
    logger.info(`[CLIENT_FINAL_DECISION] client=${clientNum} result=skipped reason=${reason}`);
    await returnToList(page, listName).catch(e => logger.warn('[RETURNTOLIST_AFTER_FALLBACK_WARN] ' + e.message));
    return { result: 'skipped', reason };
  }

  // Neither an empty scan nor a failed premade flow establishes opt-out.
  await returnToList(page, listName).catch(e => logger.warn('[RETURNTOLIST_AFTER_FALLBACK_WARN] ' + e.message));
  if (!initialTotalLines) return noUsableLinesSkip(scan.inventory);
  logger.warn('[SMS_LINE_NO_USABLE_COMPOSER] No verified send path; account left unchanged');
  return { result: 'skipped', reason: SKIP_REASONS.NO_TEXT_AREA_OR_PREMADE_AVAILABLE };
}

// Backward-compat alias — runNextActionList previously called this name.
const handleNextActionDncFallback = handleNextActionMultiLineFallback;

// Sentinel error class — caught by runNextActionList to trigger DNC fallback.
class DncFallbackNeeded extends Error {
  constructor(directMissing = false) {
    super('DNC_FALLBACK');
    this.isDncFallback = true;
    this.directMissing = directMissing;
  }
}

// A failed resolver is a technical outcome, not a restriction, draft edit,
// or attempted Send. Stop this account without walking to another line.
class SendConflictError extends Error {
  constructor(state) {
    super('send_' + state);
    this.isSendConflict = true;
    observe(this.message);
  }
}

class DraftChangedError extends Error {
  constructor() { super(SKIP_REASONS.DRAFT_CHANGED); this.isDraftChanged = true; }
}

// Same hard non-dispatch stop as a replaced draft; never route this through
// View Account or attempt a different line, even in Everyone mode.
class SendTargetChangedError extends DraftChangedError {
  constructor() {
    super();
    this.name = 'SEND_TARGET_CHANGED';
    observe('send_target_changed');
  }
}

// Sentinel error class — send was clicked but delivery unconfirmed.
// Do NOT retry, do NOT DNC, do NOT try another line — skip client safely.
class UncertainSendError extends Error {
  constructor() {
    super('UNCERTAIN_SEND');
    this.isUncertainSend = true;
    observe('send_uncertain');
  }
}

function recordLineRestriction(kind) {
  observe('sms_' + kind);
  if (kind === 'dnc') logger.info('[SMS_LINE_DNC_DETECTED] Existing line restriction; account unchanged.');
  else logger.info('[SMS_COOLDOWN_DETECTED] This line was already messaged recently.');
}

// A pre-dispatch restriction is final for this number, even if its toast
// disappears. It is never a receipt or authorization to write an activity.
class LineRestrictionError extends Error {
  constructor(kind) {
    // An isolated notice proves only the selected line. Only resolveSkipReason
    // may roll an entirely checked set into ALL_LINES_DNC.
    super(kind === 'dnc' ? SKIP_REASONS.LINES_NOT_FULLY_ATTEMPTED : SKIP_REASONS.RECENTLY_MESSAGED_SINGLE_LINE);
    this.isLineRestriction = true;
    this.isRecentMessage = kind === 'cooldown';
    this.kind = kind;
    recordLineRestriction(kind);
  }
}

function stopRestrictedLine(kind) {
  if (kind === 'dnc' || kind === 'cooldown') throw new LineRestrictionError(kind);
}

class HoldOnBlockError extends Error {
  constructor(msg = 'HOLD_ON_BLOCK') { super(msg); this.isHoldOnBlock = true; }
}

// Sentinel: browser/page was closed by the user mid-run.
// Causes the main loop to break immediately and report status=browser_closed.
class BrowserClosedError extends Error {
  constructor() { super('BROWSER_CLOSED'); this.isBrowserClosed = true; }
}

// Bound the direct lookup before trying View Account. Record just the final
// state, not one event per poll.
async function findDirectComposer(page, timeoutMs = 10000, cardTarget) {
  const start = Date.now();
  let field, wrongRecipient = false;
  let consistentlyAbsent = true;
  do {
    field = await probeComposer(page);
    if (field.handle) {
      const destination = await readSmsDestination(page, field.handle);
      // A click can leave the previous thread fully interactive while the SPA
      // loads. Wait for the selected identity before even focusing the draft.
      if ((cardTarget?.account || cardTarget?.contact) && !sameSmsContact(cardTarget, destination)) {
        wrongRecipient = true;
        await page.waitForTimeout(200);
        continue;
      }
      const routeAccount = smsRouteAccount(destination?.url);
      if (!destination || (destination.account && routeAccount &&
          destination.account !== routeAccount)) throw new SendTargetChangedError();
      if (routeAccount && !destination.account) destination.account = routeAccount;
      observe('composer_ready');
      return { ...field, destination };
    }
    // A restriction can replace the entire editor. Check during the wait,
    // before a toast can disappear. Never assign the prior conversation's
    // notice to a different card while the selected thread is still loading.
    const kind = await smsNoticeKind(page, 'unreadable');
    if (field.unreadable || field.state !== 'missing' || kind !== '') consistentlyAbsent = false;
    if (kind === 'cooldown' || kind === 'dnc') {
      if (!cardTarget?.account && !cardTarget?.contact) throw new LineRestrictionError(kind);
      const owner = await findReadyControl(page, [
        '[data-testid="conversation-panel"]', '[data-testid="chat-view"]', ...SELECTORS.viewAccountLink,
      ]);
      const current = owner ? await readSmsDestination(page, owner)
        : { url: await page.evaluate(() => document.location?.href).catch(() => '') || page.url() };
      if (sameSmsContact(cardTarget, current)) throw new LineRestrictionError(kind);
      wrongRecipient = true;
    }
    await page.waitForTimeout(200);
  } while (Date.now() - start < timeoutMs);
  if (wrongRecipient) throw new SendTargetChangedError();
  observe('composer_' + field.state);
  const elapsed = Date.now() - start;
  logger.warn(`[DIRECT_MESSAGE_COMPOSER_NOT_FOUND_AFTER_STRONG_WAIT] waited ${elapsed}ms — falling back to View Account`);
  await recordPageStructure(page, 'findDirectComposer');
  throw new DncFallbackNeeded(consistentlyAbsent);
}

async function runNextActionAttemptShared(page, clientNum, listConfig, mode, delayProfile, primary) {
  logger.info(`[PLATFORM_SHARED_FLOW] platform=${process.platform} attempt=2nd/3rd engine=runNextActionAttemptShared client=${clientNum}`);
  logger.info('[DIRECT_MESSAGE_FLOW_START]');

  const { handle: textarea, selector: matchedSelector, destination } =
    await findDirectComposer(page, 10000, primary?.cardTarget);
  if (primary) primary.destination = destination;
  logger.info(`[DIRECT_COMPOSER_FOUND] selector=${matchedSelector}`);

  stopRestrictedLine(await smsNoticeKind(page));
  await textarea.scrollIntoViewIfNeeded();
  await textarea.click();

  await typeDirectMessage(page, listConfig.text, textarea);
  logger.info(`[DIRECT_MESSAGE_PASTED] len=${listConfig.text?.length ?? 0}`);

  const refreshedSendReady = await retrySendReadyAfterComposerRefresh(page, clientNum, listConfig.text, matchedSelector);
  logger.info(`[DIRECT_MESSAGE_SEND_READY_AFTER_REFRESH] client=${clientNum} refreshedSendReady=${refreshedSendReady}`);

  // A disabled Send alone does not establish a cooldown or opt-out.
  // Use the existing fallback signal so the caller can
  // try the next available SMS line on this client.
  const sendReady = refreshedSendReady || await pollSendEnabled(page, 2000);
  if (!sendReady) {
    stopRestrictedLine(await smsNoticeKind(page));
    logger.warn('Send unavailable after typing — checking the account for eligible lines');
    await recordPageStructure(page, 'runNextActionAttemptShared');
    throw new DncFallbackNeeded();
  }

  logger.info('[MODE] LIVE');
  const isNavSharedDupe = await checkForDuplicateMessage(page, listConfig.text);
  if (isNavSharedDupe) {
    logger.warn(`[DUPLICATE_PROTECTION] client=${clientNum}: skipping send — last message already matches template`);
    logger.info(`[NEXT_ACTION_SHARED_RESULT] platform=${process.platform} client=${clientNum} result=duplicate-skipped`);
    return matchingMessageSkip();
  } else {
    await clickSend(page, listConfig.text, undefined, destination);
    logger.info('[DIRECT_SEND_CLICKED]');
    const confirmed = await waitForMessageDeliveryConfirmation(page, 10000);
    if (confirmed) {
      logger.success(`Client ${clientNum}: Message SENT`);
      logger.info('[DIRECT_MESSAGE_SENT]');
      logger.info('[SMS_SENT] mode=normal');
      logger.info('[NEXT_ACTION_STAY_ON_SMARTLISTS]');
      logger.info(`[NEXT_ACTION_SHARED_RESULT] platform=${process.platform} client=${clientNum} result=messaged`);
    } else {
      logger.warn(`[SEND_NOT_CONFIRMED] client=${clientNum}: delivery not confirmed — skipping client to prevent duplicate`);
      logger.info(`[UNCERTAIN_SEND_SKIP_CLIENT] message may have sent, skipping client to prevent duplicate`);
      logger.info(`[NEXT_ACTION_SHARED_RESULT] platform=${process.platform} client=${clientNum} result=uncertain-send`);
      throw new UncertainSendError();
    }
  }
}

// Backward-compat alias
const processNextActionClient = runNextActionAttemptShared;

/**
 * Force-focus and fill #message-input after a DNC transition.
 *
 * After a DNC the SPA re-renders the composer. The element handle from before
 * the navigation is stale. This helper re-waits for the selector, gets a fresh
 * handle, uses three-tier focus escalation, clears stale value via the native
 * setter so React's controlled-input onChange fires, fills, and verifies the
 * value is non-empty before returning.
 *
 * Throws with [SMS_FALLBACK_FILL_FAILED] marker if the textarea cannot be filled.
 */
async function focusAndFillComposerAfterDnc(page, messageText) {
  const { handle: textarea, selector: SELECTOR } = await findDirectComposer(page, 8000);
  stopRestrictedLine(await smsNoticeKind(page));
  if (await textarea.evaluate(el => el.isContentEditable || el.tagName === 'INPUT')) {
    if (!await refreshComposerInputSignals(page, SELECTOR, messageText)) throw new DncFallbackNeeded();
    return;
  }
  await textarea.scrollIntoViewIfNeeded();

  // ── 3. Focus — three escalating strategies ───────────────────────────────
  // All evaluate calls use textarea.evaluate(fn) — avoids passing the handle as a
  // page.evaluate() argument which triggers circular-JSON errors in EmbeddedPage.
  // Strategy A: DOM focus + click
  await textarea.evaluate(function focusComposer(el) { el.focus(); el.click(); });
  let isFocused = await textarea.evaluate(el => document.activeElement === el);

  // Strategy B: double-click via handle
  if (!isFocused) {
    logger.warn('[POST_DNC_TEXTAREA_FOCUSED] strategy A failed — trying double-click');
    await textarea.click({ clickCount: 2, delay: 50 });
    await page.waitForTimeout(200);
    isFocused = await textarea.evaluate(el => document.activeElement === el);
  }

  // Never force a field under an overlay or write into a stale control.
  if (!isFocused || await readState(textarea, 'composer') !== 'ready') {
    observe('composer_disabled');
    throw new Error('[SMS_FALLBACK_FILL_FAILED] Cannot focus a usable composer');
  }

  logger.info(`[POST_DNC_TEXTAREA_FOCUSED] activeElement === ${SELECTOR}: ${isFocused}`);

  // ── 4. Clear stale value via native setter so React onChange fires ────────
  await textarea.evaluate(el => {
    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype, 'value'
    )?.set;
    if (nativeSetter) {
      nativeSetter.call(el, '');
    } else {
      el.value = '';
    }
    el.dispatchEvent(new Event('input',  { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(150);

  // ── 5. Fill — safe DOM evaluate (no handle-as-arg serialization) ──────────
  await textarea.evaluate((el, text) => {
    el.focus();
    el.value = text;
    el.dispatchEvent(new Event('input',  { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new Event('input',  { bubbles: true }));
    }
  }, messageText);

  // ── 6. Verify value ───────────────────────────────────────────────────────
  let value = await textarea.evaluate(el => el.value || el.textContent || '');
  logger.info(`[POST_DNC_TEXTAREA_VALUE_LEN] after fill: ${value.length} chars`);

  // ── 7. Retry: native setter + dispatch if fill did not stick ─────────────
  if (!value || value.trim().length === 0) {
    logger.warn('[POST_DNC_TEXTAREA_VALUE_LEN] fill() did not stick — using native setter');
    await textarea.evaluate((el, text) => {
      const nativeSetter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype, 'value'
      )?.set;
      if (nativeSetter) {
        nativeSetter.call(el, text);
      } else {
        el.value = text;
      }
      el.dispatchEvent(new Event('input',  { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, messageText);
    await page.waitForTimeout(100);
    value = await textarea.evaluate(el => el.value || el.textContent || '');
    logger.info(`[POST_DNC_TEXTAREA_VALUE_LEN] after native setter: ${value.length} chars`);
  }

  // ── 8. Hard guard ─────────────────────────────────────────────────────────
  if (!value || value.trim().length === 0) {
    const msg = `[SMS_FALLBACK_FILL_FAILED] textarea still empty after all fill strategies — aborting`;
    logger.error(msg);
    throw new Error(msg);
  }

  const refreshed = await refreshComposerInputSignals(page, SELECTOR, messageText);
  logger.info(`[POST_DNC_COMPOSER_SIGNAL_REFRESH] selector=${SELECTOR} refreshed=${refreshed}`);
  if (!refreshed) {
    const msg = '[SMS_FALLBACK_FILL_FAILED] composer signal refresh failed or changed message text — aborting';
    logger.error(msg);
    throw new Error(msg);
  }
}

async function retrySendReadyAfterComposerRefresh(page, lineNum, messageText, selector = '#message-input') {
  const refreshed = await refreshComposerInputSignals(page, selector, messageText);
  logger.info(`[SMS_SEND_READY_RECOVERY_ATTEMPT] line=${lineNum} selector=${selector} refreshed=${refreshed}`);
  if (!refreshed) return false;
  await page.waitForTimeout(250);
  const recovered = await pollSendEnabled(page, 2500);
  logger.info(`[SMS_SEND_READY_RECOVERY_RESULT] line=${lineNum} recovered=${recovered}`);
  return recovered;
}

/**
 * Post-DNC send path for nextActionFilter (2nd / 3rd Attempt).
 *
 * After a DNC fallback the page is left on the Account view. When the next
 * card is opened, the SMS composer needs extra time to settle. Uses
 * focusAndFillComposerAfterDnc for reliable textarea fill with verification.
 */
async function processNextActionClientAfterDnc(page, clientNum, listConfig, mode, delayProfile) {
  logger.info('[3RD_ATTEMPT_AFTER_DNC] Post-DNC transition — entering focusAndFillComposerAfterDnc');

  try {
    await focusAndFillComposerAfterDnc(page, listConfig.text);
  } catch (err) {
    if (err.isLineRestriction) throw err;
    logger.error(`[SMS_FALLBACK_FILL_FAILED] fill failed: ${err.message}`);
    throw new DncFallbackNeeded();
  }

  const sendReady = await pollSendEnabled(page, 3000);
  logger.info(`[POST_DNC_SEND_READY] pollSendEnabled result: ${sendReady}`);
  if (!sendReady) {
    logger.warn('[SMS_SEND_BLOCKED_SELECTOR_UNCERTAIN] Send button not enabled after fill — triggering line fallback');
    throw new DncFallbackNeeded();
  }

  logger.info('[MODE] LIVE');
  const isPostDncDupe = await checkForDuplicateMessage(page, listConfig.text);
  if (isPostDncDupe) {
    logger.warn(`[DUPLICATE_PROTECTION] client=${clientNum}: skipping send (post-DNC) — last message already matches template`);
    return matchingMessageSkip();
  } else {
    logger.info('[POST_DNC_SEND_CLICK] clicking Send');
    await clickSend(page, listConfig.text);
    const confirmed = await waitForMessageDeliveryConfirmation(page, 10000);
    if (confirmed) {
      logger.success(`Client ${clientNum}: Message SENT (post-DNC transition)`);
      logger.info('[SMS_SENT] mode=normal');
    } else {
      logger.warn(`[SEND_NOT_CONFIRMED] client=${clientNum}: delivery not confirmed (post-DNC) — skipping client to prevent duplicate`);
      logger.info(`[UNCERTAIN_SEND_SKIP_CLIENT] message may have sent, skipping client to prevent duplicate`);
      throw new UncertainSendError();
    }
  }
}

/**
 * Complete run loop for nextActionFilter lists (2nd / 3rd Attempt).
 *
 * Owns the full lifecycle from Apply onward:
 *   poll cards → open card → direct-message → return → repeat
 *
 * Returns a stats object: { processed, messaged, failed }
 */
async function runNextActionList(page, runConfig, liveStats = null) {
  const { mode, maxClients, delayProfile } = runConfig;
  const listConfig = config.lists[runConfig.list];

  logger.info('Entering dedicated nextActionFilter run path');

  const stats = liveStats ?? { processed: 0, messaged: 0, dnc: 0, skipped: 0, duplicateSkipped: 0, failed: 0 };
  let consecutiveErrors = 0;
  let lastOutcome = null;
  const maxDisplay = maxClients === Infinity ? '∞' : maxClients;
  let repeatedScans = 0;
  runConfig.processedClients ??= new Set();

  logger.info(`[RUN_START] list="${runConfig.list}" target=${maxDisplay}`);

  while (true) {
    if (page.isClosed()) {
      logger.warn('[PAGE_CLOSED_GRACEFUL_STOP] browser was closed by user — stopping run');
      stats._browserClosed = true;
      break;
    }

    if (stats.processed >= maxClients) {
      logger.info(`[RUN_COMPLETE] target reached (${maxDisplay}) — stopping`);
      break;
    }

    let snapshot;
    try {
      snapshot = await assertCorrectListContext(page, runConfig.list);
    } catch (err) {
      if (page.isClosed()) stats._browserClosed = true;
      else stats._runError = err.runReason || 'smartlist-recovery-failed-before-exhaustion';
      logger.warn('[RUN_ABORT_NAVIGATION_RECOVERY_FAILED] Cannot verify the current Smart Lists page');
      break;
    }
    if (snapshot?.state === 'empty') {
      logger.info('[RUN_LOOP_LIST_EXHAUSTED_CONFIRMED] Smart Lists shows a stable filtered empty state');
      break;
    }
    if (snapshot?.state !== 'populated') {
      stats._runError = listVerificationError(snapshot?.reason || 'unreadable').runReason;
      break;
    }
    logger.info('[RUN_LOOP] cards=' + snapshot.count + ' processed=' + stats.processed + ' sent=' + stats.messaged);

    let cardClientName = '';
    try {
      const label = listConfig.label || runConfig.list;
      const cardNames = await readVerifiedCardNames(page, label, snapshot, runConfig.processedClients);
      logger.info('[CLIENT_CARD_SELECTION_SCAN] visible=' + cardNames.length);
      let selectedIdx = -1;
      for (let i = 0; i < cardNames.length; i++) {
        const name = cardNames[i];
        if (name && !runConfig.processedClients.has(name)) { selectedIdx = i; break; }
      }

      if (selectedIdx < 0) {
        const allKnown = cardNames.length > 0 && cardNames.every(Boolean);
        observe(allKnown ? 'list_already_seen' : 'list_card_changed');
        if (++repeatedScans <= 2) {
          await page.waitForTimeout(500);
          continue;
        }
        stats._runError = allKnown ? 'smartlist-visible-already-processed' : 'smartlist-exhaustion-unverified';
        logger.warn(allKnown
          ? '[CLIENT_ALL_VISIBLE_ALREADY_PROCESSED] No unseen visible cards after recheck; end of list not confirmed'
          : '[SMARTLIST_EXHAUSTION_UNVERIFIED] Could not identify all visible cards');
        break;
      }
      // Electron handles are index-based. Revalidate the exact node, key,
      // active panel and filter in the same renderer turn as the click.
      const clicked = await clickVerifiedSmartCard(page, label, snapshot, selectedIdx, cardNames[selectedIdx]);
      if (!clicked || clicked.aliases?.some(alias => runConfig.processedClients.has(alias))) {
        observe('list_card_changed');
        if (++repeatedScans <= 2) continue;
        stats._runError = listVerificationError('card_changed').runReason;
        break;
      }
      repeatedScans = 0;
      cardClientName = cardNames[selectedIdx];
      // Remember every alias before any send can occur, even if its bridge
      // response is lost and the list returns with a different primary key.
      for (const alias of clicked.aliases || []) runConfig.processedClients.add(alias);
      logger.info('[CLIENT_CARD_SELECTED] index=' + selectedIdx);
      // Short fixed pause — runNextActionAttemptShared polls the textarea itself.
      await safeWait(page, 400);

      let outcome;
      try {
        if (clicked.blocked) throw new SendTargetChangedError();
        // ── Primary: direct-message flow (or Everyone Mode) ───────────────
        logger.info(`[NEXT_ACTION_SHARED_FLOW_START] client=${stats.processed + 1} list="${runConfig.list}" prevOutcome=${lastOutcome ?? 'none'}`);
        if (runConfig.everyoneMode === 'next') {
          outcome = await runNextActionEveryoneMode(page, stats.processed + 1, listConfig, mode, delayProfile, runConfig.list, clicked.target, clicked.checkThread ? undefined : runConfig);
        } else {
          outcome = await runNextActionAttemptShared(page, stats.processed + 1, listConfig, mode, delayProfile, { cardTarget: clicked.target }) ?? 'messaged';
        }
      } catch (innerErr) {
        if (innerErr.isLineRestriction) {
          outcome = { result: 'skipped', reason: innerErr.message };
        } else if (innerErr.isDraftChanged) {
          outcome = { result: 'skipped', reason: innerErr.message };
        } else if (innerErr.isUncertainSend) {
          // Send was clicked but delivery unconfirmed — skip safely, never retry or DNC.
          outcome = { result: 'skipped', reason: SKIP_REASONS.SEND_STATE_UNCERTAIN };
        } else if (innerErr.isDncFallback) {
          // ── Fallback: View Account → inspect lines → DNC decision ────────
          outcome = await handleNextActionMultiLineFallback(
            page, stats.processed + 1, listConfig, mode, delayProfile, runConfig.list, clicked.target,
            innerErr.directMissing === true && !clicked.checkThread ? runConfig : undefined
          );
        } else {
          throw innerErr; // genuine error — re-throw to outer catch
        }
      }

      // The multi-line flows report { result, reason }; older paths report a
      // bare string. Normalize both before any stats or logging happen.
      const outcomeResult = typeof outcome === 'string' ? outcome : (outcome?.result ?? 'skipped');
      const outcomeReason = ['skipped', 'cooldown-skipped'].includes(outcomeResult)
        ? (outcome?.reason || 'SKIPPED_UNKNOWN_RESULT')
        : (typeof outcome === 'string' ? outcome : (outcome?.reason ?? outcome?.result ?? 'unknown'));

      // Remember this client for ALL outcomes — prevents re-clicking the same card
      // if Statflo is slow to remove it from the list after processing.
      if (cardClientName) {
        runConfig.processedClients?.add(cardClientName);
        logger.info(`[SESSION_CLIENT_REMEMBERED] name="${cardClientName}" outcome=${outcomeResult} reason=${outcomeReason}`);
        if (outcomeResult === 'cooldown-skipped' || outcomeResult === 'skipped') {
          logger.info('[SESSION_SKIP_REMEMBERED] Skipped card will not be retried this run');
        }
      }

      // Normalize 'cooldown-skipped' → 'skipped' for stats. Skips are never failures.
      const reportOutcome = outcomeResult === 'cooldown-skipped' ? 'skipped' : outcomeResult;
      lastOutcome = reportOutcome;
      stats.processed++;
      if (reportOutcome === 'messaged') stats.messaged++;
      else if (reportOutcome === 'dnc') {
        stats.dnc++;
        if (outcomeReason === SKIP_REASONS.DNC_SAVED) {
          stats.skipReasons ??= {};
          stats.skipReasons[outcomeReason] = (stats.skipReasons[outcomeReason] ?? 0) + 1;
          logger.info(`[RUN_SKIP_REASON] reason=${outcomeReason} total=${stats.skipReasons[outcomeReason]}`);
        }
      }
      else {
        stats.skipped++;
        stats.skipReasons = stats.skipReasons ?? {};
        stats.skipReasons[outcomeReason] = (stats.skipReasons[outcomeReason] ?? 0) + 1;
        logger.info(`[RUN_SKIP_REASON] reason=${outcomeReason} total=${stats.skipReasons[outcomeReason]}`);
      }
      consecutiveErrors = 0;

      logger.info(`[CLIENT_FINAL_DECISION] client=${stats.processed} result=${reportOutcome} reason=${outcomeReason}`);
      logger.info(`[RUN_CLIENT_DONE] processed=${stats.processed}/${maxDisplay} result=${reportOutcome} reason=${outcomeReason} sent=${stats.messaged} dnc=${stats.dnc} skip=${stats.skipped} fail=${stats.failed}`);

      // The customer outcome is final before navigation recovery begins. A
      // confirmed send must never be reclassified as a failed customer merely
      // because Statflo's sidebar or Smart Lists page failed to reopen.
      if (stats.processed >= maxClients) break;
      try {
        const restored = await restoreSmartListsContextIfNeeded(page, runConfig.list);
        if (restored.state === 'empty') {
          logger.info('[RUN_LOOP_LIST_EXHAUSTED_CONFIRMED] Smart Lists shows a stable filtered empty state');
          break;
        }
      } catch (restoreErr) {
        if (page.isClosed()) { stats._browserClosed = true; break; }
        stats._runError = 'smartlist-recovery-failed-after-outcome';
        if (restoreErr.runReason) stats._runError = restoreErr.runReason;
        logger.error(
          `[RUN_ABORT_NAVIGATION_RECOVERY_FAILED] client outcome preserved as ${reportOutcome}; stopping before another client — ${restoreErr.message}`,
          restoreErr,
        );
        break;
      }

      // Short pause before next card — do NOT navigate away.
      await safeWait(page, 400);

    } catch (err) {
      // Browser closed by user — stop cleanly, no error count increment.
      if (!isPageAlive(page) || err.message?.includes('Target page, context or browser has been closed') || err.message?.includes('Target closed')) {
        logger.warn('[USER_CLOSED_BROWSER_GRACEFUL_STOP] browser closed by user — ending run');
        stats._browserClosed = true;
        logger.info(`[RUN_STOPPED_PAGE_CLOSED] processed=${stats.processed} sent=${stats.messaged}`);
        break;
      }
      if (err.runReason) {
        stats._runError = err.runReason;
        logger.warn('[RUN_ABORT_NAVIGATION_RECOVERY_FAILED] Run interrupted before the next verified action');
        break;
      }
      // Remember the client on error paths too so we don't re-click it.
      if (cardClientName) {
        runConfig.processedClients?.add(cardClientName);
        logger.info(`[SESSION_CLIENT_REMEMBERED] name="${cardClientName}" outcome=error`);
      }

      let finalOutcome = 'result=failed';
      if (err.isUncertainSend || err.isDraftChanged || err.isLineRestriction) {
        // A custom draft changed or UncertainSendError escaped from handleNextActionMultiLineFallback — safe skip, not a failure.
        if (err.isUncertainSend) logger.warn(`[UNCERTAIN_SEND_SKIP_CLIENT] client=${stats.processed + 1}: uncertain send in fallback path — skipping safely`);
        // Record the uncertain outcome first. The next iteration owns recovery.
        stats.processed++;
        stats.skipped++;
        stats.skipReasons ??= {};
        const reason = err.isUncertainSend ? SKIP_REASONS.SEND_STATE_UNCERTAIN : err.message;
        finalOutcome = 'result=skipped reason=' + reason;
        stats.skipReasons[reason] = (stats.skipReasons[reason] ?? 0) + 1;
        logger.info(`[RUN_SKIP_REASON] reason=${reason} total=${stats.skipReasons[reason]}`);
        consecutiveErrors = 0;
      } else {
        logger.error(`[RUN_FAIL] nextActionFilter client ${stats.processed + 1} failed`, err);
        stats.processed++;
        stats.failed++;
        consecutiveErrors++;
        logger.warn(`[RUN_FAIL] consecutive=${consecutiveErrors} processed=${stats.processed}/${maxDisplay}`);
      }

      logger.info(`[RUN_CLIENT_DONE] processed=${stats.processed}/${maxDisplay} ${finalOutcome} sent=${stats.messaged} dnc=${stats.dnc} skip=${stats.skipped} fail=${stats.failed}`);
      await safeWait(page, 400);
    }
  }

  logger.info(`[RUN_SUMMARY] list="${runConfig.list}" processed=${stats.processed} sent=${stats.messaged} dnc=${stats.dnc} skip=${stats.skipped} dupSkip=${stats.duplicateSkipped} fail=${stats.failed}`);
  return stats;
}

module.exports = {
  navigateToSmartList,
  getClientRows,
  waitForStatusListReady,
  verifyPendingReturn,
  waitForSessionTransition,
  recover1stAttemptList,
  inspectLines,
  getSmartListCards,
  runNextActionList,
  processClient,
  runDoctor,
  humanDelay,
  spaSettle,
  // Shared platform-neutral engines — same logic on Mac and Windows
  runFirstAttemptShared,
  runNextActionAttemptShared,
  assertCorrectListContext,
  restoreSmartListsContextIfNeeded,
  handleNextActionMultiLineFallback,
  runFirstAttemptEveryoneMode,
  runNextActionEveryoneMode,
  // Multi-line eligibility helpers (exported for tests)
  SKIP_REASONS,
  resolveSkipReason,
  classifyLineState,
  detectSmsBlockedOrCooldownState,
  // Line identity — exported so the key scheme itself is testable
  keySmsLineHandles,
  hasAmbiguousLineKeys,
  hasLineBoundIdentity,
};
