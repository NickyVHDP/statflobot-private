'use strict';

// Serialized by the Electron adapter. Only primitive, finite vocabulary facts
// leave this function; no free-form attribute/value, text, HTML or document IDs.
// The host obtains the same vocabulary without a DOM to revalidate each record.
function snapshot(options, chosenNode = null, scopeNode = null, exactMatches = null) {
  const maxNodes = 48;
  const maxCount = 10000;
  const maxContextHints = 8;
  const tags = new Set(('html body main section aside article header footer nav div span label button a textarea input ' +
    'select optgroup option dialog form fieldset table thead tbody tr td th ul ol li p strong svg i iframe other').split(' '));
  const classes = new Set(('btn primary secondary plain tertiary disabled hidden active selected open loading spinner ' +
    'dialTwilio js-trigger-twilio-message row-icon-sms phone-row phone-number-row message-compose ' +
    'message-composer chat-composer premade-message-item template-item premade-next rounded-2xl bg-blue-100 ' +
    'stfloCallWidget stfloCallWidget__button stfloCallWidget__button--save crm-list-account-name ' +
    'back-button paginate_button page-item page-link next dataTables_empty dt-empty ' +
    'dataTables_processing dt-processing flex flex-col block relative').split(' '));
  const outcome = 'conversationSelectType.collection.items.1.dependent_field.phoneOutcome';
  const ids = ['root', 'nav-smart-lists', 'filterByCompletedCall', 'filterByDateCall', 'applySmartListFilters', 'sl-filter-button',
    'message-input', 'conversationSelectType', 'phoneMessage', outcome, outcome + '.collection.items.4.dependent_field.dncChannelTypes--all--logActivity'];
  const labels = ['SMS', 'Text', 'Text message', 'Text Message', 'Send', 'Send message', 'Send Message', 'Sending', 'Next', 'next',
    'Chat Starter', 'Smart Lists', 'Filters', 'Reset', 'Apply', 'Conversations', 'View Account', 'Open', 'More options',
    'Log an Activity', 'Save', 'DNC', 'All Channels', 'Customer Interaction', 'Phone Outcome', 'Back', 'Close', 'Templates', 'Premade'];
  const attrs = {
    id: ids,
    role: ['button', 'textbox', 'combobox', 'listbox', 'option', 'tab', 'tablist', 'tabpanel', 'dialog', 'alertdialog',
      'toolbar', 'navigation', 'region', 'main', 'form', 'group', 'menu', 'menuitem', 'radio', 'radiogroup',
      'checkbox', 'switch', 'link', 'row', 'cell', 'grid', 'list', 'listitem', 'progressbar', 'status', 'alert'],
    type: ['button', 'submit', 'text', 'radio', 'checkbox', 'reset'],
    'data-testid': ['', 'smartlist-card-redacted', 'btn', 'chat-view', 'conversation-panel', 'message-compose', 'compose-area', 'composer',
      'message-composer', 'phone-row', 'premade-btn', 'premade-item', 'premade-next', 'inline-field',
      'nav-link-nav-conversations', 'main-tabs-tab-smartlist', 'btn-sl-filter-button', 'listbox-slf-filter-filterByNextAction-btn','message-status',
      'mobile-account-details', 'more-options', 'back-to-list', 'messaging-restriction', 'toast', 'loading', 'sending'],
    'data-state': ['active', 'inactive', 'open', 'closed', 'loading', 'disabled'],
    'data-status': ['sending'],
    'aria-controls': ids,
    'aria-label': labels, title: labels, placeholder: ['Write a message', 'Write a reply', 'Type a message'],
    'aria-current': ['page', 'true', 'false'], 'aria-live': ['assertive', 'polite', 'off'],
    'aria-haspopup': ['listbox', 'dialog', 'menu', 'true', 'false'],
  };
  for (const key of ['aria-disabled','aria-selected','aria-hidden','aria-expanded','aria-busy','aria-checked',
    'aria-pressed','aria-modal','aria-required','aria-invalid']) attrs[key] = ['true', 'false'];
  attrs.contenteditable = ['true', 'false', '', 'plaintext-only'];
  const presence = ['disabled', 'hidden', 'readonly', 'inert', 'required', 'open', 'data-phone-row', 'data-placeholder'];
  const hintsFor = (tag, a) => {
    if (tag === 'other') return [];
    const hints = [];
    for (const key of ['id', 'data-testid', 'aria-label', 'role', 'title', 'placeholder']) {
      if (a[key] && a[key] !== 'smartlist-card-redacted') hints.push(tag + '[' + key + '="' + a[key] + '"]');
    }
    const stable = (a.class || '').split(' ').filter(c => c && !['active','disabled','hidden','selected','open','loading'].includes(c));
    if (stable.length) hints.push(tag + '.' + stable.join('.'));
    if (a.type) hints.push(tag + '[type="' + a.type + '"]');
    if (Object.hasOwn(a, 'contenteditable')) hints.push(tag + '[contenteditable="' + a.contenteditable + '"]');
    hints.push(tag);
    return hints.slice(0, 3);
  };
  // At most one contextual variant. Rebuild it on both sides of the bridge
  // from previously checked, immediate ancestry, never a DOM path or index.
  const contextualHint = (nodes, parent, css) => {
    let fallback;
    for (let depth = 0; parent && depth < 8; depth++) {
      const row = nodes[parent - 1];
      if (!row.attached || row.frame !== 'main' || row.shadow || row.context !== 'light') return;
      const testId = row.attrs['data-testid'];
      const role = row.attrs.role;
      if (['chat-view','conversation-panel','message-compose','compose-area','composer','message-composer','phone-row'].includes(testId))
        return '[data-testid="' + testId + '"] ' + css;
      if (['dialog','form','tabpanel','toolbar','listbox','menu'].includes(role))
        fallback ||= '[role="' + role + '"] ' + css;
      if (['form','dialog','nav'].includes(row.tag)) fallback ||= row.tag + ' ' + css;
      parent = row.parent;
    }
    return fallback;
  };
  if (options === 'policy') return { maxNodes, maxCount, maxContextHints, tags, classes, attrs, presence, hintsFor, contextualHint };

  try {
    const { selector, action, origin } = options;
    if (!['sms','composer','premade','starter','next','send','smartLists','dnc'].includes(action)) return null;
    const allowed = (doc, nested = false) => {
      const url = doc.location;
      if (!(nested && ['about:srcdoc', 'about:blank'].includes(url.href))) {
        const path = decodeURIComponent(url.pathname);
        const parameters = decodeURIComponent(url.search + url.hash);
        if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password ||
            !/^\/(?:accounts|t\/conversations)(?:\/|$)/.test(path) ||
            /\/(?:login|sign-in|signin|authorize|oauth2?|auth|sso|callback|signin-oidc)(?:\/|$)/i.test(path) ||
            /(?:^|[?&#])(?:code|state|session_state|access_token|id_token|refresh_token|token|error)=/i.test(parameters)) return false;
      }
      return !doc.querySelector('input[type=password],input[autocomplete=username],input[autocomplete=one-time-code],form#kc-form-login,form#okta-signin-form');
    };
    if (!allowed(document)) return null;
    const excluded = '[role=log],[role=note],[data-testid=message-history],[data-testid=message-bubble],' +
      'input[type=hidden],input[type=email],input[type=password],input[type=tel],input[autocomplete=username],input[autocomplete=one-time-code]';
    const parentOf = el => el.parentElement || el.getRootNode()?.host || el.ownerDocument?.defaultView?.frameElement;
    const safeDocuments = new Set([document]);
    const permitted = el => el?.nodeType === 1 && !el.closest(excluded) &&
      (safeDocuments.has(el.ownerDocument) || allowed(el.ownerDocument, true));
    const visible = el => {
      if (!el?.isConnected || !el.getClientRects().length || el.closest('[hidden],[aria-hidden=true]')) return false;
      const box = el.getBoundingClientRect();
      const style = el.ownerDocument.defaultView.getComputedStyle(el);
      return box.width > 0 && box.height > 0 && style.visibility === 'visible' && style.opacity !== '0' &&
        el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false;
    };
    const panels = 'dialog,[role=dialog],[role=alertdialog],[data-testid=chat-view],[data-testid=conversation-panel],' +
      '[role=tabpanel],form,[role=form],.message-composer,.chat-composer,[data-testid=composer],' +
      '[data-testid=message-composer],[data-testid=message-compose],[data-testid=compose-area]';
    const chosen = permitted(chosenNode) ? chosenNode : null;
    let scope = permitted(scopeNode) ? scopeNode : null;
    let scopeSource = scope ? 'provided' : 'document';
    let limited = !!(chosenNode && !chosen) || !!(scopeNode && scopeNode !== document && !scope);
    if (!scope && !scopeNode && chosen) {
      scope = chosen.closest(panels);
      if (scope) scopeSource = 'selected';
    }
    if (!scope && !scopeNode && !chosen) {
      const groups = action === 'smartLists' ? ['[role=tabpanel]'] :
        ['dialog[open],[role=dialog],[role=alertdialog]','[data-testid=chat-view],[data-testid=conversation-panel]', panels];
      for (const group of groups) {
        const regions = document.querySelectorAll(group);
        // Don't infer uniqueness from a prefix or force a layout probe for
        // every row in a large list of forms.
        if (regions.length > 64) { limited = true; break; }
        const possible = [...regions].filter(el => permitted(el) && visible(el));
        if (possible.length) {
          if (possible.length === 1) { scope = possible[0]; scopeSource = 'inferred'; }
          break;
        }
      }
    }
    // Observe a small set of visible loading signals in this scope only.
    // Unscoped, detached and incomplete checks cannot prove readiness.
    let busy;
    if (scope?.isConnected) {
      const markers = '[aria-busy=true],[role=progressbar],[data-state=loading],[data-testid=loading],.spinner';
      const indicators = scope.querySelectorAll(markers);
      if (scope.matches(markers) && visible(scope)) busy = true;
      for (let i = 0; !busy && i < Math.min(8, indicators.length); i++) {
        if (permitted(indicators[i]) && visible(indicators[i])) busy = true;
      }
      if (!busy && indicators.length <= 8) busy = false;
      if (indicators.length > 8) limited = true;
    }
    let matchState = 'resolver';
    let matches;
    if (exactMatches != null) {
      matches = Array.from(exactMatches);
    } else {
      // Match the embedded resolver's static :has-text alternatives, without
      // retaining the predicates' text inputs or deriving hints from them.
      matchState = 'css';
      try {
        if (typeof selector !== 'string' || !selector || selector.length > 2048) throw new Error();
        if (selector.includes(':has-text(')) {
          matches = selector.split(',').flatMap(part => {
            const parsed = part.trim().match(/^(.*?):has-text\("([^"]+)"\)$/);
            if (!parsed) return [...document.querySelectorAll(part.trim())];
            if (!['button','button[data-testid="btn"]','a','li','[role="option"]'].includes(parsed[1]) ||
                ![...labels,'1st Attempt','2nd Attempt','3rd Attempt'].includes(parsed[2])) throw new Error();
            return [...document.querySelectorAll(parsed[1])].filter(el =>
              permitted(el) && (el.textContent || '').toLowerCase().includes(parsed[2].toLowerCase()));
          });
        } else matches = [...document.querySelectorAll(selector)];
      } catch { matches = []; matchState = 'unsupported'; limited = true; }
    }
    const unique = [...new Set(matches)].filter(el => el?.nodeType === 1);
    matches = unique.filter(permitted);
    if (matches.length !== unique.length) limited = true;
    const inScope = el => !scope || scope.contains(el);
    const count = n => { if (n > maxCount) limited = true; return Math.min(n, maxCount); };
    // Keep the exact resolver count even when a matching control lives in
    // excluded history. That subtree contributes no nodes or attributes.
    const matchCount = count(unique.length);
    const scopeCount = count(unique.filter(inScope).length);
    // A broad button selector can match several controls even if only one
    // passes the resolver's label, ownership and eligibility predicates.
    let cssCounts;
    if (matchState === 'resolver' && !selector.includes(':has-text(')) {
      try {
        const documentCount = count(document.querySelectorAll(selector).length);
        cssCounts = {documentCount, scopeCount: scope ? count(scope.querySelectorAll(selector).length) : documentCount};
      } catch { /* only the adapter's resolved count is available */ }
    }

    // Separate, fixed discovery lanes: a long list of generic buttons must
    // not crowd a changed control and its neighboring editor out of a miss.
    // No fuzzy comparisons with private text or arbitrary attribute values.
    const editors = 'textarea,[role=textbox],[contenteditable=true],[contenteditable=""],[contenteditable=plaintext-only],' +
      '#message-input,[data-testid=inline-field],.message-compose,input[type=text],input:not([type])';
    const senders = '[aria-label="Send" i],[aria-label="Send message" i],[title="Send" i],[title="Send message" i],' +
      'input[type=submit],button[type=submit],.btn.primary';
    const wizard = '[aria-label="Chat Starter" i],[title="Chat Starter" i],[aria-label="Next" i],[title="Next" i],' +
      '[data-testid=premade-next],.premade-next';
    const nearby = {
      composer: editors, send: senders, next: wizard, starter: wizard,
      sms: '.dialTwilio,.js-trigger-twilio-message,.row-icon-sms,[aria-label="SMS" i],[title="SMS" i],' +
        '[aria-label="Text message" i],[aria-label="View Account" i]',
      premade: '.premade-message-item,.template-item,[data-testid=premade-item],[data-testid=premade-btn],' +
        '.rounded-2xl.bg-blue-100,[data-testid].rounded-2xl,[data-testid].bg-blue-100,[aria-label="Templates" i]',
      dnc: 'select,[role=combobox],[role=listbox],[role=radio],input[type=radio],#phoneMessage,' +
        '.stfloCallWidget__button--save,[aria-label="Save" i],[aria-label="Log an Activity" i]',
      smartLists: '[role=tab],[role=listbox],select,#nav-smart-lists,#sl-filter-button,#applySmartListFilters,' +
        '[data-testid=main-tabs-tab-smartlist],[data-testid=btn-sl-filter-button],[aria-label="Apply" i],[aria-label="Filters" i]',
    };
    const companion = action === 'composer' ? senders + ',' + wizard :
      ['send','next','starter','premade','sms'].includes(action) ? editors : null;
    const controls = 'button,a,input,textarea,select,[role=button],[role=link],[role=combobox],[role=textbox],[onclick],' +
      'select#conversationSelectType option,select#filterByCompletedCall option,select[id*="phoneOutcome"] option,' +
      '[role=tab],[role=radio],[role=option],[role=menuitem],[role=listbox],[role=checkbox],[role=switch],' +
      '[contenteditable]:not([contenteditable=false]),[tabindex],.premade-message-item,' +
      '.template-item,[data-testid=premade-item],div[class*="rounded-2xl"][class*="bg-blue-100"],iframe';
    const near = new Set();
    const companions = new Set();
    const alternatives = new Set();
    const roots = [document];
    const collect = (root, css, pool, cap) => {
      const items = root.querySelectorAll(css);
      const overflow = items.length - cap;
      if (overflow > 0) limited = true;
      for (let i = 0; i < Math.min(cap, items.length); i++) {
        // Footers often hold the active conversation's compose / send UI.
        const el = items[overflow > 0 && i >= cap / 2 ? i + overflow : i];
        if (permitted(el)) pool.add(el);
      }
    };
    const scan = root => {
      collect(root, nearby[action], near, 20);
      if (companion) collect(root, companion, companions, 12);
      collect(root, controls, alternatives, 96);
    };
    if (scope) scan(scope);
    let budget = 640;
    for (const root of roots) {
      scan(root);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.nextNode(); el; el = walker.nextNode()) {
        if (--budget < 0 || roots.length >= 8) { limited = true; break; }
        if (!el.shadowRoot && el.localName !== 'iframe') {
          // A custom widget may encapsulate controls in an opaque root.
          if (el.localName.includes('-')) limited = true;
          continue;
        }
        if (!permitted(el)) { limited = true; continue; }
        if (el.shadowRoot) {
          if (el.shadowRoot.querySelector('input[type=password],input[autocomplete=username],input[autocomplete=one-time-code]')) limited = true;
          else roots.push(el.shadowRoot);
        } else {
          try {
            const doc = el.contentDocument;
            if (doc && allowed(doc, true)) { roots.push(doc); safeDocuments.add(doc); }
            else limited = true;
          } catch { limited = true; }
        }
      }
    }

    // Capture IDs are ordinal within this snapshot, never a persistent
    // identifier. Parent links refer only to real immediate parents.
    const idsByNode = new Map();
    const rows = [];
    const add = el => {
      if (!el || idsByNode.has(el)) return;
      const branch = [];
      let current = el;
      while (current && !idsByNode.has(current)) {
        if (branch.length >= 9 || rows.length + branch.length >= maxNodes) { limited = true; break; }
        if (!permitted(current)) { limited = true; break; }
        branch.push(current);
        current = parentOf(current);
      }
      for (const item of branch.reverse()) {
        idsByNode.set(item, rows.length + 1);
        rows.push(item);
      }
    };
    const scopedMatches = matches.filter(inScope);
    const scopedNear = [...near].filter(inScope);
    const scopedCompanions = [...companions].filter(inScope);
    const peers = new Set();
    // On a miss, an unlabeled icon next to a known editor may be the most
    // useful contrast. Check only adjacent controls, up to one wrapper away.
    if (!chosen?.isConnected || !scopedMatches.length) {
      for (const pool of [scopedNear, scopedCompanions]) {
        for (const anchor of new Set([pool[0], pool.at(-1)])) {
          let el = anchor;
          for (let depth = 0; depth < 2 && el && el !== scope; depth++, el = el.parentElement) {
            for (const side of [el.previousElementSibling, el.nextElementSibling]) {
              if (!permitted(side)) continue;
              const peer = side.matches(controls) ? side : side.firstElementChild;
              if (permitted(peer) && peer.matches(controls)) peers.add(peer);
            }
          }
        }
      }
    }
    const priority = [...new Set([...near, ...companions, ...peers, ...alternatives])];
    const scopedAlternatives = priority.filter(inScope);
    add(chosen);
    add(scope);
    // Reserve room for contrasts, including a plausible control just outside
    // the expected scope. Never promote alternatives to resolver matches.
    for (const pool of [scopedMatches, scopedNear, scopedCompanions, [...peers]]) {
      add(pool[0]);
      add(pool.at(-1));
    }
    if (scope && !scopedMatches.length) {
      add(matches[0]);
      add([...near].find(el => !inScope(el)));
    }
    for (const el of scopedMatches) add(el);
    for (const el of scopedAlternatives) if (near.has(el) || companions.has(el) || peers.has(el)) add(el);
    for (const el of matches) add(el);
    for (const el of scopedAlternatives) add(el);
    for (const el of priority) add(el);

    const idsOf = list => list.map(el => idsByNode.get(el)).filter(Boolean);
    const candidates = idsOf([...new Set([chosen, ...scopedMatches, ...scopedAlternatives,
      ...matches, ...priority])].filter(Boolean));
    const cache = new Map();
    function countSelector(root, css) {
      if (!cache.has(root)) cache.set(root, new Map());
      const values = cache.get(root);
      if (!values.has(css)) values.set(css, count(root.querySelectorAll(css).length));
      return values.get(css);
    }
    function boxAndHit(el, shown) {
      if (!shown) return { box: [0, 0, 0, 0], hit: 'hidden' };
      let { left, top, width, height } = el.getBoundingClientRect();
      let hit = 'clear';
      let node = el;
      // Test the center in each coordinate space; a parent frame/host can
      // itself be obscured even when its inner element is unobstructed.
      for (let depth = 0; node && depth < 10; depth++) {
        const root = node.getRootNode();
        const win = node.ownerDocument.defaultView;
        const x = left + width / 2, y = top + height / 2;
        if (x < 0 || y < 0 || x >= win.innerWidth || y >= win.innerHeight) hit = 'offscreen';
        else if (hit === 'clear') {
          const at = root.elementFromPoint?.(x, y);
          if (!at) hit = 'unknown';
          else if (!node.contains(at)) hit = 'covered';
        }
        if (root.host) { node = root.host; continue; }
        node = win.frameElement;
        if (!node) break;
        const frameBox = node.getBoundingClientRect();
        left += frameBox.left + node.clientLeft;
        top += frameBox.top + node.clientTop;
      }
      if (node) hit = 'unknown';
      const rel = (n, max) => Math.max(0, Math.min(1000, Math.round(n * 1000 / Math.max(1, max))));
      return { box: [rel(left, innerWidth), rel(top, innerHeight), rel(width, innerWidth), rel(height, innerHeight)], hit };
    }
    const nodes = [];
    let contextBudget = maxContextHints;
    for (const el of rows) {
      const id = idsByNode.get(el);
      const parent = idsByNode.get(parentOf(el)) || null;
      const a = {};
      for (const [name, allowedValues] of Object.entries(attrs)) {
        const value = el.getAttribute(name);
        if (allowedValues.includes(value)) a[name] = value;
        // Preserve presence for [data-testid] and the reviewed Smart Lists
        // prefix, never arbitrary identifiers or per-record ordinals.
        else if (name === 'data-testid' && value !== null) a[name] =
          /^smartlist-card-\d+$/.test(value) ? 'smartlist-card-redacted' : '';
      }
      for (const name of presence) if (el.hasAttribute(name)) a[name] = '';
      const cls = [...classes].filter(c => el.classList.contains(c)).slice(0, 6);
      if (cls.length) a.class = cls.join(' ');
      const tag = tags.has(el.localName) ? el.localName : 'other';
      const frame = el.ownerDocument === document ? 'main' : 'child';
      const root = el.getRootNode();
      const shadow = !!root.host;
      const context = el.parentElement ? 'light' : shadow ? 'shadow' : frame === 'child' ? 'frame' : 'light';
      const attached = el.isConnected;
      const shown = visible(el);
      const enabled = !el.closest(':disabled,[disabled],[readonly],[inert],[aria-disabled=true],.disabled') &&
        el.ownerDocument.defaultView.getComputedStyle(el).pointerEvents !== 'none';
      let position = 1;
      for (let prev = el.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (position >= 1024) { limited = true; break; }
        position++;
      }
      const measure = css => {
        const documentCount = attached ? countSelector(root, css) : 0;
        return { selector: css, documentCount,
          scopeCount: !scope ? documentCount : scope.getRootNode() === root ? countSelector(scope, css) : 0,
          limited: !attached || frame !== 'main' || shadow || el === scope || !inScope(el) || documentCount === maxCount };
      };
      const hints = candidates.includes(id) ? hintsFor(tag, a).map(measure) : [];
      const first = hints[0];
      if (contextBudget && first?.documentCount > 1 && attached && frame === 'main' && !shadow) {
        const css = contextualHint(nodes, parent, first.selector);
        if (css) {
          contextBudget--;
          const scoped = measure(css);
          if (scoped.documentCount && scoped.documentCount < first.documentCount) hints.push(scoped);
        }
      }
      nodes.push({ id, parent, tag, attrs: a, ...boxAndHit(el, shown), visible: shown, enabled, attached, frame,
        shadow, context, position, hints });
    }
    return { scope: idsByNode.get(scope) || null, selected: idsByNode.get(chosen) || null,
      nodes, matches: idsOf(matches), candidates, matchCount, scopeCount, limited, scopeSource, matchState,
      ...(cssCounts && {cssCounts}), ...(busy !== undefined && {busy}) };
  } catch {
    // The inspected document may be navigating. Never export its exception.
    return null;
  }
}

const rules = snapshot('policy');
const plain = obj => !!obj && typeof obj === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(obj));
const int = (n, from, to) => Number.isSafeInteger(n) && n >= from && n <= to;
const count = n => int(n, 0, rules.maxCount);
const bool = n => typeof n === 'boolean';

