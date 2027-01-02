'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { snapshot, cleanSnapshot } = require('../src/selector-snapshot');

const origin = 'https://offline.invalid';
const secret = 'PRIVATE_8085550100';
const action = 'send';
const selector = 'button[aria-label=Send]';
const button = '<button type="button" class="btn primary" aria-label="Send">Send</button>';
const sample = async (page, options = {}) => {
  const raw = await page.evaluate(snapshot, { origin, selector, action, ...options });
  assert.ok(raw);
  assert.doesNotMatch(JSON.stringify(raw), /PRIVATE|8085550100|@|https?:|session_state|href|<|>/);
  const cleaned = cleanSnapshot(raw);
  assert.deepEqual(cleaned, raw);
  return cleaned;
};

test('offline Electron renderer selector evidence', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true });
  await context.route('**/*', route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: 'text/html', body: '<main></main>' })
    : route.abort());
  const page = await context.newPage();
  await page.goto(origin + '/accounts/' + secret + '?client=' + secret);

  await t.test('competing, covered, unrelated and hidden controls remain distinct; no private attributes, text or actions', async () => {
    await page.setContent('<aside>' + button + '</aside>' +
      '<div data-testid="chat-view" data-account-id="' + secret + '">' +
      '<form><textarea aria-label="' + secret + '" id="message-input">' + secret + '</textarea>' +
      '<button type="button" id="' + secret + '" class="btn ' + secret +
      ' primary" aria-label="Send" data-testid="' + secret + '" name="' + secret + '">' + secret + '</button>' +
      '<button aria-label="Send" disabled hidden>Send</button>' +
      '<span style="position:relative">' + button +
      '<span style="position:absolute;inset:-10px"></span></span>' +
      '<div role="log">' + button + '</div></form></div>');
    await page.evaluate(() => {
      window.events = 0;
      for (const kind of ['click','input','change','submit','focus','blur','scroll','keydown']) {
        document.addEventListener(kind, () => window.events++, true);
      }
      new MutationObserver(() => window.events++).observe(document, {
        subtree: true, childList: true, attributes: true, characterData: true,
      });
      for (const [proto, prop] of [[Node.prototype, 'textContent'], [HTMLElement.prototype, 'innerText'],
        [Element.prototype,'innerHTML'], [Element.prototype,'outerHTML'], [HTMLTextAreaElement.prototype,'value']]) {
        Object.defineProperty(proto, prop, { get() { throw Error('private'); } });
      }
    });
    const result = await sample(page);
    assert.equal(result.matchCount, 5);
    assert.equal(result.scopeCount, 4);
    assert.equal(result.matches.length, 4);
    assert.equal(result.scopeSource, 'inferred');
    assert.equal(result.selected, null);
    assert.equal(result.limited, true); // log controls are not collected
    const controls = result.matches.map(id => result.nodes[id - 1]);
    assert.deepEqual(controls.map(b => b.hit), ['clear','clear','hidden','covered']);
    assert.equal(controls[2].enabled, false);
    const primary = controls[1];
    assert.deepEqual(primary.attrs, { class: 'btn primary', type: 'button', 'aria-label': 'Send', 'data-testid':'' });
    assert.equal(result.nodes[primary.parent - 1].tag, 'form');
    assert.equal(primary.position, 2);
    assert.deepEqual(primary.hints[0], { selector:'button[aria-label="Send"]', scopeCount: 4, documentCount: 5, limited:false });
    assert.ok(primary.box[2] > 0);
    assert.equal(await page.evaluate(() => window.events), 0);
    await page.goto(origin + '/accounts');
  });

  await t.test('renderer-provided exact matches and remount never guess a replacement', async () => {
    await page.setContent('<aside>' + button + '</aside><form>' + button.repeat(2) + '</form>');
    const captured = await page.evaluate(new Function('args', 'const snapshot = ' + snapshot.toString() + ';' +
      'const form = document.querySelector("form"); const exact = [...form.querySelectorAll("button")];' +
      'const before = snapshot(args,exact[1],form,exact); form.replaceWith(form.cloneNode(true));' +
      'return [before,snapshot(args,exact[1],form,exact)]'), { origin, selector, action });
    const [before, after] = captured.map(cleanSnapshot);
    assert.equal(before.scopeCount, 2);
    assert.equal(before.matchState, 'resolver');
    assert.equal(before.nodes[before.selected - 1].position, 2);
    assert.equal(before.nodes[before.selected - 1].attached, true);
    assert.equal(after.nodes[after.selected - 1].attached, false);
    assert.equal(after.nodes[after.selected - 1].visible, false);
    assert.ok(after.nodes[after.selected - 1].hints.every(h => h.limited));
  });

  await t.test('no composer: other controls, open roots and same-origin frames can still explain a miss', async () => {
    await page.setContent('<section data-testid="conversation-panel"><div role="textbox" tabindex="0">' + secret + '</div>' +
      '<div id="host"></div><iframe srcdoc="<button>Try</button>"></iframe></section>');
    await page.evaluate(() => {
      const root = document.querySelector('#host').attachShadow({ mode: 'open' });
      const input = document.createElement('textarea');
      root.append(input);
    });
    const missing = await sample(page, { action: 'composer', selector: '#message-input' });
    assert.equal(missing.matchCount, 0);
    assert.equal(missing.selected, null);
    const candidates = missing.candidates.map(i => missing.nodes[i-1]);
    assert.ok(candidates.some(n => n.attrs.role === 'textbox'));
    assert.ok(candidates.some(n => n.tag === 'textarea' && n.shadow && n.context === 'shadow' && n.hints[0].limited));
    assert.ok(candidates.some(n => n.tag === 'button' && n.frame === 'child' && n.hints[0].limited));
  });

  await t.test('a miss retains changed controls, root rivals and measured ancestor hints in a crowded panel', async () => {
    const noise = '<button type="button" hidden></button>'.repeat(160);
    const changed = '<span title="Send Message" id="' + secret + '" class="' + secret + '">' + secret + '</span>';
    await page.setContent('<aside>' + changed + '</aside><section data-testid="conversation-panel"><form>' +
      noise + '<div contenteditable="plaintext-only" aria-label="' + secret + '">' + secret + '</div>' +
      changed + noise + '</form></section>');
    const snap = await sample(page);
    assert.equal(snap.selected, null);
    assert.equal(snap.matchCount, 0);
    assert.deepEqual(snap.matches, []);
    assert.ok(snap.limited && snap.nodes.length <= 48);
    const candidates = snap.candidates.map(id => snap.nodes[id - 1]);
    assert.ok(candidates.some(n => n.attrs.contenteditable === 'plaintext-only'));
    const rivals = candidates.filter(n => n.attrs.title === 'Send Message');
    assert.equal(rivals.length, 2);
    const inside = rivals.find(n => !n.hints[0].limited);
    const outside = rivals.find(n => n.hints[0].limited);
    assert.equal(snap.nodes[outside.parent - 1].tag, 'aside');
    assert.deepEqual(inside.hints[0], {
      selector:'span[title="Send Message"]', documentCount:2, scopeCount:1, limited:false,
    });
    assert.deepEqual(inside.hints.at(-1), {
      selector:'[data-testid="conversation-panel"] span[title="Send Message"]', documentCount:1, scopeCount:1, limited:false,
    });
    for (const alteration of [
      { selector:'form span[title="Send Message"]' }, { selector:'[id="' + secret + '"] span' },
      { documentCount:2 }, { scopeCount:2 },
    ]) {
      const forged = structuredClone(snap);
      Object.assign(forged.nodes[inside.id - 1].hints.at(-1), alteration);
      assert.equal(cleanSnapshot(forged), null);
    }
    inside.hints.pop();
    assert.deepEqual(cleanSnapshot(snap), snap, 'older base-only hints remain valid');
  });

  await t.test('empty resolver results keep nearby unlabeled controls without changing selection or CSS counts', async () => {
    const noise = '<button type="button" hidden></button>'.repeat(150);
    await page.setContent('<form>' + noise + '<div contenteditable>' + secret + '</div>' +
      '<div><span role="button" aria-disabled="true" title="' + secret + '"></span></div>' +
      '<div role="log"><span role="button" aria-label="More options"></span></div>' + noise + '</form>');
    const raw = await page.evaluate(new Function('args', 'const snapshot = ' + snapshot.toString() +
      ';return snapshot(args, null, document.querySelector("form"), [])'),
    { origin, selector:'button,[role=button]', action });
    assert.doesNotMatch(JSON.stringify(raw), /PRIVATE|8085550100|More options/);
    const snap = cleanSnapshot(raw);
    assert.deepEqual(snap, raw);
    assert.equal(snap.scopeSource, 'provided');
    assert.equal(snap.matchState, 'resolver');
    assert.deepEqual(snap.cssCounts, { documentCount:302, scopeCount:302 });
    assert.equal(snap.matchCount, 0);
    assert.equal(snap.selected, null);
    const candidates = snap.candidates.map(id => snap.nodes[id - 1]);
    assert.ok(candidates.some(n => n.hints.some(h => h.selector === 'div[contenteditable=""]')));
    const peer = candidates.find(n => n.attrs.role === 'button');
    assert.equal(peer.enabled, false);
    assert.equal(peer.hints[0].documentCount, 2, 'counts come from the original DOM, not the bounded sample');
  });

  await t.test('action-specific near misses survive unrelated controls and never nominate a replacement', async () => {
    const s = require('../src/selectors');
    const noise = '<button hidden></button>'.repeat(140);
    for (const [action, selector, markup, expected] of [
      ['sms', s.smsButton, '<span class="row-icon-sms"></span>', 'span.row-icon-sms'],
      ['composer', s.messageInput, '<div role="textbox"></div>', 'div[role="textbox"]'],
      ['starter', s.chatStarterButton, '<span title="Chat Starter"></span>', 'span[title="Chat Starter"]'],
      ['premade', s.premadeCardItem[0], '<section data-testid="' + secret + '" class="rounded-2xl"></section>', 'section.rounded-2xl'],
      ['next', s.chatStarterNextButton, '<span title="Next"></span>', 'span[title="Next"]'],
      ['dnc', s.customerInteractionDropdown, '<div role="listbox"></div>', 'div[role="listbox"]'],
      ['smartLists', s.slFilterButton, '<span id="sl-filter-button"></span>', 'span[id="sl-filter-button"]'],
    ]) {
      await page.setContent(noise + markup + noise);
      const snap = await sample(page, {action, selector});
      assert.equal(snap.matchCount, 0, action);
      assert.equal(snap.selected, null, action);
      assert.ok(snap.limited && snap.nodes.length <= 48, action);
      assert.ok(snap.candidates.some(id => snap.nodes[id - 1].hints[0]?.selector === expected), action);
    }
  });

  await t.test('bounded output, static text locator and unsupported selectors', async () => {
    await page.setContent('<button>Apply</button>' + button.repeat(90));
    const matching = await sample(page, { selector: 'button:has-text("Apply")', action: 'smartLists' });
    assert.equal(matching.matchCount, 1);
    assert.ok(matching.nodes.length <= 48 && matching.limited);
    const overflow = await sample(page);
    assert.equal(overflow.matchCount, 90);
    assert.ok(overflow.matches.length < overflow.matchCount && overflow.limited);
    assert.equal((await sample(page, { selector: 'button::?' })).matchState, 'unsupported');
  });

  await t.test('empty documents never nominate a target; opaque boundaries mark incomplete evidence', async () => {
    await page.setContent('<main></main>');
    const empty = await sample(page);
    assert.deepEqual(empty.nodes, []);
    assert.equal(empty.selected, null);
    assert.equal(empty.scopeSource, 'document');
    assert.equal(empty.matchCount, 0);
    await page.setContent('<custom-composer></custom-composer><iframe src="https://other.invalid/accounts"></iframe>' +
      '<button data-testid="smartlist-card-8085550100"></button>');
    await page.evaluate(() => {
      const opaque = document.querySelector('custom-composer').attachShadow({ mode: 'closed' });
      opaque.append(document.createElement('button'));
    });
    const snap = await sample(page, { selector:'button[data-testid^="smartlist-card-"]', action:'smartLists' });
    assert.equal(snap.limited, true);
    assert.equal(snap.selected, null);
    assert.equal(snap.matchCount, 1);
    const card = snap.nodes[snap.matches[0] - 1];
    assert.equal(card.attrs['data-testid'], 'smartlist-card-redacted');
    assert.ok(!card.hints.some(h => h.selector.includes('redacted')));
  });

  await t.test('known SMS, Chat Starter, template, Next and DNC selectors remain meaningful without dynamic identifiers', async () => {
    const s = require('../src/selectors');
    const cases = [
      ['sms', s.smsButton, '<button class="dialTwilio js-trigger-twilio-message row-icon-sms" aria-label="SMS">Text</button>'],
      ['starter', s.chatStarterButton, '<button aria-label="Chat Starter">Start</button>'],
      ['premade', s.premadeCardItem[0], '<div class="rounded-2xl bg-blue-100" data-testid="' + secret + '">Preset</div>'],
      ['next', s.chatStarterNextButton, '<button aria-label="Next" data-testid="btn">Next</button>'],
      ['dnc', s.customerInteractionDropdown, '<select id="conversationSelectType"><option value="' + secret + '">SMS</option></select>'],
      ['dnc', s.outcomeDropdown, '<select id="conversationSelectType.collection.items.1.dependent_field.phoneOutcome"></select>'],
    ];
    for (const [action, locator, html] of cases) {
      await page.setContent('<div role="dialog">' + html + '</div>');
      const result = await sample(page, { action, selector: locator });
      assert.equal(result.matchCount, 1, action);
      assert.equal(result.scopeCount, 1, action);
      const matched = result.nodes[result.matches[0] - 1];
      assert.equal(matched.hints[0].scopeCount, 1, action);
      assert.equal(result.selected, null, 'a unique match is not proof of selection');
    }
  });

  await t.test('reject sign-in, callbacks, foreign origins and password pages', async () => {
    const blocked = async () => assert.equal(await page.evaluate(snapshot, { origin, selector, action }), null);
    await page.setContent('<input type="password">' + button);
    await blocked();
    for (const path of ['/accounts?code=' + secret, '/accounts#session_state=' + secret,
      '/accounts/%63allback', '/login', '/accounts?%74oken=' + secret]) {
      await page.goto(origin + path);
      await blocked();
    }
    await page.goto('https://other.invalid/accounts');
    await blocked();
  });
});
