'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const selectors = require('../src/selectors');
const readiness = require('../src/control-readiness');

const engine = new vm.Script(fs.readFileSync(path.join(__dirname, '../src/statflo.js'), 'utf8'),
  { filename: 'statflo.js' });

// Exercise the actual client dispatchers, line discovery, identity-based walk,
// retry/skip logic and Send boundary. Only the simulated page sees clicks. No
// production configuration, credentials, logger, browser or network is loaded.
async function run(list, everyone, states, {
  anonymous = false, direct = false, reorder = false, failRestore = false, switchProfile = false, conflictingAccount = false,
  aliasScans, directNotice = '', directNumber = '', cardTarget,
} = {}) {
  const first = list === '1st Attempt';
  const processedClients = new Set();
  const opened = [];
  const sends = [];
  const writes = [];
  const checks = [];
  let active = -1;
  let onProfile = false;
  let profileUrl = 'https://example.invalid/accounts/fixture';
  let openedAt = 0;
  let refreshed = false;
  let now = 0;
  const noop = async () => {};
  const state = () => states[direct && !onProfile && active < 0 ? 0 : active];
  const premade = () => state()?.startsWith('premade-');
  const blocked = () => ['dnc', 'cooldown'].includes(state());
  const config = {
    lists: { [list]: { navMode: first ? 'statusFilter' : 'nextActionFilter',
      messageMode: first ? 'chatStarter' : 'text',
      text: first ? null : 'fixture text', dncEnabled: true } },
    delayProfiles: { normal: { min: 0, max: 0 } },
    spaSettleWait: 0, defaultTimeout: 500, postSendReturnDelayMs: 0,
  };
  const dependencies = {
    './config': config, './selectors': selectors, './control-readiness': readiness, dns: {},
    './logger': { info() {}, debug() {}, warn() {}, error() {}, success() {} },
  };
  // Run the engine's own outbound-message lookup and normalization. A matching
  // older message should not hide a different, more recent outbound message.
  const document = {
    querySelectorAll(selector) {
      if (selector.includes('aria-busy') && state() === 'slow') return [{ getClientRects: () => [{}] }];
      if (!selector.includes('outbound')) return [];
      const match = { textContent: '   Fixture  TEXT   ' };
      const other = { textContent: 'Earlier note' };
      return state()?.startsWith('duplicate') ? [other, match] : [match, other];
    },
    getElementById: () => null, querySelector: () => null,
    defaultView: { getComputedStyle: () => ({ visibility: 'visible' }) },
  };
  const context = vm.createContext({
    module: { exports: {} }, process: { platform: 'fixture' }, URL, document, window: document.defaultView,
    getComputedStyle: document.defaultView.getComputedStyle, Date: class extends Date { static now() { return now; } },
    require(id) {
      assert.ok(Object.hasOwn(dependencies, id), 'Unexpected dependency: ' + id);
      return dependencies[id];
    },
  });
  engine.runInContext(context);
  const bot = context.module.exports;
  const client = {
    textContent: async () => 'Fixture',
    getAttribute: async name => name === 'href' ? '/accounts/fixture' : 'Fixture',
    elementHandle: async () => null, scrollIntoViewIfNeeded: noop, click: noop,
  };
  const textarea = {
    isConnected: true, tagName: 'TEXTAREA', value: '', ownerDocument: document,
    getBoundingClientRect: () => ({ width: 160, height: 32 }),
    closest: selector => {
      if (conflictingAccount && selector === '[data-account-id]') return { getAttribute: () => 'other' };
      if (!onProfile && directNumber && selector === '[data-phone]') return { getAttribute: () => directNumber };
      return null;
    },
    matches: selector => selector.includes('textarea'), getAttribute: () => null,
  };
  const composer = {
    evaluate: async (fn, arg) => fn(textarea, arg), click: noop, scrollIntoViewIfNeeded: noop,
    fill: async text => { textarea.value = text; },
  };
  const lines = states.map((status, index) => {
    let loading = status === 'loading';
    let replaced = false;
    const el = {
      isConnected: true, textContent: 'SMS',
      get disabled() {
        if (loading) { loading = false; return true; }
        return status === 'disabled';
      },
      getBoundingClientRect: () => ({ top: 0, left: 0, width: status === 'hidden' ? 0 : 32, height: 32 }),
      ownerDocument: {
        ...document,
        elementFromPoint() {
          if (status !== 'overlay') return el;
          checks.push('overlay');
          return { tagName: 'DIV' };
        },
      },
      contains: node => node === el, closest: () => null, matches: () => false,
      // Simulate the embedded adapter resolving the same index to a different
      // number during the scroll between initial inspection and dispatch.
      scrollIntoView() { replaced = status === 'stale'; },
      getAttribute(name) {
        if (name !== 'data-phone' || anonymous) return null;
        if (replaced) checks.push('stale');
        return replaced ? '2025550199' : '202555010' + index;
      },
      click() {
        active = index;
        openedAt = now;
        // Chat Starter prepares the draft in the UI, not in listConfig.text.
        textarea.value = first ? 'fixture text' : '';
        opened.push(index);
      },
    };
    return {
      evaluate: async (fn, arg) => fn(el, arg), click: async () => el.click(),
      scrollIntoViewIfNeeded: async () => el.scrollIntoView(), boundingBox: async () => el.getBoundingClientRect(),
    };
  });
  const page = {
    url: () => profileUrl, isClosed: () => false,
    mouse: { click: async () => opened.push('coordinate fallback') },
    waitForTimeout: async ms => { now += ms; },
    locator: () => ({ nth: () => client, count: async () => 1 }),
    goto: async () => {
      if (failRestore && sends.length) throw new Error('fixture: profile missing');
      if (switchProfile && opened.length) profileUrl = 'https://example.invalid/accounts/other';
      active = -1;
    }, goBack: async () => { active = -1; },
    waitForSelector: async selector => (await page.$$(selector))[0] || null,
    $: async selector => (await page.$$(selector))[0] || null,
    $$: async selector => {
      if (selector === selectors.smartListCard || selector === selectors.smartListCardFirst) return [client];
      if (selector === selectors.accountDetailsButton) return [{ isVisible: async () => true }];
      if (state() === 'timeout' || (state() === 'slow' && now - openedAt < 14000)) return [];
      if (state() && !blocked() && !premade() && selector === '#message-input') return [composer];
      if (premade() && selector === selectors.premadeCardItem[0]) return [{ isVisible: async () => true,
        evaluate: async (fn, arg) => fn({ isConnected: true, ownerDocument: document, closest: () => null }, arg) }];
      if (selector === selectors.smsButton) {
        if (reorder && opened.length) return [...lines].reverse();
        // Previously attempted lines disappear from the enabled list after
        // restoring the profile. The next number now occupies a different slot.
        return lines.filter((line, index) => !opened.includes(index));
      }
      return [];
    },
    evaluate: async (fn, dispatch) => {
      if (fn !== readiness.inspectSend) return fn(dispatch);
      if (state() === 'cooldown-on-poll' || (dispatch && state() === 'cooldown-at-click')) return 'cooldown';
      if (state() === 'dnc-on-poll' || (dispatch && state() === 'dnc-at-click')) return 'dnc';
      if (state() === 'premade-disabled') return 'disabled';
      if (state() === 'duplicate-after-refresh' && !refreshed) return 'disabled';
      // Read-only readiness checks now carry the selected SMS destination.
      if (dispatch && !dispatch.probeOnly) {
        // Simulate replacement after the last polling check, at the atomic
        // compare-and-click boundary. A mismatch must not record a click.
        if (state() === 'changed-draft') textarea.value = 'unexpected replacement';
        if (typeof dispatch === 'object' && !dispatch.premade && dispatch.expectedText !== textarea.value) return 'mismatch';
        sends.push(active);
        if (state() === 'interrupted') throw new Error('bridge interrupted after click');
      }
      return 'ready';
    },
  };

  Object.assign(context, {
    waitForClientListReady: async () => ({ state: 'populated', count: 1, keys: ['fixture'] }),
    probeSmartList: async (_page, _label, { action, key }) => {
      const aliases = aliasScans?.[sends.length ? 1 : 0] || ['fixture'];
      if (action === 'names') return { state: 'populated', names: [aliases[0]], aliases: [aliases] };
      assert.equal(action, 'click');
      assert.equal(key, aliases[0]);
      return { state: 'clicked', aliases, target: cardTarget };
    },
    waitForClientDetailReady: noop, waitForEveryoneModeReady: noop, highlightClickTarget: noop,
    returnToSmartListsDirect: noop, returnToList: noop,
    clickViewAccount: async () => { checks.push('View Account'); onProfile = true; },
    waitForFirstAttemptMessageUiReady: async () => blocked() || state() === 'hold' ? 'holdOn' : 'sendEnabled',
    detectSmsBlockedOrCooldownState: async () => ({ blocked: blocked(), kind: state() }),
    smsNoticeKind: async () => direct && !onProfile && directNotice ? directNotice : blocked() ? state() : '',
    runTopPremadeFlow: async () => true,
    focusAndFillComposerAfterDnc: async (page, text) => composer.fill(text),
    refreshComposerInputSignals: async () => { refreshed = true; return true; },
    probeSendState: async () => ({
      sendingActive: sends.includes(active) && !state()?.endsWith('unconfirmed'), sendBtnDisabled: false,
    }),
    // Keep the legacy write path observable even if a future change restores it.
    ensureAccountViewForDnc: async () => true,
    logDncActivity: async () => { writes.push(active); return true; },
  });

  const options = { list, mode: 'live', maxClients: aliasScans ? 2 : 1, delayProfile: 'normal',
    processedClients, everyoneMode: everyone ? (first ? 'first' : 'next') : null };
  let outcome;
  if (first) {
    outcome = await bot.processClient(page, 0, options);
  } else {
    const stats = await bot.runNextActionList(page, options);
    if (aliasScans) assert.equal(stats._runError, 'smartlist-visible-already-processed');
    assert.equal(stats.processed, 1);
    assert.equal(stats.failed, 0);
    assert.equal(stats.dnc, 0);
    assert.equal(stats.messaged + stats.skipped, 1);
    outcome = { result: stats.messaged ? 'messaged' : 'skipped', reason: Object.keys(stats.skipReasons || {})[0] };
  }
  assert.deepEqual(writes, [], 'must never create an All Channels activity');
  assert.equal(processedClients.size, aliasScans?.[0].length ?? 1, 'remember all aliases for the processed client');
  return { opened, sends, result: outcome.result ?? outcome, reason: outcome.reason, refreshed, checks };
}