function cleanAttrs(raw) {
  if (!plain(raw)) return null;
  const attrs = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || value.length > 240) return null;
    if (key === 'class') {
      const tokens = value.split(' ');
      if (tokens.length > 6 || tokens.some(t => !rules.classes.has(t)) ||
          new Set(tokens).size !== tokens.length) return null;
    } else if (rules.presence.includes(key)) {
      if (value !== '') return null;
    } else if (!Object.hasOwn(rules.attrs, key) || !rules.attrs[key].includes(value)) return null;
    attrs[key] = value;
  }
  return attrs;
}

// Untrusted bridge output is rebuilt, not forwarded. No selector strings are
// accepted from the renderer: regenerate them from the safe fields and require
// counts for exactly those hints. IDs and parent links are local to one sample.
function cleanSnapshot(input) {
  try {
    if (!plain(input) || !Array.isArray(input.nodes) || input.nodes.length > rules.maxNodes) return null;
    const { nodes: raw, scope, selected, scopeSource, matchState, matchCount, scopeCount, limited } = input;
    const id = n => int(n, 1, raw.length);
    const ids = ns => Array.isArray(ns) && ns.length <= raw.length && new Set(ns).size === ns.length && [...ns].every(id);
    if ((scope !== null && !id(scope)) || (selected !== null && !id(selected)) ||
        !['provided','selected','inferred','document'].includes(scopeSource) ||
        (scopeSource === 'document') !== (scope === null) ||
        !['resolver','css','unsupported'].includes(matchState) ||
        !count(matchCount) || !count(scopeCount) || scopeCount > matchCount || !bool(limited) ||
        !ids(input.candidates) || !ids(input.matches) || input.matches.length > matchCount ||
        (!limited && input.matches.length !== matchCount) || (selected && !input.candidates.includes(selected)) ||
        input.matches.some(n => !input.candidates.includes(n))) return null;
    const nodes = [];
    let contextBudget = rules.maxContextHints;
    for (const node of raw) {
      if (!plain(node)) return null;
      const { id: index, parent, tag, visible, attached, enabled, frame, shadow, context, position, box, hit } = node;
      const attrs = cleanAttrs(node.attrs);
      if (!attrs || !rules.tags.has(tag) || index !== nodes.length + 1 || (parent !== null && !int(parent, 1, index - 1)) ||
          ![visible, attached, enabled, shadow].every(bool) || !['main','child'].includes(frame) ||
          !['light','shadow','frame'].includes(context) || !int(position, 1, 1024) ||
          !Array.isArray(box) || box.length !== 4 || ![...box].every(n => int(n, 0, 1000)) ||
          !['clear','covered','hidden','offscreen','unknown'].includes(hit)) return null;
      const expected = input.candidates.includes(index) ? rules.hintsFor(tag, attrs) : [];
      // Older captures have only the base hints. An extra selector must be
      // exactly the one derived from this control's validated ancestry.
      if (!Array.isArray(node.hints)) return null;
      const contextual = node.hints.length === expected.length + 1;
      if (contextual && expected.length && attached && frame === 'main' && !shadow && context === 'light') {
        const css = rules.contextualHint(nodes, parent, expected[0]);
        if (css) expected.push(css);
      }
      if (node.hints.length !== expected.length) return null;
      const hints = [];
      for (const selector of expected) {
        const hint = node.hints[hints.length];
        if (!plain(hint) || hint.selector !== selector || !count(hint.documentCount) || !count(hint.scopeCount) ||
            !bool(hint.limited)) return null;
        hints.push({ selector, documentCount: hint.documentCount, scopeCount: hint.scopeCount, limited: hint.limited });
      }
      if (contextual) {
        const extra = hints.at(-1);
        if (--contextBudget < 0 || !extra.documentCount || extra.documentCount >= hints[0].documentCount ||
            extra.scopeCount > extra.documentCount || extra.scopeCount > hints[0].scopeCount) return null;
      }
      nodes.push({ id: index, parent, tag, attrs, visible, attached, enabled, frame, shadow, context, position, box: [...box], hit, hints });
    }
    let cssCounts;
    if (input.cssCounts !== undefined) {
      if (!plain(input.cssCounts) || !count(input.cssCounts.documentCount) || !count(input.cssCounts.scopeCount)) return null;
      cssCounts = {documentCount:input.cssCounts.documentCount, scopeCount:input.cssCounts.scopeCount};
    }
    const busy = input.busy;
    if (busy !== undefined && (!bool(busy) || !scope)) return null;
    return { scope, selected, nodes, matches: [...input.matches], candidates: [...input.candidates],
      matchCount, scopeCount, limited, scopeSource, matchState, ...(cssCounts && {cssCounts}),
      ...(busy !== undefined && {busy}) };
  } catch { return null; }
}

module.exports = { snapshot, cleanSnapshot };
