import type { FetchAPI } from '@forge/api';
import type {
  kvs as forgeKvs,
  Sort as ForgeSort,
  Filter as ForgeFilter,
  FilterConditions as ForgeFilterConditions,
} from '@forge/kvs';
import type { privacy as forgePrivacy } from '@forge/api';
import {
  RefusedError,
  UserError,
  confluenceFailure,
  confluenceReader,
} from './shared/confluence.mjs';
import { needsConsent } from './shared/resolver.mjs';
import { isRecord } from './shared/response.mjs';
import {
  isAccountId,
  readSuggestion,
  storedForm,
  withClaim,
  type Account,
  type Preview,
  type Suggestion,
} from './model';

export interface ConfluenceDeps {
  api: Pick<FetchAPI, 'asUser'>;
  route: typeof import('@forge/api').route;
}

export interface StoreDeps {
  kvs: Pick<typeof forgeKvs, 'entity' | 'transact'>;
  Sort: typeof ForgeSort;
  Filter: typeof ForgeFilter;
  FilterConditions: Pick<typeof ForgeFilterConditions, 'equalTo'>;
}

export interface PrivacyDeps {
  privacy: Pick<typeof forgePrivacy, 'reportPersonalData'>;
}

/** A page as the caller can read it now. */
export interface Page {
  id: string;
  title: string;
  status: string;
  /** Set for live docs. */
  subtype: string | null;
  version: number;
  /** The ADF body as Confluence sent it. */
  body: string;
  /** Whether Confluence says the caller may update the page. */
  canUpdate: boolean;
}

/** One version of a page. */
export interface Version {
  number: number;
  authorId: string;
  message: string;
}

const unreadable = () => new UserError('Confluence returned unreadable data.');
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** The answer to the page update, or null when no answer came. */
/** Confluence's status, and on success the version number its answer gives (null if none). */
export type UpdateResult = { status: number; version: number | null } | null;

