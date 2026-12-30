// The ADF engine's rules one by one (spec, Behavior and limits): where a selection is, what makes
// it manual, and what a replacement keeps.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
const anchor = await import('../src/anchor.ts');

const t = (text, ...marks) => ({ type: 'text', text, ...(marks.length ? { marks } : {}) });
const p = (...content) => ({ type: 'paragraph', content });
const d = (...content) => ({ type: 'doc', version: 1, content });
const strong = { type: 'strong' };
const at = (doc, selected) => {
  const indexed = anchor.index(doc);
  return { indexed, found: anchor.occurrences(indexed, selected) };
};

test('a non-breaking space in the page matches a space in the selection', () => {
  const doc = d(p(t('Quebec non breaking')));
  const { found } = at(doc, 'Quebec non breaking');
  assert.equal(found.length, 1);
});

test('occurrences do not overlap and run in document order', () => {
  const { found } = at(d(p(t('aaaa')), p(t('aa'))), 'aa');
  assert.deepEqual(
    found.map((o) => [o.run, o.start]),
    [
      [0, 0],
      [0, 2],
      [1, 0],
    ],
  );
});

test('text across a mark boundary is found, and is manual unless the marks agree', () => {
  const mixed = d(p(t('one '), t('two', strong), t(' three')));
  const { indexed, found } = at(mixed, 'one two');
  assert.equal(
    anchor.unreplaceable(mixed, indexed, found[0]),
    'The text has mixed formatting or links.',
  );
  const same = d(p(t('one ', strong), t('two', strong, { type: 'em' })));
  const s = at(same, 'one two');
  assert.equal(
    anchor.unreplaceable(same, s.indexed, s.found[0]),
    'The text has mixed formatting or links.',
  );
  // Mark order doesn't matter.
  const reordered = d(p(t('one ', strong, { type: 'em' }), t('two', { type: 'em' }, strong)));
  const r = at(reordered, 'one two');
  assert.equal(anchor.unreplaceable(reordered, r.indexed, r.found[0]), null);
  const next = anchor.replace(reordered, r.indexed, r.found[0], 'three');
  assert.deepEqual(next.content[0].content, [t('three', strong, { type: 'em' })]);
});

test('code blocks, macros and synced blocks are never changed', () => {
  for (const type of [
    'codeBlock',
    'bodiedExtension',
    'syncBlock',
    'bodiedSyncBlock',
    'extensionFrame',
  ]) {
    const doc = d({ type, content: [type === 'codeBlock' ? t('x = 1') : p(t('x = 1'))] });
    const { indexed, found } = at(doc, 'x = 1');
    assert.equal(found.length, 1, type);
    assert.equal(
      anchor.unreplaceable(doc, indexed, found[0]),
      'The text is inside code, a macro or a synced block.',
      type,
    );
  }
});

test('panels, expands, tables, headings and list items are ordinary blocks', () => {
  const doc = d(
    { type: 'panel', attrs: { panelType: 'info' }, content: [p(t('in panel'))] },
    { type: 'expand', attrs: { title: 'x' }, content: [p(t('in expand'))] },
    { type: 'heading', attrs: { level: 2 }, content: [t('in heading')] },
  );
  for (const s of ['in panel', 'in expand', 'in heading']) {
    const { indexed, found } = at(doc, s);
    assert.equal(anchor.unreplaceable(doc, indexed, found[0]), null, s);
  }
});

test('context is up to 40 characters of the same block, inline nodes shown as read', () => {
  const doc = d(
    p(t('x'.repeat(50)), { type: 'mention', attrs: { text: '@Sam' } }, t(' target '), {
      type: 'status',
      attrs: { text: 'done' },
    }),
  );
  const { indexed, found } = at(doc, 'target');
  const c = anchor.context(indexed, found[0]);
  assert.equal(c.before, `${'x'.repeat(36)}Sam `);
  assert.equal(c.after, ' DONE');
});

test('why a selection is not found', () => {
  const doc = d(
    p(t('before '), { type: 'mention', attrs: { text: '@Sam' } }, t(' after')),
    p(t('first')),
    p(t('second')),
  );
  const indexed = anchor.index(doc);
  assert.equal(
    anchor.notFoundReason(indexed, 'before Sam after'),
    'The text crosses a mention, date, status, emoji or line break.',
  );
  assert.equal(
    anchor.notFoundReason(indexed, 'firstsecond'),
    'The text spans more than one paragraph, list item or cell.',
  );
  assert.equal(anchor.notFoundReason(indexed, 'absent'), "The text couldn't be found in the page.");
});

