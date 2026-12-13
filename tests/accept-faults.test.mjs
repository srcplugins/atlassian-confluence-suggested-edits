// The accept state machine under a fault at every
// step (spec, Writes): whatever fails and whenever, the page gets the change at most once, a
// refusal means nothing was written, and reading settles every uncertain outcome. Then each
// rule of the machine on its own: every binding of the preview, every PUT status, and every
// branch of Check again, on an injected clock.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';

const viewer = 'viewer-1';
const editor = 'editor-1';
const editor2 = 'editor-2';
const pageId = '1001';
const before = ['The quarterly report is due on Friday.', 'Plain closing line.'];
const after = ['The quarterly report is due on Monday.', 'Plain closing line.'];
const body = doc(...before.map((text) => p(t(text))));
const start = Date.parse('2026-11-01T10:00:00.000Z');
const minute = 60_000;

async function world() {
  const clock = { at: start };
  const a = app({ now: () => clock.at });
  a.site.page(pageId, body, { viewers: [viewer], editors: [editor, editor2] });
  a.site.page('2002', body, { editors: [editor] });
  a.site.name(viewer, 'Vera Viewer');
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const preview = await a.ok(editor, 'preview', { pageId, payload: { suggestionId: id } });
  const puts = () => a.site.calls.filter((c) => c.method === 'PUT');
  const stored = () => a.storage.values().find((s) => s.id === id);
  const texts = () =>
    JSON.parse(a.site.body(pageId)).content.map((b) => b.content.map((k) => k.text).join(''));
  const accept = (who = editor, previewId = preview.previewId) =>
    a.call(who, 'accept', { pageId, payload: { previewId } });
  const check = (who = editor) => a.call(who, 'check', { pageId, payload: { suggestionId: id } });
  return {
    a,
    id,
    preview,
    clock,
    puts,
    stored,
    texts,
    accept,
    check,
    ref: `(ref ${id.slice(0, 8)})`,
  };
}

/** After the fault clears: settle by reading, accept again if it is open, and judge the end state. */
async function recover(w, label) {
  w.a.site.fault(undefined);
  w.a.site.after(undefined);
  w.a.storage.failWhen();
  w.clock.at += 2 * minute;
  if (w.stored().claimPreview) {
    const settled = await w.check();
    assert.equal(settled.ok, true, `${label}: check ${settled.error}`);
  }
  if (w.stored().status === 'open') {
    assert.equal(w.stored().claimPreview, undefined, `${label}: still claimed after Check again`);
    const again = await w.a.accept(editor, pageId, w.id);
    assert.equal(again.outcome, 'accepted', label);
  }
  assert.equal(w.stored().status, 'accepted', label);
  assert.equal(w.stored().claimPreview, undefined, label);
  assert.equal(
    w.a.site.versions(pageId).length,
    2,
    `${label}: the change is in the page exactly once`,
  );
  assert.deepEqual(w.texts(), after, label);
  assert.equal(w.stored().appliedVersion, 2, label);
  assert.equal(w.stored().decidedBy, editor, label);
}
/** What must hold straight after the faulty accept. */
function judge(w, r, label) {
  const written = w.a.site.versions(pageId).length - 1;
  assert.ok(w.puts().length <= 1, `${label}: ${w.puts().length} PUTs`);
  assert.ok(written <= 1, label);
  if (!r.ok) assert.equal(written, 0, `${label}: refused (${r.error}) but the page was written`);
  else assert.ok(['accepted', 'unconfirmed'].includes(r.value.outcome), label);
  if (r.ok && r.value.outcome === 'accepted') {
    assert.equal(written, 1, label);
    assert.equal(w.stored().status, 'accepted', label);
  }
  if (written && w.stored().status !== 'accepted')
    assert.ok(
      w.stored().claimPreview,
      `${label}: written, undecided and unclaimed: nothing can settle it`,
    );
}

