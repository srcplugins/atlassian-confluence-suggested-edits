// Every bound in the spec's Behavior and limits at
// its exact edge: the last value allowed and the first refused. The existing limit tests check
// one side only (the 101st, the 21st, 501 characters), so each bound can move by one unseen.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';

const viewer = 'viewer-1';
const editor = 'editor-1';
const pageId = '1001';
const start = Date.parse('2026-11-01T10:00:00.000Z');
const tooMany = 'This page has too many open suggestions. Ask an editor to review them.';

function world(
  body = doc(p(t('The quarterly report is due on Friday.')), p(t('aa aa aa'))),
  viewers = [viewer],
) {
  const clock = { at: start };
  const a = app({ now: () => clock.at });
  a.site.page(pageId, body, { viewers, editors: [editor] });
  const submit = (who, selected, payload) =>
    a.call(who, 'submit', { pageId, selected, payload: { count: 1, occurrence: 0, ...payload } });
  return { a, clock, submit };
}

test('selection 1 to 500 characters, replacement 0 to 2,000, reason and note 0 to 500', async () => {
  const long = 'x'.repeat(500);
  const w = world(doc(p(t(`${long}y`)), p(t('short text'))));
  assert.equal(
    (await w.a.call(viewer, 'locate', { pageId, selected: long })).value?.count,
    1,
    '500 selected',
  );
  assert.equal(
    (await w.a.call(viewer, 'locate', { pageId, selected: `${long}y` })).error,
    'Select at most 500 characters.',
  );
  assert.equal(
    (await w.a.call(viewer, 'locate', { pageId, selected: '   ' })).error,
    'Select some text on the page first.',
  );
  assert.equal((await w.submit(viewer, long, { replacement: 'a' })).ok, true, '500 selected');
  assert.equal(
    (await w.submit(viewer, `${long}y`, { replacement: 'a' })).ok,
    false,
    '501 selected',
  );
  assert.equal((await w.submit(viewer, ' ', { replacement: 'a' })).ok, false, 'blank selection');
  assert.equal(
    (await w.submit(viewer, 'short', { replacement: 'r'.repeat(2000) })).ok,
    true,
    '2,000 replacement',
  );
  assert.equal(
    (await w.submit(viewer, 'short', { replacement: 'r'.repeat(2001) })).error,
    'The replacement can have at most 2000 characters.',
  );
  assert.equal(
    (await w.submit(viewer, 'short', { replacement: '' })).ok,
    true,
    'an empty replacement deletes',
  );
  assert.equal(
    (await w.submit(viewer, 'short', { replacement: 'short' })).error,
    'The replacement is the same as the selected text.',
  );
  assert.equal(
    (await w.submit(viewer, 'short', { replacement: 5 })).ok,
    false,
    'a replacement that is not text',
  );
  const ok = await w.submit(viewer, 'text', { replacement: 'b', reason: 'r'.repeat(500) });
  assert.equal(ok.ok, true, '500 reason');
  assert.equal(w.a.storage.values().find((s) => s.id === ok.value.id).reason.length, 500);
  assert.equal(
    (await w.submit(viewer, 'text', { replacement: 'c', reason: 'r'.repeat(501) })).error,
    'The reason can have at most 500 characters.',
  );
  const decline = (note) =>
    w.a.call(editor, 'decline', { pageId, payload: { suggestionId: ok.value.id, note } });
  assert.equal((await decline('n'.repeat(501))).error, 'The note can have at most 500 characters.');
  assert.equal(w.a.storage.values().find((s) => s.id === ok.value.id).status, 'open');
  assert.deepEqual((await decline('n'.repeat(500))).value, { status: 'declined' });
  assert.equal(w.a.storage.values().find((s) => s.id === ok.value.id).note.length, 500);
});

test('the occurrence must be one of those shown', async () => {
  const w = world();
  const send = (occurrence) =>
    w.a.call(viewer, 'submit', {
      pageId,
      selected: 'aa',
      payload: { count: 3, occurrence, replacement: 'b' },
    });
  for (const bad of [-1, 3, 1.5, '1', null, undefined])
    assert.equal((await send(bad)).error, 'Choose which occurrence you mean.', String(bad));
  assert.equal(w.a.storage.values().length, 0);
  const last = await send(2);
  assert.equal(last.ok, true);
  assert.deepEqual(
    (({ occurrence, occurrenceCount, before, after }) => [
      occurrence,
      occurrenceCount,
      before,
      after,
    ])(w.a.storage.values()[0]),
    // Empty text is stored absent.
    [2, 3, 'aa aa ', undefined],
  );
  await w.a.accept(editor, pageId, last.value.id);
  assert.equal(
    JSON.parse(w.a.site.body(pageId))
      .content[1].content.map((n) => n.text)
      .join(''),
    'aa aa b',
  );
});

