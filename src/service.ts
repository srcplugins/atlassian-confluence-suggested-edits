// What each resolver does (spec, Behavior and limits, Writes). Every request first reads the page
// as the caller, so nothing about a page's suggestions reaches anyone who can't view it now.
import { createHash, randomUUID } from 'node:crypto';
import { UserError } from './shared/confluence.mjs';
import { needsConsent } from './shared/resolver.mjs';
import { isRecord } from './shared/response.mjs';
import { notPublished, updateRefused } from './client';
import {
  blockOf,
  context as around,
  detachesComment,
  elsewhere,
  hash,
  index,
  maxChoices,
  notFoundReason,
  occurrences,
  onlyChanged,
  parseDoc,
  replace,
  sameDocument,
  unreplaceable,
  type Node,
  type Occurrence,
} from './anchor';
import {
  previewMinutes,
  type Confluence,
  type Page,
  type Store,
  type Version,
} from './integration';
import {
  claimOf,
  decision,
  hasHidden,
  isAccountId,
  isId,
  isKey,
  limits,
  openExpiry,
  ref,
  withClaim,
  type Suggestion,
} from './model';
export { UserError };

/** Who is asking about which page, from the resolver's trusted context only. */
export interface Caller {
  accountId: string;
  pageId: string;
  /** The text selected for the menu; empty for the byline. */
  selected: string;
}

/** The trusted caller: account, page and (for the menu) the selection. */
export function caller(context: unknown): Caller {
  const extension = isRecord(context) && isRecord(context.extension) ? context.extension : {};
  const content = isRecord(extension.content) ? extension.content : {};
  if (!isRecord(context) || !isAccountId(context.accountId))
    throw new UserError('Sign in to Confluence to suggest edits.');
  // The space overview shows the space's home page and names it by the page's ID with the type
  // "space"; reading it as a page below still refuses anything that isn't a published page.
  if ((content.type !== 'page' && content.type !== 'space') || content.subtype || !isId(content.id))
    throw new UserError(notPublished);
  const selected = typeof extension.selectedText === 'string' ? extension.selectedText : '';
  return { accountId: context.accountId, pageId: content.id, selected };
}

const published = (page: Page) => {
  if (page.status !== 'current' || page.subtype) throw new UserError(notPublished);
  return page;
};
const unreadable = () => new UserError('Confluence returned unreadable data.');
/**
 * Text the person typed, refused when too long or when it holds characters a reader can't see:
 * control and invisible or direction-changing characters, and for a single line (the
 * replacement, written into the page) line breaks and tabs too.
 */
const text = (value: unknown, max: number, name: string, singleLine = false) => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > max)
    throw new UserError(`${name} can have at most ${max} characters.`);
  if (hasHidden(value, singleLine))
    throw new UserError(
      singleLine
        ? `${name} can't contain line breaks, tabs, or invisible or direction-changing characters.`
        : `${name} can't contain invisible or direction-changing characters.`,
    );
  return value;
};
const tooMany = 'This page has too many open suggestions. Ask an editor to review them.';
const notOpen = 'This suggestion is no longer open.';
const alreadySent =
  "An earlier version of this suggestion was already sent. To change it, withdraw it under Suggestions if it's still open, then suggest the edit again.";
const someoneElse = 'Someone else is accepting this suggestion.';
const changedSincePreview = 'The page changed since you chose Accept. Choose Accept again.';
// The page changed and the suggestion's text with it: Accept can't be chosen again.
const changedAway =
  'The page changed since you chose Accept, and this text with it. Apply it by hand or decline it.';
const textChanged = 'This text changed since the suggestion.';
// An accept takes at most Forge's 25-second resolver limit; a claim older than this is unconfirmed.
const claimSettleMs = 60_000;
// A claim Check again hasn't settled in a day (its next version may be gone from the history) no
// longer blocks a decline, a withdraw or Applied by hand.
const claimStaleMs = 86_400_000;
// A second submit of the same suggestion within this time returns the first.
const duplicateMs = 10_000;

