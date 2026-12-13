// The readers that guard stored rows, typed text and resolver answers refuse every field on its
// own: a valid value is read, and each single corruption of it is refused. Expected bounds come
// from the spec (Data, Behavior and limits) and Unicode's character classes, not from the code.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';
const model = await import('../src/model.ts');
const client = await import('../src/client.ts');
const { RefusedError, UserError } = await import('../src/shared/confluence.mjs');

const viewer = 'viewer-1';
const editor = 'editor-1';
const pageId = '1001';

/** A row exactly as submit and a claimed accept store it. */
async function storedRows() {
  const a = app({ now: () => Date.parse('2026-11-01T10:00:00.000Z') });
  a.site.page(pageId, doc(p(t('The report is due on Friday.'))), {
    viewers: [viewer],
    editors: [editor],
  });
  const { id } = await a.suggest(viewer, pageId, 'due on Friday', 'due on Monday');
  const open = a.storage.values().find((s) => s.id === id);
  const claimed = {
    ...open,
    claimPreview: '22222222-2222-4222-8222-222222222222',
    claimReviewer: editor,
    claimVersion: 1,
    claimAt: '2026-11-01T10:01:00.000Z',
  };
  return { open, claimed };
}

test('a stored suggestion is refused when any one field is corrupted', async () => {
  const { open, claimed } = await storedRows();
  assert.ok(model.readSuggestion(open), 'the stored row is read');
  assert.ok(model.readSuggestion(claimed), 'the claimed row is read');
  const counts = [
    'baseVersion',
    'occurrence',
    'occurrenceCount',
    'blockIndex',
    'contextMatches',
    'rev',
  ];
  const texts = [
    'proposer',
    'createdAt',
    'before',
    'after',
    'manual',
    'replacement',
    'reason',
    'decidedBy',
    'decidedAt',
    'note',
  ];
  const corruptions = [
    ['id', 'not-a-key'],
    ['pageId', 'page'],
    ['status', 'pending'],
    ['selected', 42],
    ['selected', ''],
    ['appliedVersion', -1],
    ['expiresAt', 42],
    ['expiresAt', 'not a date'],
    ...counts.flatMap((k) => [
      [k, -1],
      [k, 1.5],
    ]),
    ...texts.map((k) => [k, 42]),
  ];
  for (const [field, value] of corruptions)
    assert.equal(model.readSuggestion({ ...open, [field]: value }), undefined, `${field}=${value}`);
  for (const [field, value] of [
    ['claimPreview', 'not-a-key'],
    ['claimReviewer', ''],
    ['claimVersion', -1],
    ['claimAt', 42],
  ])
    assert.equal(
      model.readSuggestion({ ...claimed, [field]: value }),
      undefined,
      `claim ${field}=${value}`,
    );
});

test('typed text: exactly the invisible and direction characters are refused, at each edge', () => {
  const hidden = [0x00, 0x1f, 0x7f, 0x9f, 0x200b, 0x2060, 0xfeff, 0x202a, 0x202e, 0x2066, 0x2069];
  const visible = [0x20, 0x7e, 0xa0, 0x2029, 0x202f, 0x2065, 0x206a, 0x2061, 0x200c, 0xfefe];
  for (const c of hidden)
    assert.equal(model.hasHidden(`a${String.fromCodePoint(c)}b`, false), true, c.toString(16));
  for (const c of visible)
    assert.equal(model.hasHidden(`a${String.fromCodePoint(c)}b`, false), false, c.toString(16));
  for (const c of [0x09, 0x0a, 0x0d]) {
    assert.equal(model.hasHidden(`a${String.fromCodePoint(c)}b`, false), false, c.toString(16));
    assert.equal(model.hasHidden(`a${String.fromCodePoint(c)}b`, true), true, c.toString(16));
  }
});

test('the popup readers refuse a preview or list with any one field wrong', () => {
  const key = '11111111-1111-4111-8111-111111111111';
  const preview = { previewId: key, changed: false, unpublished: false };
  const ok = (value) => ({ ok: true, value });
  assert.deepEqual(client.readPreview(ok(preview)), preview);
  for (const [field, value] of [
    ['previewId', 'x'],
    ['changed', 'no'],
    ['unpublished', 'no'],
  ])
    assert.throws(
      () => client.readPreview(ok({ ...preview, [field]: value })),
      /Invalid response/,
      field,
    );
  assert.throws(() => client.readPreview(ok([preview])), /Invalid response/, 'an array');
  const row = {
    id: key,
    status: 'accepted',
    state: null,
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
    decidedBy: 'b',
    decidedAt: '2026-11-02T10:00:00.000Z',
    appliedVersion: 2,
  };
  const list = (more, top = {}) =>
    ok({ canUpdate: true, suggestions: [{ ...row, ...more }], ...top });
  assert.doesNotThrow(() => client.readList(list({})));
  assert.throws(() => client.readList(list({ decidedBy: '' })), /Invalid response/, 'decidedBy');
  assert.throws(
    () => client.readList(list({}, { canUpdate: 'yes' })),
    /Invalid response/,
    'canUpdate',
  );
});

