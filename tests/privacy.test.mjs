// The weekly personal data report and erasure: closed accounts' IDs leave every suggestion that
// names them (as proposer or decider) while the suggestions and their text stay; parts that fail
// are retried next week, and a many-week simulation with faults and a lagging index converges.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryEntities } from './support/entities.mjs';
import { app } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';
const { createStore } = await import('../src/integration.ts');
const { createPrivacyReport } = await import('../src/privacy.ts');

function reportingApi(statuses = {}, { refuse = () => false } = {}) {
  const requests = [];
  return {
    requests,
    privacy: {
      async reportPersonalData(accounts) {
        const n = requests.length;
        requests.push(accounts.map((a) => a.accountId));
        if (accounts.length > 90) throw { status: 400 };
        if (refuse(n)) throw { status: 429 };
        return accounts
          .filter((a) => statuses[a.accountId])
          .map((a) => ({ accountId: a.accountId, status: statuses[a.accountId] }));
      },
    },
  };
}
const run = (storage, api) =>
  createPrivacyReport({
    store: createStore({
      kvs: storage.kvs,
      Sort: storage.Sort,
      Filter: storage.Filter,
      FilterConditions: storage.FilterConditions,
    }),
    privacy: api.privacy,
  })();
const time = (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)).toISOString();
let made = 0;
/** Stores `n` suggestions by `proposer`, decided by `decider` when given, and registers both. */
function seed(storage, proposer, n, { decider = '', since = time(0) } = {}) {
  for (const id of [proposer, decider].filter(Boolean))
    storage.setRaw(id, { accountId: id, since }, 'account');
  for (let i = 0; i < n; i++) {
    const id = `00000000-0000-4000-8000-${String(++made).padStart(12, '0')}`;
    storage.setRaw(id, {
      id,
      pageId: '1001',
      status: decider ? 'declined' : 'open',
      proposer,
      createdAt: time(made),
      baseVersion: 1,
      selected: `text ${made}`,
      before: '',
      after: '',
      occurrence: 0,
      occurrenceCount: 1,
      blockIndex: 0,
      contextMatches: 1,
      manual: '',
      replacement: 'r',
      reason: 'why',
      decidedBy: decider,
      decidedAt: decider ? time(made) : '',
      note: '',
      appliedVersion: 0,
      claimPreview: '',
      claimReviewer: '',
      claimVersion: 0,
      claimAt: '',
      expiresAt: time(made + 1000),
      rev: 1,
    });
  }
}
const naming = (storage, id) =>
  storage.values().filter((s) => s.proposer === id || s.decidedBy === id).length;
const expiries = (storage) => Object.fromEntries(storage.values().map((s) => [s.id, s.expiresAt]));
const accountIds = (storage) => storage.values('account').map((a) => a.accountId);

test('a closed account leaves every suggestion it proposed or decided; the text stays', async () => {
  const storage = memoryEntities();
  seed(storage, 'closed-1', 3);
  seed(storage, 'open-1', 2, { decider: 'closed-1' });
  const expiresBefore = expiries(storage);
  await run(storage, reportingApi({ 'closed-1': 'closed' }));
  assert.equal(naming(storage, 'closed-1'), 0);
  assert.equal(naming(storage, 'open-1'), 2);
  assert.equal(storage.values().length, 5);
  assert.ok(storage.values().every((s) => s.selected && s.reason === 'why'));
  // Erasure keeps each suggestion's expiry: the daily cleanup still deletes it on time.
  assert.deepEqual(expiries(storage), expiresBefore);
  assert.deepEqual(accountIds(storage), ['open-1']);
});

test('accounts are reported 90 a request; a refused request fails the run and is sent again', async () => {
  const storage = memoryEntities();
  for (let i = 0; i < 100; i++)
    storage.setRaw(`acct-${i}`, { accountId: `acct-${i}`, since: time(i) }, 'account');
  seed(storage, 'acct-5', 2, { since: time(5) });
  const api = reportingApi({ 'acct-5': 'closed' }, { refuse: (n) => n === 0 });
  await assert.rejects(run(storage, api), /1 of 2 report requests failed/);
  assert.deepEqual(
    api.requests.map((r) => r.length),
    [90, 10],
  );
  assert.equal(naming(storage, 'acct-5'), 2);
  await run(storage, reportingApi({ 'acct-5': 'closed' }));
  assert.equal(naming(storage, 'acct-5'), 0);
});

