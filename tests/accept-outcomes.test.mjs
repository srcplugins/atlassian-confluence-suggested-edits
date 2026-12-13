// An accept's outcome is decided by what Confluence's page history says, never by an answer alone:
// a refusal for a write that landed, a success without its version, a write landing after Check
// again found nothing, a lost storage answer, and a claim nobody can settle.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { memoryEntities } from './support/entities.mjs';
import { doc, p, t } from './support/site.mjs';

const viewer = 'viewer-1';
const editor = 'editor-1';
const editor2 = 'editor-2';
const pageId = '1001';
const body = doc(p(t('The quarterly report is due on Friday.')), p(t('Plain closing line.')));
const day = 86_400_000;

function setup({ storage = memoryEntities() } = {}) {
  const clock = { at: Date.parse('2026-03-01T00:00:00Z') };
  const a = app({ storage, now: () => clock.at });
  const page = a.site.page(pageId, body, { viewers: [viewer], editors: [editor, editor2] });
  return { ...a, clock, page };
}
const stored = (a, id) => a.storage.values().find((s) => s.id === id);
const puts = (a) => a.site.calls.filter((c) => c.method === 'PUT').length;
const written = (a) => a.site.body(pageId).includes('Monday');
async function previewed(a) {
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  return { id, preview };
}
const accept = (a, preview, who = editor) =>
  a.call(who, 'accept', { pageId, payload: { previewId: preview.previewId } });

test('a refusal for a write that landed is recorded as accepted, never released', async () => {
  for (const status of [400, 403, 409]) {
    const a = setup();
    const { id, preview } = await previewed(a);
    a.site.after(({ method }, response) =>
      method === 'PUT' ? a.site.status(status, {}) : response,
    );
    const r = await accept(a, preview);
    assert.deepEqual(r.value, { outcome: 'accepted', version: 2 }, String(status));
    assert.deepEqual([stored(a, id).status, stored(a, id).appliedVersion], ['accepted', 2]);
    assert.ok(written(a));
  }
});

test('a success whose answer lacks the written version is unconfirmed until Check again reads it', async () => {
  const a = setup();
  const { id, preview } = await previewed(a);
  a.site.after(({ method }, response) => (method === 'PUT' ? a.site.status(200, {}) : response));
  assert.deepEqual((await accept(a, preview)).value, { outcome: 'unconfirmed', version: 2 });
  a.site.after(undefined);
  a.clock.at += 61_000;
  assert.deepEqual(await a.ok(editor2, 'check', { pageId, payload: { suggestionId: id } }), {
    outcome: 'accepted',
    version: 2,
  });
});

test('every definite 4xx is a refusal at once; Applied by hand is then possible', async () => {
  for (const status of [405, 412, 413, 422]) {
    const a = setup();
    const { id, preview } = await previewed(a);
    a.site.fault(({ method }) => (method === 'PUT' ? a.site.status(status, {}) : undefined));
    const r = await accept(a, preview);
    assert.equal(r.error, `Confluence refused the update (${status}). Nothing was changed.`);
    assert.equal(stored(a, id).claimPreview, undefined);
    assert.deepEqual(await a.ok(editor, 'applied', { pageId, payload: { suggestionId: id } }), {
      status: 'applied',
    });
  }
  // A timeout or throttling may still have written: unconfirmed.
  for (const status of [408, 429]) {
    const a = setup();
    const { preview } = await previewed(a);
    a.site.fault(({ method }) => (method === 'PUT' ? a.site.status(status, {}) : undefined));
    assert.equal((await accept(a, preview)).value.outcome, 'unconfirmed');
  }
});

test('a consent prompt while preparing the version message leaves nothing claimed', async () => {
  const a = setup();
  const { id, preview } = await previewed(a);
  a.site.fault(({ path }) => {
    if (!path.includes('/rest/api/user')) return undefined;
    const e = Error('consent');
    e.name = 'NEEDS_AUTHENTICATION_ERR';
    return e;
  });
  await accept(a, preview).catch(() => undefined);
  assert.equal(stored(a, id).claimPreview, undefined);
  assert.equal(puts(a), 0);
});