test('exactly 20 occurrences are offered; 21 are manual', async () => {
  for (const [n, manual] of [
    [20, ''],
    [21, 'The text appears more than 20 times on the page.'],
  ]) {
    const w = world(doc(p(t(Array(n).fill('ab').join(' ')))));
    const where = await w.a.ok(viewer, 'locate', { pageId, selected: 'ab' });
    assert.deepEqual(
      [where.count, where.manual, where.choices.length],
      [n, manual, manual ? 0 : 20],
      String(n),
    );
  }
});

test('20 open per proposer and 100 per page: the last one is stored, the next refused; decided ones free a place', async () => {
  const viewers = [1, 2, 3, 4, 5].map((n) => `viewer-${n}`);
  const w = world(undefined, viewers);
  let n = 0;
  const next = (who) => {
    w.clock.at += 60_000;
    return w.submit(who, 'Friday', { replacement: `day ${++n}` });
  };
  for (const who of viewers.slice(0, 4))
    for (let i = 0; i < 20; i++) assert.equal((await next(who)).ok, true);
  for (let i = 0; i < 19; i++) assert.equal((await next(viewers[4])).ok, true);
  const twentieth = await next(viewers[4]);
  assert.equal(twentieth.ok, true, 'the 20th by one proposer and the 100th on the page');
  assert.equal(w.a.storage.values().length, 100);
  assert.deepEqual(await next(viewers[4]), { ok: false, error: tooMany });
  assert.equal(w.a.storage.values().length, 100, 'nothing stored');
  // The proposer withdraws one: they have 19 open and the page 99, so one more fits, and only one.
  assert.equal(
    (
      await w.a.call(viewers[4], 'withdraw', {
        pageId,
        payload: { suggestionId: twentieth.value.id },
      })
    ).ok,
    true,
  );
  assert.equal((await next(viewers[4])).ok, true, 'decided suggestions do not count');
  assert.deepEqual(await next(viewers[4]), { ok: false, error: tooMany });
  // The page is full for an editor too, though they have none.
  assert.deepEqual(await next(editor), { ok: false, error: tooMany });
});

test('a body of 2,000,000 characters is handled; one more is manual and never parsed', async () => {
  const base = doc(p(t('needle ')), p(t('')));
  const fill = (length) => doc(p(t('needle ')), p(t('x'.repeat(length - base.length))));
  for (const [length, manual] of [
    [2_000_000, ''],
    [2_000_001, 'The page is too large to change automatically.'],
  ]) {
    const body = fill(length);
    assert.equal(body.length, length);
    const w = world(body);
    const where = await w.a.ok(viewer, 'locate', { pageId, selected: 'needle' });
    assert.deepEqual([where.count, where.manual], [manual ? 0 : 1, manual], String(length));
    const sent = await w.a.call(viewer, 'submit', {
      pageId,
      selected: 'needle',
      payload: { count: where.count, occurrence: 0, replacement: 'pin' },
    });
    assert.equal(sent.value?.manual, manual, String(length));
    const [listed] = (await w.a.ok(editor, 'list', { pageId })).suggestions;
    assert.equal(listed.state, manual ? 'manual' : 'ready');
  }
  // A page that grows past the bound after the suggestion: outdated, not written.
  const w = world(fill(1_000_000));
  const { id } = await w.a.suggest(viewer, pageId, 'needle', 'pin');
  w.a.site.edit(pageId, fill(2_000_001));
  const [listed] = (await w.a.ok(editor, 'list', { pageId })).suggestions;
  assert.deepEqual(
    [listed.state, listed.why],
    ['outdated', 'The page is too large to change automatically.'],
  );
  assert.equal(
    (await w.a.call(editor, 'preview', { pageId, payload: { suggestionId: id } })).ok,
    false,
  );
  // Grown past the bound between the confirmation and the confirm: the refusal says why, not that
  // the text changed.
  const g = world(fill(1_000_000));
  const grown = await g.a.suggest(viewer, pageId, 'needle', 'pin');
  const { previewId } = await g.a.ok(editor, 'preview', {
    pageId,
    payload: { suggestionId: grown.id },
  });
  g.a.site.edit(pageId, fill(2_000_001));
  assert.deepEqual(await g.a.call(editor, 'accept', { pageId, payload: { previewId } }), {
    ok: false,
    error:
      'The page changed since you chose Accept. The page is too large to change automatically. Apply it by hand or decline it.',
  });
});