test('only a closed answer for a reported account erases it; "updated" or another account changes nothing', async () => {
  const storage = memoryEntities();
  seed(storage, 'updated-1', 2);
  seed(storage, 'kept-1', 1);
  const api = reportingApi({ 'updated-1': 'updated' });
  // The answer also names an account the request didn't report, as closed.
  const report = api.privacy.reportPersonalData;
  api.privacy.reportPersonalData = async (accounts) => [
    ...(await report(accounts)),
    { accountId: 'kept-1x', status: 'closed' },
  ];
  await run(storage, api);
  assert.equal(naming(storage, 'updated-1'), 2);
  assert.equal(naming(storage, 'kept-1'), 1);
  assert.deepEqual(accountIds(storage).sort(), ['kept-1', 'updated-1']);
});

test('exactly 90 accounts take one request; an unreadable account list fails the run', async () => {
  const storage = memoryEntities();
  for (let i = 0; i < 90; i++)
    storage.setRaw(`acct-${i}`, { accountId: `acct-${i}`, since: time(i) }, 'account');
  const api = reportingApi();
  await run(storage, api);
  assert.deepEqual(
    api.requests.map((r) => r.length),
    [90],
  );
  const broken = memoryEntities();
  seed(broken, 'acct-x', 1);
  const store = createStore({
    kvs: broken.kvs,
    Sort: broken.Sort,
    Filter: broken.Filter,
    FilterConditions: broken.FilterConditions,
  });
  store.accounts = async () => {
    throw Error('unavailable');
  };
  await assert.rejects(
    createPrivacyReport({ store, privacy: reportingApi().privacy })(),
    /the stored accounts could not all be read/,
  );
});

test('accounts the app stores are registered as they are stored', async () => {
  const a = app();
  a.site.page('1001', doc(p(t('Hello world.'))), { viewers: ['viewer-1'], editors: ['editor-1'] });
  const { id } = await a.suggest('viewer-1', '1001', 'world', 'there');
  assert.deepEqual(accountIds(a.storage), ['viewer-1']);
  await a.ok('editor-1', 'decline', { pageId: '1001', payload: { suggestionId: id } });
  assert.deepEqual(accountIds(a.storage).sort(), ['editor-1', 'viewer-1']);
});