test('a store fault at every step of an accept: at most one write, and reading settles it', async () => {
  const clean = await world();
  const from = clean.a.storage.calls.length;
  assert.deepEqual((await clean.accept()).value, { outcome: 'accepted', version: 2 });
  const steps = clean.a.storage.calls.length - from;
  assert.ok(steps >= 5, `an accept makes ${steps} store calls`);
  for (const mode of ['once', 'from then on'])
    for (let k = 1; k <= steps; k++) {
      const w = await world();
      let n = 0;
      w.a.storage.failWhen(() => (mode === 'once' ? ++n === k : ++n >= k));
      const r = await w.accept();
      const label = `store call ${k} fails ${mode}`;
      judge(w, r, label);
      await recover(w, label);
    }
});

test('a Confluence fault at every request of an accept: at most one write, and reading settles it', async () => {
  const clean = await world();
  const from = clean.a.site.calls.length;
  await clean.accept();
  const steps = clean.a.site.calls.length - from;
  assert.ok(steps >= 2);
  const faults = {
    'no answer': () => Error('socket hang up'),
    500: (a) => a.site.status(500, {}),
    429: (a) => a.site.status(429, {}),
    403: (a) => a.site.status(403, {}),
    'unreadable 200': (a) => a.site.status(200, { private: true }),
  };
  for (const [name, make] of Object.entries(faults))
    for (let k = 1; k <= steps; k++) {
      const w = await world();
      let n = 0;
      // A 200 to a write that never happened isn't a fault Confluence produces.
      w.a.site.fault(({ method }) =>
        ++n === k && !(method === 'PUT' && name === 'unreadable 200') ? make(w.a) : undefined,
      );
      const r = await w.accept();
      const label = `request ${k}: ${name}`;
      judge(w, r, label);
      await recover(w, label);
    }
  // The write lands and its answer is lost or wrong.
  for (const [name, answer] of Object.entries(faults).filter(([n]) => n !== '403')) {
    const w = await world();
    w.a.site.after(({ method }, response) => {
      if (method !== 'PUT') return response;
      const fake = answer(w.a);
      if (fake instanceof Error) throw fake;
      return fake;
    });
    const r = await w.accept();
    const label = `written, answered: ${name}`;
    assert.equal(w.a.site.versions(pageId).length, 2, label);
    assert.ok(r.ok, `${label}: refused (${r.error}) though the page was written`);
    judge(w, r, label);
    await recover(w, label);
    assert.equal(w.puts().length, 1, `${label}: written again`);
  }
});

test('every PUT status: accepted, released with its reason, or unconfirmed; one PUT each', async () => {
  const released = {
    400: 'Confluence refused the update (400). Nothing was changed.',
    401: 'You can no longer edit this page. Nothing was changed.',
    403: 'You can no longer edit this page. Nothing was changed.',
    404: 'You can no longer edit this page. Nothing was changed.',
    405: 'Confluence refused the update (405). Nothing was changed.',
    409: 'Confluence refused the update (409). Nothing was changed.',
    412: 'Confluence refused the update (412). Nothing was changed.',
    413: 'Confluence refused the update (413). Nothing was changed.',
    422: 'Confluence refused the update (422). Nothing was changed.',
  };
  for (const [status, error] of Object.entries(released)) {
    const w = await world();
    w.a.site.fault(({ method }) =>
      method === 'PUT' ? w.a.site.status(Number(status), {}) : undefined,
    );
    const r = await w.accept();
    assert.equal(r.ok, false, status);
    assert.match(
      r.error,
      new RegExp(`^${error.replace(/[.()]/g, '\\$&').replace('\\.$', '')}`),
      status,
    );
    assert.equal(w.puts().length, 1, status);
    assert.deepEqual(
      [w.stored().status, w.stored().claimPreview],
      ['open', undefined],
      `${status}: released`,
    );
    assert.equal(
      w.a.storage.values('preview').some((x) => x.id === w.preview.previewId),
      false,
      `${status}: preview deleted`,
    );
    assert.equal(w.a.site.versions(pageId).length, 1, status);
  }
  for (const status of [200, 201, 204]) {
    const w = await world();
    w.a.site.after(({ method }, response) =>
      method === 'PUT' ? w.a.site.status(status, { version: { number: 2 } }) : response,
    );
    assert.deepEqual((await w.accept()).value, { outcome: 'accepted', version: 2 }, String(status));
    assert.deepEqual(
      [w.stored().status, w.stored().claimPreview, w.stored().appliedVersion],
      ['accepted', undefined, 2],
    );
    assert.equal(
      w.a.storage.values('preview').some((x) => x.id === w.preview.previewId),
      false,
      'preview deleted on use',
    );
  }
  // Not a refusal, or a success without the version it asked for: the write may have happened.
  for (const status of [100, 199, 200, 204, 300, 302, 304, 408, 429, 500, 502, 503, 504]) {
    const w = await world();
    w.a.site.fault(({ method }) => (method === 'PUT' ? w.a.site.status(status, {}) : undefined));
    assert.deepEqual(
      (await w.accept()).value,
      { outcome: 'unconfirmed', version: 2 },
      String(status),
    );
    assert.equal(w.puts().length, 1, `${status}: never retried`);
    const s = w.stored();
    assert.deepEqual(
      [s.status, s.claimReviewer, s.claimVersion, s.claimAt],
      ['open', editor, 1, new Date(start).toISOString()],
      `${status}: the claim is kept`,
    );
    // The call's own key, not the confirmation's: a repeat of the confirmation makes another.
    assert.match(s.claimPreview, /^[0-9a-f]{8}-/, `${status}: claim key`);
    assert.notEqual(s.claimPreview, w.preview.previewId, `${status}: claim key`);
  }
});

