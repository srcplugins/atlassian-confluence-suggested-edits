// The resolvers end to end over the site and store doubles (spec, Acceptance scenarios marked
// Service and Adapter): who may do what, what is written to the page and when nothing is, and
// how every uncertain accept is settled by reading.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';

const viewer = 'viewer-1';
const editor = 'editor-1';
const editor2 = 'editor-2';
const outsider = 'outsider-1';
const pageId = '1001';
const body = doc(
  p(t('The quarterly report is due on Friday.')),
  p(t('Send the quarterly report to finance.')),
  p(t('Plain closing line.')),
);

function setup(content = body) {
  const a = app();
  a.site.page(pageId, content, { viewers: [viewer], editors: [editor, editor2] });
  a.site.name(viewer, 'Vera Viewer');
  return a;
}
const puts = (a) => a.site.calls.filter((c) => c.method === 'PUT');
// The raw stored record: empty text is stored as absent (Forge refuses empty attribute values).
const stored = (a, id) => a.storage.values().find((s) => s.id === id);
/** Ages a suggestion's claim past the minute after which Check again may settle it. */
const ageClaim = (a, id) => {
  const s = stored(a, id);
  a.storage.setRaw(id, { ...s, claimAt: new Date(Date.now() - 120_000).toISOString() });
};
const texts = (a) =>
  JSON.parse(a.site.body(pageId)).content.map((b) => b.content.map((k) => k.text).join(''));

test('a view-only user suggests, an editor accepts: one version as the editor, naming the proposer', async () => {
  const a = setup();
  const where = await a.ok(viewer, 'locate', { pageId, selected: 'due on Friday' });
  assert.deepEqual(where, {
    selected: 'due on Friday',
    count: 1,
    manual: '',
    choices: [{ before: 'The quarterly report is ', after: '.', manual: '' }],
  });
  const { id, manual } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Thursday', {
    reason: 'Moved',
  });
  assert.equal(manual, '');
  // The proposer sees their own, open; an editor sees it ready to accept.
  const mine = await a.ok(viewer, 'list', { pageId });
  assert.equal(mine.canUpdate, false);
  assert.deepEqual(
    mine.suggestions.map((s) => [s.id, s.status, s.state, s.mine, s.reason]),
    [[id, 'open', 'ready', true, 'Moved']],
  );
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(preview.changed, false);
  assert.equal(puts(a).length, 0, 'a preview writes nothing');
  const outcome = await a.ok(editor, 'accept', {
    pageId,
    payload: { previewId: preview.previewId },
  });
  assert.deepEqual(outcome, { outcome: 'accepted', version: 2 });
  assert.deepEqual(texts(a), [
    'The quarterly report is due on Thursday.',
    'Send the quarterly report to finance.',
    'Plain closing line.',
  ]);
  const [, v2] = a.site.versions(pageId);
  assert.equal(v2.authorId, editor);
  assert.equal(v2.message, `Suggested edit by Vera Viewer (ref ${id.slice(0, 8)})`);
  const after = await a.ok(viewer, 'list', { pageId });
  assert.deepEqual(
    after.suggestions.map((s) => [s.status, s.decidedBy, s.appliedVersion]),
    [['accepted', editor, 2]],
  );
  // Accepted once: a second accept with the same preview is refused, and nothing is written.
  const again = await a.call(editor, 'accept', {
    pageId,
    payload: { previewId: preview.previewId },
  });
  assert.equal(again.ok, false);
  assert.equal(puts(a).length, 1);
  // Account IDs stored are registered for the privacy report.
  assert.deepEqual(a.storage.keys('account').sort(), [editor, viewer]);
});

test('a repeated phrase: the proposer picks the second, and only the second changes', async () => {
  const a = setup();
  const where = await a.ok(viewer, 'locate', { pageId, selected: 'quarterly report' });
  assert.equal(where.count, 2);
  assert.deepEqual(
    where.choices.map((c) => [c.before, c.after]),
    [
      ['The ', ' is due on Friday.'],
      ['Send the ', ' to finance.'],
    ],
  );
  const missing = await a.call(viewer, 'submit', {
    pageId,
    selected: 'quarterly report',
    payload: { count: 2, replacement: 'annual report' },
  });
  assert.equal(missing.error, 'Choose which occurrence you mean.');
  const { id } = await a.suggest(viewer, pageId, 'quarterly report', 'annual report', {
    occurrence: 1,
  });
  await a.accept(editor, pageId, id);
  assert.deepEqual(texts(a).slice(0, 2), [
    'The quarterly report is due on Friday.',
    'Send the annual report to finance.',
  ]);
});

