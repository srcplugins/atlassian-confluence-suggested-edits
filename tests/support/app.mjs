// The app's real resolvers over the site double and the store double, called the way Forge calls
// them: a trusted context naming the account, the module, the page and (for the menu) the
// selection, and the UI's payload.
import { memoryEntities } from './entities.mjs';
import { site as newSite } from './site.mjs';

// Loaded by URL: the hosted type check doesn't compile deployed source.
const { registerResolvers } = await import(new URL('../../src/resolvers.ts', import.meta.url).href);

export const development = { environmentType: 'DEVELOPMENT' };
const types = { menu: 'confluence:contextMenu', byline: 'confluence:contentBylineItem' };

export function app({
  appContext = () => development,
  storage = memoryEntities(),
  site = newSite(),
  now = undefined,
} = {}) {
  class Resolver {
    definitions = {};
    define(name, fn) {
      this.definitions[name] = fn;
    }
    getDefinitions() {
      return this.definitions;
    }
  }
  const resolvers = registerResolvers({
    Resolver,
    appContext,
    now,
    api: site.api,
    route: site.route,
    // The doubles stand in for the SDK's classes and enums.
    kvs: /** @type {any} */ (storage.kvs),
    Sort: /** @type {any} */ (storage.Sort),
    Filter: /** @type {any} */ (storage.Filter),
    FilterConditions: /** @type {any} */ (storage.FilterConditions),
  });
  const context = (accountId, module, pageId, selectedText) => ({
    accountId,
    extension: {
      type: types[module],
      content: { id: pageId, type: 'page' },
      space: { id: '42', key: 'TEST' },
      ...(selectedText === undefined ? {} : { selectedText }),
    },
  });
  /**
   * Calls one resolver as `accountId` and returns its envelope.
   * @param {string} accountId
   * @param {string} name
   * @param {{ pageId?: string, selected?: string, payload?: unknown, module?: string }} [options]
   */
  const call = (accountId, name, { pageId, selected, payload, module } = {}) =>
    site.as(accountId, () =>
      resolvers[name]({
        context: context(
          accountId,
          module ?? (['locate', 'submit'].includes(name) ? 'menu' : 'byline'),
          pageId,
          selected,
        ),
        payload,
      }),
    );
  /**
   * The value of a successful call; fails the test with the error text otherwise.
   * @param {Parameters<typeof call>} args
   * @returns {Promise<any>}
   */
  const ok = async (...args) => {
    const r = await call(...args);
    if (!r.ok) throw Error(`${args[1]} refused: ${r.error}`);
    return r.value;
  };
  /** Suggests `replacement` for `selected` (its `occurrence`) as `accountId`. */
  async function suggest(
    accountId,
    pageId,
    selected,
    replacement,
    { occurrence = 0, reason = '' } = {},
  ) {
    const where = await ok(accountId, 'locate', { pageId, selected });
    return ok(accountId, 'submit', {
      pageId,
      selected,
      payload: { count: where.count, occurrence, replacement, reason },
    });
  }
  /** Previews and accepts suggestion `id` as `accountId`. */
  async function accept(accountId, pageId, id) {
    const preview = await ok(accountId, 'preview', { pageId, payload: { suggestionId: id } });
    return ok(accountId, 'accept', { pageId, payload: { previewId: preview.previewId } });
  }
  return { resolvers, call, ok, suggest, accept, site, storage };
}
