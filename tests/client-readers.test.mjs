// Every answer the real resolvers can produce, at
// the largest sizes the spec allows, is read by the UI's readers without loss: each status, each
// open state, each outcome, an erased proposer, and the longest texts. The existing reader test
// uses hand-written minimal values, so a reader that refuses "withdrawn", "unconfirmed" or a
// 500-character reason passes it, and the popup would show "Connection failed" instead.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';
const client = await import('../src/client.ts');

const viewer = 'v'.repeat(128);
const editor = 'editor-1';
const pageId = '1001';
const start = Date.parse('2026-11-01T10:00:00.000Z');
const lead = 'L'.repeat(60);
const tail = 'T'.repeat(60);
const selected = 's'.repeat(500);
const paragraphs = [
  p(t(`${lead}${selected}${tail}`)),
  p(t('one two three four five six seven eight nine ten.')),
  p(t('Mixed '), t('bold', { type: 'strong' }), t(' text.')),
];
const body = doc(...paragraphs);

async function world() {
  const clock = { at: start };
  const a = app({ now: () => (clock.at += 1000) });
  a.site.page(pageId, body, { viewers: [viewer], editors: [editor] });
  a.site.name(viewer, 'N'.repeat(255));
  const envelope = (who, name, options) => a.call(who, name, { pageId, ...options });
  return { a, clock, envelope };
}
/** Reads the envelope and requires the reader to keep every field of the value. */
function reads(reader, envelope, label) {
  assert.equal(envelope.ok, true, `${label}: ${envelope.error}`);
  let read;
  assert.doesNotThrow(() => (read = reader(envelope)), `${label} is refused by the reader`);
  return read;
}

test('locate and submit answers at the largest sizes', async () => {
  const { envelope } = await world();
  const located = await envelope(viewer, 'locate', { selected });
  assert.deepEqual(reads(client.readLocation, located, 'locate'), located.value);
  assert.deepEqual(
    [located.value.choices[0].before.length, located.value.choices[0].after.length],
    [40, 40],
  );
  for (const sel of ['Mixed bold', 'nine ten.one', 'e']) {
    const where = await envelope(viewer, 'locate', { selected: sel });
    assert.deepEqual(reads(client.readLocation, where, `locate ${sel}`), where.value);
    const sent = await envelope(viewer, 'submit', {
      selected: sel,
      payload: {
        count: where.value.count,
        occurrence: 0,
        replacement: 'r'.repeat(2000),
        reason: 'y'.repeat(500),
      },
    });
    assert.deepEqual(reads(client.readSubmitted, sent, `submit ${sel}`), sent.value);
  }
});