test('a manual selection is stored with its reason and never written', async () => {
  const a = setup(doc(p(t('Mixed '), t('bold', { type: 'strong' }), t(' text here.'))));
  const where = await a.ok(viewer, 'locate', { pageId, selected: 'Mixed bold text' });
  assert.equal(where.choices[0].manual, 'The text has mixed formatting or links.');
  const { id, manual } = await a.suggest(viewer, pageId, 'Mixed bold text', 'Plain');
  assert.equal(manual, 'The text has mixed formatting or links.');
  const list = await a.ok(editor, 'list', { pageId });
  assert.deepEqual([list.suggestions[0].state, list.suggestions[0].why], ['manual', manual]);
  const preview = await a.call(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(preview.ok, false);
  // The editor applies it in the editor and marks it.
  assert.deepEqual(await a.ok(editor, 'applied', { pageId, payload: { suggestionId: id } }), {
    status: 'applied',
  });
  assert.equal(puts(a).length, 0);
  assert.equal(a.site.versions(pageId).length, 1);
});

test('a selection the page does not hold is manual with the reason', async () => {
  const a = setup();
  const { manual } = await a.suggest(viewer, pageId, 'Friday.Send the', 'x');
  assert.equal(manual, 'The text spans more than one paragraph, list item or cell.');
});

test('the page changed elsewhere, the text and its context did not: the accept lands on the new version', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  a.site.edit(
    pageId,
    doc(p(t('The quarterly report is due on Friday.')), p(t('A new paragraph.'))),
  );
  const list = await a.ok(editor, 'list', { pageId });
  assert.equal(list.suggestions[0].state, 'changed');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(preview.changed, true);
  assert.deepEqual(
    await a.ok(editor, 'accept', { pageId, payload: { previewId: preview.previewId } }),
    { outcome: 'accepted', version: 3 },
  );
  assert.deepEqual(texts(a), ['The quarterly report is due on Monday.', 'A new paragraph.']);
});

test('text edited away before review: outdated, no preview, nothing written', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  a.site.edit(pageId, doc(p(t('The quarterly report is due soon.'))));
  const list = await a.ok(editor, 'list', { pageId });
  assert.deepEqual(
    [list.suggestions[0].state, list.suggestions[0].why],
    ['outdated', 'This text changed since the suggestion.'],
  );
  const preview = await a.call(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.match(
    preview.error,
    /^This text changed since the suggestion\. Apply it by hand or decline it\.$/,
  );
  assert.equal(puts(a).length, 0);
});

test('an edit saved between preview and confirm: refused, no write, still open and acceptable', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  a.site.edit(pageId, doc(p(t('The quarterly report is due on Friday.')), p(t('Added.'))));
  const r = await a.call(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  assert.equal(r.error, 'The page changed since you chose Accept. Choose Accept again.');
  assert.equal(puts(a).length, 0);
  const s = stored(a, id);
  assert.deepEqual([s.status, s.claimPreview], ['open', undefined]);
  assert.equal((await a.accept(editor, pageId, id)).outcome, 'accepted');
});

test('the text edited away between preview and confirm: refused toward Applied by hand, not Accept again', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  a.site.edit(pageId, doc(p(t('The quarterly report is due on Tuesday.'))));
  const r = await a.call(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  assert.equal(
    r.error,
    'The page changed since you chose Accept, and this text with it. Apply it by hand or decline it.',
  );
  assert.equal(puts(a).length, 0);
  assert.deepEqual([stored(a, id).status, stored(a, id).claimPreview], ['open', undefined]);
  const listed = await a.ok(editor, 'list', { pageId });
  assert.equal(listed.suggestions[0].state, 'outdated');
});

test('two reviewers accept one suggestion at once: exactly one write', async () => {
  for (const order of ['together', 'claim-raced']) {
    const a = setup();
    const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
    const p1 = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
    const p2 = await a.ok(editor2, 'preview', { pageId, payload: { suggestionId: id } });
    if (order === 'claim-raced')
      // The second claim lands between the first one's read and its conditional write.
      a.storage.beforeExecute(() =>
        a.call(editor2, 'accept', { pageId, payload: { previewId: p2.previewId } }),
      );
    const results = await Promise.all([
      a.call(editor, 'accept', { pageId, payload: { previewId: p1.previewId } }),
      a.call(editor2, 'accept', { pageId, payload: { previewId: p2.previewId } }),
    ]);
    assert.equal(puts(a).length, 1, order);
    assert.equal(a.site.versions(pageId).length, 2, order);
    const accepted = results.filter((r) => r.ok && r.value.outcome === 'accepted');
    assert.ok(accepted.length <= 1, order);
    for (const r of results.filter((x) => !x.ok))
      assert.match(
        r.error,
        /^(Someone else is accepting this suggestion\.|This suggestion is no longer open\.)$/,
        order,
      );
    assert.equal(stored(a, id).status, 'accepted', order);
  }
});

