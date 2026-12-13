// A small Confluence site for handler tests: pages with version history and a shared draft, who
// may view and edit each, and the five requests the app makes (page in ADF with operations, its
// draft, one version, a user's name, the page update), answered the way Confluence answers them (spec, Verified APIs). Every
// request is made as the account `as(accountId, fn)` runs `fn` for, so concurrent callers stay
// apart. `fault(fn)` lets a test change an answer: return a response, throw, or undefined for the
// normal one; `fn` may also change the site first (a concurrent edit). `after(fn)` replaces the
// answer to a request that did happen (a write answered 500).
import { AsyncLocalStorage } from 'node:async_hooks';

const caller = new AsyncLocalStorage();

export const doc = (...content) => JSON.stringify({ type: 'doc', version: 1, content });
export const p = (...content) => ({ type: 'paragraph', content });
export const t = (text, ...marks) => ({ type: 'text', text, ...(marks.length ? { marks } : {}) });

export function site() {
  const pages = new Map();
  const names = new Map();
  const calls = [];
  let fault;
  let after;
  const json = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => structuredClone(body),
  });
  const current = (page) => page.versions[page.versions.length - 1];
  function answer(path, options) {
    const who = caller.getStore();
    const method = options?.method ?? 'GET';
    const url = new URL(path, 'https://site.test');
    const pageMatch = /^\/wiki\/api\/v2\/pages\/(\d+)$/.exec(url.pathname);
    const versionMatch = /^\/wiki\/api\/v2\/pages\/(\d+)\/versions\/(\d+)$/.exec(url.pathname);
    if (url.pathname === '/wiki/rest/api/user' && method === 'GET') {
      const name = names.get(url.searchParams.get('accountId'));
      return name ? json(200, { displayName: name }) : json(404, {});
    }
    const page = pages.get((pageMatch ?? versionMatch)?.[1]);
    if (!page || !page.viewers.has(who)) return json(404, { message: 'private' });
    const canEdit = page.editors.has(who);
    if (versionMatch && method === 'GET') {
      const v = page.versions.find((x) => x.number === Number(versionMatch[2]));
      return v
        ? json(200, { number: v.number, authorId: v.authorId, message: v.message })
        : json(404, {});
    }
    if (pageMatch && method === 'GET' && url.searchParams.get('get-draft') === 'true') {
      // Measured: every viewer reads the same shared draft, which equals the published body
      // until someone types in the editor and keeps their text until it is published.
      if (url.searchParams.get('body-format') !== 'atlas_doc_format') return json(400, {});
      // Measured: a page nobody has opened in the editor since it was made with its space (a
      // space's home page) has no draft, and this read answers 404 while the page read answers 200.
      if (page.noDraft && page.draft === undefined)
        return json(404, {
          errors: [
            {
              status: 404,
              code: 'NOT_FOUND',
              title: `Draft for page with id [${page.id}] not found`,
              detail: null,
            },
          ],
        });
      const v = current(page);
      return json(200, {
        id: page.id,
        title: page.title,
        status: 'draft',
        version: { number: 1 },
        body: {
          atlas_doc_format: { representation: 'atlas_doc_format', value: page.draft ?? v.body },
        },
      });
    }
    if (pageMatch && method === 'GET') {
      if (
        url.searchParams.get('body-format') !== 'atlas_doc_format' ||
        url.searchParams.get('include-operations') !== 'true'
      )
        return json(400, {});
      const v = current(page);
      return json(200, {
        id: page.id,
        spaceId: page.spaceId,
        title: page.title,
        status: page.status,
        ...(page.subtype ? { subtype: page.subtype } : {}),
        version: { number: v.number, message: v.message, authorId: v.authorId },
        body: { atlas_doc_format: { representation: 'atlas_doc_format', value: v.body } },
        operations: {
          results: [
            { operation: 'read', targetType: 'page' },
            ...(canEdit ? [{ operation: 'update', targetType: 'page' }] : []),
          ],
        },
      });
    }
    if (pageMatch && method === 'PUT') {
      if (!canEdit) return json(403, {});
      const body = JSON.parse(options.body);
      if (page.approval) return json(409, {});
      if (body.version?.number !== current(page).number + 1) return json(409, {});
      if (body.body?.representation !== 'atlas_doc_format' || body.title !== page.title)
        return json(400, {});
      JSON.parse(body.body.value);
      page.versions.push({
        number: body.version.number,
        body: body.body.value,
        authorId: who,
        message: body.version.message ?? '',
      });
      return json(200, { id: page.id, version: { number: body.version.number } });
    }
    return json(400, {});
  }
  const requestConfluence = async (path, options) => {
    const method = options?.method ?? 'GET';
    calls.push({
      as: caller.getStore(),
      path,
      method,
      ...(method === 'PUT' ? { version: JSON.parse(options.body).version?.number } : {}),
    });
    // Lets other calls run between requests, as the network does.
    await new Promise((r) => setImmediate(r));
    const faulted = fault ? await fault({ path, method, options }) : undefined;
    if (faulted instanceof Error) throw faulted;
    if (faulted) return faulted;
    const response = answer(path, options);
    return after ? after({ path, method }, response) : response;
  };
  return {
    calls,
    api: { asUser: () => ({ requestConfluence }), asApp: () => Error('Unexpected asApp') },
    route: (strings, ...values) =>
      strings.reduce(
        (out, part, i) =>
          out + part + (i < values.length ? encodeURIComponent(String(values[i])) : ''),
        '',
      ),
    /** Adds a page; `body` is the first version's ADF string. */
    page(id, body, { viewers = [], editors = [], spaceId = '42', title = `Page ${id}` } = {}) {
      const page = {
        id,
        spaceId,
        title,
        status: 'current',
        subtype: null,
        approval: false,
        viewers: new Set([...viewers, ...editors]),
        editors: new Set(editors),
        versions: [{ number: 1, body, authorId: editors[0] ?? 'author', message: '' }],
      };
      pages.set(id, page);
      return page;
    },
    /** Writes a new version as someone else, as an editor in Confluence does. */
    edit(id, body, authorId = 'other-editor', message = '') {
      const page = pages.get(id);
      page.versions.push({ number: current(page).number + 1, body, authorId, message });
    },
    /** The page has never been opened in the editor, so it has no draft (a space's home page). */
    noDraft(id) {
      pages.get(id).noDraft = true;
    },
    /** A restriction now hides the page from `accountId`. */
    forbid(id, accountId) {
      pages.get(id).viewers.delete(accountId);
      pages.get(id).editors.delete(accountId);
    },
    /** Someone types in the editor without publishing: the shared draft holds `body`. */
    draft(id, body) {
      pages.get(id).draft = body;
    },
    body: (id) => current(pages.get(id)).body,
    version: (id) => current(pages.get(id)).number,
    versions: (id) => pages.get(id).versions,
    name: (accountId, displayName) => names.set(accountId, displayName),
    fault: (fn) => {
      fault = fn;
    },
    /** Replaces the answer to a request that happened: `fn(request, response)`. */
    after: (fn) => {
      after = fn;
    },
    as: (accountId, fn) => caller.run(accountId, fn),
    status: json,
  };
}
