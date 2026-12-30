// What the app stores (spec, Data), and the checks every stored or received value passes.
import { isRecord } from './shared/response.mjs';

const statuses = ['open', 'accepted', 'declined', 'applied', 'withdrawn'] as const;
type Status = (typeof statuses)[number];

/**
 * An accept in progress: set before the page update and cleared once its outcome is known. A
 * claim left behind (a lost answer, a crash) is settled only by reading the page (`check`).
 */
export interface Claim {
  /**
   * A random key made by each accept call, so two calls never write the same claim and a lost
   * answer is told apart from another call's claim (stored as `claimPreview`, a deployed name).
   */
  key: string;
  reviewer: string;
  /** The page version the preview read; the update writes the next one. */
  version: number;
  at: string;
}

/** One suggestion, in Custom Entity Store entity `suggestion` under its ID. */
export interface Suggestion {
  id: string;
  pageId: string;
  status: Status;
  /** Empty once Atlassian reports the account closed. */
  proposer: string;
  createdAt: string;
  baseVersion: number;
  selected: string;
  before: string;
  after: string;
  /**
   * The chosen place (0-based) among those shown, the `occurrenceCount` the app found first; the
   * count is 0 when it was none of those (a manual suggestion).
   */
  occurrence: number;
  occurrenceCount: number;
  /**
   * Where the chosen occurrence was at submission, for finding it on a newer version: the
   * position of its block among the page's blocks, and how many occurrences had the same text and
   * context. Both 0 for a manual suggestion.
   */
  blockIndex: number;
  contextMatches: number;
  /** Why the app won't apply it, or empty when it is anchored and replaceable at submission. */
  manual: string;
  replacement: string;
  reason: string;
  decidedBy: string;
  decidedAt: string;
  note: string;
  appliedVersion: number;
  /** The accept in progress (Claim), flattened for storage: an empty key means none. */
  claimPreview: string;
  claimReviewer: string;
  claimVersion: number;
  claimAt: string;
  /**
   * When the daily cleanup removes it: 180 days after it was made while open, 30 days after the
   * decision once decided (`retention`). Every write that sets the status sets it too.
   */
  expiresAt: string;
  /** Bumped by every change; each change is conditional on the revision it read. */
  rev: number;
}

/** A reviewer's preview of one accept, in entity `preview`; it expires after 10 minutes. */
export interface Preview {
  id: string;
  suggestionId: string;
  reviewer: string;
  pageId: string;
  version: number;
  hash: string;
  /** Whether the preview warned that the page's draft held unpublished edits. */
  unpublished: boolean;
  expiresAt: string;
}

/** An account whose ID the app stores, reported to Atlassian each week (entity `account`). */
export interface Account {
  accountId: string;
  since: string;
}

const day = 86_400_000;
/** How long a suggestion is kept (spec, Data): open ones 180 days, decided ones 30 days. */
const retention = { openDays: 180, decidedDays: 30 } as const;
/** When a suggestion made at `createdAt` (ms) expires while it stays open. */
export const openExpiry = (createdAt: number) =>
  new Date(createdAt + retention.openDays * day).toISOString();
/**
 * The fields a decision sets: status, decider (none for a withdrawal), time, and the expiry 30
 * days later.
 */
export const decision = (
  status: Exclude<Status, 'open'>,
  decidedBy: string,
  at: number,
): Pick<Suggestion, 'status' | 'decidedBy' | 'decidedAt' | 'expiresAt'> => ({
  status,
  decidedBy,
  decidedAt: new Date(at).toISOString(),
  expiresAt: new Date(at + retention.decidedDays * day).toISOString(),
});

export const limits = {
  selected: 500,
  replacement: 2000,
  reason: 500,
  note: 500,
  openPerPage: 100,
  openPerProposer: 20,
  /** Bodies larger than this (characters of ADF JSON) make every suggestion manual. */
  body: 2_000_000,
} as const;

