// Retention (spec, Data): every write path sets the expiry (open: made + 180 days; decided:
// decision + 30 days), and the daily cleanup handler deletes exactly the expired suggestions,
// keeping young ones, ones decided at the last moment and accepts in progress. The clock is
// injected; every expected expiry is a calendar date worked out by hand, not by the app's code.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { memoryEntities } from './support/entities.mjs';
import { doc, p, t } from './support/site.mjs';
const { createStore } = await import('../src/integration.ts');
const { createCleanup } = await import('../src/cleanup.ts');

const viewer = 'viewer-1';
const editor = 'editor-1';
const pageId = '1001';
const body = doc(
  p(t('The quarterly report is due on Friday.')),
  p(t('Send the quarterly report to finance.')),
  p(t('Mixed '), t('bold', { type: 'strong' }), t(' text here.')),
  p(t('Plain closing line.')),
);

// 2026-01-01 + 180 days = 2026-06-30 (Jan 31 + Feb 28 + Mar 31 + Apr 30 + May 31 = 151; +29).
const made = '2026-01-01T00:00:00.000Z';
const openUntil = '2026-06-30T00:00:00.000Z';
// 2026-03-10 12:00 + 30 days = 2026-04-09 12:00 (21 days to Mar 31, then 9).
const decided = '2026-03-10T12:00:00.000Z';
const decidedUntil = '2026-04-09T12:00:00.000Z';

/** The app over a settable clock, with the page and its people. */
function setup({ storage = memoryEntities() } = {}) {
  const clock = { at: Date.parse(made) };
  const a = app({ storage, now: () => clock.at });
  a.site.page(pageId, body, { viewers: [viewer], editors: [editor] });
  const set = (iso) => {
    clock.at = Date.parse(iso);
  };
  const cleanup = () =>
    createCleanup({
      store: createStore({
        kvs: storage.kvs,
        Sort: storage.Sort,
        Filter: storage.Filter,
        FilterConditions: storage.FilterConditions,
      }),
      now: () => clock.at,
    })();
  return { ...a, set, cleanup };
}
const stored = (a, id) => a.storage.values().find((s) => s.id === id);
const ids = (a) => a.storage.keys().sort();

test('every write path sets the expiry: made + 180 days while open, decision + 30 days after', async () => {
  const a = setup();
  const one = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const two = await a.suggest(viewer, pageId, 'to finance', 'to accounting');
  const three = await a.suggest(viewer, pageId, 'Mixed bold text', 'Plain');
  const four = await a.suggest(viewer, pageId, 'closing line', 'last line');
  for (const { id } of [one, two, three, four]) assert.equal(stored(a, id).expiresAt, openUntil);

  a.set(decided);
  await a.ok(editor, 'decline', { pageId, payload: { suggestionId: one.id, note: 'No' } });
  await a.ok(viewer, 'withdraw', { pageId, payload: { suggestionId: two.id } });
  await a.ok(editor, 'applied', { pageId, payload: { suggestionId: three.id } });
  assert.equal((await a.accept(editor, pageId, four.id)).outcome, 'accepted');
  for (const [{ id }, status] of [
    [one, 'declined'],
    [two, 'withdrawn'],
    [three, 'applied'],
    [four, 'accepted'],
  ]) {
    assert.equal(stored(a, id).status, status);
    assert.equal(stored(a, id).decidedAt, decided);
    assert.equal(stored(a, id).expiresAt, decidedUntil, status);
  }
});

