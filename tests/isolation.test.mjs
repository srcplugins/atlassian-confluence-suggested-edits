// Who may do what, as one table: every resolver for
// every kind of caller, with what is answered, and that no store row is read or written before
// Confluence has shown the caller the page (spec, Verified APIs: "every read is gated by a fresh
// asUser page read"; States, Denied). The existing "cannot view" test covers four resolvers and
// only their answers, so a gate moved after the store read passes it.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';

const proposer = 'viewer-1';
const other = 'viewer-2';
const editor = 'editor-1';
const pageId = '1001';
const elsewhere = '2002';
const body = doc(p(t('The quarterly report is due on Friday.')), p(t('Plain closing line.')));
const cantView = "You can't view this page.";
const needEdit = 'You need permission to edit this page.';
const gone = 'This suggestion no longer exists.';
const expired = 'This confirmation expired. Choose Accept again.';
const notHere = 'This action isn’t available here.';

/** One world: a page with an open suggestion by `proposer` and a live preview by `editor`. */
async function world() {
  const a = app();
  a.site.page(pageId, body, { viewers: [proposer, other], editors: [editor] });
  // Another page everyone here may edit, with no suggestions.
  a.site.page(elsewhere, body, { editors: [proposer, other, editor] });
  const { id } = await a.suggest(proposer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  // One log of both doubles, in order.
  const log = [];
  const tap = (calls, kind) => {
    const push = calls.push.bind(calls);
    calls.push = (entry) => {
      log.push(kind === 'site' ? `${entry.method} ${entry.path.split('?')[0]}` : `store ${entry}`);
      return push(entry);
    };
  };
  tap(a.site.calls, 'site');
  tap(a.storage.calls, 'store');
  return { a, id, previewId: preview.previewId, log };
}
const payloads = (id, previewId) => ({
  locate: undefined,
  submit: { count: 1, occurrence: 0, replacement: 'due on Tuesday' },
  list: undefined,
  preview: { suggestionId: id },
  accept: { previewId },
  check: { suggestionId: id },
  decline: { suggestionId: id },
  withdraw: { suggestionId: id },
  applied: { suggestionId: id },
});
const names = Object.keys(payloads('', ''));
const snapshot = (a) =>
  JSON.stringify([a.storage.values(), a.storage.values('preview'), a.storage.keys('account')]);

/** Runs `name` in a fresh world and returns the envelope with what it touched. */
async function run(name, { as, page = pageId, module, before } = {}) {
  const w = await world();
  await before?.(w);
  const stored = snapshot(w.a);
  w.log.length = 0;
  const result = await w.a.call(as, name, {
    pageId: page,
    selected: 'due on Friday',
    payload: payloads(w.id, w.previewId)[name],
    module,
  });
  return { ...w, result, changed: snapshot(w.a) !== stored };
}
const firstIsPageRead = (log, page) =>
  assert.equal(log[0], `GET /wiki/api/v2/pages/${page}`, log.join(' | '));
const noWrite = (w) => assert.equal(w.log.filter((l) => l.startsWith('PUT')).length, 0);

test('a user who lost view access: every resolver answers only "You can\'t view this page."', async () => {
  for (const who of [proposer, editor])
    for (const name of names) {
      const w = await run(name, {
        as: who,
        // Confluence restricts the page: this account no longer sees it.
        before: ({ a }) => void a.site.page(pageId, body, { viewers: [other] }),
      });
      assert.deepEqual(w.result, { ok: false, error: cantView }, `${who} ${name}`);
      noWrite(w);
      const s = w.a.storage.values().find((x) => x.id === w.id);
      assert.deepEqual([s.status, s.claimPreview], ['open', undefined], `${who} ${name}`);
      assert.deepEqual(
        w.log.filter((l) => l.startsWith('store')),
        [],
        `${who} ${name} touched the store`,
      );
      assert.equal(w.changed, false, `${who} ${name}`);
    }
});

test('a page read failing for any other reason answers a failure and touches no store row', async () => {
  for (const status of [429, 500, 503])
    for (const name of names.filter((n) => n !== 'accept')) {
      const w = await run(name, {
        as: editor,
        before: ({ a }) =>
          a.site.fault(({ method }) => (method === 'GET' ? a.site.status(status, {}) : undefined)),
      });
      assert.equal(w.result.ok, false, `${status} ${name}`);
      assert.notEqual(w.result.error, cantView, `${status} ${name}: an outage is not a denial`);
      assert.deepEqual(
        w.log.filter((l) => l.startsWith('store')),
        [],
        `${status} ${name}`,
      );
    }
});

test('the wrong module: refused before any request, for every resolver and caller', async () => {
  for (const who of [proposer, other, editor])
    for (const name of names) {
      const module = ['locate', 'submit'].includes(name) ? 'byline' : 'menu';
      const w = await run(name, { as: who, module });
      assert.deepEqual(w.result, { ok: false, error: notHere }, `${who} ${name}`);
      assert.deepEqual(w.log, [], `${who} ${name}`);
    }
});

test('the wrong page: a suggestion or preview of another page does not exist there', async () => {
  const expected = {
    preview: gone,
    accept: expired,
    check: gone,
    decline: gone,
    withdraw: gone,
    applied: gone,
  };
  for (const who of [proposer, editor])
    for (const [name, error] of Object.entries(expected)) {
      const w = await run(name, { as: who, page: elsewhere });
      assert.deepEqual(w.result, { ok: false, error }, `${who} ${name}`);
      assert.equal(w.changed, false, `${who} ${name}`);
      noWrite(w);
      assert.ok(
        !w.log.some((l) => l.includes(`/pages/${pageId}`)),
        'only the trusted page is read',
      );
      firstIsPageRead(w.log, elsewhere);
    }
  const listed = await run('list', { as: editor, page: elsewhere });
  assert.deepEqual(listed.result.value, { canUpdate: true, suggestions: [] });
});

test('another viewer: sees nothing of it and can do nothing to it', async () => {
  const expected = {
    preview: needEdit,
    accept: needEdit,
    check: needEdit,
    decline: needEdit,
    // The same answer as for an unknown suggestion.
    withdraw: gone,
    applied: needEdit,
  };
  for (const [name, error] of Object.entries(expected)) {
    const w = await run(name, { as: other });
    assert.deepEqual(w.result, { ok: false, error }, name);
    assert.equal(w.changed, false, name);
    noWrite(w);
    firstIsPageRead(w.log, pageId);
    // An edit-gated action never reaches the suggestion at all.
    if (error === needEdit)
      assert.deepEqual(
        w.log.filter((l) => l.startsWith('store')),
        [],
        name,
      );
  }
  const listed = await run('list', { as: other });
  assert.deepEqual(listed.result.value, { canUpdate: false, suggestions: [] });
  firstIsPageRead(listed.log, pageId);
});

test('the proposer without edit: their own suggestion only, withdraw only', async () => {
  for (const name of ['preview', 'check', 'decline', 'applied']) {
    const w = await run(name, { as: proposer });
    assert.deepEqual(w.result, { ok: false, error: needEdit }, name);
    assert.equal(w.changed, false, name);
    assert.deepEqual(
      w.log.filter((l) => l.startsWith('store')),
      [],
      name,
    );
  }
  const accept = await run('accept', { as: proposer });
  assert.deepEqual(
    accept.result,
    { ok: false, error: needEdit },
    'accept needs edit permission first',
  );
  assert.equal(accept.changed, false);
  noWrite(accept);
  const listed = await run('list', { as: proposer });
  assert.deepEqual(
    listed.result.value.suggestions.map((s) => [s.id, s.mine, s.proposer, s.status, s.state]),
    [[listed.id, true, proposer, 'open', 'ready']],
  );
  assert.equal(listed.result.value.canUpdate, false);
  const withdrawn = await run('withdraw', { as: proposer });
  assert.deepEqual(withdrawn.result, { ok: true, value: { status: 'withdrawn' } });
  firstIsPageRead(withdrawn.log, pageId);
  noWrite(withdrawn);
});

test('the editor: every action starts with the page read as the editor', async () => {
  const expected = {
    locate: (v) => assert.equal(v.count, 1),
    submit: (v) => assert.equal(v.manual, ''),
    list: (v, w) =>
      assert.deepEqual(
        v.suggestions.map((s) => [s.id, s.mine]),
        [[w.id, false]],
      ),
    preview: (v, w) => assert.equal(w.a.storage.values('preview').at(-1).suggestionId, w.id),
    decline: (v) => assert.deepEqual(v, { status: 'declined' }),
    check: (v) => assert.deepEqual(v, { outcome: 'settled' }),
  };
  for (const [name, check] of Object.entries(expected)) {
    const w = await run(name, { as: editor });
    assert.equal(w.result.ok, true, `${name}: ${w.result.error}`);
    check(w.result.value, w);
    firstIsPageRead(w.log, pageId);
    assert.ok(w.a.site.calls.every((c) => c.as !== undefined));
    noWrite(w);
  }
  const withdraw = await run('withdraw', { as: editor });
  assert.equal(withdraw.result.error, gone);
  assert.equal(withdraw.changed, false);
  const applied = await run('applied', { as: editor });
  assert.deepEqual(applied.result.value, { status: 'applied' });
  noWrite(applied);
});

test('a second editor sees every open suggestion; decided ones are shown only to their proposer', async () => {
  let clock = Date.parse('2026-11-01T00:00:00Z');
  const a = app({ now: () => (clock += 1000) });
  a.site.page(pageId, body, { viewers: [proposer, other], editors: [editor, 'editor-2'] });
  const mine = await a.suggest(proposer, pageId, 'due on Friday', 'due on Monday');
  const theirs = await a.suggest(other, pageId, 'Plain', 'Simple');
  const declined = await a.suggest(other, pageId, 'closing', 'final');
  await a.ok(editor, 'decline', { pageId, payload: { suggestionId: declined.id, note: 'No' } });
  const ids = async (who) =>
    (await a.ok(who, 'list', { pageId })).suggestions.map((s) => `${s.id}:${s.status}:${s.mine}`);
  assert.deepEqual(await ids('editor-2'), [`${mine.id}:open:false`, `${theirs.id}:open:false`]);
  assert.deepEqual(await ids(proposer), [`${mine.id}:open:true`]);
  assert.deepEqual(await ids(other), [`${theirs.id}:open:true`, `${declined.id}:declined:true`]);
  const shown = (await a.ok(other, 'list', { pageId })).suggestions[1];
  assert.deepEqual([shown.note, shown.decidedBy], ['No', editor]);
});