test('an empty replacement deletes the text and keeps its neighbours', () => {
  const doc = d(p(t('keep '), t('drop', strong), t(' keep')));
  const { indexed, found } = at(doc, 'drop');
  const next = anchor.replace(doc, indexed, found[0], '');
  assert.deepEqual(next.content[0].content, [t('keep '), t(' keep')]);
  assert.equal(anchor.onlyChanged(doc, next, indexed, found[0], ''), true);
});

test('onlyChanged refuses any change outside the block or a different substitution', () => {
  const doc = d(p(t('alpha beta')), p(t('gamma')));
  const { indexed, found } = at(doc, 'beta');
  const good = anchor.replace(doc, indexed, found[0], 'delta');
  assert.equal(anchor.onlyChanged(doc, good, indexed, found[0], 'delta'), true);
  const outside = structuredClone(good);
  outside.content[1].content[0].text = 'gamma!';
  assert.equal(anchor.onlyChanged(doc, outside, indexed, found[0], 'delta'), false);
  assert.equal(anchor.onlyChanged(doc, good, indexed, found[0], 'epsilon'), false);
});

test('parseDoc accepts only an ADF document', () => {
  assert.equal(anchor.parseDoc('{"type":"doc","content":[]}')?.type, 'doc');
  for (const bad of [undefined, 1, 'x', '{"type":"paragraph"}', '{"type":"doc"}'])
    assert.equal(anchor.parseDoc(bad), undefined);
});

test('the draft comparison ignores only how text is split and how marks are ordered', () => {
  const em = { type: 'em' };
  const same = (a, b) => anchor.sameDocument(JSON.stringify(a), JSON.stringify(b));
  // Adjacent text with the same marks is one text, however Confluence splits it.
  assert.equal(same(d(p(t('Hello '), t('world.'))), d(p(t('Hello world.')))), true);
  assert.equal(
    same(d(p(t('a', strong), t('b', strong), t('c'))), d(p(t('ab', strong), t('c')))),
    true,
  );
  assert.equal(same(d(p(t('ab'))), d(p(t('a'), t('b'), t('c')))), false, 'more text');
  // Marks in another order are the same marks; different marks are a different page.
  assert.equal(same(d(p(t('x', strong, em))), d(p(t('x', em, strong)))), true);
  assert.equal(same(d(p(t('a', strong), t('b'))), d(p(t('ab')))), false);
  assert.equal(same(d(p(t('a'), t('b', strong))), d(p(t('ab', strong)))), false);
  // Text either side of another inline node is not joined across it.
  const br = { type: 'hardBreak' };
  assert.equal(same(d(p(t('a'), br, t('b'))), d(p(t('ab'), br))), false);
  assert.equal(same(d(p(t('a'), br, t('b'))), d(p(t('a'), br, t('b')))), true);
  // The editor's draft gives inline nodes a `localId` the published body lacks: no edit.
  const mention = (attrs) => ({ type: 'mention', attrs: { id: 'u1', text: '@Ada', ...attrs } });
  assert.equal(
    same(d(p(t('see '), mention({ localId: 'f00d' }))), d(p(t('see '), mention()))),
    true,
  );
  assert.equal(same(d(p(t('see '), mention({ id: 'u2' }))), d(p(t('see '), mention()))), false);
  assert.equal(anchor.sameDocument('not adf', 'also not adf'), false);
});

test("an inline node's shown text is the selection's context, never part of a match", () => {
  const ctx = (node) => {
    const { indexed, found } = at(d(p(t('see '), node, t(' now'))), 'now');
    return anchor.context(indexed, found[0]).before;
  };
  assert.equal(ctx({ type: 'emoji', attrs: { shortName: ':smile:' } }), 'see :smile: ');
  assert.equal(ctx({ type: 'emoji', attrs: { shortName: ':smile:', text: '😄' } }), 'see 😄 ');
  assert.equal(ctx({ type: 'date', attrs: { timestamp: '1767225600000' } }), 'see 2026-01-01 ');
  assert.equal(
    ctx({ type: 'inlineCard', attrs: { url: 'https://example.com' } }),
    'see https://example.com ',
  );
  assert.equal(ctx({ type: 'hardBreak' }), 'see   ');
  assert.equal(ctx({ type: 'mention', attrs: { text: '@Ada' } }), 'see Ada ');
});

test('text that lies inside one run is never also offered as a place across nodes', () => {
  // "a", a node that shows nothing, then "aaa". Across the node, "aa" is a place the app can't
  // change. The next "aa" ends exactly at the end of the "aaa" run, which already holds the found
  // occurrence, so it is not offered again as a second place.
  const node = { type: 'inlineExtension', attrs: { extensionKey: 'x' } };
  const { indexed, found } = at(d(p(t('a'), node, t('aaa'))), 'aa');
  assert.equal(found.length, 1);
  assert.deepEqual(
    anchor.elsewhere(indexed, 'aa', found).map((e) => e.before),
    [''],
  );
});
