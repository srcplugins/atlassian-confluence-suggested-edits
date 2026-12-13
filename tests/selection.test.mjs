// What a selection is anchored to, and what a replacement may hold, through the real resolvers
// (spec, Behavior and limits). Confluence gives only the selected text, so when the same text also
// appears where the app can't change it (across a mention, a status or two blocks), the proposer
// is shown that place as a choice too, and choosing it makes a manual suggestion. Nothing a reader
// can't see is written into the page.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';

const viewer = 'viewer-1';
const editor = 'editor-1';
const pageId = '100';

function setup(body) {
  const a = app();
  a.site.page(pageId, body, { viewers: [viewer], editors: [editor] });
  return a;
}
const crossesInline = 'The text crosses a mention, date, status, emoji or line break.';
const crossesBlocks = 'The text spans more than one paragraph, list item or cell.';

test('a mention whose name also appears once as plain text: both are offered, the mention is manual', async () => {
  const a = setup(
    doc(
      p({ type: 'mention', attrs: { id: 'u1', text: '@Ana Diaz' } }, t(' approves requests.')),
      p(t('Ana Diaz is on leave in May.')),
    ),
  );
  const where = await a.ok(viewer, 'locate', { pageId, selected: 'Ana Diaz' });
  assert.deepEqual(where, {
    selected: 'Ana Diaz',
    count: 2,
    manual: '',
    choices: [
      { before: '', after: ' is on leave in May.', manual: '' },
      { before: '', after: ' approves requests.', manual: crossesInline },
    ],
  });
  const chosen = await a.ok(viewer, 'submit', {
    pageId,
    selected: 'Ana Diaz',
    payload: { count: 2, occurrence: 1, replacement: 'Ana Ruiz', reason: '' },
  });
  assert.equal(chosen.manual, crossesInline);
  const listed = (await a.ok(editor, 'list', { pageId })).suggestions[0];
  assert.deepEqual([listed.state, listed.after], ['manual', ' approves requests.']);
});

test('a status label that also appears once as plain text is offered as a manual choice', async () => {
  const status = { type: 'status', attrs: { text: 'Done', color: 'green', localId: 'l' } };
  const a = setup(doc(p(t('State: '), status), p(t('DONE means signed off.'))));
  const where = await a.ok(viewer, 'locate', { pageId, selected: 'DONE' });
  assert.equal(where.count, 2);
  assert.deepEqual(
    where.choices.map((c) => c.manual),
    ['', crossesInline],
  );
});

test('text across two blocks that also appears once in one block: both are offered', async () => {
  const a = setup(doc(p(t('See section A')), p(t('B for details')), p(t('Model AB is retired.'))));
  const where = await a.ok(viewer, 'locate', { pageId, selected: 'AB' });
  assert.deepEqual(where.choices, [
    { before: 'Model ', after: ' is retired.', manual: '' },
    { before: 'See section ', after: ' for details', manual: crossesBlocks },
  ]);
});

test('a selection that appears only in text runs offers only those, with its context when single', async () => {
  const a = setup(doc(p(t('The quarterly report is due on Friday.'))));
  const where = await a.ok(viewer, 'locate', { pageId, selected: 'due on Friday' });
  assert.deepEqual(where.choices, [{ before: 'The quarterly report is ', after: '.', manual: '' }]);
});

test('deleting all the text under an inline comment is manual, and never written', async () => {
  const c = { type: 'annotation', attrs: { id: 'c1', annotationType: 'inlineComment' } };
  const a = setup(doc(p(t('Please '), t('call first', c), t(' then come.'))));
  const s = await a.suggest(viewer, pageId, 'call first', '');
  assert.equal(s.manual, 'Deleting this text would detach an inline comment.');
  const r = await a.call(editor, 'preview', { pageId, payload: { suggestionId: s.id } });
  assert.equal(r.ok, false);
  assert.match(a.site.body(pageId), /"c1"/);
  // Replacing it keeps the comment on the new text, so that stays automatic.
  const kept = await a.suggest(viewer, pageId, 'call first', 'phone ahead');
  assert.equal(kept.manual, '');
});

test('a replacement with a line break, tab, control, invisible or direction-changing character is refused', async () => {
  const a = setup(doc(p(t('The quarterly report is due on Friday.'))));
  // Zero-width space, right-to-left override, left-to-right isolate.
  const unseen = [0x200b, 0x202e, 0x2066].map((c) => `a${String.fromCodePoint(c)}b`);
  for (const replacement of ['a\nb', 'a\tb', `a${String.fromCodePoint(0)}b`, ...unseen]) {
    const r = await a.call(viewer, 'submit', {
      pageId,
      selected: 'Friday',
      payload: { count: 1, replacement, reason: '' },
    });
    assert.deepEqual(
      r,
      {
        ok: false,
        error:
          "The replacement can't contain line breaks, tabs, or invisible or direction-changing characters.",
      },
      JSON.stringify(replacement),
    );
  }
  assert.equal(a.storage.values().length, 0);
});

test('a reason may have line breaks but no invisible or direction-changing characters', async () => {
  const a = setup(doc(p(t('The quarterly report is due on Friday.'))));
  const refused = await a.call(viewer, 'submit', {
    pageId,
    selected: 'Friday',
    payload: { count: 1, replacement: 'Monday', reason: `see ${String.fromCodePoint(0x202e)}abc` },
  });
  assert.deepEqual(refused, {
    ok: false,
    error: "The reason can't contain invisible or direction-changing characters.",
  });
  const stored = await a.ok(viewer, 'submit', {
    pageId,
    selected: 'Friday',
    payload: { count: 1, replacement: 'Monday', reason: 'Line one.\nLine two.' },
  });
  assert.equal(stored.manual, '');
});
