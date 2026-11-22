import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { confluenceContract } from './support/confluence-contract.mjs';
import { licenseStates } from './support/license-states.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');

const context = { accountId: 'synthetic-user', extension: { space: { id: '42', key: 'TEST' } } };
const space = { id: '42', key: 'TEST', name: 'Synthetic space', type: 'global', status: 'current' };
const refusal = /has no active subscription on this site\. A site administrator can subscribe/;

test('the resolver runs only for a licensed installation, and checks before it reads', async () => {
  for (const [state, app, allowed] of licenseStates) {
    const sdk = confluenceContract({ body: space });
    const result = await registerResolvers({
      ...sdk,
      appContext: () => structuredClone(app),
    }).load({ context, payload: {} });
    if (allowed) assert.equal(result.ok, true, state);
    else {
      assert.equal(result.ok, false, state);
      assert.match(result.error, refusal, state);
      assert.equal(sdk.calls.length, 0, state);
    }
  }
});