test('direct cooldown with or without an editor never reopens an unidentified blocked number', async () => {
  for (const list of ['2nd Attempt', '3rd Attempt']) {
    for (const everyone of [false, true]) {
      for (const state of ['eligible', 'cooldown']) {
        const result = await run(list, everyone, [state], {
          direct: true, directNotice: 'cooldown', cardTarget: { account: 'fixture' },
        });
        assert.equal(result.reason, 'SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE');
        assert.equal(result.refreshed, false);
        assert.deepEqual(result.checks, []);
        assert.deepEqual(result.sends, []);
      }
    }
  }
});

test('direct opt-out stays a protected skip before fill, on poll and at dispatch, never a profile retry', async () => {
  for (const everyone of [false, true]) {
    for (const state of ['dnc', 'eligible', 'dnc-on-poll', 'dnc-at-click']) {
      const result = await run('3rd Attempt', everyone, [state, 'eligible'], {
        direct: true, directNumber: '2025550100', directNotice: state === 'eligible' ? 'dnc' : '',
      });
      assert.equal(result.reason, 'SKIPPED_LINES_NOT_FULLY_ATTEMPTED');
      assert.deepEqual(result.checks, []);
      assert.deepEqual(result.sends, []);
    }
  }
});

test('late direct cooldown does not become a successful send or trigger a profile retry', async () => {
  for (const everyone of [false, true]) {
    for (const state of ['cooldown-on-poll', 'cooldown-at-click']) {
      const result = await run('2nd Attempt', everyone, [state], { direct: true });
      assert.equal(result.reason, 'SKIPPED_RECENTLY_MESSAGED_SINGLE_LINE');
      assert.deepEqual(result.checks, []);
      assert.deepEqual(result.sends, []);
    }
  }
});

