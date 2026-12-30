// What crosses the app's edges: the trusted context it accepts, the exact Confluence requests it
// makes as the user, the errors it shows, and the shapes the UI accepts back.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { confluenceContract } from './support/confluence-contract.mjs';
import { assertEnvelopeReader, assertResolversCalled } from './support/contracts.mjs';
import { memoryEntities } from './support/entities.mjs';
import { app, development } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');
const client = await import('../src/client.ts');

const body = doc(p(t('Hello world.')));
const page = {
  id: '1001',
  spaceId: '42',
  title: 'Synthetic page',
  status: 'current',
  version: { number: 3, message: '', authorId: 'someone' },
  body: { atlas_doc_format: { representation: 'atlas_doc_format', value: body } },
  operations: { results: [{ operation: 'read', targetType: 'page' }] },
};
const menuContext = {
  accountId: 'synthetic-user',
  extension: {
    type: 'confluence:contextMenu',
    content: { id: '1001', type: 'page' },
    selectedText: 'world',
  },
};
function resolvers(sdk, storage = memoryEntities()) {
  return registerResolvers({
    ...sdk,
    kvs: storage.kvs,
    Sort: storage.Sort,
    Filter: storage.Filter,
    FilterConditions: storage.FilterConditions,
    appContext: () => development,
  });
}

test('locate reads the trusted page asUser, in ADF with the caller operations, once', async () => {
  const sdk = confluenceContract({ body: page });
  assert.deepEqual(await resolvers(sdk).locate({ context: menuContext }), {
    ok: true,
    value: {
      selected: 'world',
      count: 1,
      manual: '',
      choices: [{ before: 'Hello ', after: '.', manual: '' }],
    },
  });
  assert.deepEqual(sdk.calls, [
    {
      actor: 'asUser',
      path: '/wiki/api/v2/pages/1001?body-format=atlas_doc_format&include-operations=true',
      method: 'GET',
      headers: { Accept: 'application/json' },
    },
  ]);
  sdk.assertDrained();
});

test('accept writes one PUT: the next version, the same title, ADF, and the reference message', async () => {
  const a = app();
  a.site.page('1001', body, { viewers: ['v'], editors: ['e'] });
  a.site.name('v', 'Vera');
  const { id } = await a.suggest('v', '1001', 'world', 'there');
  const before = a.site.calls.length;
  await a.accept('e', '1001', id);
  const requests = a.site.calls.slice(before).map((c) => `${c.method} ${c.path}`);
  const pageRead =
    'GET /wiki/api/v2/pages/1001?body-format=atlas_doc_format&include-operations=true';
  const draftRead = 'GET /wiki/api/v2/pages/1001?get-draft=true&body-format=atlas_doc_format';
  // Preview: page, draft. Accept: page (before the store), name (before the claim), page and
  // draft again.
  assert.deepEqual(requests, [
    pageRead,
    draftRead,
    pageRead,
    'GET /wiki/rest/api/user?accountId=v',
    pageRead,
    draftRead,
    'PUT /wiki/api/v2/pages/1001',
  ]);
  assert.ok(a.site.calls.slice(before).every((c) => c.as === 'e'));
  assert.equal(a.site.calls.at(-1).version, 2);
});

test('the exact PUT body, the version its answer gives, and a lost answer reported as no answer', async () => {
  const { createConfluence } = await import('../src/integration.ts');
  const recorded = confluenceContract(
    { status: 200, body: { id: '1001', version: { number: 4 } } },
    Error('socket hang up'),
  );
  const confluence = createConfluence({ api: recorded.api, route: recorded.route });
  const target = {
    id: '1001',
    title: 'T',
    status: 'current',
    subtype: null,
    version: 3,
    body,
    canUpdate: true,
  };
  const result = await confluence.update(target, body, 'Suggested edit (ref 12345678)');
  assert.equal(await confluence.update(target, body, 'x'), null);
  recorded.calls.pop();
  assert.deepEqual(result, { status: 200, version: 4 });
  assert.deepEqual(recorded.calls, [
    {
      actor: 'asUser',
      path: '/wiki/api/v2/pages/1001',
      method: 'PUT',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: '1001',
        status: 'current',
        title: 'T',
        body: { representation: 'atlas_doc_format', value: body },
        version: { number: 4, message: 'Suggested edit (ref 12345678)' },
      }),
    },
  ]);
});

