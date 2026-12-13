// Inputs for the shared needs-consent contract (tests/consent.test.mjs): what reaches each host
// request. Every resolver reads the page as the caller first; preview also reads a last attempt's
// next version and the shared draft, accept the proposer's name, the page again, the draft, the
// update and, after a refusal, the page and the version it landed as, and check the versions that
// settle a claim. The scheduled cleanup and privacy report use only storage and the app.
import { context as around, hash, index, occurrences, parseDoc, replace } from '../src/anchor.ts';
import { doc, p, t } from './support/site.mjs';

const pageId = '1001';
const reviewer = 'consent-user';
const body = doc(p(t('The report is due on Friday.')));
const id = '0b6d4a52-1c3e-4f00-8a9b-2d7e5c1f3a40';
const previewId = '7f1e2d3c-4b5a-4968-8776-655443322110';
const old = '2026-01-01T00:00:00.000Z';

// Where "Friday" is on the page, and the body an accept of "Monday" writes.
const parsed = parseDoc(body);
const indexed = index(parsed);
const [at] = occurrences(indexed, 'Friday');
const written = JSON.stringify(replace(parsed, indexed, at, 'Monday'));

const page = (version = 1) => ({
  body: {
    id: pageId,
    title: 'Report',
    status: 'current',
    version: { number: version },
    body: { atlas_doc_format: { representation: 'atlas_doc_format', value: body } },
    operations: { results: [{ operation: 'update', targetType: 'page' }] },
  },
});
const draft = { body: { id: pageId, body: { atlas_doc_format: { value: body } } } };
const version = (number, authorId = 'someone-else') => ({
  body: { number, authorId, message: '' },
});

const suggestion = (claim = {}) => ({
  key: id,
  entityName: 'suggestion',
  value: {
    id,
    pageId,
    status: 'open',
    proposer: 'proposer-1',
    createdAt: old,
    baseVersion: 1,
    selected: 'Friday',
    ...around(indexed, at),
    occurrence: 0,
    occurrenceCount: 1,
    blockIndex: 0,
    contextMatches: 1,
    replacement: 'Monday',
    appliedVersion: 0,
    claimVersion: 0,
    expiresAt: '2099-01-01T00:00:00.000Z',
    rev: 1,
    ...claim,
  },
});
const preview = {
  key: previewId,
  entityName: 'preview',
  value: {
    id: previewId,
    suggestionId: id,
    reviewer,
    pageId,
    version: 1,
    hash: hash(written),
    unpublished: false,
    expiresAt: '2099-01-01T00:00:00.000Z',
  },
};
const claimed = suggestion({
  claimPreview: previewId,
  claimReviewer: reviewer,
  claimVersion: 1,
  claimAt: old,
});

const menu = (selectedText) => ({
  extension: {
    type: 'confluence:contextMenu',
    content: { id: pageId, type: 'page' },
    selectedText,
  },
});
export const context = {
  extension: { type: 'confluence:contentBylineItem', content: { id: pageId, type: 'page' } },
};
export const resolvers = {
  locate: { context: menu('Friday') },
  submit: { context: menu('Friday'), payload: { count: 1, occurrence: 0, replacement: 'Monday' } },
  list: { storage: [suggestion()] },
  // A last attempt at version 1 on a page now at version 2: its next version is someone else's.
  preview: {
    payload: { suggestionId: id },
    storage: [suggestion({ claimReviewer: reviewer, claimVersion: 1 })],
    answers: [page(2), version(2)],
  },
  // The update is refused and the page has moved on: the version it moved to is read.
  accept: {
    payload: { previewId },
    storage: [suggestion(), preview],
    answers: [
      page(),
      { body: { displayName: 'Pat Proposer' } },
      page(),
      draft,
      { status: 403, body: {} },
      page(2),
    ],
  },
  // The page moved past the claimed version to someone else's version 2, so the claimed version
  // itself is read in case the history was renumbered.
  check: {
    payload: { suggestionId: id },
    storage: [claimed],
    answers: [page(2), version(2)],
  },
  decline: { payload: { suggestionId: id, note: 'No' }, storage: [suggestion()] },
  withdraw: { payload: { suggestionId: id }, storage: [suggestion()] },
  applied: { payload: { suggestionId: id }, storage: [suggestion()] },
};
export const exempt = {
  cleanup: 'Deletes expired suggestions from app storage only.',
  privacyReport: "Reports stored accounts through Atlassian's privacy API as the app.",
};
