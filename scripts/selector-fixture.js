'use strict';

// This is a developer tool, not an automation command. Never load an account,
// import a report as JavaScript, or replay a click. Revalidate the downloaded
// data and build a new, inert DOM using only bounded structural facts.
const fs = require('node:fs');
const { cleanEvent } = require('../src/selector-inspector');

function fixtureFor(bundle, step, phase = 'before') {
  if (bundle?.schema !== 'statflobot.selector.v1' || !Array.isArray(bundle.events) ||
      bundle.events.length > 160 || !['before','after'].includes(phase)) throw Error('Invalid bundle');
  const hits = bundle.events.filter(e => e?.step === step);
  const event = hits.length === 1 && cleanEvent(hits[0]);
  const sample = event && event[phase];
  if (!sample) throw Error('No validated snapshot at this step and phase');
  const comparison = Array.isArray(bundle.comparisons) &&
    bundle.comparisons.find(c => c?.step === step && c.phase === phase);
  const intended = sample.candidates.includes(comparison?.intended?.id) ? comparison.intended.id : null;
  return { schema:'statflobot.fixture.v1',step,phase,action:event.action,selector:event.selector,
    operation:event.operation,reason:event.reason,dispatched:event.dispatched,transition:event.transition,
    gate:event.gate, rejected:event.rejected, atMs:event.atMs, elapsedMs:event.elapsedMs,
    intended,sample };
}

// Compare saved evidence from two runs without fetching any account. A hint
// missing from the second sample was not measured there, not a zero match.
function compareSteps(left, right) {
  const a = fixtureFor(...left), b = fixtureFor(...right);
  if (a.action !== b.action || a.operation !== b.operation || a.phase !== b.phase)
    throw Error('Choose the same action, operation and phase');
  function facts({sample,step,reason,gate,rejected,selector,transition,dispatched}) {
    const selected = sample.nodes.find(n=>n.id===sample.selected);
    return {step,selector,reason,gate,rejected,transition,dispatched,limited:sample.limited,
      scope:sample.scopeSource,busy:sample.busy,matchState:sample.matchState,
      matches:sample.matchState==='unsupported' ? null : sample.matchCount,
      inScope:sample.matchState==='unsupported' ? null : sample.scopeCount,
      choice:selected ? {tag:selected.tag,hit:selected.hit,visible:selected.visible,
        enabled:selected.enabled,attached:selected.attached} : null};
  }
  function measures({sample}) {
    const counts = new Map();
    for (const n of sample.nodes) {
      if (n.shadow || n.frame!=='main' || !n.attached) continue;
      for (const hint of n.hints) {
        if (hint.limited) continue;
        counts.set(hint.selector,{document:hint.documentCount,scope:hint.scopeCount});
      }
    }
    return counts;
  }
  const first=measures(a), second=measures(b);
  const hints=[...new Set([...first.keys(),...second.keys()])].map(selector=>({
    selector, left:first.get(selector) || null, right:second.get(selector) || null,
  }));
  return {action:a.action,operation:a.operation,phase:a.phase,sameLocator:a.selector===b.selector,
    left:facts(a),right:facts(b),hints,verified:false,
    note:'Independent samples. Null means no comparable measurement. Counts are not permission to click.'};
}

// Serialized by Playwright. A detached test document, no copied content,
// handlers, links, form destinations or input values. Geometry is approximate.
function mountFixture({fixture, selector}) {
  const {sample,intended} = fixture;
  const ids = new Map();
  const byId = new Map();
  const roots = new Set([document]);
  const blockers = [];
  for (const row of sample.nodes) {
    let parent = byId.get(row.parent) || document.body;
    if (row.context === 'shadow') {
      try { parent = parent.shadowRoot || parent.attachShadow({mode:'open'}); }
      catch { parent = parent.appendChild(document.createElement('div')).attachShadow({mode:'open'}); }
      roots.add(parent);
    } else if (row.context === 'frame' && parent.contentDocument) {
      roots.add(parent.contentDocument);
      parent = parent.contentDocument.body;
    }
    const doc = parent.ownerDocument;
    const el = row.tag === 'html' ? doc.documentElement : row.tag === 'body' ? doc.body :
      doc.createElement(row.tag === 'other' ? 'div' : row.tag);
    for (const [key,value] of Object.entries(row.attrs)) el.setAttribute(key,value);
    const [x,y,w,h] = row.box;
    if (el !== doc.body && el !== doc.documentElement) {
      el.style.cssText = 'position:fixed;box-sizing:border-box;padding:0;margin:0;border:0;overflow:visible';
      Object.assign(el.style, {left:x+'px',top:y+'px',width:w+'px',height:h+'px'});
      if (!row.visible) el.style.display = 'none';
      if (row.hit === 'offscreen') el.style.left = '-2000px';
      if (row.attached) parent.appendChild(el);
      if (row.hit === 'covered') blockers.push(row);
    }
    byId.set(row.id,el);
    ids.set(el,row.id);
  }
  for (const row of blockers) {
    const [x,y,w,h] = row.box;
    const block = document.createElement('div');
    block.style.cssText = 'position:fixed;z-index:2147483647;left:'+x+'px;top:'+y+'px;width:'+w+'px;height:'+h+'px';
    document.body.appendChild(block);
  }
  const matches = root => [...root.querySelectorAll(selector)].map(el=>ids.get(el)).filter(Boolean);
  const scoped = matches(byId.get(sample.scope) || document);
  return { documentMatches:matches(document), scopeMatches:scoped, otherRoots:[...roots].slice(1).map(matches),
    matchedIntended:intended ? scoped.includes(intended) : null,
    matchedChosen:sample.selected ? scoped.includes(sample.selected) : null,
    partial:sample.limited, verified:false };
}

async function testSelector(fixture, selector) {
  if (typeof selector !== 'string' || !selector.trim() || selector.length > 2048) throw Error('Provide a CSS selector');
  const { chromium } = require('playwright');
  const browser = await chromium.launch({headless:true,channel:'chrome'});
  try {
    const context = await browser.newContext({offline:true,serviceWorkers:'block',viewport:{width:1000,height:1000}});
    await context.route('**/*', r => r.abort());
    const page = await context.newPage();
    return await page.evaluate(mountFixture,{fixture,selector});
  } finally { await browser.close(); }
}
function readBundle(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 48*1024*1024) throw Error('Invalid file');
  return JSON.parse(fs.readFileSync(file,'utf8'));
}
async function main([file,number,phase = 'before',selector,otherStep,side='before']) {
  if (file==='--compare') {
    const result=compareSteps([readBundle(number),Number(phase),side],[readBundle(selector),Number(otherStep),side]);
    process.stdout.write(JSON.stringify(result,null,2)+'\n');
    return;
  }
  if (!file || !Number.isSafeInteger(Number(number))) throw Error('Usage');
  const fixture = fixtureFor(readBundle(file),Number(number),phase);
  const output = selector ? await testSelector(fixture,selector) : fixture;
  process.stdout.write(JSON.stringify(output,null,2)+'\n');
}
if (require.main === module) main(process.argv.slice(2)).catch(() => {
  console.error('Check bundle, step, browser or CSS. Supply bundle.json STEP before|after [CSS] or --compare LEFT.json STEP RIGHT.json STEP [before|after] for matching operations.');
  process.exitCode = 1;
});
module.exports = {fixtureFor,mountFixture,testSelector,compareSteps};