test('the space overview names its home page with the type space: read and offered as a page', async () => {
  const sdk = confluenceContract({ body: page });
  const overview = {
    ...menuContext,
    extension: {
      ...menuContext.extension,
      content: { id: '1001', type: 'space', subtype: null },
      space: { key: 'SYN', id: '42' },
    },
  };
  const r = await resolvers(sdk).locate({ context: overview });
  assert.equal(r.ok, true);
  assert.equal(r.value.count, 1);
  assert.deepEqual(
    sdk.calls.map((call) => [call.actor, call.path]),
    [['asUser', '/wiki/api/v2/pages/1001?body-format=atlas_doc_format&include-operations=true']],
  );
});

test('rejects missing identity, other modules, other content and caller-chosen pages before reads', async () => {
  const ext = menuContext.extension;
  for (const [name, request] of [
    ['locate', null],
    ['locate', {}],
    ['locate', { context: { extension: ext } }],
    ['locate', { context: { ...menuContext, accountId: 'bad id!' } }],
    [
      'locate',
      { context: { ...menuContext, extension: { ...ext, content: { id: '../1', type: 'page' } } } },
    ],
    [
      'locate',
      {
        context: {
          ...menuContext,
          extension: { ...ext, content: { id: '1001', type: 'blogpost' } },
        },
      },
    ],
    [
      'locate',
      {
        context: {
          ...menuContext,
          extension: { ...ext, content: { id: '1001', type: 'space', subtype: 'live' } },
        },
      },
    ],
    [
      'locate',
      { context: { ...menuContext, extension: { ...ext, type: 'confluence:contentBylineItem' } } },
    ],
    ['list', { context: menuContext }],
    ['accept', { context: menuContext, payload: { previewId: 'x' } }],
    ['submit', { context: { ...menuContext, extension: { ...ext, type: 'jira:issuePanel' } } }],
  ]) {
    const sdk = confluenceContract();
    const r = await resolvers(sdk)[name](request);
    assert.equal(r.ok, false, `${name} ${JSON.stringify(request)}`);
    assert.equal(sdk.calls.length, 0);
  }
  // A page ID in the payload is ignored: the context names the page.
  const sdk = confluenceContract({ body: page });
  await resolvers(sdk).locate({ context: menuContext, payload: { pageId: '999' } });
  assert.match(sdk.calls[0].path, /pages\/1001\?/);
});

test('every entry point refuses content that is not a page or a space overview, before any read', async () => {
  // Only the exact strings 'page' and 'space' pass: other Confluence types, a missing type, other
  // spellings and non-strings that would read as an allowed type when converted to text.
  const refusedTypes = [
    'blogpost',
    'whiteboard',
    'database',
    'embed',
    'folder',
    'attachment',
    'comment',
    'Page',
    'spaces',
    '',
    undefined,
    null,
    1,
    ['space'],
    ['page'],
    { toString: () => 'page' },
  ];
  const byline = ['list', 'preview', 'accept', 'check', 'decline', 'withdraw', 'applied'];
  for (const name of ['locate', 'submit', ...byline]) {
    const type = byline.includes(name) ? 'confluence:contentBylineItem' : 'confluence:contextMenu';
    for (const contentType of refusedTypes) {
      const content = { id: '1001' };
      if (contentType !== undefined) content.type = contentType;
      const context = { ...menuContext, extension: { ...menuContext.extension, type, content } };
      const sdk = confluenceContract({ body: page });
      const r = await resolvers(sdk)[name]({ context, payload: {} });
      const label = `${name} ${JSON.stringify(contentType)}`;
      assert.deepEqual(r, { ok: false, error: 'Suggestions work on published pages only.' }, label);
      assert.equal(sdk.calls.length, 0, label);
    }
  }
});

const refused = "You can't view this page.";
test('each failure of the page read is reported as its own outcome, without raw details', async () => {
  for (const [response, expected] of [
    [{ status: 401 }, refused],
    [{ status: 403 }, refused],
    [{ status: 404 }, refused],
    [{ status: 429 }, 'Confluence is busy (HTTP 429). Try again later.'],
    [{ status: 503 }, 'Confluence is unavailable (HTTP 503). Try again later.'],
    [{ invalidJson: true }, 'Confluence returned unreadable data.'],
    [Error('PRIVATE'), 'Confluence connection failed. Try again.'],
    [{ body: null }, 'Confluence returned unreadable data.'],
    [{ body: { ...page, id: '1002' } }, 'Confluence returned unreadable data.'],
    [{ body: { ...page, version: {} } }, 'Confluence returned unreadable data.'],
    [{ body: { ...page, operations: undefined } }, 'Confluence returned unreadable data.'],
    [
      { body: { ...page, body: { storage: { value: '<p/>' } } } },
      'Confluence returned unreadable data.',
    ],
  ]) {
    const sdk = confluenceContract(response);
    const result = await resolvers(sdk).locate({ context: menuContext });
    assert.deepEqual(result, { ok: false, error: expected }, JSON.stringify(response));
    assert.equal(sdk.calls.length, 1);
    sdk.assertDrained();
  }
});