test('an accept settled by Check again expires 30 days after the check; a released claim keeps the open expiry', async () => {
  const a = setup();
  const landed = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const lost = await a.suggest(viewer, pageId, 'to finance', 'to accounting');

  // The site writes, then answers 500: unconfirmed until Check again reads the version.
  a.site.after(({ method }, response) => (method === 'PUT' ? a.site.status(500, {}) : response));
  assert.equal((await a.accept(editor, pageId, landed.id)).outcome, 'unconfirmed');
  a.site.after(undefined);
  assert.equal(stored(a, landed.id).expiresAt, openUntil);
  a.set(decided);
  assert.equal(
    (await a.ok(editor, 'check', { pageId, payload: { suggestionId: landed.id } })).outcome,
    'accepted',
  );
  assert.equal(stored(a, landed.id).expiresAt, decidedUntil);

  // No answer and nothing written: Check again releases the claim; still open, same expiry.
  a.site.fault(({ method }) => (method === 'PUT' ? Error('socket hang up') : undefined));
  assert.equal((await a.accept(editor, pageId, lost.id)).outcome, 'unconfirmed');
  a.site.fault(undefined);
  a.set('2026-03-10T12:05:00.000Z');
  assert.equal(
    (await a.ok(editor, 'check', { pageId, payload: { suggestionId: lost.id } })).outcome,
    'not-applied',
  );
  assert.deepEqual([stored(a, lost.id).status, stored(a, lost.id).expiresAt], ['open', openUntil]);
});

test('cleanup deletes a suggestion exactly when its expiry passes, and nothing younger', async () => {
  const a = setup();
  const open = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const declined = await a.suggest(viewer, pageId, 'to finance', 'to accounting');
  const withdrawn = await a.suggest(viewer, pageId, 'closing line', 'last line');
  a.set(decided);
  await a.ok(editor, 'decline', { pageId, payload: { suggestionId: declined.id } });
  await a.ok(viewer, 'withdraw', { pageId, payload: { suggestionId: withdrawn.id } });
  // A suggestion made on the day of the decisions: open until 2026-09-06.
  const later = await a.suggest(viewer, pageId, 'Plain closing', 'Simple closing');
  const all = [open.id, declined.id, withdrawn.id, later.id].sort();

  a.set('2026-04-09T11:59:59.999Z');
  await a.cleanup();
  assert.deepEqual(ids(a), all, 'a millisecond before the decided ones expire: all kept');
  a.set(decidedUntil);
  await a.cleanup();
  assert.deepEqual(ids(a), [open.id, later.id].sort());
  a.set('2026-06-29T23:59:59.999Z');
  await a.cleanup();
  assert.deepEqual(ids(a), [open.id, later.id].sort());
  a.set(openUntil);
  await a.cleanup();
  assert.deepEqual(ids(a), [later.id]);
  // The open one is gone from the popup too; the page is untouched.
  const list = await a.ok(editor, 'list', { pageId });
  assert.deepEqual(
    list.suggestions.map((s) => s.id),
    [later.id],
  );
  assert.equal(a.site.versions(pageId).length, 1);
});

test('young suggestions are kept by a cleanup on the real clock', async () => {
  // Made and decided now, by the real handlers with their real clock.
  const storage = memoryEntities();
  const a = app({ storage });
  a.site.page(pageId, body, { viewers: [viewer], editors: [editor] });
  const open = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const declined = await a.suggest(viewer, pageId, 'to finance', 'to accounting');
  await a.ok(editor, 'decline', { pageId, payload: { suggestionId: declined.id } });
  await createCleanup({
    store: createStore({
      kvs: storage.kvs,
      Sort: storage.Sort,
      Filter: storage.Filter,
      FilterConditions: storage.FilterConditions,
    }),
  })();
  assert.deepEqual(storage.keys().sort(), [open.id, declined.id].sort());
});

test('a decision landing just before the delete keeps the suggestion, with its new expiry', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  a.set('2026-06-30T08:00:00.000Z');
  a.storage.beforeExecute(async () => {
    await a.ok(editor, 'decline', { pageId, payload: { suggestionId: id } });
  });
  await a.cleanup();
  // Declined at 08:00 on 2026-06-30: kept until 2026-07-30 08:00.
  assert.deepEqual(
    [stored(a, id).status, stored(a, id).expiresAt],
    ['declined', '2026-07-30T08:00:00.000Z'],
  );
});