test('a different account’s cooldown is not attributed to the selected card', async () => {
  for (const everyone of [false, true]) {
    for (const state of ['eligible', 'cooldown']) {
      const result = await run('3rd Attempt', everyone, [state], {
        direct: true, directNotice: 'cooldown', cardTarget: { account: 'other' },
      });
      assert.equal(result.reason, 'SKIPPED_DRAFT_CHANGED');
      assert.deepEqual(result.checks, []);
      assert.deepEqual(result.sends, []);
    }
  }
});

test('Everyone excludes a verified direct cooldown even when it disappears on View Account', async () => {
  const options = { direct: true, directNotice: 'cooldown' };
  // The direct thread was the second row; only the first may be attempted.
  const other = await run('3rd Attempt', true, ['eligible', 'eligible'], { ...options, directNumber: '2025550101' });
  assert.deepEqual(other.opened, [0]);
  assert.deepEqual(other.sends, [0]);
  const both = await run('3rd Attempt', true, ['eligible', 'cooldown'], { ...options, directNumber: '2025550100' });
  assert.deepEqual(both.opened, [1]);
  assert.deepEqual(both.sends, []);
  assert.equal(both.reason, 'SKIPPED_ALL_LINES_RECENTLY_MESSAGED');
});

test('an interrupted Send cannot be retried when the same Smart List card changes primary key', async () => {
  for (const everyone of [false, true]) {
    for (const direct of [false, true]) {
      for (const aliasScans of [
        [['data-account-id:fixture', 'fixture'], ['fixture']],
        [['fixture'], ['data-account-id:fixture', 'fixture']],
        [['data-account-id:fixture', 'data-contact-id:a', 'fixture'], ['data-contact-id:a', 'new preview']],
      ]) {
        const result = await run('3rd Attempt', everyone, ['interrupted'], { direct, aliasScans });
        assert.equal(result.reason, 'SKIPPED_SEND_STATE_UNCERTAIN');
        assert.deepEqual(result.sends, [direct ? -1 : 0]);
      }
    }
  }
});