test("Confluence's answers: each read refuses any one field of the wrong kind", async () => {
  const { createConfluence } = await import('../src/integration.ts');
  const { confluenceContract } = await import('./support/confluence-contract.mjs');
  /** A Confluence client whose only request gets `response` (a body, or an Error to throw). */
  const answering = (response) => {
    const sdk = confluenceContract(
      response instanceof Error ? response : { status: 200, body: response },
    );
    return { sdk, confluence: createConfluence({ api: sdk.api, route: sdk.route }) };
  };
  const unreadable = { message: 'Confluence returned unreadable data.' };
  const body = JSON.stringify(doc(p(t('Hello.'))));
  const page = {
    id: pageId,
    title: 'T',
    status: 'current',
    version: { number: 3 },
    body: { atlas_doc_format: { value: body } },
    operations: { results: [{ operation: 'update', targetType: 'page' }] },
  };
  const read = (value) => answering(value).confluence.page(pageId);
  assert.deepEqual(await read(page), {
    id: pageId,
    title: 'T',
    status: 'current',
    subtype: null,
    version: 3,
    body,
    canUpdate: true,
  });
  // A subtype that is null or empty reads as none; a live doc's names itself.
  assert.equal((await read({ ...page, subtype: null })).subtype, null);
  assert.equal((await read({ ...page, subtype: '' })).subtype, null);
  assert.equal((await read({ ...page, subtype: 'live' })).subtype, 'live');
  for (const [field, value] of [
    ['id', '9'],
    ['title', 42],
    ['status', 42],
    ['subtype', 42],
    ['version', { number: 0 }],
    ['version', { number: '3' }],
    ['version', { number: 1.5 }],
    ['body', {}],
    ['operations', {}],
  ])
    await assert.rejects(read({ ...page, [field]: value }), unreadable, `page ${field}`);

  const draft = (value) => answering(value).confluence.draft(pageId);
  assert.equal(await draft({ id: pageId, body: page.body }), body);
  for (const bad of [null, { id: '9', body: page.body }, { id: pageId, body: null }])
    await assert.rejects(draft(bad), unreadable, `draft ${JSON.stringify(bad)}`);

  const version = (value) => answering(value).confluence.version(pageId, 2);
  const v = { number: 2, authorId: 'a', message: 'm' };
  const { sdk, confluence } = answering(v);
  assert.deepEqual(await confluence.version(pageId, 2), v);
  assert.deepEqual(sdk.calls[0].headers, { Accept: 'application/json' });
  for (const bad of [null, { ...v, number: 3 }, { ...v, authorId: 42 }, { ...v, message: 42 }])
    await assert.rejects(version(bad), unreadable, `version ${JSON.stringify(bad)}`);
  await assert.rejects(version(Error('private socket detail')), {
    message: 'Confluence connection failed. Try again.',
  });

  // A failed version read says what Confluence answered: access refused, busy for as long as its
  // Retry-After says, or unavailable, never one generic text for all.
  const failing = (status, headers) => {
    const failingSdk = confluenceContract({ status, body: {}, headers });
    return createConfluence({ api: failingSdk.api, route: failingSdk.route });
  };
  const failed = (status, headers) => failing(status, headers).version(pageId, 2);
  for (const [status, headers, message, refusal] of [
    [403, {}, 'Confluence refused the request (HTTP 403). Check your Confluence access.', true],
    [
      429,
      { 'Retry-After': '120' },
      'Confluence is busy (HTTP 429). Try again in 2 minutes.',
      false,
    ],
    [429, {}, 'Confluence is busy (HTTP 429). Try again later.', false],
    [503, {}, 'Confluence is unavailable (HTTP 503). Try again later.', false],
  ])
    await assert.rejects(
      failed(status, headers),
      (error) =>
        error instanceof UserError &&
        error.message === message &&
        error instanceof RefusedError === refusal,
      `version ${status}`,
    );
  // A page Confluence won't show, and only that, reads as hidden; a busy site says it is busy.
  const pageFailure = (status, headers) => failing(status, headers).page(pageId);
  await assert.rejects(pageFailure(404), { message: "You can't view this page." });
  await assert.rejects(pageFailure(429, { 'Retry-After': '30' }), {
    message: 'Confluence is busy (HTTP 429). Try again in 1 minute.',
  });

  // A display name is shown only when it is real text of at most 255 characters.
  const name = (value) => answering({ displayName: value }).confluence.displayName('a');
  assert.equal(await name('  Ada  '), 'Ada');
  assert.equal(await name('x'.repeat(255)), 'x'.repeat(255));
  for (const bad of ['   ', 'x'.repeat(256), 42]) assert.equal(await name(bad), null);

  // An accepted write whose answer has no readable version is still a 200, never "no answer".
  const target = { ...(await read(page)) };
  for (const answer of [null, {}, { version: null }, { version: { number: 'x' } }])
    assert.deepEqual(await answering(answer).confluence.update(target, body, 'm'), {
      status: 200,
      version: null,
    });
});