test('a refused PUT is told apart by rereading: restricted, edited meanwhile, or approval', async () => {
  const cases = [
    [
      409,
      (a) => a.site.edit(pageId, doc(p(t('Other.')))),
      'The page changed since you chose Accept. Choose Accept again.',
    ],
    [
      400,
      (a) => a.site.edit(pageId, doc(p(t('Other.')))),
      'The page changed since you chose Accept. Choose Accept again.',
    ],
    [
      409,
      (a) => a.site.page(pageId, body, { viewers: [editor] }),
      'You can no longer edit this page. Nothing was changed.',
    ],
    [
      400,
      (a) => a.site.page(pageId, body, { viewers: [editor] }),
      'You can no longer edit this page. Nothing was changed.',
    ],
  ];
  for (const [status, change, error] of cases) {
    const w = await world();
    w.a.site.fault(({ method }) => {
      if (method !== 'PUT') return undefined;
      change(w.a);
      return w.a.site.status(status, {});
    });
    assert.deepEqual(await w.accept(), { ok: false, error }, `${status}`);
    assert.equal(w.puts().length, 1);
    assert.deepEqual([w.stored().status, w.stored().claimPreview], ['open', undefined]);
  }
});

test('each binding of the preview: reviewer, page, suggestion, version, hash and the ten minutes', async () => {
  const expired = 'This confirmation expired. Choose Accept again.';
  const changed = 'The page changed since you chose Accept. Choose Accept again.';
  const untouched = (w, label) => {
    assert.equal(w.puts().length, 0, label);
    assert.deepEqual([w.stored().status, w.stored().claimPreview], ['open', undefined], label);
  };
  // Stored bound to all five, for ten minutes.
  let w = await world();
  const [row] = w.a.storage.values('preview');
  assert.deepEqual(
    [row.reviewer, row.pageId, row.suggestionId, row.version, row.expiresAt],
    [editor, pageId, w.id, 1, new Date(start + 10 * minute).toISOString()],
  );
  assert.match(row.hash, /^[0-9a-f]{64}$/);
  // Reviewer: another editor can't use it.
  assert.deepEqual(await w.accept(editor2), { ok: false, error: expired });
  untouched(w, 'reviewer');
  // Page: the same reviewer in another page's popup can't use it.
  assert.deepEqual(
    await w.a.call(editor, 'accept', {
      pageId: '2002',
      payload: { previewId: w.preview.previewId },
    }),
    { ok: false, error: expired },
  );
  untouched(w, 'page');
  // Ten minutes: usable a millisecond before, not at the expiry (the row outlives a storage TTL).
  w.clock.at = start + 10 * minute;
  assert.deepEqual(await w.accept(), { ok: false, error: expired });
  untouched(w, 'expiry');
  w.clock.at = start + 10 * minute - 1;
  assert.equal((await w.accept()).value?.outcome, 'accepted');

  // Suggestion: the payload can't point the preview at another suggestion.
  w = await world();
  const second = await w.a.suggest(viewer, pageId, 'Plain', 'Simple');
  const r = await w.a.call(editor, 'accept', {
    pageId,
    payload: { previewId: w.preview.previewId, suggestionId: second.id },
  });
  assert.equal(r.value?.outcome, 'accepted');
  assert.deepEqual(w.texts(), after, 'the previewed suggestion is the one applied');
  assert.equal(w.a.storage.values().find((s) => s.id === second.id).status, 'open');

  // Version: an edit that leaves the text, its context and the rebuilt paragraph alone still refuses.
  w = await world();
  w.a.site.edit(pageId, doc(...before.map((text) => p(t(text))), p(t('Added.'))));
  assert.deepEqual(await w.accept(), { ok: false, error: changed });
  untouched(w, 'version');
  // Version alone: the same body saved again as a new version (the hash still matches).
  w = await world();
  w.a.site.edit(pageId, body);
  assert.deepEqual(await w.accept(), { ok: false, error: changed });
  untouched(w, 'version with an identical body');

  // Hash: the stored suggestion's replacement changed after the preview (same version).
  w = await world();
  w.a.storage.setRaw(w.id, { ...w.stored(), replacement: 'due never' });
  assert.deepEqual(await w.accept(), { ok: false, error: changed });
  assert.equal(w.puts().length, 0, 'hash');
  assert.deepEqual(w.texts(), before);

  // Permission lost after the preview: refused, released, nothing written.
  w = await world();
  w.a.site.page(pageId, body, { viewers: [editor] });
  assert.deepEqual(await w.accept(), {
    ok: false,
    error: 'You need permission to edit this page.',
  });
  untouched(w, 'update');
});