test('a consent prompt at the page update releases the claim: nothing was sent', async () => {
  const a = setup();
  const { id, preview } = await previewed(a);
  const consent = Error('consent');
  consent.name = 'NEEDS_AUTHENTICATION_ERR';
  a.site.fault(({ method }) => (method === 'PUT' ? consent : undefined));
  await assert.rejects(accept(a, preview), (error) => error === consent);
  a.site.fault(undefined);
  assert.deepEqual([stored(a, id).status, stored(a, id).claimPreview], ['open', undefined]);
  assert.equal(written(a), false);
  // Accepted again at once, without waiting for Check again.
  assert.equal((await a.accept(editor, pageId, id)).outcome, 'accepted');
  assert.equal(a.site.versions(pageId).length, 2);
});

test('a consent prompt after the claim leaves the function even when the release fails', async () => {
  for (const at of ['recheck', 'update']) {
    const a = setup();
    const { id, preview } = await previewed(a);
    const consent = Error('consent');
    consent.name = 'NEEDS_AUTHENTICATION_ERR';
    let pageReads = 0;
    a.site.fault(({ method, path }) => {
      if (at === 'update' ? method !== 'PUT' : method !== 'GET' || !/pages\/\d+\?/.test(path))
        return undefined;
      // The recheck is the accept's second page read; the first comes before the claim.
      if (at === 'recheck' && ++pageReads !== 2) return undefined;
      a.storage.failNext('transact', 'suggestion');
      return consent;
    });
    await assert.rejects(accept(a, preview), (error) => error === consent, at);
    a.site.fault(undefined);
    assert.equal(written(a), false, at);
    // The claim the release couldn't clear is settled by reading.
    a.clock.at += 61_000;
    const settled = await a.ok(editor, 'check', { pageId, payload: { suggestionId: id } });
    assert.equal(settled.outcome, 'not-applied', at);
  }
});

test("a proposer's name carrying another suggestion's ref doesn't settle that one as accepted", async () => {
  const a = setup();
  const y = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const x = await a.suggest(viewer, pageId, 'Plain closing', 'Short closing');
  a.site.name(viewer, `Mallory (ref ${y.id.slice(0, 8)})`);
  // Y's update fails: unconfirmed, its claim kept for Check again.
  const py = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: y.id } });
  a.site.fault(({ method }) => (method === 'PUT' ? a.site.status(500, {}) : undefined));
  assert.equal((await accept(a, py)).value.outcome, 'unconfirmed');
  a.site.fault(undefined);
  // X lands as the next version, by the same reviewer, its message naming Y's ref inside the name.
  assert.equal((await a.accept(editor, pageId, x.id)).outcome, 'accepted');
  a.clock.at += 61_000;
  const settled = await a.ok(editor, 'check', { pageId, payload: { suggestionId: y.id } });
  assert.equal(settled.outcome, 'not-applied');
  assert.equal(written(a), false);
  assert.equal(stored(a, y.id).status, 'open');
});

test('one confirmation sent twice in the same millisecond: one claim, one update', async () => {
  const a = setup();
  const { id, preview } = await previewed(a);
  const results = await Promise.all([accept(a, preview), accept(a, preview)]);
  assert.equal(puts(a), 1);
  assert.equal(a.site.versions(pageId).length, 2);
  assert.deepEqual(results.map((r) => (r.ok ? r.value.outcome : r.error)).sort(), [
    'Someone else is accepting this suggestion.',
    'accepted',
  ]);
  assert.equal(stored(a, id).status, 'accepted');
});

