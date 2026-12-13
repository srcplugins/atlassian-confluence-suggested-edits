// Retention (spec, Data): each day, with or without a license, the app deletes the suggestions
// whose `expiresAt` has passed: 180 days after an open one was made, 30 days after a decision. It
// touches app storage only. Each one is reread first and deleted on condition nobody changed it
// since, so a suggestion decided at the last moment (its expiry moved on) or an accept in progress
// is kept. A row the app can no longer read is deleted by key once its stored expiry has passed
// (or isn't a date). Whatever is left (a storage failure, the time budget) is deleted by a later
// run; a run that couldn't delete something fails at the end, with a count only, to show in the
// app's invocation errors.
import type { Store } from './integration';
import { claimOf } from './model';

// Rows per page of the expiry index (the store's most).
const listed = 100;
// Failures in one run before it stops; the next run tries them again.
const maxFailures = 25;
// Stops well inside the function's 300-second timeout.
const budgetMs = 240_000;
// An accept claimed less than this long ago may still be writing the page: the suggestion stays.
const claimGraceMs = 86_400_000;

export function createCleanup({ store, now = Date.now }: { store: Store; now?: () => number }) {
  return async () => {
    const deadline = now() + budgetMs;
    const failed = new Set<string>();
    // Handled this run: deleted, already gone, not due after all (decided late, a lagging index)
    // or an accept in progress. A lagging index can list them again; they are skipped.
    const handled = new Set<string>();
    const over = () => failed.size >= maxFailures || now() > deadline;
    // A stored expiry that isn't a date counts as passed.
    const due = (expiresAt: string, at: number) => !(Date.parse(expiresAt) > at);
    const page = async (cursor?: string, order?: 'DESC') => {
      try {
        return await store.expiring(listed, cursor, order);
      } catch {
        throw new Error('Cleanup stopped: storage was unavailable. The next run continues.');
      }
    };
    const handle = async (id: string, at: number) => {
      try {
        const current = await store.get(id);
        const claim = current && claimOf(current);
        // Gone meanwhile, or a row the reader rejects: deleted by key.
        if (!current) await store.drop(id);
        else if (
          Date.parse(current.expiresAt) <= at &&
          !(claim && at - Date.parse(claim.at) < claimGraceMs)
        )
          await store.remove(current);
        handled.add(id);
      } catch {
        failed.add(id);
      }
    };
    // Earliest first. A page whose rows were all handled already (a lagging index) is passed with
    // its cursor; after deleting, the sweep starts again from the head, in case a cursor skipped
    // rows, and ends at the first row not due or when a whole sweep finds nothing new.
    let cursor: string | undefined;
    let progress = false;
    sweep: while (!over()) {
      const at = now();
      const { rows, cursor: next } = await page(cursor);
      let later = false;
      for (const { id, expiresAt } of rows) {
        if (handled.has(id) || failed.has(id)) continue;
        if (!due(expiresAt, at)) {
          later = true;
          break;
        }
        await handle(id, at);
        progress = true;
        if (over()) break sweep;
      }
      if (!later && next) {
        cursor = next;
        continue;
      }
      if (!progress) break;
      cursor = undefined;
      progress = false;
    }
    // An expiry that isn't a date sorts after every date, where the sweep never reaches.
    if (!over()) {
      const at = now();
      for (const { id, expiresAt } of (await page(undefined, 'DESC')).rows) {
        if (Number.isFinite(Date.parse(expiresAt))) break;
        if (!handled.has(id) && !failed.has(id)) await handle(id, at);
        if (over()) break;
      }
    }
    if (failed.size)
      throw new Error(
        `Cleanup couldn't delete ${failed.size} expired ${failed.size === 1 ? 'suggestion' : 'suggestions'}. The next run tries again.`,
      );
  };
}