test('a repeat within 10 seconds returns the first; anything else is a new suggestion', async () => {
  const w = world();
  const send = (selected = 'aa', payload = {}) =>
    w.a.call(viewer, 'submit', {
      pageId,
      selected,
      payload: { count: selected === 'aa' ? 3 : 1, occurrence: 1, replacement: 'b', ...payload },
    });
  const first = (await send()).value.id;
  w.clock.at = start + 9_999;
  assert.equal((await send()).value.id, first, 'the same submission 9.999 s later');
  assert.equal(w.a.storage.values().length, 1);
  for (const [name, args] of [
    ['another occurrence', ['aa', { occurrence: 2 }]],
    ['another replacement', ['aa', { replacement: 'c' }]],
    ['another reason', ['aa', { reason: 'Clearer' }]],
    ['another selection', ['Friday', {}]],
  ])
    assert.notEqual((await send(...args)).value.id, first, name);
  assert.equal(
    (
      await w.a.call('viewer-2', 'submit', {
        pageId,
        selected: 'aa',
        payload: { count: 3, occurrence: 1, replacement: 'b' },
      })
    ).ok,
    false,
    'not a viewer',
  );
  w.clock.at = start + 10_000;
  assert.notEqual((await send()).value.id, first, 'the same submission 10 s later');
  // A withdrawn one is not returned for a repeat.
  const w2 = world();
  const one = (await w2.submit(viewer, 'Friday', { replacement: 'Monday' })).value.id;
  await w2.a.ok(viewer, 'withdraw', { pageId, payload: { suggestionId: one } });
  assert.notEqual((await w2.submit(viewer, 'Friday', { replacement: 'Monday' })).value.id, one);
});

test('the trusted context: page IDs and account IDs of the documented forms only', async () => {
  const w = world();
  const call = (accountId, id) =>
    w.a.resolvers.list({
      context: {
        accountId,
        extension: { type: 'confluence:contentBylineItem', content: { id, type: 'page' } },
      },
    });
  for (const id of ['01001', '0', '1'.repeat(21), '1001 ', '1001/../2', 1001, ''])
    assert.deepEqual(
      await call(editor, id),
      { ok: false, error: 'Suggestions work on published pages only.' },
      String(id),
    );
  for (const accountId of ['unknown', 'a'.repeat(129), 'a b', '', null, 5])
    assert.deepEqual(
      await call(accountId, pageId),
      { ok: false, error: 'Sign in to Confluence to suggest edits.' },
      String(accountId),
    );
  assert.equal(w.a.site.calls.length + w.a.storage.calls.length, 0, 'refused before any request');
  // The longest forms are accepted (and then answered by Confluence).
  const long = await w.a.site.as('a'.repeat(128), () => call('a'.repeat(128), '1'.repeat(20)));
  assert.deepEqual(long, { ok: false, error: "You can't view this page." });
});

test('a suggestion ID or preview ID that is not one never reaches the store', async () => {
  const w = world();
  for (const bad of ['x', '../1', 5, null, `${'1'.repeat(8)}-1111-4111-8111-${'1'.repeat(12)}x`]) {
    for (const name of ['preview', 'check', 'decline', 'withdraw', 'applied']) {
      const before = w.a.storage.calls.length;
      const r = await w.a.call(editor, name, { pageId, payload: { suggestionId: bad } });
      assert.deepEqual(
        r,
        { ok: false, error: 'This suggestion no longer exists.' },
        `${name} ${bad}`,
      );
      assert.equal(w.a.storage.calls.length, before, `${name} ${bad}`);
    }
    const before = w.a.storage.calls.length;
    const r = await w.a.call(editor, 'accept', { pageId, payload: { previewId: bad } });
    assert.deepEqual(r, { ok: false, error: 'This confirmation expired. Choose Accept again.' });
    assert.equal(w.a.storage.calls.length, before);
  }
});