test('a lagging index that still lists the old expiry: the reread keeps the decided suggestion', async () => {
  const storage = memoryEntities({ lag: 5 });
  const a = setup({ storage });
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  storage.settle();
  a.set('2026-06-30T08:00:00.000Z');
  await a.ok(editor, 'decline', { pageId, payload: { suggestionId: id } });
  await a.cleanup();
  assert.equal(stored(a, id).status, 'declined');
});

test('an accept claimed less than a day ago is kept past its expiry; an abandoned claim is not', async () => {
  const a = setup();
  const fresh = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const stale = await a.suggest(viewer, pageId, 'to finance', 'to accounting');
  const claim = (id, at) =>
    a.storage.setRaw(id, {
      ...stored(a, id),
      claimPreview: '11111111-1111-4111-8111-111111111111',
      claimReviewer: editor,
      claimVersion: 1,
      claimAt: at,
      rev: stored(a, id).rev + 1,
    });
  claim(fresh.id, '2026-06-30T06:00:00.000Z');
  claim(stale.id, '2026-06-29T05:59:59.999Z');
  a.set('2026-06-30T06:00:00.000Z');
  await a.cleanup();
  assert.deepEqual(ids(a), [fresh.id]);
  // A day after its claim, it goes too.
  a.set('2026-07-01T06:00:00.000Z');
  await a.cleanup();
  assert.deepEqual(ids(a), []);
});

/** A declined suggestion written straight to storage; `extra` overrides fields (to break it). */
function writeRaw(storage, n, expiresAt, extra = {}) {
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  storage.setRaw(id, {
    id,
    pageId,
    status: 'declined',
    proposer: viewer,
    createdAt: made,
    baseVersion: 1,
    selected: 'Plain',
    after: ' closing line.',
    occurrence: 0,
    occurrenceCount: 1,
    blockIndex: 0,
    contextMatches: 1,
    replacement: 'Simple',
    decidedBy: editor,
    decidedAt: decided,
    appliedVersion: 0,
    claimVersion: 0,
    expiresAt,
    rev: 2,
    ...extra,
  });
  return id;
}

test('350 expired over an index that lags the whole run: one run deletes them all', async () => {
  const storage = memoryEntities({ lag: 1000 });
  const a = setup({ storage });
  for (let n = 0; n < 350; n++) writeRaw(storage, n, decidedUntil);
  const young = Array.from({ length: 5 }, (_, n) =>
    writeRaw(storage, 500 + n, '2026-05-01T00:00:00.000Z'),
  );
  storage.settle();
  a.set('2026-04-20T00:00:00.000Z');
  await a.cleanup();
  assert.deepEqual(ids(a), young.sort());
});

test('rows the app can no longer read are deleted by key once expired, even 100 of them first', async () => {
  const storage = memoryEntities();
  const a = setup({ storage });
  // A later shape change: rows the reader rejects, at the head of the expiry index.
  for (let n = 0; n < 100; n++)
    writeRaw(storage, n, '2026-04-01T00:00:00.000Z', { rev: 'two', selected: undefined });
  for (let n = 100; n < 150; n++) writeRaw(storage, n, decidedUntil);
  // An expiry that isn't a date sorts after every date.
  writeRaw(storage, 300, 'never', { rev: 'two' });
  const young = [
    writeRaw(storage, 400, '2026-05-01T00:00:00.000Z', { rev: 'two' }),
    writeRaw(storage, 401, '2026-05-01T00:00:00.000Z'),
  ];
  storage.settle();
  a.set('2026-04-20T00:00:00.000Z');
  await a.cleanup();
  assert.deepEqual(ids(a), young.sort());
});

test('130 expired and 20 young over a lagging index: one run deletes exactly the expired', async () => {
  const storage = memoryEntities({ lag: 10 });
  const a = setup({ storage });
  const record = (n, expiresAt) => writeRaw(storage, n, expiresAt);
  for (let n = 0; n < 130; n++) record(n, decidedUntil);
  const young = Array.from({ length: 20 }, (_, n) => record(200 + n, '2026-05-01T00:00:00.000Z'));
  storage.settle();
  a.set('2026-04-20T00:00:00.000Z');
  await a.cleanup();
  assert.deepEqual(ids(a), young.sort());
});

