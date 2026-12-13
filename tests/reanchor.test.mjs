// Finding a suggestion again on a newer page version, through the real resolvers (spec, Behavior
// and limits, At list, preview and accept): a suggestion is "changed" only when its text and
// context were unique at submission and still sit, once, in the block at the same position.
// Anything that could be an identical sentence elsewhere is outdated, so an accept never changes
// an occurrence the proposer didn't choose.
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
  a.site.name(viewer, 'Vera');
  return a;
}
const texts = (a) =>
  JSON.parse(a.site.body(pageId)).content.map((b) =>
    (b.content ?? []).map((k) => k.text ?? `<${k.type}>`).join(''),
  );
const state = async (a, id) =>
  (await a.ok(editor, 'list', { pageId })).suggestions.find((s) => s.id === id)?.state;
/** Previews and accepts when the app offers it; returns whether it did. */
async function tryAccept(a, id) {
  const r = await a.call(editor, 'preview', { pageId, payload: { suggestionId: id } });
  if (!r.ok) return false;
  await a.ok(editor, 'accept', { pageId, payload: { previewId: r.value.previewId } });
  return true;
}

test('the chosen occurrence edited away, an identical sentence elsewhere: outdated, nothing written', async () => {
  const a = setup(doc(p(t('Press the red button.')), p(t('Press the red button.'))));
  const s = await a.suggest(viewer, pageId, 'red', 'green', { occurrence: 0 });
  a.site.edit(pageId, doc(p(t('Press the big button.')), p(t('Press the red button.'))));
  assert.equal(await state(a, s.id), 'outdated');
  assert.equal(await tryAccept(a, s.id), false);
  assert.deepEqual(texts(a), ['Press the big button.', 'Press the red button.']);
});

test('two suggestions on a sentence that has a twin: accepting the first never moves the second', async () => {
  const a = setup(doc(p(t('Press the red button.')), p(t('Press the red button.'))));
  const first = await a.suggest(viewer, pageId, 'red', 'green', { occurrence: 0 });
  const second = await a.suggest(viewer, pageId, 'button', 'lever', { occurrence: 0 });
  await a.accept(editor, pageId, first.id);
  assert.equal(await state(a, second.id), 'outdated');
  assert.equal(await tryAccept(a, second.id), false);
  assert.deepEqual(texts(a), ['Press the green button.', 'Press the red button.']);
});

test('unique at submission, rewritten, and the same sentence added elsewhere: outdated', async () => {
  const a = setup(doc(p(t('Call the help desk.')), p(t('Other text.'))));
  const s = await a.suggest(viewer, pageId, 'help desk', 'service desk');
  a.site.edit(
    pageId,
    doc(p(t('Call the support line.')), p(t('Other text.')), p(t('Call the help desk.'))),
  );
  assert.equal(await state(a, s.id), 'outdated');
});

test('a short table cell rewritten, the old value added in another cell: outdated', async () => {
  const cell = (s) => ({ type: 'tableCell', attrs: {}, content: [p(t(s))] });
  const table = (...cells) => ({ type: 'table', content: [{ type: 'tableRow', content: cells }] });
  const a = setup(doc(table(cell('30 days'), cell('Standard')), p(t('x'))));
  const s = await a.suggest(viewer, pageId, '30', '45');
  a.site.edit(
    pageId,
    doc(table(cell('45 days'), cell('Standard'), cell('30 days'), cell('Trial')), p(t('x'))),
  );
  assert.equal(await state(a, s.id), 'outdated');
});

test('two suggestions within 40 characters in one sentence: the second is outdated', async () => {
  const a = setup(doc(p(t('Press the red button now.'))));
  const first = await a.suggest(viewer, pageId, 'red', 'green');
  const second = await a.suggest(viewer, pageId, 'button', 'lever');
  await a.accept(editor, pageId, first.id);
  assert.equal(await state(a, second.id), 'outdated');
});

test('two suggestions in one paragraph more than 40 characters apart: the second applies in place', async () => {
  const mid = ' and then wait for the light to change before you do anything at all with the ';
  const a = setup(doc(p(t(`Press the red button${mid}green lever.`))));
  const first = await a.suggest(viewer, pageId, 'red', 'blue');
  const second = await a.suggest(viewer, pageId, 'lever', 'handle');
  await a.accept(editor, pageId, first.id);
  assert.equal(await state(a, second.id), 'changed');
  await a.accept(editor, pageId, second.id);
  assert.deepEqual(texts(a), [`Press the blue button${mid}green handle.`]);
});
