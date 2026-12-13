// Unpublished edits (spec, Writes; owner, 2026-11-23): an accept publishes the page, and
// Confluence can overwrite what an editor has typed but not published (measured). The preview
// reads the shared draft and warns when it differs from the published body; an accept whose
// preview showed no warning is refused, unwritten, when a draft appeared since. Invariant: an
// accept never silently destroys work the reviewer wasn't shown.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';

const viewer = 'viewer-1';
const editor = 'editor-1';
const editor2 = 'editor-2';
const pageId = '1001';
const body = doc(p(t('The quarterly report is due on Friday.')), p(t('Send it to finance.')));
const typed = doc(
  p(t('The quarterly report is due on Friday.')),
  p(t('Send it to finance. Unpublished words.')),
);

async function setup() {
  const a = app();
  a.site.page(pageId, body, { viewers: [viewer], editors: [editor, editor2] });
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  return { a, id };
}
const puts = (a) => a.site.calls.filter((c) => c.method === 'PUT');
const drafts = (a) => a.site.calls.filter((c) => String(c.path).includes('get-draft=true'));
const stored = (a, id) => a.storage.values().find((s) => s.id === id);

test('no unpublished edits: the preview says so, reading the draft once, and the accept lands', async () => {
  const { a, id } = await setup();
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(preview.unpublished, false);
  assert.deepEqual(
    drafts(a).map((c) => [c.as, c.method, c.path]),
    [[editor, 'GET', `/wiki/api/v2/pages/${pageId}?get-draft=true&body-format=atlas_doc_format`]],
  );
  const outcome = await a.ok(editor, 'accept', {
    pageId,
    payload: { previewId: preview.previewId },
  });
  assert.deepEqual(outcome, { outcome: 'accepted', version: 2 });
});

test('unpublished edits at preview: the preview warns, and the warned accept goes ahead', async () => {
  const { a, id } = await setup();
  a.site.draft(pageId, typed);
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(preview.unpublished, true);
  const outcome = await a.ok(editor, 'accept', {
    pageId,
    payload: { previewId: preview.previewId },
  });
  assert.deepEqual(outcome, { outcome: 'accepted', version: 2 });
});

test('unpublished edits started after an unwarned preview: refused, nothing written, open and unclaimed', async () => {
  const { a, id } = await setup();
  const first = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(first.unpublished, false);
  a.site.draft(pageId, typed);
  const r = await a.call(editor, 'accept', { pageId, payload: { previewId: first.previewId } });
  assert.equal(
    r.error,
    'Someone has started editing this page since you chose Accept. Choose Accept again.',
  );
  assert.equal(puts(a).length, 0);
  const s = stored(a, id);
  assert.deepEqual([s.status, s.claimPreview], ['open', undefined]);
  // Previewed again, the warning shows, and that accept goes ahead.
  const second = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(second.unpublished, true);
  const outcome = await a.ok(editor, 'accept', {
    pageId,
    payload: { previewId: second.previewId },
  });
  assert.equal(outcome.outcome, 'accepted');
});

// Measured 2026-12-07 on development (suggested-edits#nn23): the fixture space's home page, made
// with the space and never opened in the editor, answers the draft read with 404 "Draft for page with id
// [N] not found" for the administrator, the member and the restricted user, while the page read
// answers 200. A page with no draft has no unpublished edits.
test('a page with no draft, such as a space home page never opened in the editor, has no unpublished edits', async () => {
  const { a, id } = await setup();
  a.site.noDraft(pageId);
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(preview.unpublished, false);
  assert.equal(drafts(a).length, 1);
  // The unwarned accept reads the draft again, finds none, and writes once.
  const outcome = await a.ok(editor, 'accept', {
    pageId,
    payload: { previewId: preview.previewId },
  });
  assert.deepEqual(outcome, { outcome: 'accepted', version: 2 });
  assert.equal(drafts(a).length, 2);
  assert.equal(puts(a).length, 1);
});