/** The page body read as a document with its runs. */
function parse(page: Page) {
  const doc = parseDoc(page.body);
  if (!doc) throw unreadable();
  return { doc, indexed: index(doc) };
}
type Parsed = ReturnType<typeof parse>;

/**
 * Where a new selection is on the page: its occurrences the app can find (`found`), the places
 * the same text appears that it can't change (`elsewhere`: across a mention or status, or across
 * blocks; the reader may have selected one of those), or why it is manual. `count` is how many
 * choices the proposer is shown: `found` first, then `elsewhere`.
 */
function analyse(page: Page, parsed: Parsed | null, selected: string) {
  if (!parsed)
    return {
      count: 0,
      found: [],
      elsewhere: [],
      manual: 'The page is too large to change automatically.',
    };
  const found = occurrences(parsed.indexed, selected);
  if (!found.length)
    return { count: 0, found, elsewhere: [], manual: notFoundReason(parsed.indexed, selected) };
  const other = elsewhere(parsed.indexed, selected, found);
  const count = found.length + other.length;
  if (count > maxChoices)
    return {
      count,
      found: [],
      elsewhere: [],
      manual: `The text appears more than ${maxChoices} times on the page.`,
    };
  return { count, found, elsewhere: other, manual: '' };
}

/** A suggestion ID from the proposer and their dialog's key: another person's key can't reach it. */
function keyed(accountId: string, key: string) {
  const h = createHash('sha256').update(`${accountId}\n${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const sizedParse = (page: Page) => (page.body.length > limits.body ? null : parse(page));

/** The occurrences with the same text and context as `at`, `at` included. */
function twins(parsed: Parsed, found: Occurrence[], at: Occurrence) {
  const { before, after } = around(parsed.indexed, at);
  return found.filter((o) => {
    const c = around(parsed.indexed, o);
    return c.before === before && c.after === after;
  });
}

/**
 * Where an open suggestion is now (spec, Behavior and limits, At accept): on the version it was
 * made on, its own occurrence with the same context; on a newer one, the one occurrence with the
 * same text and context, in the block at the same position, and only when that text and context
 * were unique at submission (otherwise an identical sentence elsewhere could take its place).
 * Anything else is outdated.
 */
function locate(s: Suggestion, page: Page, parsed: Parsed | null) {
  if (s.manual) return { state: 'manual' as const, reason: s.manual };
  if (!parsed)
    return { state: 'outdated' as const, reason: 'The page is too large to change automatically.' };
  const found = occurrences(parsed.indexed, s.selected);
  const same = (o: Occurrence) => {
    const c = around(parsed.indexed, o);
    return c.before === s.before && c.after === s.after;
  };
  let at: Occurrence | undefined;
  if (page.version === s.baseVersion) {
    const o = found[s.occurrence];
    if (found.length === s.occurrenceCount && o && same(o)) at = o;
  } else if (s.contextMatches === 1) {
    const matching = found.filter(same);
    const [only] = matching;
    if (matching.length === 1 && only && blockOf(parsed.indexed, only) === s.blockIndex) at = only;
  }
  if (!at) return { state: 'outdated' as const, reason: textChanged };
  const blocked = unreplaceable(parsed.doc, parsed.indexed, at);
  if (blocked) return { state: 'outdated' as const, reason: blocked };
  return { state: page.version === s.baseVersion ? ('ready' as const) : ('changed' as const), at };
}

/** The new body for a located suggestion, checked to change nothing but its text. */
function rebuild(s: Suggestion, parsed: Parsed, at: Occurrence) {
  const next: Node = replace(parsed.doc, parsed.indexed, at, s.replacement);
  if (
    !onlyChanged(parsed.doc, next, parsed.indexed, at, s.replacement) ||
    detachesComment(parsed.doc, next)
  )
    throw new UserError("This suggestion can't be applied safely. Apply it by hand.");
  const body = JSON.stringify(next);
  return { body, hash: hash(body) };
}

export function createService({
  confluence,
  store,
  now = Date.now,
}: {
  confluence: Confluence;
  store: Store;
  /** The clock, in milliseconds; tests inject one. */
  now?: () => number;
}) {
  const readPage = async (pageId: string) => published(await confluence.page(pageId));
  const editable = (page: Page) => {
    if (!page.canUpdate) throw new UserError('You need permission to edit this page.');
    return page;
  };
  /** A suggestion on this page, or a refusal that says nothing about other pages. */
  async function suggestionOn(pageId: string, id: unknown) {
    const s = isKey(id) ? await store.get(id) : undefined;
    if (!s || s.pageId !== pageId) throw new UserError('This suggestion no longer exists.');
    return s;
  }
  const claimAge = (s: Suggestion) => now() - Date.parse(claimOf(s)?.at ?? '');
  /** Writes a change of state on condition nobody changed it first. */
  async function change(s: Suggestion, next: Partial<Suggestion>, conflict = notOpen) {
    const updated = { ...s, ...next, rev: s.rev + 1 };
    if (!(await store.swap(updated))) throw new UserError(conflict);
    return updated;
  }
  /** An open suggestion nobody is accepting; with `staleOk`, a day-old claim doesn't count. */
  const decidable = (s: Suggestion, staleOk = false) => {
    if (s.status !== 'open') throw new UserError(notOpen);
    if (claimOf(s) && !(staleOk && claimAge(s) > claimStaleMs)) throw new UserError(someoneElse);
    return s;
  };
  /** A decision, clearing any (stale) claim and the last unconfirmed attempt. */
  const decide = (s: Suggestion, next: Partial<Suggestion>) =>
    change(s, { ...withClaim(s, null), ...next });
  /**
   * Whether `v` is the accept's own write: by its reviewer, its message ending with this
   * suggestion's reference (the end only: a proposer's name could carry another's reference).
   */
  const ours = (v: Version, reviewer: string, s: Suggestion) =>
    v.authorId === reviewer && v.message.endsWith(`(ref ${ref(s.id)})`);
  const acceptedIn = (s: Suggestion, reviewer: string, version: number, conflict = notOpen) =>
    change(
      s,
      {
        ...withClaim(s, null),
        ...decision('accepted', reviewer, now()),
        appliedVersion: version,
      },
      conflict,
    );
  /**
   * Whether the page's draft holds edits nobody has published. Confluence's own save-time
   * differences are not edits (measured), and a page with no draft has none. Someone who lost
   * access since the page read gets the same 404 as a missing draft, so the page is read again
   * first: a refusal there fails as any other.
   */
  async function unpublishedOn(page: Page) {
    const draft = await confluence.draft(page.id);
    if (draft !== null) return !sameDocument(draft, page.body);
    editable(await readPage(page.id));
    return false;
  }
  /**
   * An accept Check again found not applied keeps its reviewer and version as the last attempt:
   * if that write landed later after all, the version after it is the accept's own, and the
   * suggestion is recorded as accepted instead of being offered again. Returns that version.
   */
  async function landedLate(s: Suggestion, page: Page) {
    if (claimOf(s) || !s.claimVersion || page.version <= s.claimVersion) return 0;
    const next = await confluence.version(s.pageId, s.claimVersion + 1);
    if (!next || !ours(next, s.claimReviewer, s)) return 0;
    await acceptedIn(s, s.claimReviewer, next.number);
    return next.number;
  }
  const message = async (s: Suggestion) => {
    const name = s.proposer ? await confluence.displayName(s.proposer) : null;
    return name
      ? `Suggested edit by ${name} (ref ${ref(s.id)})`
      : `Suggested edit (ref ${ref(s.id)})`;
  };
  const view = (s: Suggestion, me: string, state: string | null, why = '') => ({
    id: s.id,
    status: s.status,
    state,
    why,
    mine: s.proposer === me,
    proposer: s.proposer || null,
    createdAt: s.createdAt,
    selected: s.selected,
    before: s.before,
    after: s.after,
    replacement: s.replacement,
    reason: s.reason,
    note: s.note,
    decidedBy: s.decidedBy || null,
    decidedAt: s.decidedAt || null,
    appliedVersion: s.appliedVersion || null,
  });

  return {
    /** The selection menu's first read: where the selected text is, and the choices if repeated. */
    async locate(who: Caller) {
      const selected = who.selected;
      if (!selected.trim()) throw new UserError('Select some text on the page first.');
      if (selected.length > limits.selected)
        throw new UserError(`Select at most ${limits.selected} characters.`);
      const page = await readPage(who.pageId);
      const parsed = sizedParse(page);
      const { count, found, elsewhere: other, manual } = analyse(page, parsed, selected);
      return {
        selected,
        count,
        manual,
        choices:
          parsed && !manual
            ? [
                ...found.map((o) => ({
                  ...around(parsed.indexed, o),
                  manual: unreplaceable(parsed.doc, parsed.indexed, o) ?? '',
                })),
                ...other,
              ]
            : [],
      };
    },

    /** Stores one suggestion as the proposer, after rereading the page. */
    async submit(who: Caller, payload: unknown) {
      const p = isRecord(payload) ? payload : {};
      const selected = who.selected;
      if (!selected.trim()) throw new UserError('Select some text on the page first.');
      if (selected.length > limits.selected)
        throw new UserError(`Select at most ${limits.selected} characters.`);
      const replacement = text(p.replacement, limits.replacement, 'The replacement', true);
      const reason = text(p.reason, limits.reason, 'The reason');
      if (replacement === selected)
        throw new UserError('The replacement is the same as the selected text.');
      const page = await readPage(who.pageId);
      // The dialog's key names the suggestion, so a retry after a lost answer finds the first.
      const id = isKey(p.key) ? keyed(who.accountId, p.key) : randomUUID();
      const earlier = isKey(p.key) ? await store.get(id) : undefined;
      // Changed since an earlier try, which arrived after all: say so, or the change would be lost.
      const resent = (kept: Suggestion, place: unknown) => {
        if (
          kept.selected !== selected ||
          kept.replacement !== replacement ||
          kept.reason !== reason ||
          kept.occurrence !== place
        )
          throw new UserError(alreadySent);
        return { id, manual: kept.manual };
      };
      if (earlier) {
        if (earlier.pageId !== who.pageId || earlier.proposer !== who.accountId)
          throw new UserError('The page changed while you were writing. Select the text again.');
        return resent(earlier, p.occurrence ?? 0);
      }
      const parsed = sizedParse(page);
      const { count, found, elsewhere: other, manual: unfound } = analyse(page, parsed, selected);
      if (p.count !== count)
        throw new UserError('The page changed while you were writing. Select the text again.');
      let occurrence = 0;
      if (!unfound && count > 1) {
        if (
          !Number.isInteger(p.occurrence) ||
          (p.occurrence as number) < 0 ||
          (p.occurrence as number) >= count
        )
          throw new UserError('Choose which occurrence you mean.');
        occurrence = p.occurrence as number;
      }
      // A choice past the ones the app found is text it can't change: manual, with its reason.
      const outside = unfound ? undefined : other[occurrence - found.length];
      const at = unfound || outside ? undefined : found[occurrence];
      let manual =
        unfound ||
        outside?.manual ||
        (parsed && at ? (unreplaceable(parsed.doc, parsed.indexed, at) ?? '') : '');
      if (
        !manual &&
        parsed &&
        at &&
        detachesComment(parsed.doc, replace(parsed.doc, parsed.indexed, at, replacement))
      )
        manual = 'Deleting this text would detach an inline comment.';
      const { before, after } =
        parsed && at ? around(parsed.indexed, at) : (outside ?? { before: '', after: '' });

      // The page holds at most 100 open suggestions, so this reads all of them, each person's too.
      const open = await store.open(who.pageId, limits.openPerPage);
      if (
        open.length >= limits.openPerPage ||
        open.filter((s) => s.proposer === who.accountId).length >= limits.openPerProposer
      )
        throw new UserError(tooMany);
      const mine = await store.mine(who.pageId, who.accountId);
      const made = now();
      const repeat = mine.find(
        (s) =>
          s.status === 'open' &&
          s.selected === selected &&
          s.occurrence === occurrence &&
          s.replacement === replacement &&
          s.reason === reason &&
          made - Date.parse(s.createdAt) < duplicateMs,
      );
      if (repeat) return { id: repeat.id, manual: repeat.manual };

      const suggestion: Suggestion = {
        id,
        pageId: who.pageId,
        status: 'open',
        proposer: who.accountId,
        createdAt: new Date(made).toISOString(),
        baseVersion: page.version,
        selected,
        before,
        after,
        occurrence,
        occurrenceCount: at ? found.length : 0,
        blockIndex: parsed && at ? blockOf(parsed.indexed, at) : 0,
        contextMatches: parsed && at ? twins(parsed, found, at).length : 0,
        manual,
        replacement,
        reason,
        decidedBy: '',
        decidedAt: '',
        note: '',
        appliedVersion: 0,
        claimPreview: '',
        claimReviewer: '',
        claimVersion: 0,
        claimAt: '',
        expiresAt: openExpiry(made),
        rev: 1,
      };
      const kept = await store.create(suggestion);
      return kept ? resent(kept, occurrence) : { id, manual };
    },

    /**
     * The byline popup: editors see every open suggestion, oldest first; everyone sees their own,
     * decided ones newest first after the open ones.
     */
    async list(who: Caller) {
      const page = await readPage(who.pageId);
      const parsed = sizedParse(page);
      const mine = await store.mine(who.pageId, who.accountId);
      // Every open suggestion on the page (at most 100); a non-editor sees their own.
      const all = await store.open(who.pageId);
      const open = page.canUpdate ? all : all.filter((s) => s.proposer === who.accountId);
      const shown = new Set(open.map((s) => s.id));
      const decided = mine.filter((s) => s.status !== 'open' && !shown.has(s.id));
      const claimState = (s: Suggestion) => {
        const age = claimAge(s);
        if (age > claimStaleMs) return 'stuck';
        return age > claimSettleMs ? 'unconfirmed' : 'accepting';
      };
      return {
        canUpdate: page.canUpdate,
        suggestions: [
          ...open.map((s) => {
            if (claimOf(s)) return view(s, who.accountId, claimState(s));
            const where = locate(s, page, parsed);
            return view(s, who.accountId, where.state, 'reason' in where ? where.reason : '');
          }),
          ...decided.map((s) => view(s, who.accountId, null)),
        ],
      };
    },

    /**
     * Step 1 of an accept: the exact change, bound to the reviewer for 10 minutes. The popup shows
     * only the confirmation's buttons, whether the page changed since the suggestion and whether
     * someone has unpublished edits; the change itself is the listed one (`locate` requires the
     * same text and context).
     */
    async preview(who: Caller, payload: unknown) {
      const page = editable(await readPage(who.pageId));
      const s = decidable(
        await suggestionOn(who.pageId, isRecord(payload) ? payload.suggestionId : undefined),
      );
      const late = await landedLate(s, page);
      if (late) throw new UserError(`This suggestion is already in version ${late} of the page.`);
      const parsed = sizedParse(page);
      const where = locate(s, page, parsed);
      if (!parsed || !('at' in where))
        throw new UserError(`${where.reason ?? notOpen} Apply it by hand or decline it.`);
      const built = rebuild(s, parsed, where.at);
      // Publishing can overwrite what someone typed in the editor and hasn't published (measured).
      const unpublished = await unpublishedOn(page);
      const id = randomUUID();
      // The preview, and any claim it leads to, stores the reviewer's ID: report it from now.
      await store.register(who.accountId);
      await store.savePreview({
        id,
        suggestionId: s.id,
        reviewer: who.accountId,
        pageId: page.id,
        version: page.version,
        hash: built.hash,
        unpublished,
        expiresAt: new Date(now() + previewMinutes * 60_000).toISOString(),
      });
      return { previewId: id, changed: where.state === 'changed', unpublished };
    },

    /** Steps 3 to 6 of an accept: claim, recheck, one write, and its outcome. */
    async accept(who: Caller, payload: unknown) {
      // The page first: nothing in the store is read or changed for someone who can't edit it.
      editable(await readPage(who.pageId));
      const previewId = isRecord(payload) ? payload.previewId : undefined;
      const preview = isKey(previewId) ? await store.getPreview(previewId) : undefined;
      if (
        !preview ||
        preview.reviewer !== who.accountId ||
        preview.pageId !== who.pageId ||
        !(Date.parse(preview.expiresAt) > now())
      )
        throw new UserError('This confirmation expired. Choose Accept again.');
      const s = decidable(await suggestionOn(who.pageId, preview.suggestionId));
      // Read before the claim, so a failure here (a consent prompt) leaves nothing claimed.
      const versionMessage = await message(s);
      const claim = {
        key: randomUUID(),
        reviewer: who.accountId,
        version: preview.version,
        at: new Date(now()).toISOString(),
      };
      await store.register(who.accountId);
      const claimed = await change(s, withClaim(s, claim), someoneElse);
      const release = async () => {
        await change(claimed, withClaim(claimed, null), someoneElse);
        await store.dropPreview(preview.id);
      };
      /**
       * Releases the claim after a failure that wrote nothing, then passes the failure on (a
       * consent prompt must leave the function); a release that fails leaves it for Check again.
       */
      const releaseFor = async (error: unknown): Promise<never> => {
        await release().catch(() => undefined);
        throw error;
      };

      let page: Page;
      let built: { body: string; hash: string } | undefined;
      // Why the suggestion can no longer be found on the page as it is now, if it can't.
      let lost: string | undefined;
      // Unpublished edits the preview didn't warn about: the reviewer wasn't shown what they risk.
      let unwarned = false;
      try {
        page = editable(await readPage(who.pageId));
        const parsed = sizedParse(page);
        const where = locate(claimed, page, parsed);
        lost = 'at' in where ? undefined : where.reason;
        built =
          parsed && 'at' in where && page.version === preview.version
            ? rebuild(claimed, parsed, where.at)
            : undefined;
        if (built && built.hash === preview.hash && !preview.unpublished)
          unwarned = await unpublishedOn(page);
      } catch (error) {
        return releaseFor(error);
      }
      if (!built || built.hash !== preview.hash) {
        await release();
        throw new UserError(
          lost === undefined
            ? changedSincePreview
            : lost === textChanged
              ? changedAway
              : `The page changed since you chose Accept. ${lost} Apply it by hand or decline it.`,
        );
      }
      if (unwarned) {
        await release();
        throw new UserError(
          'Someone has started editing this page since you chose Accept. Choose Accept again.',
        );
      }

      const expected = page.version + 1;
      const unconfirmed = { outcome: 'unconfirmed' as const, version: expected };
      let result: Awaited<ReturnType<Confluence['update']>>;
      try {
        result = await confluence.update(page, built.body, versionMessage);
      } catch (error) {
        // Only a consent prompt leaves `update`, and Forge raises it before sending anything.
        return releaseFor(error);
      }
      // Success only with the version the write asked for; anything else Check again settles.
      if (result && result.status >= 200 && result.status < 300 && result.version === expected) {
        await store.dropPreview(preview.id);
        try {
          await acceptedIn(claimed, who.accountId, expected, someoneElse);
          return { outcome: 'accepted' as const, version: expected };
        } catch {
          // The page changed; the claim stays until Check again reads the version.
          return unconfirmed;
        }
      }
      // A definite refusal: every 4xx except a timeout (408) or throttling (429).
      const status = result?.status ?? 0;
      if (status < 400 || status >= 500 || status === 408 || status === 429) return unconfirmed;
      // Trusted only after a read: a write that landed anyway is recorded, never repeated.
      let current: Page | undefined;
      let next: Version | null = null;
      try {
        current = await confluence.page(who.pageId);
        if (current.version !== page.version) next = await confluence.version(who.pageId, expected);
      } catch (error) {
        if (needsConsent(error)) throw error;
        // Unreadable now: the claim stays for Check again.
        return unconfirmed;
      }
      if (current.version !== page.version) {
        if (!next) return unconfirmed;
        if (ours(next, who.accountId, claimed)) {
          await acceptedIn(claimed, who.accountId, expected, someoneElse);
          return { outcome: 'accepted' as const, version: expected };
        }
        await release();
        throw new UserError(changedSincePreview);
      }
      await release();
      if ([401, 403, 404].includes(status) || !current.canUpdate)
        throw new UserError('You can no longer edit this page. Nothing was changed.');
      throw new UserError(`${updateRefused} (${status}). Nothing was changed.`);
    },

    /**
     * Settles an unconfirmed accept by reading, never by writing the page: the reviewer's version
     * with this suggestion's reference means accepted; the page still at the previewed version, or
     * that next version written by anyone else, means nothing was applied, unless the claimed
     * version itself is now the reviewer's with the reference (a history version was deleted).
     */
    async check(who: Caller, payload: unknown) {
      const page = editable(await readPage(who.pageId));
      const s = await suggestionOn(
        who.pageId,
        isRecord(payload) ? payload.suggestionId : undefined,
      );
      const claim = claimOf(s);
      if (s.status !== 'open' || !claim) return { outcome: 'settled' as const };
      if (claimAge(s) <= claimSettleMs)
        throw new UserError('The accept is still running. Check again in a minute.');
      // Deleting an earlier page version from the history renumbers the later ones down by one
      // (measured), so a write that landed as the claimed version + 1 may now be that version.
      const renumbered = async () => {
        const v = await confluence.version(who.pageId, claim.version);
        if (!v || !ours(v, claim.reviewer, s)) return false;
        await acceptedIn(s, claim.reviewer, v.number);
        return v.number;
      };
      if (page.version === claim.version) {
        const landed = await renumbered();
        if (landed) return { outcome: 'accepted' as const, version: landed };
        // Released, keeping the reviewer and version as the last attempt (`landedLate`).
        await change(s, { claimPreview: '', claimAt: '' }, notOpen);
        return { outcome: 'not-applied' as const };
      }
      const next = await confluence.version(who.pageId, claim.version + 1);
      if (!next) return { outcome: 'unconfirmed' as const };
      if (ours(next, claim.reviewer, s)) {
        await acceptedIn(s, claim.reviewer, next.number);
        return { outcome: 'accepted' as const, version: next.number };
      }
      // Confluence gave that version to another write, so the accept's own write never landed,
      // unless the history was renumbered under it.
      const landed = await renumbered();
      if (landed) return { outcome: 'accepted' as const, version: landed };
      await change(s, withClaim(s, null), notOpen);
      return { outcome: 'not-applied' as const };
    },

    async decline(who: Caller, payload: unknown) {
      const p = isRecord(payload) ? payload : {};
      const note = text(p.note, limits.note, 'The note');
      editable(await readPage(who.pageId));
      const s = decidable(await suggestionOn(who.pageId, p.suggestionId), true);
      await store.register(who.accountId);
      await decide(s, { ...decision('declined', who.accountId, now()), note });
      return { status: 'declined' as const };
    },

    async withdraw(who: Caller, payload: unknown) {
      await readPage(who.pageId);
      const s = await suggestionOn(
        who.pageId,
        isRecord(payload) ? payload.suggestionId : undefined,
      );
      // Someone else's suggestion gets the same answer as one that doesn't exist.
      if (s.proposer !== who.accountId) throw new UserError('This suggestion no longer exists.');
      await decide(decidable(s, true), decision('withdrawn', '', now()));
      return { status: 'withdrawn' as const };
    },

    /**
     * An editor applied the suggestion in the editor themselves: any open one nobody is accepting,
     * for example one Confluence refused to let the app write.
     */
    async applied(who: Caller, payload: unknown) {
      editable(await readPage(who.pageId));
      const s = decidable(
        await suggestionOn(who.pageId, isRecord(payload) ? payload.suggestionId : undefined),
        true,
      );
      await store.register(who.accountId);
      await decide(s, decision('applied', who.accountId, now()));
      return { status: 'applied' as const };
    },
  };
}

export type Service = ReturnType<typeof createService>;