// Tests substitute the SDK below this boundary, so these exact requests are verified.
export function createConfluence({ api, route }: ConfluenceDeps) {
  const read = confluenceReader(api);
  return {
    /** The page in ADF with the caller's operations on it. A malformed answer fails the read. */
    async page(id: string): Promise<Page> {
      let value: unknown;
      try {
        value = await read(
          route`/wiki/api/v2/pages/${id}?body-format=atlas_doc_format&include-operations=true`,
        );
      } catch (error) {
        // Confluence answers 404 for a page the caller can't see (Confluence API notes).
        if (error instanceof RefusedError) throw new UserError("You can't view this page.");
        throw error;
      }
      const body =
        isRecord(value) && isRecord(value.body) && isRecord(value.body.atlas_doc_format)
          ? value.body.atlas_doc_format.value
          : undefined;
      const operations =
        isRecord(value) && isRecord(value.operations) ? value.operations.results : undefined;
      if (
        !isRecord(value) ||
        value.id !== id ||
        typeof value.title !== 'string' ||
        typeof value.status !== 'string' ||
        !(
          value.subtype === undefined ||
          value.subtype === null ||
          typeof value.subtype === 'string'
        ) ||
        !isRecord(value.version) ||
        !count(value.version.number) ||
        typeof body !== 'string' ||
        !Array.isArray(operations)
      )
        throw unreadable();
      return {
        id,
        title: value.title,
        status: value.status,
        subtype: typeof value.subtype === 'string' && value.subtype ? value.subtype : null,
        version: value.version.number,
        body,
        canUpdate: operations.some(
          (o) => isRecord(o) && o.operation === 'update' && o.targetType === 'page',
        ),
      };
    },
    /**
     * The page's shared editor draft in ADF, as the caller reads it. Measured: it equals the
     * published body until someone types in the editor, and keeps their unpublished text, even
     * after they leave, until it is published. Null when the page has none: measured, a page nobody
     * has opened in the editor since it was made with its space (a space's home page) answers 404
     * here while the page read just before answers 200. Any other failure throws.
     */
    async draft(id: string): Promise<string | null> {
      let response;
      try {
        response = await api
          .asUser()
          .requestConfluence(
            route`/wiki/api/v2/pages/${id}?get-draft=true&body-format=atlas_doc_format`,
            { method: 'GET', headers: { Accept: 'application/json' } },
          );
      } catch (error) {
        if (needsConsent(error)) throw error;
        throw new UserError('Confluence connection failed. Try again.');
      }
      // A hidden page answers 404 too: the caller reads the page again before trusting this null.
      if (response.status === 404) return null;
      if (!response.ok) {
        const failure = confluenceFailure(response.status, response.headers?.get?.('Retry-After'));
        if (failure instanceof RefusedError) throw new UserError("You can't view this page.");
        throw failure;
      }
      let value: unknown;
      try {
        value = await response.json();
      } catch {
        throw unreadable();
      }
      const body =
        isRecord(value) && isRecord(value.body) && isRecord(value.body.atlas_doc_format)
          ? value.body.atlas_doc_format.value
          : undefined;
      if (!isRecord(value) || value.id !== id || typeof body !== 'string') throw unreadable();
      return body;
    },
    /**
     * One version of the page, or null when Confluence has none by that number for the caller.
     * Any other failure throws.
     */
    async version(id: string, number: number): Promise<Version | null> {
      let response;
      try {
        response = await api
          .asUser()
          .requestConfluence(route`/wiki/api/v2/pages/${id}/versions/${number}`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
          });
      } catch (error) {
        if (needsConsent(error)) throw error;
        throw new UserError('Confluence connection failed. Try again.');
      }
      if (response.status === 404) return null;
      if (!response.ok)
        throw confluenceFailure(response.status, response.headers?.get?.('Retry-After'));
      let value: unknown;
      try {
        value = await response.json();
      } catch {
        throw unreadable();
      }
      if (
        !isRecord(value) ||
        value.number !== number ||
        typeof value.authorId !== 'string' ||
        typeof value.message !== 'string'
      )
        throw unreadable();
      return { number, authorId: value.authorId, message: value.message };
    },
    /** The account's display name as the caller may see it, or null. Never fails. */
    async displayName(accountId: string): Promise<string | null> {
      try {
        const value = await read(route`/wiki/rest/api/user?accountId=${accountId}`);
        const name = isRecord(value) ? value.displayName : undefined;
        return typeof name === 'string' && name.trim() && name.length <= 255 ? name.trim() : null;
      } catch (error) {
        if (needsConsent(error)) throw error;
        return null;
      }
    },
    /**
     * Writes the page's next version, once. Returns Confluence's status, or null when no answer
     * came (the write may or may not have happened). Never retried.
     */
    async update(page: Page, body: string, message: string): Promise<UpdateResult> {
      try {
        const response = await api
          .asUser()
          .requestConfluence(route`/wiki/api/v2/pages/${page.id}`, {
            method: 'PUT',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: page.id,
              status: 'current',
              title: page.title,
              body: { representation: 'atlas_doc_format', value: body },
              version: { number: page.version + 1, message },
            }),
          });
        if (!response.ok) return { status: response.status, version: null };
        let value: unknown;
        try {
          value = await response.json();
        } catch {
          value = undefined;
        }
        const version =
          isRecord(value) && isRecord(value.version) && Number.isInteger(value.version.number)
            ? (value.version.number as number)
            : null;
        return { status: response.status, version };
      } catch (error) {
        if (needsConsent(error)) throw error;
        return null;
      }
    },
  };
}

/** App storage failed: nothing is known to have changed in it. */
class StorageUnavailable extends UserError {
  constructor() {
    super('App storage is unavailable. Try again shortly.');
  }
}

async function stored<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch {
    throw new StorageUnavailable();
  }
}

// Custom Entity Store returns at most 100 entities per query.
const queryPage = 100;
// A preview expires after this long (checked in code: Forge deletes an expired row within 48 hours
// and may still return it until then).
export const previewMinutes = 10;
// An erasure rewrites at most this many store pages before leaving the rest for next week.
const rounds = 20;

// An account stored or refreshed less than this long ago is kept even when no suggestion names it
// yet: the index can lag behind the write that names it.
const accountGraceMs = 86_400_000;