test('Check again: each rule, read only, on the clock', async () => {
  const unconfirmed = async (land) => {
    const w = await world();
    w.a.site.fault(({ method }) => {
      if (method !== 'PUT') return undefined;
      land?.(w);
      return Error('no answer');
    });
    assert.equal((await w.accept()).value.outcome, 'unconfirmed');
    w.a.site.fault(undefined);
    return w;
  };
  const writes = (w) => w.a.site.calls.filter((c) => c.method !== 'GET').length;
  const claimed = (w) => Boolean(w.stored().claimPreview);

  // Not before a minute has passed; at a minute and a millisecond it settles.
  let w = await unconfirmed();
  for (const wait of [0, minute - 1, minute]) {
    w.clock.at = start + wait;
    assert.deepEqual(
      await w.check(),
      { ok: false, error: 'The accept is still running. Check again in a minute.' },
      String(wait),
    );
    assert.ok(claimed(w));
  }
  w.clock.at = start + minute + 1;
  assert.deepEqual((await w.check()).value, { outcome: 'not-applied' });
  assert.deepEqual(
    [w.stored().status, claimed(w), w.stored().expiresAt],
    ['open', false, new Date(start + 180 * 86_400_000).toISOString()],
  );
  assert.deepEqual(
    (await w.check()).value,
    { outcome: 'settled' },
    'a second check has nothing to settle',
  );

  const rules = [
    [
      'the reviewer with the ref',
      (x) => [editor, `Suggested edit by Vera Viewer ${x.ref}`],
      'accepted',
    ],
    ['the reviewer without the ref', () => [editor, 'Typo'], 'not-applied'],
    [
      'the reviewer with another ref',
      () => [editor, 'Suggested edit (ref 00000000)'],
      'not-applied',
    ],
    [
      'the reviewer with the bare id',
      (x) => [editor, `Suggested edit ${x.id.slice(0, 8)}`],
      'not-applied',
    ],
    [
      'another editor with the ref',
      (x) => [editor2, `Suggested edit by Vera Viewer ${x.ref}`],
      'not-applied',
    ],
    ['the proposer with the ref', (x) => [viewer, `Suggested edit ${x.ref}`], 'not-applied'],
  ];
  for (const [name, version, outcome] of rules) {
    w = await unconfirmed((x) =>
      x.a.site.edit(pageId, doc(p(t('Whatever is there now.'))), ...version(x)),
    );
    // A later edit by someone else: the version after the claim's decides, not the latest.
    w.a.site.edit(pageId, doc(p(t('Later.'))), editor, `Later ${w.ref}`);
    w.clock.at = start + 5 * minute;
    const written = writes(w);
    const r = await w.check(editor2);
    assert.deepEqual(r.value, outcome === 'accepted' ? { outcome, version: 2 } : { outcome }, name);
    assert.equal(writes(w), written, `${name}: Check again writes nothing to Confluence`);
    assert.equal(claimed(w), false, name);
    if (outcome === 'accepted')
      assert.deepEqual(
        [
          w.stored().status,
          w.stored().decidedBy,
          w.stored().appliedVersion,
          w.stored().decidedAt,
          w.stored().expiresAt,
        ],
        [
          'accepted',
          editor,
          2,
          new Date(w.clock.at).toISOString(),
          new Date(w.clock.at + 30 * 86_400_000).toISOString(),
        ],
        name,
      );
    else assert.equal(w.stored().status, 'open', name);
  }

  // The version can't be read: still unconfirmed, the claim kept, for every kind of failure.
  for (const status of [403, 404, 429, 500]) {
    w = await unconfirmed((x) => x.a.site.edit(pageId, doc(p(t('Now.'))), editor, `x ${x.ref}`));
    w.clock.at = start + 5 * minute;
    w.a.site.fault(({ path }) =>
      /\/versions\//.test(path) ? w.a.site.status(status, {}) : undefined,
    );
    const r = await w.check();
    if (r.ok) assert.deepEqual(r.value, { outcome: 'unconfirmed' }, String(status));
    assert.deepEqual(
      [w.stored().status, claimed(w)],
      ['open', true],
      `${status}: the claim is kept`,
    );
  }

  // A viewer can't settle it; an editor who isn't the reviewer can.
  w = await unconfirmed();
  w.clock.at = start + 5 * minute;
  assert.deepEqual(await w.check(viewer), {
    ok: false,
    error: 'You need permission to edit this page.',
  });
  assert.ok(claimed(w));
});