test('two suggestions on one page accepted at once: one lands, the other is refused unwritten', async () => {
  const a = setup();
  const s1 = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const s2 = await a.suggest(viewer, pageId, 'to finance', 'to accounting');
  const p1 = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: s1.id } });
  const p2 = await a.ok(editor2, 'preview', { pageId, payload: { suggestionId: s2.id } });
  const results = await Promise.all([
    a.call(editor, 'accept', { pageId, payload: { previewId: p1.previewId } }),
    a.call(editor2, 'accept', { pageId, payload: { previewId: p2.previewId } }),
  ]);
  // Each reviewer's write asked for the version after the one they previewed.
  assert.deepEqual(
    puts(a).map((c) => c.version),
    [2, 2],
  );
  assert.equal(results.filter((r) => r.ok && r.value.outcome === 'accepted').length, 1);
  const refused = results.find((r) => !r.ok);
  assert.equal(refused.error, 'The page changed since you chose Accept. Choose Accept again.');
  assert.equal(a.site.versions(pageId).length, 2);
  // Reviewed again on the new version, the other lands too.
  const loser = results[0].ok ? s2 : s1;
  const who = results[0].ok ? editor2 : editor;
  assert.equal((await a.accept(who, pageId, loser.id)).outcome, 'accepted');
  assert.deepEqual(texts(a).slice(0, 2), [
    'The quarterly report is due on Monday.',
    'Send the quarterly report to accounting.',
  ]);
});

test('PUT answers 500 but the version was written: unconfirmed, then accepted by Check again', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  // The site writes, then answers 500.
  a.site.after(({ method }, response) => (method === 'PUT' ? a.site.status(500, {}) : response));
  const r = await a.ok(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  assert.deepEqual(r, { outcome: 'unconfirmed', version: 2 });
  const list = await a.ok(editor, 'list', { pageId });
  assert.equal(list.suggestions[0].state, 'accepting');
  const early = await a.call(editor, 'check', { pageId, payload: { suggestionId: id } });
  assert.equal(early.error, 'The accept is still running. Check again in a minute.');
  ageClaim(a, id);
  assert.equal((await a.ok(editor, 'list', { pageId })).suggestions[0].state, 'unconfirmed');
  // Another editor's decline or withdrawal waits for it to settle.
  const decline = await a.call(editor2, 'decline', { pageId, payload: { suggestionId: id } });
  assert.equal(decline.error, 'Someone else is accepting this suggestion.');
  assert.deepEqual(await a.ok(editor2, 'check', { pageId, payload: { suggestionId: id } }), {
    outcome: 'accepted',
    version: 2,
  });
  assert.equal(puts(a).length, 1);
  assert.deepEqual(
    [stored(a, id).status, stored(a, id).decidedBy, stored(a, id).claimPreview],
    ['accepted', editor, undefined],
  );
});

test('PUT times out and nothing was written: unconfirmed, then not applied, open again', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  a.site.fault(({ method }) => (method === 'PUT' ? Error('socket hang up') : undefined));
  assert.equal(
    (await a.ok(editor, 'accept', { pageId, payload: { previewId: preview.previewId } })).outcome,
    'unconfirmed',
  );
  a.site.fault(undefined);
  ageClaim(a, id);
  assert.deepEqual(await a.ok(editor, 'check', { pageId, payload: { suggestionId: id } }), {
    outcome: 'not-applied',
  });
  assert.equal(puts(a).length, 1, 'never retried');
  assert.deepEqual([stored(a, id).status, stored(a, id).claimPreview], ['open', undefined]);
  assert.equal((await a.accept(editor, pageId, id)).outcome, 'accepted');
});