export function createStore({
  kvs,
  Sort,
  Filter,
  FilterConditions,
  now = Date.now,
}: StoreDeps & {
  /** The clock, in milliseconds; tests inject one. */
  now?: () => number;
}) {
  const suggestions = () => kvs.entity<Suggestion>('suggestion');
  const previews = () => kvs.entity<Preview>('preview');
  const accounts = () => kvs.entity<Account>('account');
  async function query(
    index:
      | 'by-page-status'
      | 'by-page-proposer'
      | 'by-proposer'
      | 'by-decider'
      | 'by-claim-reviewer'
      | 'by-expiry',
    partition: string[],
    order: 'ASC' | 'DESC',
    limit = queryPage,
  ) {
    const page = await stored(() =>
      suggestions()
        .query()
        .index(index, partition.length ? { partition } : undefined)
        .sort(order === 'ASC' ? Sort.ASC : Sort.DESC)
        .limit(limit)
        .getMany(),
    );
    return page.results
      .map((r) => readSuggestion(r.value))
      .filter((s): s is Suggestion => s !== undefined);
  }
  /**
   * Registers an account for the weekly personal data report before its ID is stored anywhere,
   * and refreshes a registration older than a day, so `forget` never removes an account a new
   * write is about to name.
   */
  async function register(accountId: string) {
    if (!isAccountId(accountId)) return;
    const known = await stored(() => accounts().get(accountId));
    if (known && now() - Date.parse(known.since) < accountGraceMs) return;
    await stored(() =>
      accounts().set(accountId, { accountId, since: new Date(now()).toISOString() }),
    );
  }
  /**
   * Writes `next` only if the stored suggestion still has `next.rev - 1`: one transaction, so of
   * two concurrent changes exactly one lands. Returns false when the condition failed (someone
   * else changed it first); throws when storage failed and nothing changed.
   */
  async function swap(next: Suggestion) {
    try {
      await kvs
        .transact()
        .set(next.id, storedForm(next) as Suggestion, {
          entityName: 'suggestion',
          conditions: new Filter<Suggestion>().and('rev', FilterConditions.equalTo(next.rev - 1)),
        })
        .execute();
      return true;
    } catch {
      // A failed condition and an outage look alike here: the record says which.
      const latest = await stored(() => suggestions().get(next.id));
      // Deleted meanwhile, by the retention cleanup.
      if (latest === undefined) throw new UserError('This suggestion no longer exists.');
      const read = readSuggestion(latest);
      // The write landed and only its answer was lost.
      if (read && (Object.keys(next) as (keyof Suggestion)[]).every((k) => read[k] === next[k]))
        return true;
      if (read?.rev !== next.rev - 1) return false;
      throw new StorageUnavailable();
    }
  }
  return {
    register,
    swap,
    /**
     * Stores a new suggestion, never over another: a first try still under way when its retry was
     * stored would otherwise replace it. Returns the one already stored under the ID, if any (this
     * very one when only the answer was lost).
     */
    async create(suggestion: Suggestion) {
      await register(suggestion.proposer);
      try {
        await suggestions().set(suggestion.id, storedForm(suggestion) as Suggestion, {
          keyPolicy: 'FAIL_IF_EXISTS',
        });
        return undefined;
      } catch {
        // A key already there and an outage look alike here: the record says which.
        const kept = readSuggestion(await stored(() => suggestions().get(suggestion.id)));
        if (!kept) throw new StorageUnavailable();
        return kept;
      }
    },
    get: async (id: string) => readSuggestion(await stored(() => suggestions().get(id))),
    /** The page's open suggestions, oldest first, up to `limit` (at most 100). */
    open: (pageId: string, limit = queryPage) =>
      query('by-page-status', [pageId, 'open'], 'ASC', limit),
    /** One proposer's suggestions on a page, newest first, up to 100. */
    mine: (pageId: string, proposer: string) =>
      query('by-page-proposer', [pageId, proposer], 'DESC'),
    async savePreview(preview: Preview) {
      await stored(() =>
        previews().set(preview.id, preview, { ttl: { value: previewMinutes, unit: 'MINUTES' } }),
      );
    },
    getPreview: (id: string) => stored(() => previews().get(id)),
    /** Best effort: an expired preview is deleted by storage anyway, within 48 hours. */
    async dropPreview(id: string) {
      try {
        await previews().delete(id);
      } catch {
        // Expires on its own.
      }
    },
    /**
     * One page of the expiry index as stored, earliest first (latest with `DESC`): each row's key
     * and raw `expiresAt`, read or not, so the cleanup reaches rows the reader rejects. Up to
     * `limit` rows (at most 100); the index can lag.
     */
    async expiring(limit: number, cursor?: string, order: 'ASC' | 'DESC' = 'ASC') {
      let builder = suggestions()
        .query()
        .index('by-expiry')
        .sort(order === 'ASC' ? Sort.ASC : Sort.DESC)
        .limit(limit);
      if (cursor) builder = builder.cursor(cursor);
      const page = await stored(() => builder.getMany());
      return {
        rows: page.results.map((r) => ({
          id: r.key,
          expiresAt: typeof r.value.expiresAt === 'string' ? r.value.expiresAt : '',
        })),
        cursor: page.nextCursor,
      };
    },
    /** Deletes a row the reader rejects, whatever it holds; a missing one is already gone. */
    async drop(id: string) {
      await stored(() => suggestions().delete(id));
    },
    /**
     * Deletes the suggestion only while it is still at the revision read, and says whether it is
     * gone; false when someone changed it first. Throws when storage failed.
     */
    async remove(s: Suggestion) {
      try {
        await kvs
          .transact()
          .delete(s.id, {
            entityName: 'suggestion',
            conditions: new Filter<Suggestion>().and('rev', FilterConditions.equalTo(s.rev)),
          })
          .execute();
        return true;
      } catch {
        const latest = await stored(() => suggestions().get(s.id));
        if (latest === undefined) return true;
        if (readSuggestion(latest)?.rev !== s.rev) return false;
        throw new StorageUnavailable();
      }
    },
    /** One store page of the stored accounts, oldest first. */
    async accounts(cursor?: string) {
      let builder = accounts().query().index('by-since').sort(Sort.ASC).limit(queryPage);
      if (cursor) builder = builder.cursor(cursor);
      const page = await stored(() => builder.getMany());
      return {
        accounts: page.results.map((r) => r.value).filter((a) => isAccountId(a.accountId)),
        cursor: page.nextCursor,
      };
    },
    /**
     * Removes a closed account's ID from every suggestion that names it as proposer, decider or
     * the reviewer of an accept in progress (that claim is released: the account can't settle it
     * any more), then the account itself, and says whether it finished. The suggestions and their
     * text stay. Each is rewritten through `swap`, so a concurrent change wins and the next round
     * retries. Previews also name their reviewer; they expire after 10 minutes and storage deletes
     * them within 48 hours.
     */
    async erase(accountId: string) {
      const names = (s: Suggestion) =>
        s.proposer === accountId || s.decidedBy === accountId || s.claimReviewer === accountId;
      for (let round = 0; round < rounds; round++) {
        const named = [
          ...(await query('by-proposer', [accountId], 'ASC')),
          ...(await query('by-decider', [accountId], 'ASC')),
          ...(await query('by-claim-reviewer', [accountId], 'ASC')),
        ].filter(names);
        if (!named.length) {
          await stored(() => accounts().delete(accountId));
          return true;
        }
        let changed = 0;
        for (const found of named) {
          const current = readSuggestion(await stored(() => suggestions().get(found.id)));
          if (!current || !names(current)) continue;
          const next = {
            ...(current.claimReviewer === accountId ? withClaim(current, null) : current),
            proposer: current.proposer === accountId ? '' : current.proposer,
            decidedBy: current.decidedBy === accountId ? '' : current.decidedBy,
            rev: current.rev + 1,
          };
          if (await swap(next)) changed++;
        }
        // The index can still list rewritten records for a while.
        if (!changed) return false;
      }
      return false;
    },
    /**
     * Removes an account no suggestion names any more (its suggestions were deleted), so its ID
     * is neither kept nor reported. Only a registration older than a day, and only while it is
     * the one read: a registration refreshed meanwhile (a new suggestion or decision) keeps it.
     * Says whether it was removed.
     */
    async forget(account: Account) {
      if (!(now() - Date.parse(account.since) >= accountGraceMs)) return false;
      for (const index of ['by-proposer', 'by-decider', 'by-claim-reviewer'] as const)
        if ((await query(index, [account.accountId], 'ASC', 1)).length) return false;
      try {
        await kvs
          .transact()
          .delete(account.accountId, {
            entityName: 'account',
            conditions: new Filter<Account>().and('since', FilterConditions.equalTo(account.since)),
          })
          .execute();
        return true;
      } catch {
        const current = await stored(() => accounts().get(account.accountId));
        if (current === undefined || current.since !== account.since) return false;
        throw new StorageUnavailable();
      }
    },
  };
}

export type Confluence = ReturnType<typeof createConfluence>;
export type Store = ReturnType<typeof createStore>;