test('while an accept is claimed nobody else can decide it, and the list says so on the clock', async () => {
  const w = await world();
  w.a.site.fault(({ method }) => (method === 'PUT' ? Error('no answer') : undefined));
  await w.accept();
  w.a.site.fault(undefined);
  const state = async () => (await w.a.ok(editor, 'list', { pageId })).suggestions[0].state;
  for (const [wait, expected] of [
    [0, 'accepting'],
    [minute, 'accepting'],
    [minute + 1, 'unconfirmed'],
  ]) {
    w.clock.at = start + wait;
    assert.equal(await state(), expected, String(wait));
  }
  const someone = 'Someone else is accepting this suggestion.';
  for (const [who, name] of [
    [editor2, 'decline'],
    [editor2, 'applied'],
    [editor2, 'preview'],
    [viewer, 'withdraw'],
  ])
    assert.deepEqual(
      await w.a.call(who, name, { pageId, payload: { suggestionId: w.id } }),
      { ok: false, error: someone },
      name,
    );
  assert.equal(w.puts().length, 1);
});

test("Accept's confirmation reads only the page and its draft, and answers only what the popup shows", async () => {
  const w = await world();
  const from = w.a.site.calls.length;
  const preview = await w.a.ok(editor, 'preview', { pageId, payload: { suggestionId: w.id } });
  assert.deepEqual(Object.keys(preview).sort(), ['changed', 'previewId', 'unpublished']);
  assert.deepEqual(
    w.a.site.calls.slice(from).map((c) => [c.method, c.path.split('?')[1]]),
    [
      ['GET', 'body-format=atlas_doc_format&include-operations=true'],
      ['GET', 'get-draft=true&body-format=atlas_doc_format'],
    ],
    "no read of the proposer's name: the accept reads it itself",
  );
  // The accept still names the proposer in the version message.
  assert.equal((await w.accept(editor, preview.previewId)).value.outcome, 'accepted');
  assert.equal(w.a.site.versions(pageId).at(-1).message, `Suggested edit by Vera Viewer ${w.ref}`);
});