test('every status, state and outcome the service produces is read, with nothing dropped', async () => {
  const { a, clock, envelope } = await world();
  const seen = { status: new Set(), state: new Set(), outcome: new Set() };
  const list = async (who, label) => {
    const r = await envelope(who, 'list');
    const read = reads(client.readList, r, `list (${label})`);
    assert.deepEqual(read, r.value, label);
    for (const s of read.suggestions) {
      seen.status.add(s.status);
      seen.state.add(s.state);
    }
    return read;
  };
  const outcome = (r, label) => {
    const read = reads(client.readOutcome, r, label);
    assert.deepEqual(read, { version: null, ...r.value }, label);
    seen.outcome.add(read.outcome);
  };
  const status = (r, label) => {
    assert.equal(reads(client.readStatus, r, label), r.value.status, label);
  };
  const suggest = async (sel, replacement, more = {}) => {
    const where = await envelope(viewer, 'locate', { selected: sel });
    const r = await envelope(viewer, 'submit', {
      selected: sel,
      payload: {
        count: where.value.count,
        occurrence: 0,
        replacement,
        reason: 'y'.repeat(500),
        ...more,
      },
    });
    return r.value.id;
  };
  const big = await suggest(selected, 'r'.repeat(2000));
  const manual = await suggest('Mixed bold', 'x');
  const declined = await suggest('one', 'x');
  const withdrawn = await suggest('two', 'x');
  const outdated = await suggest('three', 'x');
  await list(editor, 'ready and manual');
  await list(viewer, 'the proposer');

  // Preview and accept of the largest suggestion, with a 255-character display name.
  const preview = await envelope(editor, 'preview', { payload: { suggestionId: big } });
  const shown = reads(client.readPreview, preview, 'preview');
  assert.deepEqual(shown, preview.value);
  // The write is lost: unconfirmed, then accepting, then unconfirmed in the list.
  a.site.fault(({ method }) => (method === 'PUT' ? Error('lost') : undefined));
  outcome(
    await envelope(editor, 'accept', { payload: { previewId: shown.previewId } }),
    'accept unconfirmed',
  );
  a.site.fault(undefined);
  await list(editor, 'accepting');
  clock.at += 120_000;
  await list(editor, 'unconfirmed');
  a.site.fault(({ path }) => (/versions/.test(path) ? a.site.status(404, {}) : undefined));
  a.site.edit(pageId, body);
  outcome(await envelope(editor, 'check', { payload: { suggestionId: big } }), 'check unconfirmed');
  a.site.fault(undefined);
  outcome(await envelope(editor, 'check', { payload: { suggestionId: big } }), 'check not applied');
  outcome(await envelope(editor, 'check', { payload: { suggestionId: big } }), 'check settled');
  await list(editor, 'changed');
  const again = await envelope(editor, 'preview', { payload: { suggestionId: big } });
  assert.deepEqual(reads(client.readPreview, again, 'changed preview'), again.value);
  outcome(
    await envelope(editor, 'accept', { payload: { previewId: again.value.previewId } }),
    'accepted',
  );

  status(
    await envelope(editor, 'decline', {
      payload: { suggestionId: declined, note: 'n'.repeat(500) },
    }),
    'decline',
  );
  status(await envelope(viewer, 'withdraw', { payload: { suggestionId: withdrawn } }), 'withdraw');
  status(await envelope(editor, 'applied', { payload: { suggestionId: manual } }), 'applied');
  a.site.edit(pageId, doc(paragraphs[0], p(t('one two 3 four'))));
  await list(editor, 'outdated');
  const mine = await list(viewer, 'decided');
  assert.equal(mine.suggestions.find((s) => s.id === declined).note.length, 500);
  assert.ok(outdated);

  // The proposer's account closes: the suggestions stay, the ID is gone.
  const { createStore } = await import('../src/integration.ts');
  const store = createStore({
    kvs: a.storage.kvs,
    Sort: a.storage.Sort,
    Filter: a.storage.Filter,
    FilterConditions: a.storage.FilterConditions,
  });
  assert.equal(await store.erase(viewer), true);
  const former = await list(editor, 'former user');
  assert.ok(former.suggestions.length > 0 && former.suggestions.every((s) => s.proposer === null));

  assert.deepEqual([...seen.status].sort(), [
    'accepted',
    'applied',
    'declined',
    'open',
    'withdrawn',
  ]);
  assert.deepEqual([...seen.state].map(String).sort(), [
    'accepting',
    'changed',
    'manual',
    'null',
    'outdated',
    'ready',
    'unconfirmed',
  ]);
  assert.deepEqual([...seen.outcome].sort(), ['accepted', 'not-applied', 'settled', 'unconfirmed']);
});

test('a refusal keeps its text; the readers refuse what the spec bounds exclude', () => {
  for (const reader of Object.values(client).filter((x) => typeof x === 'function'))
    assert.throws(
      () => reader({ ok: false, error: "You can't view this page." }),
      /You can't view this page\./,
    );
  const id = '11111111-1111-4111-8111-111111111111';
  const base = {
    id,
    status: 'open',
    state: 'ready',
    why: '',
    mine: true,
    proposer: 'a',
    createdAt: '2026-11-01T10:00:00.000Z',
    selected: 'x',
    before: '',
    after: '',
    replacement: '',
    reason: '',
    note: '',
    decidedBy: null,
    decidedAt: null,
    appliedVersion: null,
  };
  const list = (more) => ({
    ok: true,
    value: { canUpdate: true, version: 1, suggestions: [{ ...base, ...more }] },
  });
  assert.doesNotThrow(() => client.readList(list({})));
  for (const [name, more] of Object.entries({
    'selected 501': { selected: 'x'.repeat(501) },
    'replacement 2001': { replacement: 'x'.repeat(2001) },
    'reason 501': { reason: 'x'.repeat(501) },
    'note 501': { note: 'x'.repeat(501) },
    'a negative version': { appliedVersion: -1 },
    'an id that is not one': { id: 'x'.repeat(36) },
    'canUpdate missing': null,
  })) {
    const value = list(more ?? {});
    if (!more) delete value.value.canUpdate;
    assert.throws(() => client.readList(value), /Invalid response/, name);
  }
});