test('a page with no draft at preview whose draft appears before the accept: refused, nothing written', async () => {
  const { a, id } = await setup();
  a.site.noDraft(pageId);
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(preview.unpublished, false);
  a.site.draft(pageId, typed);
  const r = await a.call(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  assert.equal(
    r.error,
    'Someone has started editing this page since you chose Accept. Choose Accept again.',
  );
  assert.equal(puts(a).length, 0);
  assert.deepEqual([stored(a, id).status, stored(a, id).claimPreview], ['open', undefined]);
});

// The draft read's 404 is also what someone who lost access to the page gets: a missing draft counts
// only once the page reads again, so access lost between the accept's page read and its draft read
// is still refused, unwritten and unclaimed (critic pass, suggested-edits#nn23).
test('a draft read answering 404 because access was lost: refused, nothing written, open and unclaimed', async () => {
  const { a, id } = await setup();
  a.site.noDraft(pageId);
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  let first = true;
  a.site.fault(({ path }) => {
    if (first && String(path).includes('get-draft=true')) {
      first = false;
      a.site.forbid(pageId, editor);
    }
    return undefined;
  });
  const r = await a.call(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  assert.equal(r.error, "You can't view this page.");
  assert.equal(puts(a).length, 0);
  assert.deepEqual([stored(a, id).status, stored(a, id).claimPreview], ['open', undefined]);
});

test('a draft that cannot be read fails the preview or the accept visibly, never writing', async () => {
  for (const answer of [
    { ok: false, status: 500, json: async () => ({}) },
    { ok: true, status: 200, json: async () => ({ id: pageId, status: 'draft' }) },
    Error('socket hang up'),
  ]) {
    const { a, id } = await setup();
    a.site.fault(({ path }) => (String(path).includes('get-draft=true') ? answer : undefined));
    const r = await a.call(editor, 'preview', { pageId, payload: { suggestionId: id } });
    assert.equal(r.ok, false);
    assert.match(r.error, /Confluence/);
    assert.equal(a.storage.values('preview').length, 0, 'no preview stored');

    a.site.fault(() => undefined);
    const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
    a.site.fault(({ path }) => (String(path).includes('get-draft=true') ? answer : undefined));
    const accepted = await a.call(editor, 'accept', {
      pageId,
      payload: { previewId: preview.previewId },
    });
    assert.equal(accepted.ok, false);
    assert.equal(puts(a).length, 0);
    assert.deepEqual([stored(a, id).status, stored(a, id).claimPreview], ['open', undefined]);
  }
});

// Measured on development 2026-11-23 (SE-08's runbook page, nobody editing): the draft of a page
// with a table and an excerpt macro differs from the published body only by `__autoSize` on the
// table, `_parentId` in the macro's parameters and `layout: "default"` on the macro.
const cell = (text) => ({
  type: 'tableRow',
  content: [{ type: 'tableCell', content: [p(t(text))] }],
});
const rich = (tableAttrs, macroAttrs, closing = 'Closing line.') =>
  JSON.stringify({
    type: 'doc',
    version: 1,
    content: [
      p(t('The quarterly report is due on Friday.')),
      { type: 'table', ...(tableAttrs ? { attrs: tableAttrs } : {}), content: [cell('Juliet')] },
      {
        type: 'bodiedExtension',
        attrs: {
          extensionType: 'com.atlassian.confluence.macro.core',
          extensionKey: 'excerpt',
          parameters: { macroParams: {}, macroMetadata: { title: 'Excerpt' } },
          ...macroAttrs,
        },
        content: [p(t('November excerpt text.'))],
      },
      p(t(closing)),
    ],
  });

test("Confluence's own save-time differences in a draft are not unpublished edits; real ones are", async () => {
  const published = rich(undefined, {});
  const normalized = rich(
    { __autoSize: true },
    {
      layout: 'default',
      parameters: {
        macroParams: { _parentId: { value: '31064326' } },
        macroMetadata: { title: 'Excerpt' },
      },
    },
  );
  const cases = [
    ['save-time differences only', normalized, false],
    ['a table made wide', rich({ layout: 'wide' }, {}), true],
    [
      'typed text with the same differences',
      rich({ __autoSize: true }, {}, 'Closing typed.'),
      true,
    ],
    ['a draft that is not ADF', 'not json', true],
  ];
  for (const [label, draft, warned] of cases) {
    const a = app();
    a.site.page(pageId, published, { viewers: [viewer], editors: [editor] });
    const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
    a.site.draft(pageId, draft);
    const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
    assert.equal(preview.unpublished, warned, label);
  }
});