test('a write that lands after Check again found it missing is recorded, never written twice', async () => {
  const a = setup();
  const { id, preview } = await previewed(a);
  let land;
  a.site.fault(({ method, options }) => {
    if (method !== 'PUT') return undefined;
    const sent = JSON.parse(options.body);
    land = () => a.site.edit(pageId, sent.body.value, editor, sent.version.message);
    return Error('function timed out');
  });
  await accept(a, preview);
  a.site.fault(undefined);
  a.clock.at += 61_000;
  assert.deepEqual(await a.ok(editor, 'check', { pageId, payload: { suggestionId: id } }), {
    outcome: 'not-applied',
  });
  land();
  const again = await a.call(editor2, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(again.error, 'This suggestion is already in version 2 of the page.');
  assert.deepEqual(
    [stored(a, id).status, stored(a, id).decidedBy, stored(a, id).appliedVersion],
    ['accepted', editor, 2],
  );
  assert.equal(puts(a), 1);
});

// Measured on development: deleting a history version renumbers every later one down by one, and
// the next write takes the number after the new latest.
function deleteVersion(a, number) {
  const versions = a.site.versions(pageId);
  versions.splice(
    versions.findIndex((v) => v.number === number),
    1,
  );
  for (const v of versions) if (v.number > number) v.number -= 1;
}

test('a write that landed is accepted by Check again after an older version was deleted from the history', async () => {
  for (const laterEdit of [false, true]) {
    const a = setup();
    a.site.edit(pageId, body);
    const { id, preview } = await previewed(a);
    // The write lands as version 3, but its answer is lost.
    a.site.after(({ method }, response) => (method === 'PUT' ? a.site.status(500, {}) : response));
    assert.equal((await accept(a, preview)).value.outcome, 'unconfirmed');
    a.site.after(undefined);
    if (laterEdit) a.site.edit(pageId, a.site.body(pageId));
    deleteVersion(a, 1);
    a.clock.at += 61_000;
    const label = laterEdit ? 'with a later edit' : 'alone';
    assert.deepEqual(
      await a.ok(editor, 'check', { pageId, payload: { suggestionId: id } }),
      { outcome: 'accepted', version: 2 },
      label,
    );
    assert.deepEqual([stored(a, id).status, stored(a, id).appliedVersion], ['accepted', 2], label);
    assert.equal(puts(a), 1, label);
  }
});

test('a stored change whose answer was lost is reported as done', async () => {
  const storage = memoryEntities();
  const a = setup({ storage });
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const transact = storage.kvs.transact;
  storage.kvs.transact = () => {
    const tx = transact();
    const execute = tx.execute.bind(tx);
    tx.execute = async () => {
      await execute();
      throw Error('answer lost');
    };
    return tx;
  };
  assert.deepEqual(
    await a.ok(editor, 'decline', { pageId, payload: { suggestionId: id, note: 'no' } }),
    { status: 'declined' },
  );
  assert.equal(stored(a, id).status, 'declined');
});

test('a claim nobody can settle stops blocking a decline, a withdraw or Applied by hand after a day', async () => {
  const a = setup();
  const stuck = async () => {
    const { id, preview } = await previewed(a);
    a.site.after(({ method }, response) => (method === 'PUT' ? a.site.status(503, {}) : response));
    await accept(a, preview);
    a.site.after(undefined);
    // The accept's version is then gone from the history.
    a.site.edit(pageId, a.site.body(pageId).replace('Plain', 'Simple'), editor2);
    const versions = a.site.versions(pageId);
    versions.splice(
      versions.findIndex((v) => v.message.includes('Suggested edit')),
      1,
    );
    return id;
  };
  const first = await stuck();
  a.clock.at += 2 * 60_000;
  assert.deepEqual(await a.ok(editor, 'check', { pageId, payload: { suggestionId: first } }), {
    outcome: 'unconfirmed',
  });
  const early = await a.call(editor2, 'decline', { pageId, payload: { suggestionId: first } });
  assert.equal(early.error, 'Someone else is accepting this suggestion.');
  a.clock.at += day;
  const list = await a.ok(editor2, 'list', { pageId });
  assert.equal(list.suggestions.find((s) => s.id === first).state, 'stuck');
  assert.deepEqual(await a.ok(editor2, 'decline', { pageId, payload: { suggestionId: first } }), {
    status: 'declined',
  });
  assert.equal(stored(a, first).claimPreview, undefined);
  // The proposer can withdraw a day-old unsettled one too.
  const { id: second } = await a.suggest(viewer, pageId, 'closing line', 'final line');
  const again = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: second } });
  a.site.fault(({ method }) => (method === 'PUT' ? Error('lost') : undefined));
  await accept(a, again);
  a.site.fault(undefined);
  const blocked = await a.call(viewer, 'withdraw', { pageId, payload: { suggestionId: second } });
  assert.equal(blocked.error, 'Someone else is accepting this suggestion.');
  a.clock.at += day + 1;
  assert.deepEqual(await a.ok(viewer, 'withdraw', { pageId, payload: { suggestionId: second } }), {
    status: 'withdrawn',
  });
});

