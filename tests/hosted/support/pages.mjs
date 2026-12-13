// A journaled page run for Suggested Edits' journeys: marked pages in the app's fixture space,
// created by the administrator and purged at cleanup. Each page is journaled before the request
// that creates it; restrictions and edits are sent once and never repeated (an uncertain answer
// is settled by a read), and every one is recorded in the journal's checks.
import { randomUUID } from 'node:crypto';
import { FixtureRun, markers } from '@srcplugins/atlassian-forge-test-framework/core';
import {
  confluenceTarget,
  findSpace,
  journalFile,
  pageAdapter,
} from '@srcplugins/atlassian-forge-test-framework/confluence';

const app = 'suggested-edits';

async function accountId(call) {
  const { status, body } = await call('/wiki/rest/api/user/current');
  if (status !== 200 || typeof body?.accountId !== 'string' || body.type !== 'known')
    throw Error('Signed-in account unavailable.');
  return body.accountId;
}

/** The page's current ADF body and version, read as `call`. */
export async function readPage(call, pageId) {
  const { status, body } = await call(`/wiki/api/v2/pages/${pageId}?body-format=atlas_doc_format`);
  if (status !== 200) throw Error(`Page read refused (HTTP ${status}).`);
  return {
    version: body.version.number,
    title: body.title,
    doc: JSON.parse(body.body.atlas_doc_format.value),
  };
}

/** One version of the page as `call` reads it: number, author and message. */
export async function readVersion(call, pageId, number) {
  const { status, body } = await call(`/wiki/api/v2/pages/${pageId}/versions/${number}`);
  if (status === 404) return null;
  if (status !== 200) throw Error(`Version read refused (HTTP ${status}).`);
  return { number: body.number, authorId: body.authorId, message: body.message };
}

/**
 * Opens a page run as the administrator (`admin`), with the member's and the restricted user's
 * REST calls.
 * @param {{ admin: any, member: any, restricted: any }} calls
 */
export async function pageRun({ admin, member, restricted }) {
  const runId = randomUUID();
  const journal = journalFile(runId);
  const space = await findSpace(admin, app);
  if (!space) throw Error('Fixture space missing: run forge-test prepare.');
  const run = FixtureRun.create({
    app,
    site: confluenceTarget().host,
    projectId: space.id,
    save: journal.save,
    adapters: { page: pageAdapter(admin, space, runId) },
    runId,
  });
  const accounts = {
    admin: await accountId(admin),
    member: await accountId(member),
    restricted: await accountId(restricted),
  };
  if (new Set(Object.values(accounts)).size !== 3)
    throw Error('Three distinct Confluence identities required.');
  let count = 0;
  const owned = (pageId) => run.state.resources.some((r) => r.kind === 'page' && r.id === pageId);
  const own = (pageId) => {
    if (!owned(pageId)) throw Error('Only a run page can be changed.');
  };
  /** Sends one restriction once; an uncertain answer is settled by reading it back. */
  async function restrict(pageId, operation, ids) {
    own(pageId);
    const name = `restrict ${operation} ${pageId} to ${ids.length}`;
    run.check(name, 'sending');
    let status;
    try {
      ({ status } = await admin(`/wiki/rest/api/content/${pageId}/restriction`, 'PUT', {
        results: [
          {
            operation,
            restrictions: { user: { results: ids.map((id) => ({ accountId: id })) } },
          },
        ],
      }));
    } catch {
      status = null;
    }
    run.check(name, status);
    if (status === 200) return;
    const current = await admin(
      `/wiki/rest/api/content/${pageId}/restriction/byOperation/${operation}?expand=restrictions.user`,
    );
    const set = new Set((current.body?.restrictions?.user?.results ?? []).map((u) => u.accountId));
    if (!(set.size === ids.length && ids.every((id) => set.has(id))))
      throw Error(`Restriction not applied (HTTP ${status}).`);
  }
  return {
    run,
    space,
    accounts,
    /** A disposable page created by the administrator from storage format. */
    async createPage(name, storage) {
      const marker = markers.runMarker(runId, ++count);
      const entry = await run.create('page', { marker, title: `${marker} ${name}`, body: storage });
      return { id: entry.id, title: entry.expected.title };
    },
    /** Only the administrator and the member may edit; the restricted user still views. */
    viewOnlyForRestricted: (pageId) =>
      restrict(pageId, 'update', [accounts.admin, accounts.member]),
    /** Only the administrator and the member may view (and edit). */
    hideFromRestricted: (pageId) => restrict(pageId, 'read', [accounts.admin, accounts.member]),
    /**
     * Writes the page's next version as the administrator with `change(doc)` applied to its ADF:
     * an edit made in Confluence by someone else. Sent once.
     */
    async edit(pageId, change) {
      own(pageId);
      const page = await readPage(admin, pageId);
      const doc = change(structuredClone(page.doc));
      const name = `edit ${pageId} to version ${page.version + 1}`;
      run.check(name, 'sending');
      let status;
      try {
        ({ status } = await admin(`/wiki/api/v2/pages/${pageId}`, 'PUT', {
          id: pageId,
          status: 'current',
          title: page.title,
          body: { representation: 'atlas_doc_format', value: JSON.stringify(doc) },
          version: { number: page.version + 1, message: 'Edited by the journey' },
        }));
      } catch {
        status = null;
      }
      run.check(name, status);
      if (status === 200) return page.version + 1;
      const now = await readPage(admin, pageId);
      if (now.version !== page.version + 1) throw Error(`Edit not applied (HTTP ${status}).`);
      return now.version;
    },
    /** An inline comment on the `index`-th of `matches` occurrences of `text`, by the administrator. */
    async inlineComment(pageId, text, index, matches) {
      own(pageId);
      const name = `inline comment on ${pageId}`;
      run.check(name, 'sending');
      const { status } = await admin('/wiki/api/v2/inline-comments', 'POST', {
        pageId,
        body: { representation: 'storage', value: '<p>Synthetic comment.</p>' },
        inlineCommentProperties: {
          textSelection: text,
          textSelectionMatchCount: matches,
          textSelectionMatchIndex: index,
        },
      });
      run.check(name, status);
      // Confluence answers 200 or 201 for a created comment.
      if (status !== 200 && status !== 201) throw Error(`Inline comment refused (HTTP ${status}).`);
    },
    cleanup: () => run.cleanup(),
  };
}