test('Everyone remembers a confirmed send even if the next account view fails to load', async () => {
  const result = await run('1st Attempt', true, ['eligible', 'eligible'], { failRestore: true });
  assert.deepEqual(result.opened, [0]);
  assert.deepEqual(result.sends, [0]);
  assert.equal(result.result, 'messaged');
});

test('first-attempt restore cannot use a different account with the same remaining number', async () => {
  for (const everyone of [false, true]) {
    const result = await run('1st Attempt', everyone, ['dnc', 'eligible'], { switchProfile: true });
    assert.deepEqual(result.opened, [0]);
    assert.deepEqual(result.sends, []);
  }
});

test('direct URL and explicit account conflict is a non-dispatch stop for both modes', async () => {
  for (const everyone of [false, true]) {
    const result = await run('3rd Attempt', everyone, ['eligible', 'eligible'], { direct: true, conflictingAccount: true });
    assert.equal(result.reason, 'SKIPPED_DRAFT_CHANGED');
    assert.deepEqual(result.sends, []);
    assert.deepEqual(result.opened, []);
  }
});

test('Everyone never assumes a confirmed, unidentified direct recipient was profile row zero', async () => {
  const result = await run('3rd Attempt', true, ['eligible', 'eligible'], { direct: true });
  assert.deepEqual(result.opened, []);
  assert.deepEqual(result.sends, [-1], 'only the original direct send');
  assert.equal(result.result, 'messaged');
});