// Characters a reader can't see: controls (C0, DEL, C1), the zero-width space, word joiner and
// byte order mark (U+200B, U+2060, U+FEFF), and the bidirectional embeddings, overrides and
// isolates that reorder it. Line breaks and tabs are controls too; `singleLine` refuses them.
const lineOrTab = (c: number) => c === 0x09 || c === 0x0a || c === 0x0d;
const hidden = (c: number) =>
  (c <= 0x1f && !lineOrTab(c)) ||
  (c >= 0x7f && c <= 0x9f) ||
  c === 0x200b ||
  c === 0x2060 ||
  c === 0xfeff ||
  (c >= 0x202a && c <= 0x202e) ||
  (c >= 0x2066 && c <= 0x2069);
/** Whether typed text holds characters a reader can't see (and, for one line, breaks or tabs). */
export const hasHidden = (value: string, singleLine: boolean) =>
  [...value].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return hidden(c) || (singleLine && lineOrTab(c));
  });

// Confluence IDs are 64-bit, kept as decimal strings (REST v2 returns them so).
export const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
export const isAccountId = (value: unknown): value is string =>
  typeof value === 'string' && value !== 'unknown' && /^[\w:-]{1,128}$/.test(value);
export const isKey = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

/** The short reference a version message carries: the suggestion ID's first 8 characters. */
export const ref = (id: string) => id.slice(0, 8);

/** The accept in progress on a suggestion, or null. */
export const claimOf = (s: Suggestion): Claim | null =>
  s.claimPreview
    ? { key: s.claimPreview, reviewer: s.claimReviewer, version: s.claimVersion, at: s.claimAt }
    : null;
/** The suggestion with its claim set, or cleared with null. */
export const withClaim = (s: Suggestion, claim: Claim | null): Suggestion => ({
  ...s,
  claimPreview: claim?.key ?? '',
  claimReviewer: claim?.reviewer ?? '',
  claimVersion: claim?.version ?? 0,
  claimAt: claim?.at ?? '',
});

// Text a suggestion may leave empty. Forge's entity store refuses an empty attribute value, so an
// empty one is stored as absent (`storedForm`) and read back as empty.
const optionalText = [
  'proposer',
  'before',
  'after',
  'manual',
  'replacement',
  'reason',
  'decidedBy',
  'decidedAt',
  'note',
  'claimPreview',
  'claimReviewer',
  'claimAt',
] as const;

/** The suggestion as stored: without its empty text. */
export function storedForm(s: Suggestion): Partial<Suggestion> {
  const out: Partial<Suggestion> = { ...s };
  for (const k of optionalText) if (out[k] === '') delete out[k];
  return out;
}

/** A stored suggestion, or undefined for anything else under the key. */
export function readSuggestion(value: unknown): Suggestion | undefined {
  if (!isRecord(value)) return undefined;
  const v: Record<string, unknown> = { ...value };
  for (const k of optionalText) if (v[k] === undefined) v[k] = '';
  const text = (x: unknown, max: number) => typeof x === 'string' && x.length <= max;
  const count = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;
  if (
    !isKey(v.id) ||
    !isId(v.pageId) ||
    !statuses.includes(v.status as Status) ||
    !text(v.proposer, 128) ||
    !text(v.createdAt, 40) ||
    !count(v.baseVersion) ||
    !text(v.selected, limits.selected) ||
    !v.selected ||
    !text(v.before, 200) ||
    !text(v.after, 200) ||
    !count(v.occurrence) ||
    !count(v.occurrenceCount) ||
    !count(v.blockIndex) ||
    !count(v.contextMatches) ||
    !text(v.manual, 200) ||
    !text(v.replacement, limits.replacement) ||
    !text(v.reason, limits.reason) ||
    !text(v.decidedBy, 128) ||
    !text(v.decidedAt, 40) ||
    !text(v.note, limits.note) ||
    !count(v.appliedVersion) ||
    !count(v.rev) ||
    typeof v.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(v.expiresAt)) ||
    !(
      v.claimPreview === '' ||
      (isKey(v.claimPreview) &&
        isAccountId(v.claimReviewer) &&
        count(v.claimVersion) &&
        text(v.claimAt, 40))
    )
  )
    return undefined;
  return v as unknown as Suggestion;
}