test('the next version written by someone else means the accept never landed', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  a.site.fault(({ method }) => {
    if (method !== 'PUT') return undefined;
    // An editor saves first; the app's PUT then never gets an answer.
    a.site.edit(pageId, doc(p(t('Other change.'))));
    return Error('timeout');
  });
  await a.ok(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  a.site.fault(undefined);
  ageClaim(a, id);
  assert.equal(
    (await a.ok(editor, 'check', { pageId, payload: { suggestionId: id } })).outcome,
    'not-applied',
  );
  assert.equal(stored(a, id).status, 'open');
});

test('the store fails after the page write: unconfirmed, settled by reading', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  a.storage.failWhen(({ call }) => call === 'transact' && puts(a).length === 1);
  assert.equal(
    (await a.ok(editor, 'accept', { pageId, payload: { previewId: preview.previewId } })).outcome,
    'unconfirmed',
  );
  a.storage.failWhen();
  ageClaim(a, id);
  assert.equal(
    (await a.ok(editor, 'check', { pageId, payload: { suggestionId: id } })).outcome,
    'accepted',
  );
  assert.equal(puts(a).length, 1);
});

test('the store fails before the claim: refused, nothing written', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  a.storage.failWhen(({ call }) => call === 'transact' || call === 'get');
  const r = await a.call(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  assert.equal(r.error, 'App storage is unavailable. Try again shortly.');
  assert.equal(puts(a).length, 0);
});

test('expired, foreign and tampered previews are refused after the page read, with no write', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.deepEqual(a.storage.ttl(preview.previewId), { value: 10, unit: 'MINUTES' });
  const expired = a.storage.values('preview')[0];
  const before = a.site.calls.length;
  for (const [who, payload] of [
    [editor2, { previewId: preview.previewId }],
    [editor, { previewId: '00000000-0000-4000-8000-000000000000' }],
    [editor, { previewId: '../x' }],
    [editor, {}],
  ]) {
    const r = await a.call(who, 'accept', { pageId, payload });
    assert.equal(r.error, 'This confirmation expired. Choose Accept again.');
  }
  a.storage.setRaw(
    expired.id,
    { ...expired, expiresAt: new Date(Date.now() - 1).toISOString() },
    'preview',
  );
  const r = await a.call(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  assert.equal(r.error, 'This confirmation expired. Choose Accept again.');
  // Each accept read only the page, as the caller.
  assert.deepEqual(
    [...new Set(a.site.calls.slice(before).map((c) => `${c.method} ${c.path.split('?')[0]}`))],
    ['GET /wiki/api/v2/pages/1001'],
  );
  assert.equal(stored(a, id).rev, 1);
  // A preview for another page can't be used here either.
  a.site.page('1002', body, { viewers: [viewer], editors: [editor] });
  const elsewhere = await a.call(editor, 'accept', {
    pageId: '1002',
    payload: { previewId: preview.previewId },
  });
  assert.equal(elsewhere.ok, false);
  assert.equal(puts(a).length, 0);
});

test('a view-only user calling the editor actions directly is refused, with no write', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  for (const [name, payload] of [
    ['preview', { suggestionId: id }],
    ['decline', { suggestionId: id }],
    ['applied', { suggestionId: id }],
    ['check', { suggestionId: id }],
  ]) {
    const r = await a.call(viewer, name, { pageId, payload });
    assert.equal(r.error, 'You need permission to edit this page.', name);
  }
  const r = await a.call(viewer, 'accept', { pageId, payload: { previewId: preview.previewId } });
  assert.equal(r.ok, false);
  assert.equal(puts(a).length, 0);
  assert.equal(stored(a, id).status, 'open');
});

test('someone who cannot view the page learns nothing about its suggestions', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  for (const [name, payload] of [
    ['list', undefined],
    ['preview', { suggestionId: id }],
    ['withdraw', { suggestionId: id }],
  ]) {
    const r = await a.call(outsider, name, { pageId, payload });
    assert.deepEqual(r, { ok: false, error: "You can't view this page." }, name);
  }
  const locate = await a.call(outsider, 'locate', { pageId, selected: 'due on Friday' });
  assert.equal(locate.error, "You can't view this page.");
});