/** A small deterministic random source, so a failing seed can be replayed. */
function random(start) {
  let s = start >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

test('over many weeks of faults and a lagging index, erasure is safe and converges', async () => {
  for (let seedNo = 1; seedNo <= 40; seedNo++) {
    const rand = random(seedNo);
    const storage = memoryEntities({ lag: Math.floor(rand() * 30) });
    const statuses = {};
    const accounts = Array.from({ length: 2 + Math.floor(rand() * 4) }, (_, i) => `acct-${i}`);
    for (const [i, id] of accounts.entries()) {
      const decider = rand() < 0.5 ? accounts[(i + 1) % accounts.length] : '';
      seed(storage, id, Math.floor(rand() * 120), { decider, since: time(i) });
      if (rand() < 0.5) statuses[id] = 'closed';
    }
    for (const id of accounts) storage.setRaw(id, { accountId: id, since: time(0) }, 'account');
    // The seeded suggestions are months old, so indexed; the lag applies to the runs' writes.
    storage.settle();
    const total = storage.values().length;
    const before = Object.fromEntries(accounts.map((id) => [id, naming(storage, id)]));
    const replay = `seed ${seedNo}`;
    const safe = () => {
      assert.equal(storage.values().length, total, `${replay}: a suggestion was lost or added`);
      for (const id of accounts)
        if (statuses[id] !== 'closed') assert.equal(naming(storage, id), before[id], replay);
    };
    for (let week = 0; week < 3; week++) {
      const chance = rand() * 0.05;
      storage.failWhen(() => rand() < chance);
      await run(storage, reportingApi(statuses, { refuse: () => rand() < 0.3 })).catch(
        () => undefined,
      );
      storage.failWhen();
      safe();
    }
    let last;
    for (let week = 0; week < 3; week++) {
      last = await run(storage, reportingApi(statuses)).then(
        () => undefined,
        (e) => e,
      );
      safe();
      storage.settle();
    }
    assert.equal(last, undefined, `${replay}: ${last?.message}`);
    // A closed account is gone everywhere; an open one stays registered exactly while a
    // suggestion names it.
    for (const id of accounts)
      if (statuses[id] === 'closed')
        assert.equal(naming(storage, id) + accountIds(storage).includes(id), 0, replay);
      else assert.equal(accountIds(storage).includes(id), naming(storage, id) > 0, replay);
  }
});

const pageText = doc(p(t('The quarterly report is due on Friday.')));
/** An accept whose page update got no answer: the suggestion keeps the reviewer's claim. */
async function unconfirmed() {
  const a = app();
  a.site.page('1001', pageText, { viewers: ['viewer-1'], editors: ['editor-1'] });
  const { id } = await a.suggest('viewer-1', '1001', 'due on Friday', 'due on Monday');
  a.site.fault(({ method }) => (method === 'PUT' ? Error('lost') : undefined));
  assert.equal((await a.accept('editor-1', '1001', id)).outcome, 'unconfirmed');
  a.storage.setRaw('editor-1', { accountId: 'editor-1', since: time(0) }, 'account');
  return { a, id };
}

test('the reviewer of an unconfirmed accept is registered before the claim names them', async () => {
  const a = app();
  a.site.page('1001', pageText, { viewers: ['viewer-1'], editors: ['editor-1'] });
  const { id } = await a.suggest('viewer-1', '1001', 'due on Friday', 'due on Monday');
  a.site.fault(({ method }) => (method === 'PUT' ? Error('lost') : undefined));
  await a.accept('editor-1', '1001', id);
  assert.equal(a.storage.values().find((s) => s.id === id).claimReviewer, 'editor-1');
  assert.ok(accountIds(a.storage).includes('editor-1'));
});

test("a closed account is erased from an accept's claim, which is released", async () => {
  const { a, id } = await unconfirmed();
  await run(a.storage, reportingApi({ 'editor-1': 'closed' }));
  const s = a.storage.values().find((x) => x.id === id);
  assert.equal(s.claimReviewer, undefined);
  assert.equal(s.claimPreview, undefined);
  assert.equal(s.status, 'open');
  assert.ok(!accountIds(a.storage).includes('editor-1'));
});

test('an account no suggestion names any more is removed; a recent or still named one stays', async () => {
  const storage = memoryEntities();
  seed(storage, 'named-1', 1);
  storage.setRaw('unused-1', { accountId: 'unused-1', since: time(0) }, 'account');
  const recent = new Date(Date.now() - 60_000).toISOString();
  storage.setRaw('recent-1', { accountId: 'recent-1', since: recent }, 'account');
  const api = reportingApi();
  await run(storage, api);
  assert.deepEqual(api.requests, [['named-1', 'unused-1', 'recent-1']]);
  assert.deepEqual(accountIds(storage).sort(), ['named-1', 'recent-1']);
  // The reviewer named only by an unsettled claim stays.
  const { a } = await unconfirmed();
  await run(a.storage, reportingApi());
  assert.ok(accountIds(a.storage).includes('editor-1'));
});

test('an account registered again while it is being removed stays', async () => {
  const storage = memoryEntities();
  storage.setRaw('unused-1', { accountId: 'unused-1', since: time(0) }, 'account');
  storage.beforeExecute(async () => {
    storage.setRaw('unused-1', { accountId: 'unused-1', since: time(9) }, 'account');
  });
  await run(storage, reportingApi());
  assert.deepEqual(accountIds(storage), ['unused-1']);
});

const day = 86_400_000;
/** The store over `storage` with a clock the test sets. */
function clocked(storage, at) {
  const clock = { now: at };
  const store = createStore({
    kvs: storage.kvs,
    Sort: storage.Sort,
    Filter: storage.Filter,
    FilterConditions: storage.FilterConditions,
    now: () => clock.now,
  });
  return { store, clock };
}

test('a registration is refreshed once it is a day old, and only then', async () => {
  const storage = memoryEntities();
  const start = Date.parse('2026-11-01T00:00:00.000Z');
  const { store, clock } = clocked(storage, start);
  await store.register('acct-1');
  const since = () => storage.values('account')[0].since;
  assert.equal(since(), new Date(start).toISOString());
  clock.now = start + day - 1;
  await store.register('acct-1');
  assert.equal(since(), new Date(start).toISOString(), 'younger than a day: kept');
  clock.now = start + day;
  await store.register('acct-1');
  assert.equal(since(), new Date(start + day).toISOString(), 'a day old: refreshed');
});

test('forget removes an unnamed account from exactly a day old, and says what it did', async () => {
  const start = Date.parse('2026-11-01T00:00:00.000Z');
  const account = { accountId: 'acct-1', since: new Date(start).toISOString() };
  const fresh = () => {
    const storage = memoryEntities();
    storage.setRaw(account.accountId, account, 'account');
    return { storage, ...clocked(storage, start + day) };
  };
  let { storage, store, clock } = fresh();
  clock.now = start + day - 1;
  assert.equal(await store.forget(account), false, 'younger than a day');
  assert.equal(accountIds(storage).length, 1);
  clock.now = start + day;
  assert.equal(await store.forget(account), true, 'a day old');
  assert.equal(accountIds(storage).length, 0);
  // Named by a suggestion: kept.
  ({ storage, store } = fresh());
  seed(storage, account.accountId, 1, { since: account.since });
  assert.equal(await store.forget(account), false);
  assert.equal(accountIds(storage).length, 1);
  // Refreshed meanwhile: kept, and reported as not removed.
  ({ storage, store } = fresh());
  storage.beforeExecute(async () => {
    storage.setRaw(account.accountId, { ...account, since: time(9) }, 'account');
  });
  assert.equal(await store.forget(account), false);
  // Removed meanwhile by another run: nothing to do, and no failure.
  ({ storage, store } = fresh());
  storage.beforeExecute(async () => {
    await storage.kvs.entity('account').delete(account.accountId);
  });
  assert.equal(await store.forget(account), false);
});

test('remove says whether the suggestion is gone: true when deleted (by anyone), false when changed first', async () => {
  const fresh = () => {
    const storage = memoryEntities();
    seed(storage, 'acct-1', 1);
    const { store } = clocked(storage, Date.now());
    return { storage, store, s: storage.values()[0] };
  };
  let { storage, store, s } = fresh();
  assert.equal(await store.remove(s), true);
  assert.equal(storage.values().length, 0);
  ({ storage, store, s } = fresh());
  storage.beforeExecute(async () => {
    await storage.kvs.entity('suggestion').delete(s.id);
  });
  assert.equal(await store.remove(s), true, 'deleted meanwhile');
  ({ storage, store, s } = fresh());
  storage.setRaw(s.id, { ...s, rev: s.rev + 1 });
  assert.equal(await store.remove(s), false, 'changed first');
  assert.equal(storage.values().length, 1);
});

test('erase reports unfinished when the lagging index lists only rewritten rows, and rewrites nothing', async () => {
  const storage = memoryEntities({ lag: 5 });
  seed(storage, 'closed-1', 1);
  storage.settle();
  const [s] = storage.values();
  // Already rewritten, but the index still lists it under the account.
  storage.setRaw(s.id, { ...s, proposer: 'someone-else', rev: 2 });
  const { store } = clocked(storage, Date.now());
  assert.equal(await store.erase('closed-1'), false);
  assert.equal(storage.values()[0].rev, 2, 'a row that no longer names the account is left alone');
  assert.ok(accountIds(storage).includes('closed-1'), 'the account stays until it is erased');
});

test('a failed rewrite on an unchanged row is an outage, not a concurrent change', async () => {
  const storage = memoryEntities();
  seed(storage, 'acct-1', 1);
  const { store } = clocked(storage, Date.now());
  const [s] = storage.values();
  storage.failNext('transact');
  // A swap that reported false here would read as "someone changed it first".
  await assert.rejects(store.swap({ ...s, reason: 'new', rev: s.rev + 1 }));
  assert.equal(storage.values()[0].reason, 'why');
  storage.failNext('transact');
  await assert.rejects(store.remove(s));
  assert.equal(storage.values().length, 1);
});

test('one erasure rewrites at most 20 store pages and leaves the rest for next week', async () => {
  const storage = memoryEntities();
  seed(storage, 'closed-1', 2050);
  const { store } = clocked(storage, Date.now());
  assert.equal(await store.erase('closed-1'), false);
  assert.equal(naming(storage, 'closed-1'), 50);
  assert.equal(await store.erase('closed-1'), true);
  assert.equal(naming(storage, 'closed-1'), 0);
});
