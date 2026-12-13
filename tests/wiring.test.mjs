// The deployed entry point, src/index.ts, with the
// real @forge/resolver dispatch, the real @forge/api and the real @forge/kvs over a fake Forge
// runtime. It pins what the other tests cannot, because they inject `appContext`, a hand-made
// Resolver and the SDK doubles: that the manifest's three handlers exist, that the license
// checked is the one Forge reports for each invocation, that Confluence is called as the user
// and the store and the privacy report as the app, that the real kvs builders produce requests
// the store accepts (conditional transaction on `rev`, TTL, indexes), and that both scheduled
// triggers run without a license.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { licenseStates } from './support/license-states.mjs';
import { runtime } from './support/forge-runtime.mjs';
import { doc, p, t } from './support/site.mjs';

const manifest = parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
const licensed = { environmentType: 'PRODUCTION', license: { active: true } };
const unlicensed = { environmentType: 'PRODUCTION', license: { active: false } };
const refusal = /has no active subscription on this site/;
const types = { menu: 'confluence:contextMenu', byline: 'confluence:contentBylineItem' };

// The runtime exists before the module loads, as in Forge.
let reportedClosed = [];
const rt = runtime({
  reported: (accounts) =>
    reportedClosed.filter((c) => accounts.some((a) => a.accountId === c.accountId)),
});
rt.state.app = licensed;
const entry = await import('../src/index.ts');
rt.site.page('1001', doc(p(t('The report is due on Friday.'))), {
  viewers: ['viewer-1'],
  editors: ['editor-1'],
});
rt.site.name('viewer-1', 'Vera Viewer');

/** One invocation as Forge delivers it: the call, the trusted context, the principal. */
async function invoke(
  app,
  accountId,
  functionKey,
  payload,
  { module = ['locate', 'submit'].includes(functionKey) ? 'menu' : 'byline', selectedText } = {},
) {
  rt.state.app = app;
  rt.state.account = accountId;
  const from = rt.requests.length;
  const result = await entry.handler(
    {
      call: { functionKey, payload },
      context: {
        extension: {
          type: types[module],
          content: { id: '1001', type: 'page' },
          ...(selectedText ? { selectedText } : {}),
        },
      },
    },
    { principal: { accountId } },
  );
  return { result, requests: rt.requests.slice(from) };
}

test('the manifest names three functions the entry point exports, on the right triggers', () => {
  const handlers = Object.fromEntries(manifest.modules.function.map((f) => [f.key, f.handler]));
  for (const [key, handler] of Object.entries(handlers)) {
    const [file, name] = handler.split('.');
    assert.equal(file, 'index', key);
    assert.equal(typeof entry[name], 'function', `src/index.ts exports no ${name}`);
  }
  assert.deepEqual(handlers, {
    resolver: 'index.handler',
    cleanup: 'index.cleanup',
    'privacy-report': 'index.privacyReport',
  });
  assert.deepEqual(
    manifest.modules.scheduledTrigger.map((s) => [s.key, s.function, s.interval]),
    [
      ['suggested-edits-cleanup', 'cleanup', 'day'],
      ['suggested-edits-privacy', 'privacy-report', 'week'],
    ],
  );
  const timeouts = Object.fromEntries(
    manifest.modules.function.map((f) => [f.key, f.timeoutSeconds]),
  );
  assert.ok(timeouts.cleanup >= 300, 'the cleanup budget is 240 s; the default 25 s would cut it');
  assert.equal(manifest.app.licensing.enabled, true);
  assert.deepEqual([...manifest.permissions.scopes].sort(), [
    'read:confluence-user',
    'read:page:confluence',
    'report:personal-data',
    'storage:app',
    'write:page:confluence',
  ]);
  assert.equal(manifest.permissions.external, undefined, 'no egress');
  const [menu] = manifest.modules['confluence:contextMenu'];
  const [byline] = manifest.modules['confluence:contentBylineItem'];
  assert.deepEqual(
    [menu.key, menu.resource, menu.resolver.function],
    ['suggested-edits-menu', 'menu', 'resolver'],
  );
  assert.deepEqual(
    [byline.key, byline.resource, byline.resolver.function, byline.title],
    ['suggested-edits-byline', 'byline', 'resolver', 'Suggestions'],
  );
  assert.equal(byline.dynamicProperties, undefined, 'no function call per page view');
  for (const m of [menu, byline]) assert.equal(m.unlicensedAccess, undefined);
});