test('3rd Attempt normal cannot reidentify ambiguous rows after a timeout or block', async () => {
  for (const first of ['timeout', 'dnc']) {
    const result = await run('3rd Attempt', false, [first, 'eligible'], { anonymous: true });
    assert.deepEqual(result.opened, [0]);
    assert.deepEqual(result.sends, []);
    assert.equal(result.result, 'skipped');
  }
});

for (const list of ['1st Attempt', '2nd Attempt', '3rd Attempt']) {
  for (const everyone of [false, true]) {
    const label = list + (everyone ? ' Everyone' : ' normal');
    const exercise = (states, options) => run(list, everyone, states, options);

    test(label + ': refuse replaced and overlay-covered SMS controls at click time', async () => {
      for (const status of ['stale', 'overlay']) {
        const result = await exercise([status]);
        assert.ok(result.checks.includes(status), 'must reach the final control check');
        assert.deepEqual(result.opened, []);
        assert.deepEqual(result.sends, []);
        assert.equal(result.result, 'skipped');
      }
    });

    test(label + ': the latest outbound already matches; no new message or DNC', async () => {
      const result = await exercise(['duplicate']);
      assert.deepEqual(result.opened, [0]);
      assert.deepEqual(result.sends, []);
      assert.equal(result.result, 'skipped');
      assert.equal(result.reason, 'SKIPPED_MATCHING_MESSAGE');
    });

    test(label + ': a loaded account with absent or unusable SMS controls stays unchanged', async () => {
      for (const states of [[], ['disabled'], ['hidden', 'disabled']]) {
        const result = await exercise(states);
        assert.equal(result.result, 'skipped');
        assert.deepEqual(result.opened, []);
        assert.deepEqual(result.sends, []);
      }
    });

    test(label + ': wait for a usable control without clicking the disabled line', async () => {
      const result = await exercise(['disabled', 'loading']);
      assert.equal(result.result, 'messaged');
      assert.deepEqual(result.opened, [1]);
      assert.deepEqual(result.sends, [1]);
    });

    test(label + ': DNC and cooldown are local to the blocked lines', async () => {
      const result = await exercise(['dnc', 'cooldown', 'eligible', 'eligible']);
      assert.equal(result.result, 'messaged');
      assert.deepEqual(result.opened, everyone ? [0, 1, 2, 3] : [0, 1, 2]);
      assert.deepEqual(result.sends, everyone ? [2, 3] : [2]);
    });

    test(label + ': blocked accounts have distinct skip reasons, never an account write', async () => {
      for (const [states, reason] of [
        [['dnc', 'dnc'], 'SKIPPED_ALL_LINES_DNC'],
        [['cooldown', 'cooldown'], 'SKIPPED_ALL_LINES_RECENTLY_MESSAGED'],
        [['dnc', 'cooldown'], 'SKIPPED_MIXED_LINE_BLOCKS'],
      ]) {
        const result = await exercise(states);
        assert.equal(result.result, 'skipped');
        assert.equal(result.reason, reason);
        assert.deepEqual(result.opened, [0, 1]);
        assert.deepEqual(result.sends, []);
      }
    });

    for (const uncertain of ['interrupted', 'unconfirmed']) {
      test(label + ': ' + uncertain + ' Send stops the client without retrying', async () => {
        const result = await exercise([uncertain, 'eligible']);
        assert.deepEqual(result.opened, [0]);
        assert.deepEqual(result.sends, [0]);
        assert.equal(result.result, 'skipped');
        assert.equal(result.reason, 'SKIPPED_SEND_STATE_UNCERTAIN');
      });
    }

    if (list === '1st Attempt') {
      test(label + ': Hold On alone is neither cooldown nor an opt-out', async () => {
        const result = await exercise(['hold']);
        assert.deepEqual(result.sends, []);
        assert.equal(result.reason, 'SKIPPED_HOLD_UNVERIFIED');
      });
    } else {
      test(label + ': 13s without controls or restriction is a timeout, not ineligibility', async () => {
        const result = await exercise(['timeout']);
        assert.deepEqual(result.sends, []);
        assert.deepEqual(result.opened, [0]);
        assert.equal(result.reason, 'SKIPPED_COMPOSER_TIMEOUT');
      });

      test(label + ': late composer with visible loading continues without re-clicking', async () => {
        const result = await exercise(['slow']);
        assert.deepEqual(result.opened, [0]);
        assert.deepEqual(result.sends, [0]);
        assert.equal(result.result, 'messaged');
      });

      test(label + ': a direct composer match is not a successful send', async () => {
        const result = await exercise(['duplicate'], { direct: true });
        assert.deepEqual(result.sends, []);
        assert.equal(result.result, 'skipped');
        assert.equal(result.reason, 'SKIPPED_MATCHING_MESSAGE');
      });

      test(label + ': a recovered Send button still respects matching outbound history', async () => {
        const result = await exercise(['duplicate-after-refresh']);
        assert.equal(result.refreshed, true);
        assert.deepEqual(result.sends, []);
        assert.equal(result.result, 'skipped');
        assert.equal(result.reason, 'SKIPPED_MATCHING_MESSAGE');
      });

      test(label + ': a changed draft cannot be sent even when Send becomes ready', async () => {
        const result = await exercise(['changed-draft']);
        assert.deepEqual(result.opened, [0]);
        assert.deepEqual(result.sends, []);
        assert.equal(result.result, 'skipped');
      });

      test(label + ': an unusable premade is not evidence of account opt-out', async () => {
        const result = await exercise(['premade-disabled']);
        assert.deepEqual(result.opened, [0]);
        assert.deepEqual(result.sends, []);
        assert.equal(result.result, 'skipped');
      });

      test(label + ': unconfirmed premade dispatch cannot fall through to a second line', async () => {
        const result = await exercise(['premade-unconfirmed', 'eligible']);
        assert.deepEqual(result.opened, [0]);
        assert.deepEqual(result.sends, [0]);
        assert.equal(result.reason, 'SKIPPED_SEND_STATE_UNCERTAIN');
      });
    }

    if (everyone) {
      test(label + ': reordering two still-enabled numbers never sends twice to the first', async () => {
        const result = await exercise(['eligible', 'eligible'], { reorder: true });
        assert.deepEqual(result.opened, [0, 1]);
        assert.deepEqual(result.sends, [0, 1]);
      });

      test(label + ': a matching first thread does not suppress a different eligible number', async () => {
        const result = await exercise(['duplicate', 'eligible']);
        assert.deepEqual(result.opened, [0, 1]);
        assert.deepEqual(result.sends, [1]);
        assert.equal(result.result, 'messaged');
      });

      test(label + ': ambiguous identities cannot authorize a second send', async () => {
        const result = await exercise(['eligible', 'eligible'], { anonymous: true });
        assert.deepEqual(result.sends, [0]);
      });

      test(label + ': an earlier confirmed send still counts when the next is uncertain', async () => {
        const result = await exercise(['eligible', 'unconfirmed', 'eligible']);
        assert.deepEqual(result.opened, [0, 1]);
        assert.deepEqual(result.sends, [0, 1]);
        assert.equal(result.result, 'messaged');
      });
    }
  }
}
