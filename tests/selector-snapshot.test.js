'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanSnapshot } = require('../src/selector-snapshot');

function fixture() {
  return {
    nodes: [{ id:1, parent:null, tag:'button', attrs:{'aria-label':'Send'}, position:1, hit:'clear',
      frame:'main', context:'light', shadow:false, enabled:true, visible:true, attached:true, box:[0,1,2,3],
      hints:['button[aria-label="Send"]','button'].map(selector => ({selector,scopeCount:1,documentCount:1,limited:false})) }],
    candidates:[1], matches:[1], selected:1, scope:null, scopeSource:'document', matchState:'css',
    limited:false, matchCount:1, scopeCount:1,
  };
}

test('bridge boundary reconstructs an independent closed structure', () => {
  const input = fixture();
  const sanitized = cleanSnapshot(input);
  assert.deepEqual(sanitized, input);
  input.nodes[0].attrs.title = 'secret';
  input.nodes[0].hints[0].selector = 'secret';
  input.matches.push(2);
  assert.deepEqual(sanitized, fixture());
  const extra = fixture();
  extra.text = extra.nodes[0].private = extra.nodes[0].hints[0].private = 'secret';
  assert.deepEqual(cleanSnapshot(extra), fixture());
});

test('reject unsafe attributes, candidate CSS, references, cyclic ancestry and oversized arrays', () => {
  for (const change of [
    n => n.attrs = JSON.parse('{"__proto__":"secret"}'),
    n => n.attrs['aria-label'] = 'Call private',
    n => n.attrs.id = 'account-9000',
    n => n.attrs.class = 'btn private',
    n => n.attrs.href = 'https://offline.invalid',
    n => n.tag = 'script',
    n => n.hints[1].selector = 'input[value="private"]',
    n => n.hints[1].documentCount = 99999999,
    n => n.parent = 1,
    n => n.box = [1,2,3,Infinity],
    n => n.frame = 'private',
    (_, s) => s.nodes = Array(49).fill(s.nodes[0]),
    (_, s) => s.selected = 2,
    (_, s) => s.matches = [1,1],
  ]) {
    const sample = fixture();
    change(sample.nodes[0], sample);
    assert.equal(cleanSnapshot(sample), null);
  }
});