test('storage faults: the run fails with a count, deletes the rest, and the next run finishes', async () => {
  const storage = memoryEntities();
  const a = setup({ storage });
  const made3 = [];
  for (const [selected, replacement] of [
    ['due on Friday', 'due on Monday'],
    ['to finance', 'to accounting'],
    ['closing line', 'last line'],
  ])
    made3.push((await a.suggest(viewer, pageId, selected, replacement)).id);
  a.set(decided);
  const young = (await a.suggest(viewer, pageId, 'Plain closing', 'Simple closing')).id;
  a.set(openUntil);
  // The first suggestion's delete fails; its reread then fails too, so nothing is known.
  storage.failWhen(({ key }) => key === made3[0]);
  await assert.rejects(a.cleanup(), /^Error: Cleanup couldn't delete 1 expired suggestion\./);
  storage.failWhen();
  assert.deepEqual(ids(a), [made3[0], young].sort());
  await a.cleanup();
  assert.deepEqual(ids(a), [young]);

  // A query that fails stops the run with nothing of any suggestion.
  storage.failNext('query');
  await assert.rejects(a.cleanup(), /^Error: Cleanup stopped: storage was unavailable\./);
  assert.deepEqual(ids(a), [young]);
});

test('a suggestion the cleanup deletes while an editor declines it: "no longer exists"', async () => {
  const a = setup();
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  a.storage.beforeExecute(async () => {
    a.storage.setRaw(id, undefined);
  });
  const r = await a.call(editor, 'decline', { pageId, payload: { suggestionId: id } });
  assert.equal(r.error, 'This suggestion no longer exists.');
  assert.deepEqual(ids(a), []);
});

/** `n` declined suggestions, expired on 2026-04-09 12:00, stored directly. */
function expired(storage, n) {
  return Array.from({ length: n }, (_, i) => {
    const id = `00000000-0000-4000-8000-${String(500 + i).padStart(12, '0')}`;
    storage.setRaw(id, {
      id,
      pageId,
      status: 'declined',
      proposer: viewer,
      createdAt: made,
      baseVersion: 1,
      selected: 'Plain',
      occurrence: 0,
      occurrenceCount: 1,
      blockIndex: 0,
      contextMatches: 1,
      replacement: 'Simple',
      decidedBy: editor,
      decidedAt: decided,
      appliedVersion: 0,
      claimVersion: 0,
      expiresAt: decidedUntil,
      rev: 2,
    });
    return id;
  });
}

test('a run stops at its 240-second budget and leaves the rest for the next run', async () => {
  const storage = memoryEntities();
  const all = expired(storage, 50);
  // Each reading of the clock moves it on 10 seconds: the budget allows 24 more readings.
  let at = Date.parse('2026-04-20T00:00:00.000Z');
  const cleanup = createCleanup({
    store: createStore({
      kvs: storage.kvs,
      Sort: storage.Sort,
      Filter: storage.Filter,
      FilterConditions: storage.FilterConditions,
    }),
    now: () => (at += 10_000),
  });
  await cleanup();
  // Readings: the deadline (+10 s, so +250 s), the loop check (+20 s), the round's time (+30 s),
  // then one after each deletion: the 23rd (+260 s) is past the deadline, so 23 deleted, in the
  // first round of 25.
  assert.equal(all.length - storage.keys().length, 23);
});

test('a run stops after 25 failures and reports the count only', async () => {
  const storage = memoryEntities();
  const all = expired(storage, 30);
  const a = setup({ storage });
  a.set('2026-04-20T00:00:00.000Z');
  storage.failWhen(({ call }) => call === 'get');
  const gets = () => storage.calls.filter((c) => c === 'get').length;
  const before = gets();
  await assert.rejects(a.cleanup(), /^Error: Cleanup couldn't delete 25 expired suggestions\. /);
  assert.equal(gets() - before, 25);
  storage.failWhen();
  assert.equal(storage.keys().length, all.length);
});