test('suggest and accept end to end through real dispatch: Confluence as the user, storage as the app, one PUT', async () => {
  const located = await invoke(licensed, 'viewer-1', 'locate', undefined, {
    selectedText: 'due on Friday',
  });
  assert.deepEqual(located.result, {
    ok: true,
    value: {
      selected: 'due on Friday',
      count: 1,
      manual: '',
      choices: [{ before: 'The report is ', after: '.', manual: '' }],
    },
  });
  assert.deepEqual(located.requests, [
    {
      type: 'fpp',
      provider: 'user',
      remote: 'confluence',
      path: '/wiki/api/v2/pages/1001?body-format=atlas_doc_format&include-operations=true',
      method: 'GET',
    },
  ]);
  const submitted = await invoke(
    licensed,
    'viewer-1',
    'submit',
    { count: 1, occurrence: 0, replacement: 'due on Monday', reason: '' },
    { selectedText: 'due on Friday' },
  );
  assert.equal(submitted.result.ok, true, JSON.stringify(submitted.result));
  const id = submitted.result.value.id;
  // The real kvs sent what the store accepts: the empty reason absent, both rows written.
  assert.deepEqual(rt.storage.keys('account'), ['viewer-1']);
  assert.equal(rt.storage.values()[0].reason, undefined);
  const listed = await invoke(licensed, 'editor-1', 'list');
  assert.deepEqual(
    listed.result.value.suggestions.map((s) => [s.id, s.state, s.proposer]),
    [[id, 'ready', 'viewer-1']],
  );
  const previewed = await invoke(licensed, 'editor-1', 'preview', { suggestionId: id });
  assert.equal(previewed.result.ok, true, JSON.stringify(previewed.result));
  assert.deepEqual(rt.storage.ttl(previewed.result.value.previewId), {
    value: 10,
    unit: 'MINUTES',
  });
  const accepted = await invoke(licensed, 'editor-1', 'accept', {
    previewId: previewed.result.value.previewId,
  });
  assert.deepEqual(accepted.result, { ok: true, value: { outcome: 'accepted', version: 2 } });
  const all = [located, submitted, listed, previewed, accepted].flatMap((x) => x.requests);
  for (const r of all) {
    if (r.remote === 'confluence') assert.equal(r.provider, 'user', r.path);
    else assert.deepEqual([r.type, r.provider], ['kvs', 'app'], r.path);
  }
  assert.equal(all.filter((r) => r.method === 'PUT').length, 1);
  assert.equal(
    accepted.requests.filter((r) => r.path === '/api/v1/transaction').length,
    2,
    'claim and decision, each conditional',
  );
  const [, v2] = rt.site.versions('1001');
  assert.deepEqual(
    [v2.authorId, v2.message],
    ['editor-1', `Suggested edit by Vera Viewer (ref ${id.slice(0, 8)})`],
  );
  // The second accept loses the conditional write through the real transaction builder.
  const again = await invoke(licensed, 'editor-1', 'accept', {
    previewId: previewed.result.value.previewId,
  });
  assert.equal(again.result.ok, false);
  assert.equal(rt.site.versions('1001').length, 2);
});

test('the license is read from Forge on every invocation, before any request', async () => {
  for (const [state, app, allowed] of licenseStates) {
    const before = rt.state.contextReads;
    const { result, requests } = await invoke(app, 'editor-1', 'list');
    assert.ok(
      rt.state.contextReads > before,
      `${state}: the app context was not read for this call`,
    );
    if (allowed) assert.equal(result.ok, true, state);
    else {
      assert.equal(result.ok, false, state);
      assert.match(result.error, refusal, state);
      assert.deepEqual(requests, [], state);
    }
  }
  // Lapsing between two calls of one warm function is seen at once, and so is renewing.
  assert.equal((await invoke(licensed, 'editor-1', 'list')).result.ok, true);
  assert.match((await invoke(unlicensed, 'editor-1', 'list')).result.error, refusal);
  assert.equal((await invoke(licensed, 'editor-1', 'list')).result.ok, true);
});

test('the account comes from the principal, the page from the context; a payload cannot choose either', async () => {
  const { result, requests } = await invoke(licensed, 'viewer-1', 'list', {
    pageId: '2002',
    accountId: 'editor-1',
  });
  assert.equal(result.value.canUpdate, false);
  assert.match(requests[0].path, /\/pages\/1001\?/);
  const wrong = await invoke(licensed, 'editor-1', 'list', undefined, { module: 'menu' });
  assert.deepEqual(wrong.result, { ok: false, error: 'This action isn’t available here.' });
  assert.deepEqual(wrong.requests, []);
});

test('the daily cleanup runs unlicensed, as the app, and deletes only what expired', async () => {
  const [open] = rt.storage.values().filter((s) => s.status === 'accepted');
  rt.storage.setRaw(open.id, { ...open, expiresAt: '2020-01-01T00:00:00.000Z' });
  const young = {
    ...open,
    id: '99999999-9999-4999-8999-999999999999',
    expiresAt: '2999-01-01T00:00:00.000Z',
  };
  rt.storage.setRaw(young.id, young);
  rt.state.app = unlicensed;
  const from = rt.requests.length;
  assert.equal(await entry.cleanup({}, {}), undefined);
  assert.deepEqual(rt.storage.keys(), [young.id]);
  const made = rt.requests.slice(from);
  assert.ok(
    made.length > 0 && made.every((r) => r.type === 'kvs'),
    'the cleanup calls only the store',
  );
  assert.equal(
    made.filter((r) => r.path === '/api/v1/transaction').length,
    1,
    'one conditional delete',
  );
});

test('the weekly privacy report runs unlicensed, reports as the app and erases a closed account', async () => {
  reportedClosed = [{ accountId: 'viewer-1', status: 'closed' }];
  rt.storage.setRaw('99999999-9999-4999-8999-999999999999', {
    ...rt.storage.values()[0],
    proposer: 'viewer-1',
    decidedBy: 'editor-1',
  });
  rt.state.app = unlicensed;
  const from = rt.requests.length;
  await entry.privacyReport({}, {});
  const report = rt.requests.slice(from).filter((r) => r.path === '/app/report-accounts');
  assert.deepEqual(report, [
    {
      type: 'fpp',
      provider: 'app',
      remote: 'stargate',
      path: '/app/report-accounts',
      method: 'POST',
    },
  ]);
  assert.deepEqual(rt.storage.keys('account'), ['editor-1']);
  const [kept] = rt.storage.values();
  assert.deepEqual([kept.proposer, kept.decidedBy], [undefined, 'editor-1']);
});
