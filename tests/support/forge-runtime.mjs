// What a test needs to load the deployed entry
// point, src/index.ts, with the real @forge/resolver, @forge/api and @forge/kvs:
// 1. Default-import interop. Forge bundles the function, and the bundler gives
//    `import Resolver from '@forge/resolver'` the package's `exports.default`; plain Node gives
//    the whole CommonJS exports object. The hook applies the bundler's rule to the Forge packages
//    the entry point imports, and nothing else.
// 2. A fake Forge runtime: the two globals the SDKs read, `__forge_runtime__` (getAppContext)
//    and `__forge_fetch__` (product requests, the Custom Entity Store and the personal data
//    reporting API). Product requests go to the plugin's site double as the invoking account;
//    store requests go to the plugin's store double, translated from the wire form the real
//    @forge/kvs sends.
import { registerHooks, createRequire } from 'node:module';
import { memoryEntities } from './entities.mjs';
import { site as newSite } from './site.mjs';

const require = createRequire(import.meta.url);
const bundled = (name) => {
  const names = Object.keys(require(name)).filter(
    (k) => /^[A-Za-z_$][\w$]*$/.test(k) && k !== 'default',
  );
  return `data:text/javascript,${encodeURIComponent(`
    import { createRequire } from 'node:module';
    const m = createRequire(${JSON.stringify(import.meta.url)})(${JSON.stringify(name)});
    export default m && m.__esModule ? m.default : m;
    ${names.map((k) => `export const ${k} = m[${JSON.stringify(k)}];`).join('\n')}
  `)}`;
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      /^@forge\/(resolver|api|kvs)$/.test(specifier) &&
      context.parentURL?.endsWith('/src/index.ts')
    )
      return { url: bundled(specifier), shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const response = (status, body) => {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: { get: () => null },
    json: async () => JSON.parse(text),
    text: async () => text,
  };
};

/**
 * Installs the fake runtime. `state.app` is the app context Forge reports for the current
 * invocation (set it before each call, as Forge does); `state.account` is the invoking account.
 * `requests` lists every outbound request with the actor Forge would use.
 */
export function runtime({
  storage = memoryEntities(),
  site = newSite(),
  reported = /** @type {(accounts: unknown[]) => unknown[]} */ (() => []),
} = {}) {
  const requests = [];
  const state = { app: undefined, account: undefined, contextReads: 0 };
  const appContext = () => {
    state.contextReads++;
    if (!state.app) throw Error('No invocation is running');
    return {
      appId: '00000000-0000-4000-8000-000000000001',
      environmentId: '00000000-0000-4000-8000-000000000002',
      installationId: '00000000-0000-4000-8000-000000000003',
      ...state.app,
    };
  };
  globalThis.__forge_runtime__ = {
    get appContext() {
      return appContext();
    },
    lambdaContext: { getRemainingTimeInMillis: () => 20_000 },
  };
  const conditionsOf = (c) => {
    if (!c) return undefined;
    const filter = new storage.Filter();
    for (const item of c.and ?? []) {
      if (item.condition !== 'EQUAL_TO') throw Error(`Unsupported condition ${item.condition}`);
      filter.and(item.property, storage.FilterConditions.equalTo(item.values[0]));
    }
    return filter;
  };
  async function kvs(path, body) {
    const failure = (e) =>
      response(/condition/.test(e.message) ? 409 : 500, { code: 'ERR', message: 'refused' });
    try {
      if (path === '/api/v1/entity/get') {
        const value = await storage.kvs.entity(body.entityName).get(body.key);
        return value === undefined
          ? response(404, { code: 'KEY_NOT_FOUND', message: 'not found' })
          : response(200, { key: body.key, value });
      }
      if (path === '/api/v1/entity/set') {
        await storage.kvs.entity(body.entityName).set(body.key, body.value, body.options);
        return response(200);
      }
      if (path === '/api/v1/entity/delete') {
        await storage.kvs.entity(body.entityName).delete(body.key);
        return response(200);
      }
      if (path === '/api/v1/entity/query') {
        let q = storage.kvs
          .entity(body.entityName)
          .query()
          .index(body.indexName, body.partition ? { partition: body.partition } : undefined);
        if (body.sort) q = q.sort(body.sort);
        if (body.limit) q = q.limit(body.limit);
        if (body.cursor) q = q.cursor(body.cursor);
        const { results, nextCursor } = await q.getMany();
        return response(200, { data: results, cursor: nextCursor });
      }
      if (path === '/api/v1/transaction') {
        const tx = storage.kvs.transact();
        for (const s of body.set ?? [])
          tx.set(s.key, s.value, {
            entityName: s.entityName,
            conditions: conditionsOf(s.conditions),
          });
        for (const d of body.delete ?? [])
          tx.delete(d.key, { entityName: d.entityName, conditions: conditionsOf(d.conditions) });
        await tx.execute();
        return response(200);
      }
    } catch (e) {
      return failure(/** @type {Error} */ (e));
    }
    throw Error(`Unexpected store request ${path}`);
  }
  globalThis.__forge_fetch__ = async (target, path, init = {}) => {
    const method = init.method ?? 'GET';
    requests.push({
      type: target.type,
      provider: target.provider,
      remote: target.remote,
      path,
      method,
    });
    if (target.type === 'kvs') return kvs(path, JSON.parse(init.body));
    if (target.remote === 'confluence' && target.provider === 'user') {
      const r = await site.as(state.account, () => site.api.asUser().requestConfluence(path, init));
      return {
        ...r,
        statusText: '',
        headers: { get: () => null },
        text: async () => JSON.stringify(await r.json()),
      };
    }
    if (target.remote === 'stargate' && path === '/app/report-accounts')
      return response(200, { accounts: reported(JSON.parse(init.body).accounts) });
    return response(403, { message: 'not this actor' });
  };
  return { requests, state, storage, site };
}