test('the per-proposer limit counts open suggestions however many were withdrawn since', async () => {
  const a = setup();
  const sentences = Array.from({ length: 21 }, (_, i) => p(t(`Sentence number ${i} here.`)));
  a.site.page(pageId, doc(...sentences), { viewers: [viewer], editors: [editor] });
  for (let i = 0; i < 19; i++) await a.suggest(viewer, pageId, `number ${i} `, `n ${i} `);
  // 100 suggest-and-withdraw rounds push the 19 open ones out of the newest 100.
  for (let i = 0; i < 100; i++) {
    a.clock.at += 20_000;
    const s = await a.suggest(viewer, pageId, 'number 20 ', `n${i} `);
    await a.ok(viewer, 'withdraw', { pageId, payload: { suggestionId: s.id } });
  }
  a.clock.at += 20_000;
  await a.suggest(viewer, pageId, 'number 19 ', 'the twentieth ');
  const refused = await a.call(viewer, 'submit', {
    pageId,
    selected: 'number 20 ',
    payload: { count: 1, occurrence: 0, replacement: 'x' },
  });
  assert.equal(
    refused.error,
    'This page has too many open suggestions. Ask an editor to review them.',
  );
  const own = await a.ok(viewer, 'list', { pageId });
  assert.equal(own.suggestions.filter((s) => s.status === 'open').length, 20);
});

test('a reviewer who lost view access changes nothing stored', async () => {
  const a = setup();
  const { id, preview } = await previewed(a);
  a.page.viewers.delete(editor);
  a.page.editors.delete(editor);
  const r = await accept(a, preview);
  assert.equal(r.error, "You can't view this page.");
  assert.equal(stored(a, id).rev, 1);
  assert.equal(a.storage.values('preview').length, 1);
});

test('a claim is stale only once it is more than a day old; Applied by hand then records it', async () => {
  const a = setup();
  const { id, preview } = await previewed(a);
  a.site.fault(({ method }) => (method === 'PUT' ? Error('lost') : undefined));
  await accept(a, preview);
  a.site.fault(undefined);
  const claimedAt = Date.parse(stored(a, id).claimAt);
  const state = async () =>
    (await a.ok(editor2, 'list', { pageId })).suggestions.find((s) => s.id === id).state;
  a.clock.at = claimedAt + day;
  assert.equal(await state(), 'unconfirmed', 'exactly a day: not stuck yet');
  const early = await a.call(editor2, 'applied', { pageId, payload: { suggestionId: id } });
  assert.equal(early.error, 'Someone else is accepting this suggestion.');
  a.clock.at = claimedAt + day + 1;
  assert.equal(await state(), 'stuck');
  // A stale claim never lets a second accept start: that write could land twice.
  const second = await a.call(editor2, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(second.error, 'Someone else is accepting this suggestion.');
  assert.deepEqual(await a.ok(editor2, 'applied', { pageId, payload: { suggestionId: id } }), {
    status: 'applied',
  });
});

test('a 3xx answer to the write is not a success: the accept stays unconfirmed for Check again', async () => {
  const a = setup();
  const { id, preview } = await previewed(a);
  a.site.after(({ method }, response) =>
    method === 'PUT' ? a.site.status(300, { version: { number: 2 } }) : response,
  );
  assert.deepEqual((await accept(a, preview)).value, { outcome: 'unconfirmed', version: 2 });
  assert.equal(stored(a, id).status, 'open');
});

test("after Check again found nothing, someone else's next version is not taken for the accept", async () => {
  const a = setup();
  const { id, preview } = await previewed(a);
  a.site.fault(({ method }) => (method === 'PUT' ? Error('function timed out') : undefined));
  await accept(a, preview);
  a.site.fault(undefined);
  a.clock.at += 61_000;
  assert.deepEqual(await a.ok(editor, 'check', { pageId, payload: { suggestionId: id } }), {
    outcome: 'not-applied',
  });
  a.site.edit(pageId, a.site.body(pageId).replace('Plain', 'Simple'), editor2);
  const again = await a.call(editor, 'preview', { pageId, payload: { suggestionId: id } });
  assert.equal(again.ok, true, again.error);
  assert.equal(stored(a, id).status, 'open');
});
