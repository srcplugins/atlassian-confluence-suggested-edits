// Readers for resolver responses: the UI renders only values of the expected shape.
import { isRecord, isText, unwrapResponse } from './shared/response.mjs';

/** The resolvers' answer on anything but a published page: the UI shows it as a warning. */
export const notPublished = 'Suggestions work on published pages only.';
/**
 * How an accept's refusal by Confluence itself begins: only then may the editor apply the change
 * by hand instead (an expiry or a page that moved on means choosing Accept again).
 */
export const updateRefused = 'Confluence refused the update';

const invalid = () => Error('Invalid response');
const isKey = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value);
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const orNull = <T>(value: unknown, check: (v: unknown) => v is T): T | null => {
  if (value === null) return null;
  if (!check(value)) throw invalid();
  return value;
};
const short = (value: unknown): value is string => isText(value, 2000);
const textOf = (value: unknown, max = 2000) => {
  if (!isText(value, max)) throw invalid();
  return value;
};

export interface Choice {
  before: string;
  after: string;
  manual: string;
}

/** The selection menu's first read: where the selection is, and the choices if repeated. */
export function readLocation(response: unknown) {
  const v = unwrapResponse(response);
  if (!isRecord(v) || !isCount(v.count) || !Array.isArray(v.choices)) throw invalid();
  return {
    selected: textOf(v.selected, 500),
    count: v.count,
    manual: textOf(v.manual, 200),
    choices: v.choices.map((c): Choice => {
      if (!isRecord(c)) throw invalid();
      return {
        before: textOf(c.before, 200),
        after: textOf(c.after, 200),
        manual: textOf(c.manual, 200),
      };
    }),
  };
}

/** A stored suggestion's ID and, when it is manual, why. */
export function readSubmitted(response: unknown) {
  const v = unwrapResponse(response);
  if (!isRecord(v) || !isKey(v.id)) throw invalid();
  return { id: v.id, manual: textOf(v.manual, 200) };
}

const statuses = ['open', 'accepted', 'declined', 'applied', 'withdrawn'] as const;
const states = [
  'ready',
  'changed',
  'outdated',
  'manual',
  'accepting',
  'unconfirmed',
  'stuck',
] as const;
export type Status = (typeof statuses)[number];
type State = (typeof states)[number];

function suggestion(value: unknown) {
  if (!isRecord(value)) throw invalid();
  const v = value;
  const id = v.id;
  if (!isKey(id)) throw invalid();
  if (!statuses.includes(v.status as Status)) throw invalid();
  if (!(v.state === null || states.includes(v.state as State))) throw invalid();
  if (typeof v.mine !== 'boolean') throw invalid();
  return {
    id,
    status: v.status as Status,
    state: v.state as State | null,
    why: textOf(v.why, 200),
    mine: v.mine,
    proposer: orNull(v.proposer, (x): x is string => isText(x, 128) && x !== ''),
    createdAt: textOf(v.createdAt, 40),
    selected: textOf(v.selected, 500),
    before: textOf(v.before, 200),
    after: textOf(v.after, 200),
    replacement: textOf(v.replacement),
    reason: textOf(v.reason, 500),
    note: textOf(v.note, 500),
    decidedBy: orNull(v.decidedBy, (x): x is string => isText(x, 128) && x !== ''),
    decidedAt: orNull(v.decidedAt, short),
    appliedVersion: orNull(v.appliedVersion, isCount),
  };
}
export type SuggestionView = ReturnType<typeof suggestion>;

/** The byline popup's list. */
export function readList(response: unknown) {
  const v = unwrapResponse(response);
  if (!isRecord(v) || typeof v.canUpdate !== 'boolean' || !Array.isArray(v.suggestions))
    throw invalid();
  return { canUpdate: v.canUpdate, suggestions: v.suggestions.map(suggestion) };
}

/**
 * An accept's confirmation: its ID, whether the page changed since the suggestion, and whether
 * someone has unpublished edits.
 */
export function readPreview(response: unknown) {
  const v = unwrapResponse(response);
  if (
    !isRecord(v) ||
    !isKey(v.previewId) ||
    typeof v.changed !== 'boolean' ||
    typeof v.unpublished !== 'boolean'
  )
    throw invalid();
  return { previewId: v.previewId, changed: v.changed, unpublished: v.unpublished };
}
export type PreviewView = ReturnType<typeof readPreview>;

const outcomes = ['accepted', 'unconfirmed', 'not-applied', 'settled'] as const;
/** An accept's or a check's outcome. */
export function readOutcome(response: unknown) {
  const v = unwrapResponse(response);
  if (!isRecord(v) || !outcomes.includes(v.outcome as (typeof outcomes)[number])) throw invalid();
  return {
    outcome: v.outcome as (typeof outcomes)[number],
    version: v.version === undefined ? null : orNull(v.version, isCount),
  };
}

/** A decline's, withdrawal's or Applied by hand's new status. */
export function readStatus(response: unknown) {
  const v = unwrapResponse(response);
  if (!isRecord(v) || !statuses.includes(v.status as Status)) throw invalid();
  return v.status as Status;
}
