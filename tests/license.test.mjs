import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { licenseStates } from './support/license-states.mjs';
import { app } from './support/app.mjs';
import { doc, p, t } from './support/site.mjs';

const refusal = /has no active subscription on this site\. A site administrator can subscribe/;
const payloads = {
  locate: undefined,
  submit: { count: 1, occurrence: 0, replacement: 'there' },
  list: undefined,
  preview: { suggestionId: '00000000-0000-4000-8000-000000000001' },
  accept: { previewId: '00000000-0000-4000-8000-000000000001' },
  check: { suggestionId: '00000000-0000-4000-8000-000000000001' },
  decline: { suggestionId: '00000000-0000-4000-8000-000000000001' },
  withdraw: { suggestionId: '00000000-0000-4000-8000-000000000001' },
  applied: { suggestionId: '00000000-0000-4000-8000-000000000001' },
};

test('every resolver runs only for a licensed installation, and checks before it reads', async () => {
  for (const [state, license, allowed] of licenseStates) {
    const a = app({ appContext: () => structuredClone(license) });
    a.site.page('1001', doc(p(t('Hello world.'))), { viewers: ['v'], editors: ['e'] });
    assert.deepEqual(Object.keys(a.resolvers).sort(), Object.keys(payloads).sort());
    for (const [name, payload] of Object.entries(payloads)) {
      const result = await a.call('e', name, { pageId: '1001', selected: 'world', payload });
      if (allowed) assert.doesNotMatch(result.error ?? '', refusal, `${state} ${name}`);
      else {
        assert.equal(result.ok, false, `${state} ${name}`);
        assert.match(result.error, refusal, `${state} ${name}`);
      }
    }
    if (!allowed) {
      assert.equal(a.site.calls.length, 0, state);
      assert.equal(a.storage.calls.length, 0, state);
    }
  }
});