test("Forge's missing-access error leaves the resolver so Forge can prompt for access", async () => {
  // Shape from @forge/api: NeedsAuthenticationError sets this name (out/api/errors.js).
  const consent = Object.assign(new Error('Authentication Required'), {
    name: 'NEEDS_AUTHENTICATION_ERR',
  });
  const sdk = confluenceContract(consent);
  await assert.rejects(
    resolvers(sdk).locate({ context: menuContext }),
    (error) => error === consent,
  );
});

test('an unexpected failure is reported without its details', async () => {
  const storage = memoryEntities({ failing: true });
  const sdk = confluenceContract({ body: page });
  const r = await resolvers(sdk, storage).submit({
    context: menuContext,
    payload: { count: 1, occurrence: 0, replacement: 'there' },
  });
  assert.deepEqual(r, { ok: false, error: 'App storage is unavailable. Try again shortly.' });
});

const key = '00000000-0000-4000-8000-000000000001';
test('the UI reads only well-formed envelopes', () => {
  assertEnvelopeReader(
    client.readLocation,
    { selected: 'x', count: 1, manual: '', choices: [{ before: 'a', after: 'b', manual: '' }] },
    { count: -1 },
  );
  assertEnvelopeReader(client.readSubmitted, { id: key, manual: '' }, { id: 'x' });
  const suggestion = {
    id: key,
    status: 'open',
    state: 'ready',
    why: '',
    mine: true,
    proposer: 'acct',
    createdAt: '2026-11-22T00:00:00.000Z',
    selected: 'x',
    before: '',
    after: '',
    replacement: 'y',
    reason: '',
    note: '',
    decidedBy: null,
    decidedAt: null,
    appliedVersion: null,
  };
  assertEnvelopeReader(
    client.readList,
    { canUpdate: true, suggestions: [suggestion] },
    { suggestions: [{ ...suggestion, status: 'lost' }] },
  );
  for (const invalid of [{ state: 'gone' }, { mine: 'yes' }, { proposer: '' }, { replacement: 1 }])
    assert.throws(() =>
      client.readList({
        ok: true,
        value: { canUpdate: true, suggestions: [{ ...suggestion, ...invalid }] },
      }),
    );
  assertEnvelopeReader(
    client.readPreview,
    { previewId: key, changed: false, unpublished: true },
    { changed: 'no' },
  );
  assert.throws(() => client.readPreview({ ok: true, value: { previewId: key, changed: false } }));
  assert.deepEqual(client.readOutcome({ ok: true, value: { outcome: 'not-applied' } }), {
    outcome: 'not-applied',
    version: null,
  });
  assertEnvelopeReader(
    client.readOutcome,
    { outcome: 'accepted', version: 4 },
    { outcome: 'done' },
  );
  assert.equal(client.readStatus({ ok: true, value: { status: 'declined' } }), 'declined');
  assert.throws(() => client.readStatus({ ok: true, value: { status: 'gone' } }));
});

test('every resolver has a UI caller, in its own module', () => {
  const sdk = confluenceContract();
  const names = Object.keys(resolvers(sdk));
  const menu = readFileSync(new URL('../src/menu.tsx', import.meta.url), 'utf8');
  const byline = readFileSync(new URL('../src/byline.tsx', import.meta.url), 'utf8');
  assertResolversCalled(names, [menu, byline]);
  assertResolversCalled(['locate', 'submit'], [menu]);
  assertResolversCalled(
    ['list', 'preview', 'accept', 'check', 'decline', 'withdraw', 'applied'],
    [byline],
  );
});

test('a request with no context, or a context that is not an object, asks the user to sign in', async () => {
  for (const request of [
    null,
    {},
    { context: null },
    { context: 'x' },
    { context: { extension: null } },
  ]) {
    const sdk = confluenceContract();
    assert.deepEqual(
      await resolvers(sdk).locate(request),
      {
        ok: false,
        error: 'Sign in to Confluence to suggest edits.',
      },
      JSON.stringify(request),
    );
  }
});