test('a suggestion ID from another page is unknown here', async () => {
  const a = setup();
  a.site.page('1002', body, { viewers: [viewer], editors: [editor] });
  const { id } = await a.suggest(viewer, '1002', 'due on Friday', 'due on Monday');
  const r = await a.call(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(r.error, 'This suggestion no longer exists.');
});

test('the page is restricted after the preview: Confluence refuses, nothing changed, still open', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  let first = true;
  a.site.fault(({ method }) => {
    // Edit rights go after the accept's own read, before its write.
    if (method === 'PUT' && first) {
      first = false;
      return a.site.status(403, {});
    }
    return undefined;
  });
  const r = await a.call(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  assert.equal(r.error, 'You can no longer edit this page. Nothing was changed.');
  assert.deepEqual([stored(a, id).status, stored(a, id).claimPreview], ['open', undefined]);
});

test('a 409 on an unchanged page (a space requiring approval): refused, suggestion open', async () => {
  const a = setup();
  const page = a.site.page(pageId, body, { viewers: [viewer], editors: [editor] });
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  page.approval = true;
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  const r = await a.call(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  assert.equal(r.error, 'Confluence refused the update (409). Nothing was changed.');
  assert.equal(stored(a, id).status, 'open');
  assert.equal(a.site.versions(pageId).length, 1);
});

test('limits: the 101st open suggestion on a page and the 21st by one proposer are refused', async () => {
  const a = setup();
  for (let i = 0; i < 20; i++)
    a.storage.setRaw(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, {
      ...fakeSuggestion(i),
      proposer: viewer,
    });
  const r = await a.call(viewer, 'submit', {
    pageId,
    selected: 'due on Friday',
    payload: { count: 1, occurrence: 0, replacement: 'x' },
  });
  assert.equal(r.error, 'This page has too many open suggestions. Ask an editor to review them.');
  for (let i = 20; i < 100; i++)
    a.storage.setRaw(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, fakeSuggestion(i));
  a.site.page(pageId, body, { viewers: [viewer, 'viewer-2'], editors: [editor] });
  const page = await a.call('viewer-2', 'submit', {
    pageId,
    selected: 'due on Friday',
    payload: { count: 1, occurrence: 0, replacement: 'x' },
  });
  assert.equal(
    page.error,
    'This page has too many open suggestions. Ask an editor to review them.',
  );
  assert.equal(a.storage.values().length, 100);
});

function fakeSuggestion(i) {
  return {
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    pageId,
    status: 'open',
    proposer: `someone-${i}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    baseVersion: 1,
    selected: 'Plain',
    before: '',
    after: ' closing line.',
    occurrence: 0,
    occurrenceCount: 1,
    blockIndex: 0,
    contextMatches: 1,
    manual: '',
    replacement: 'Simple',
    reason: '',
    decidedBy: '',
    decidedAt: '',
    note: '',
    appliedVersion: 0,
    claimPreview: '',
    claimReviewer: '',
    claimVersion: 0,
    claimAt: '',
    expiresAt: '2026-06-30T00:00:00.000Z',
    rev: 1,
  };
}

test('limits on the text: selection, replacement, reason and note lengths', async () => {
  const a = setup(doc(p(t('x'.repeat(600)))));
  const long = await a.call(viewer, 'locate', { pageId, selected: 'x'.repeat(501) });
  assert.equal(long.error, 'Select at most 500 characters.');
  const empty = await a.call(viewer, 'locate', { pageId, selected: '  ' });
  assert.equal(empty.error, 'Select some text on the page first.');
  const big = await a.call(viewer, 'submit', {
    pageId,
    selected: 'x',
    payload: { count: 1, replacement: 'y'.repeat(2001) },
  });
  assert.equal(big.error, 'The replacement can have at most 2000 characters.');
  const same = await a.call(viewer, 'submit', {
    pageId,
    selected: 'xx',
    payload: { count: 300, replacement: 'xx' },
  });
  assert.equal(same.error, 'The replacement is the same as the selected text.');
  assert.equal(a.storage.values().length, 0);
});

test('more than 20 occurrences: manual, never a choice', async () => {
  const a = setup(doc(p(t('tick '.repeat(25)))));
  const where = await a.ok(viewer, 'locate', { pageId, selected: 'tick' });
  assert.deepEqual(
    [where.count, where.manual, where.choices],
    [25, 'The text appears more than 20 times on the page.', []],
  );
});

test('the page changed while the proposer wrote: refused, nothing stored', async () => {
  const a = setup();
  const r = await a.call(viewer, 'submit', {
    pageId,
    selected: 'quarterly report',
    payload: { count: 1, occurrence: 0, replacement: 'x' },
  });
  assert.equal(r.error, 'The page changed while you were writing. Select the text again.');
  assert.equal(a.storage.values().length, 0);
});

test('a repeated submit within seconds returns the first suggestion', async () => {
  const a = setup();
  const first = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const second = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  assert.equal(second.id, first.id);
  assert.equal(a.storage.values().length, 1);
});

test("a retry with the dialog's key, however late, returns the first suggestion", async () => {
  let clock = Date.parse('2026-03-01T00:00:00Z');
  const a = app({ now: () => clock });
  a.site.page(pageId, body, { viewers: [viewer, 'viewer-2'], editors: [editor] });
  const key = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
  const send = (who) =>
    a.ok(who, 'submit', {
      pageId,
      selected: 'due on Friday',
      payload: { key, count: 1, occurrence: 0, replacement: 'due on Monday' },
    });
  const first = await send(viewer);
  clock += 60_000;
  assert.deepEqual(await send(viewer), first);
  assert.equal(a.storage.values().length, 1);
  // Another person's same key names another suggestion.
  assert.notEqual((await send('viewer-2')).id, first.id);
  assert.equal(a.storage.values().length, 2);
});

test("a retry with the dialog's key and anything changed is refused, and the first is kept", async () => {
  const a = setup(
    doc(
      p(t('The quarterly report is due on Friday.')),
      p(t('Send the quarterly report to finance.')),
    ),
  );
  const key = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
  const send = (changed = {}, selected = 'quarterly report') =>
    a.call(viewer, 'submit', {
      pageId,
      selected,
      payload: {
        key,
        count: 2,
        occurrence: 1,
        replacement: 'annual report',
        reason: 'New name',
        ...changed,
      },
    });
  const first = await send();
  const { id } = first.value;
  const before = stored(a, id);
  const refusal = {
    ok: false,
    error:
      "An earlier version of this suggestion was already sent. To change it, withdraw it under Suggestions if it's still open, then suggest the edit again.",
  };
  for (const [name, changed, selected] of [
    ['the replacement', { replacement: 'yearly report' }],
    ['the reason', { reason: '' }],
    ['the occurrence', { occurrence: 0 }],
    ['the selection', { count: 1, occurrence: 0 }, 'due on Friday'],
  ])
    assert.deepEqual(await send(changed, selected), refusal, name);
  assert.deepEqual(await send(), first, 'unchanged, it still returns the first');
  assert.deepEqual(stored(a, id), before);
  assert.equal(a.storage.values().length, 1);
  // Decided meanwhile, with the page changed by it: the same two answers.
  await a.accept(editor, pageId, id);
  assert.deepEqual(await send(), first);
  assert.deepEqual(await send({ replacement: 'yearly report' }), refusal);
});

test('a first try still being stored when its retry lands never overwrites it', async () => {
  const key = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
  const send = (a, replacement) =>
    a.call(viewer, 'submit', {
      pageId,
      selected: 'due on Friday',
      payload: { key, count: 1, occurrence: 0, replacement },
    });
  for (const [name, retry, answer] of [
    ['changed', 'due on Tuesday', /^An earlier version of this suggestion was already sent/],
    ['unchanged', 'due on Monday', null],
  ]) {
    const a = setup();
    // The first try has found no suggestion under its key; before it writes, the retry is stored
    // and accepted.
    let first;
    const entity = a.storage.kvs.entity;
    let held = false;
    a.storage.kvs.entity = (which) => {
      const table = entity(which);
      if (which !== 'suggestion' || held) return table;
      return {
        ...table,
        async set(...args) {
          held = true;
          const second = await send(a, retry);
          assert.equal(second.ok, true, second.error);
          await a.accept(editor, pageId, second.value.id);
          first = second.value.id;
          return table.set(...args);
        },
      };
    };
    const late = await send(a, 'due on Monday');
    assert.ok(first, name);
    if (answer) assert.match(late.error, answer, name);
    else assert.equal(late.value.id, first, name);
    assert.equal(a.storage.values().length, 1, name);
    assert.deepEqual(
      [stored(a, first).status, stored(a, first).replacement],
      ['accepted', retry],
      name,
    );
  }
});

test('a submit whose write failed says so, unless it landed', async () => {
  const payload = {
    key: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f',
    count: 1,
    occurrence: 0,
    replacement: 'due on Monday',
  };
  for (const landed of [false, true]) {
    const a = setup();
    const entity = a.storage.kvs.entity;
    a.storage.kvs.entity = (which) => {
      const table = entity(which);
      return which !== 'suggestion'
        ? table
        : {
            ...table,
            async set(...args) {
              if (landed) await table.set(...args);
              throw Error('private storage failure');
            },
          };
    };
    const r = await a.call(viewer, 'submit', { pageId, selected: 'due on Friday', payload });
    assert.equal(r.ok, landed);
    if (!landed) assert.equal(r.error, 'App storage is unavailable. Try again shortly.');
    assert.equal(a.storage.values().length, landed ? 1 : 0);
  }
});

test('a retry that chooses another place the app cannot change is refused too', async () => {
  // The name as text, then in two mentions: both of those manual, told apart only by position.
  const ana = { type: 'mention', attrs: { id: 'u1', text: '@Ana Diaz' } };
  const a = setup(doc(p(t('Ana Diaz is away.')), p(ana, t(' approves.')), p(ana, t(' pays.'))));
  const send = (occurrence, key) =>
    a.call(viewer, 'submit', {
      pageId,
      selected: 'Ana Diaz',
      payload: { key, count: 3, occurrence, replacement: 'Ana Ruiz' },
    });
  const key = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
  const first = await send(1, key);
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(await send(1, key), first);
  assert.match(
    (await send(2, key)).error,
    /^An earlier version of this suggestion was already sent/,
  );
  // From another dialog, within the seconds a repeat returns the first: another suggestion.
  assert.notEqual((await send(2)).value.id, first.value.id);
  assert.deepEqual(
    (await a.ok(editor, 'list', { pageId })).suggestions.map((s) => s.after).sort(),
    [' approves.', ' pays.'],
  );
});

test('a malformed body or version fails the read, never outdated or accepted', async () => {
  for (const broken of ['not json', JSON.stringify({ type: 'paragraph' })]) {
    const a = setup(broken);
    const r = await a.call(viewer, 'locate', { pageId, selected: 'due on Friday' });
    assert.equal(r.error, 'Confluence returned unreadable data.');
  }
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  a.site.fault(({ method, path }) =>
    method === 'GET' && path.startsWith('/wiki/api/v2/pages/')
      ? a.site.status(200, { id: pageId, spaceId: '42', title: 'x', status: 'current', body: {} })
      : undefined,
  );
  for (const name of ['list', 'preview']) {
    const r = await a.call(editor, name, { pageId, payload: { suggestionId: id } });
    assert.equal(r.error, 'Confluence returned unreadable data.', name);
  }
  assert.equal(stored(a, id).status, 'open');
});

test('blog posts, live docs and archived pages: published pages only, nothing stored', async () => {
  const a = setup();
  const contexts = [
    { type: 'blogpost', id: pageId },
    { type: 'page', subtype: 'live', id: pageId },
  ];
  for (const content of contexts) {
    const r = await a.site.as(viewer, () =>
      a.resolvers.locate({
        context: {
          accountId: viewer,
          extension: { type: 'confluence:contextMenu', content, selectedText: 'due on Friday' },
        },
      }),
    );
    assert.equal(r.error, 'Suggestions work on published pages only.');
  }
  const page = a.site.page(pageId, body, { viewers: [viewer], editors: [editor] });
  page.status = 'archived';
  const r = await a.call(viewer, 'locate', { pageId, selected: 'due on Friday' });
  assert.equal(r.error, 'Suggestions work on published pages only.');
  page.status = 'current';
  page.subtype = 'live';
  const live = await a.call(viewer, 'locate', { pageId, selected: 'due on Friday' });
  assert.equal(live.error, 'Suggestions work on published pages only.');
  assert.equal(a.storage.values().length, 0);
});

test('the proposer withdraws; an editor declines with a note; both shown to the proposer, no page change', async () => {
  const a = setup();
  const s1 = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const s2 = await a.suggest(viewer, pageId, 'to finance', 'to accounting');
  const notMine = await a.call(editor, 'withdraw', { pageId, payload: { suggestionId: s1.id } });
  // Someone else's suggestion answers as an unknown one.
  assert.equal(notMine.error, 'This suggestion no longer exists.');
  assert.deepEqual(await a.ok(viewer, 'withdraw', { pageId, payload: { suggestionId: s1.id } }), {
    status: 'withdrawn',
  });
  assert.deepEqual(
    await a.ok(editor, 'decline', {
      pageId,
      payload: { suggestionId: s2.id, note: 'Finance stays.' },
    }),
    { status: 'declined' },
  );
  const twice = await a.call(editor, 'decline', { pageId, payload: { suggestionId: s2.id } });
  assert.equal(twice.error, 'This suggestion is no longer open.');
  const list = await a.ok(viewer, 'list', { pageId });
  assert.deepEqual(list.suggestions.map((s) => [s.status, s.note, s.decidedBy]).sort(), [
    ['declined', 'Finance stays.', editor],
    ['withdrawn', '', null],
  ]);
  // Editors' list holds open ones only (and their own); decided ones by others drop off it.
  assert.deepEqual((await a.ok(editor, 'list', { pageId })).suggestions, []);
  assert.equal(puts(a).length, 0);
});

test('an editor sees every open suggestion; a viewer only their own', async () => {
  const a = setup();
  a.site.page(pageId, body, { viewers: [viewer, 'viewer-2'], editors: [editor] });
  await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  await a.suggest('viewer-2', pageId, 'to finance', 'to accounting');
  assert.equal((await a.ok(editor, 'list', { pageId })).suggestions.length, 2);
  const own = await a.ok('viewer-2', 'list', { pageId });
  assert.deepEqual(
    own.suggestions.map((s) => [s.selected, s.mine]),
    [['to finance', true]],
  );
});

test('Applied by hand records any open suggestion, but not while an accept runs', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  a.site.fault(({ method }) => (method === 'PUT' ? Error('lost') : undefined));
  await a.ok(editor, 'accept', { pageId, payload: { previewId: preview.previewId } });
  const running = await a.call(editor, 'applied', { pageId, payload: { suggestionId: id } });
  assert.equal(running.error, 'Someone else is accepting this suggestion.');
  const other = await a.suggest(viewer, pageId, 'to finance', 'to accounting');
  assert.deepEqual(await a.ok(editor, 'applied', { pageId, payload: { suggestionId: other.id } }), {
    status: 'applied',
  });
  assert.equal(puts(a).length, 1);
});

test('a replacement inside an inline comment keeps the comment on the new text', async () => {
  const mark = { type: 'annotation', attrs: { id: 'c1', annotationType: 'inlineComment' } };
  const a = setup(doc(p(t('Keep '), t('this phrase', mark), t(' safe.'))));
  const { id } = await a.suggest(viewer, pageId, 'this phrase', 'that phrase');
  await a.accept(editor, pageId, id);
  assert.deepEqual(JSON.parse(a.site.body(pageId)).content[0].content, [
    t('Keep '),
    t('that phrase', mark),
    t(' safe.'),
  ]);
  // A comment over part of the selection makes it manual.
  const b = setup(doc(p(t('Keep '), t('this', mark), t(' phrase safe.'))));
  const partial = await b.suggest(viewer, pageId, 'this phrase', 'x');
  assert.equal(partial.manual, 'An inline comment covers only part of the text.');
});

test("a dialog's key sent again from another page is refused, and nothing is stored there", async () => {
  const a = setup();
  a.site.page('1002', body, { viewers: [viewer], editors: [editor] });
  const key = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
  const send = (page) =>
    a.call(viewer, 'submit', {
      pageId: page,
      selected: 'due on Friday',
      payload: { key, count: 1, occurrence: 0, replacement: 'due on Monday' },
    });
  assert.equal((await send(pageId)).ok, true);
  assert.equal(
    (await send('1002')).error,
    'The page changed while you were writing. Select the text again.',
  );
  assert.deepEqual(
    a.storage.values().map((s) => s.pageId),
    [pageId],
  );
  const blank = await a.call(viewer, 'submit', {
    pageId,
    selected: '   ',
    payload: { count: 1, occurrence: 0, replacement: 'x' },
  });
  assert.equal(blank.error, 'Select some text on the page first.');
});

test('a decided suggestion is listed to its proposer with when it was decided', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  await a.ok(editor, 'decline', { pageId, payload: { suggestionId: id } });
  const [row] = (await a.ok(viewer, 'list', { pageId })).suggestions;
  assert.equal(row.decidedAt, stored(a, id).decidedAt);
  assert.ok(Number.isFinite(Date.parse(row.decidedAt)));
});

test('text moved into code since the suggestion: outdated with that reason, and no preview', async () => {
  const a = setup(doc(p(t('The report is due on Friday.'))));
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const code = { type: 'codeBlock', content: [t('The report is due on Friday.')] };
  a.site.edit(pageId, JSON.stringify({ type: 'doc', version: 1, content: [code] }), editor);
  const inside = 'The text is inside code, a macro or a synced block.';
  const [row] = (await a.ok(editor, 'list', { pageId })).suggestions;
  assert.deepEqual([row.state, row.why], ['outdated', inside]);
  const preview = await a.call(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(preview.error, `${inside} Apply it by hand or decline it.`);
  assert.equal(puts(a).length, 0);
});
