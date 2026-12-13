// Suggested Edits' surfaces in Confluence, driven as a person would: text selected in the page,
// the selection menu's Suggest an edit, and the Suggestions byline popup. Resolver answers are
// read from the wire to know when each step finished; every Confluence fact is still proved by
// the journeys' own REST reads.
import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import {
  confluenceTarget,
  installation,
  pagePath,
} from '@srcplugins/atlassian-forge-test-framework/confluence';

const app = 'suggested-edits';
const appId = readFileSync('manifest.yml', 'utf8').match(/app\/([0-9a-f-]{36})/)?.[1];
const development = () => installation(app).environment !== 'production';

// The Forge invocation of one of this app's resolver functions, or null. Never logged: the
// request carries a context token.
function invocation(request) {
  try {
    const input = request.postDataJSON()?.variables?.input;
    if (typeof input?.payload?.call?.functionKey !== 'string') return null;
    if (!String(input.extensionId ?? '').includes(appId)) return null;
    return input;
  } catch {
    return null;
  }
}

/** Runs `exercise` and returns the envelope of the first `action` answer it causes. */
export async function answer(page, action, exercise, { timeout = 45_000 } = {}) {
  /** @type {any} */
  let result;
  const response = page.waitForResponse(
    async (candidate) => {
      if (invocation(candidate.request())?.payload.call.functionKey !== action) return false;
      try {
        const body = (await candidate.json())?.data?.invokeExtension?.response?.body;
        if (typeof body?.ok !== 'boolean') return false;
        result = body;
        return true;
      } catch {
        return false;
      }
    },
    { timeout },
  );
  await Promise.all([response, exercise()]);
  return result;
}

/**
 * Collects the garbage in the tab's renderer. Confluence's viewer reuses one renderer for every
 * page a tab opens, and Chrome left each earlier page's heap uncollected: SE-08's administrator
 * tab grew by about 800 MB per page load, to 2.5 GB, and took the CI runner's 4 GiB memory limit,
 * where the next page load stalled past its timeout (suggested-edits#bs4n). Collected before each
 * load, the tab stays under 1 GB.
 */
async function collectGarbage(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('HeapProfiler.collectGarbage');
  } finally {
    await cdp.detach();
  }
}

/** Opens a page in Confluence's viewer. */
export const openPage = (page, spaceKey, pageId) => open(page, pagePath(spaceKey, pageId));

/** Opens a space's overview, which shows its home page. */
export const openOverview = (page, spaceKey) => open(page, `/wiki/spaces/${spaceKey}/overview`);

async function open(page, path) {
  await collectGarbage(page);
  await page.goto(`${confluenceTarget().site}${path}`, { waitUntil: 'domcontentloaded' });
  // The page body, once shown: late in a long journey the CI runner's Confluence took more than
  // 20 seconds to show it (suggested-edits#p91b).
  await page
    .locator('.ak-renderer-document')
    .filter({ visible: true })
    .first()
    .waitFor({ timeout: 45_000 });
  // The cookie notice covers the page top; decline what is optional.
  const cookies = page.getByRole('button', { name: 'Only necessary', exact: true });
  if (await cookies.isVisible().catch(() => false)) await cookies.click();
}

/**
 * Selects the rendered text from the start of `from` to the end of `to` (document order) by
 * dragging the mouse over it, as a person does: Confluence shows its selection toolbar only for a
 * real pointer selection. `backward` drags from just after the text to its start, as a person
 * does for text under an inline comment, where a press inside the text opens the comment.
 * Scrolls the text to the middle first and measures it only once the scroll has settled, so the
 * drag lands on the text on a slower machine too. Resolves with the selected text and, when
 * something else lies under the drag's start, a description of it.
 */
async function select(page, from, to = from, backward = false) {
  // Several signed-in pages are open at once; a person selects in the window in front, and
  // Confluence opens its toolbar only in a focused, visible page.
  await page.bringToFront();
  await page.keyboard.press('Escape');
  const found = await page.evaluate((start) => {
    const root = document.querySelector('.ak-renderer-document') ?? document.body;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    /** @type {Text[]} */
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(/** @type {Text} */ (n));
    let offset = nodes
      .map((n) => n.data)
      .join('')
      .indexOf(start);
    if (offset < 0) return false;
    const node = nodes.find((n) => (offset -= n.data.length) < 0);
    node?.parentElement?.scrollIntoView({ block: 'center', behavior: 'instant' });
    return true;
  }, from);
  if (!found) throw Error(`Text not found on the page: ${from}`);
  // Two frames, then the position must hold still for one more, before measuring.
  await page.evaluate(
    () =>
      new Promise((done) => {
        let last = window.scrollY;
        const frame = () =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              if (window.scrollY === last) done(undefined);
              else {
                last = window.scrollY;
                frame();
              }
            }),
          );
        frame();
      }),
  );
  const box = await page.evaluate(
    ([start, end, back]) => {
      const root = document.querySelector('.ak-renderer-document') ?? document.body;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      /** @type {Text[]} */
      const nodes = [];
      for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(/** @type {Text} */ (n));
      const all = nodes.map((n) => n.data).join('');
      const s = all.indexOf(start);
      const e = all.indexOf(end, s) + end.length;
      if (s < 0 || e < s) return null;
      /** @param {number} offset @param {boolean} isStart @returns {[Text, number]} */
      const at = (offset, isStart) => {
        let o = offset;
        for (const n of nodes) {
          if (isStart ? o < n.data.length : o <= n.data.length) return [n, o];
          o -= n.data.length;
        }
        throw Error('offset');
      };
      // The middle of one character, so the drag starts before the first and ends after the last.
      const char = (/** @type {[Text, number]} */ [node, offset], /** @type {number} */ side) => {
        const r = document.createRange();
        r.setStart(node, offset);
        r.setEnd(node, offset + 1);
        const rect = r.getClientRects()[0];
        return { x: side < 0 ? rect.left + 1 : rect.right - 1, y: rect.top + rect.height / 2 };
      };
      const drag = back
        ? { from: char(at(e, true), -1), to: char(at(s, true), -1) }
        : { from: char(at(s, true), -1), to: char(at(e - 1, true), 1) };
      // What a person's pointer would press: the page text, or something covering it (by tag,
      // role and test ID; labels can carry names).
      const under = document.elementFromPoint(drag.from.x, drag.from.y);
      const covered =
        under && !root.contains(under)
          ? [
              under.tagName.toLowerCase(),
              under.getAttribute('role'),
              under.closest('[role="dialog"]') ? 'in a dialog' : '',
              under.closest('[data-testid]')?.getAttribute('data-testid'),
            ]
              .filter(Boolean)
              .join(' ')
          : '';
      return { ...drag, covered };
    },
    [from, to, backward],
  );
  if (box === null) throw Error(`Text not found on the page: ${from}`);
  // No selection left from an earlier attempt: pressing inside selected text starts dragging it
  // (on Linux Playwright then ends the drag with a drop, and the page never gets its mouseup),
  // where a person would first click elsewhere. Then count the pointer and selection events the
  // page receives, for a failure message.
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges();
    const seen = /** @type {Record<string, number>} */ ({});
    const w = /** @type {any} */ (window);
    w.__seSeen = [...(w.__seSeen ?? []), seen];
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'selectionchange'])
      document.addEventListener(
        type,
        (event) => {
          const kind = 'pointerType' in event ? `${type}(${event.pointerType})` : type;
          seen[kind] = (seen[kind] ?? 0) + 1;
        },
        { capture: true },
      );
  });
  await page.mouse.move(box.from.x, box.from.y);
  await page.mouse.down();
  await page.mouse.move((box.from.x + box.to.x) / 2, (box.from.y + box.to.y) / 2, { steps: 5 });
  await page.mouse.move(box.to.x, box.to.y, { steps: 5 });
  await page.mouse.up();
  const selected = await page.evaluate(() => String(window.getSelection()));
  return { selected, covered: box.covered };
}

/**
 * For a failure message, nothing a person wrote or is called: whether the page has focus and is
 * visible, the pointer and selection events each drag produced, and the toolbar-related test IDs
 * shown on the page, so a run can list what a selection added. Control labels stay out of logs,
 * since one can carry a test account's name.
 */
const surroundings = (page) =>
  page.evaluate(() => {
    const shown = (/** @type {Element} */ el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const ids = [...document.querySelectorAll('[data-testid]')]
      .filter(shown)
      .map((el) => String(el.getAttribute('data-testid')))
      .filter((id) => /highlight|toolbar|selection|comment|popup|forge/i.test(id));
    const recorded = /** @type {any} */ (window).__seSeen;
    const events = (recorded ?? [])
      .map(
        (/** @type {Record<string, number>} */ seen, /** @type {number} */ i) =>
          `${i + 1}: ${
            Object.entries(seen)
              .map(([k, v]) => `${k} ${v}`)
              .join(' ') || 'none'
          }`,
      )
      .join(' | ');
    return {
      state: `focus ${document.hasFocus()}, ${document.visibilityState}; each drag's events: ${events || 'none'}`,
      ids,
    };
  });

/** The selection toolbar's ··· menu, then Suggest an edit. Resolves with the `locate` answer. */
async function openSuggestMenu(page) {
  const more = page
    .getByRole('button', { name: 'Comment', exact: true })
    .locator('xpath=following::button[1]');
  await more.click();
  const name = development() ? 'Suggest an edit (Development)' : 'Suggest an edit';
  return answer(page, 'locate', () => page.getByRole('menuitem', { name, exact: true }).click());
}

/**
 * Clicks a control in the selection popup. The popup opens beside the selection, and when
 * Confluence places part of it under the sidebar the control is still reachable from the
 * keyboard, as it is for a person: focus it and press `key`.
 */
async function activate(page, control, key) {
  try {
    await control.click({ timeout: 5_000 });
  } catch {
    await control.focus();
    await page.keyboard.press(key);
  }
}

/**
 * Selects the text from `from` to `to` and chooses Suggest an edit in the selection menu, without
 * sending anything. Resolves with the `locate` answer.
 */
export async function openForm(page, { from, to = from, backward = false }) {
  // Confluence sometimes ignores a selection made while the page is still settling; selecting
  // again is harmless, since nothing is sent until the menu item is chosen.
  const comment = page.getByRole('button', { name: 'Comment', exact: true });
  let last;
  const before = await surroundings(page);
  for (let attempt = 1; ; attempt++) {
    last = await select(page, from, to, backward);
    // The drag must have selected the text, or the toolbar can't be for it.
    const whole = last.selected.includes(from) && last.selected.includes(to);
    const shown =
      whole &&
      (await comment
        .waitFor({ timeout: 8_000 })
        .then(() => true)
        .catch(() => false));
    if (shown) break;
    if (attempt === 3) {
      const after = await surroundings(page);
      const added = (/** @type {string[]} */ was, /** @type {string[]} */ now) =>
        now.filter((name) => !was.includes(name)).join(', ') || 'none';
      throw Error(
        `The selection toolbar didn't open after 3 selections. Selected ${last.selected.length} characters (the text${whole ? '' : ' not'} among them)${last.covered ? `; the drag started on ${last.covered}` : ''}; ${after.state}; test IDs: ${after.ids.join(', ') || 'none'} (added: ${added(before.ids, after.ids)}).`,
      );
    }
    // Something may cover the page (a notice or tour): close it the way a person would.
    await page.keyboard.press('Escape');
  }
  return openSuggestMenu(page);
}

/**
 * @typedef {{ from: string, to?: string, backward?: boolean, occurrence?: number, replacement: string, reason?: string }} Suggestion
 */
/**
 * Suggests `replacement` for the text from `from` to `to` through the real menu, choosing
 * occurrence `occurrence` (0-based) when the dialog asks. Resolves with both answers.
 */
/** @param {any} page @param {Suggestion} suggestion */
export async function suggest(
  page,
  { from, to = from, backward = false, occurrence, replacement, reason = '' },
) {
  const locate = await openForm(page, { from, to, backward });
  if (!locate?.ok) return { locate };
  if (occurrence !== undefined) {
    // The question stands just before the group (UI Kit gives the group no name of its own).
    await expect(
      page.getByText(`This text appears ${locate.value.count} times. Which one do you mean?`),
    ).toBeVisible();
    await expect(
      page.getByText('Tip: select a few more words to pick the exact spot.'),
    ).toBeVisible();
    await expect(page.getByRole('radiogroup')).toBeVisible();
    // UI Kit re-renders the choice after a round trip, so `check()` would read it too early.
    const radio = page.getByRole('radio').nth(occurrence);
    await activate(page, radio, 'Space');
    await expect(radio).toBeChecked();
  }
  await page.getByLabel('Replace with').fill(replacement);
  if (reason) await page.getByLabel('Reason (optional)').fill(reason);
  const send = page.getByRole('button', { name: 'Suggest edit' });
  const submit = await answer(page, 'submit', () => activate(page, send, 'Enter'));
  return { locate, submit };
}

/**
 * The page, then its Suggestions byline item. Resolves with the `list` answer, or with the
 * `action` answer when a test sends the popup's first request as another resolver.
 */
export async function openSuggestions(page, spaceKey, pageId, action = 'list') {
  await openPage(page, spaceKey, pageId);
  const name = development() ? 'Suggestions (Development)' : 'Suggestions';
  return answer(page, action, () =>
    page.getByRole('button', { name, exact: true }).click({ timeout: 45_000 }),
  );
}

/**
 * Opens the page in Confluence's editor and types `text` at the end of the paragraph holding
 * `paragraph`, without publishing: Confluence keeps it in the page's shared draft.
 */
export async function typeUnpublished(page, spaceKey, pageId, paragraph, text) {
  await page.goto(`${confluenceTarget().site}/wiki/spaces/${spaceKey}/pages/edit-v2/${pageId}`, {
    waitUntil: 'domcontentloaded',
  });
  const editor = page.locator('.ProseMirror[contenteditable="true"]').first();
  await editor.waitFor({ timeout: 60_000 });
  // Keys pressed before the collaborative editor connects can be dropped: type until the editor
  // shows the text, which is the user's own unsaved edit and sends nothing to the app.
  const typed = editor.getByText(`${paragraph}${text}`);
  for (let attempt = 1; ; attempt++) {
    await editor.getByText(paragraph).click();
    await page.keyboard.press('End');
    await page.keyboard.type(text);
    if (
      await typed.waitFor({ timeout: 5_000 }).then(
        () => true,
        () => false,
      )
    )
      return;
    if (attempt === 3) throw Error(`The editor didn't show "${text}" after 3 tries.`);
    await page.keyboard.press('Escape');
  }
}

/** Clicks a popup button and resolves with the answer of `action`. */
export const press = (page, label, action) =>
  answer(page, action, () => page.getByRole('button', { name: label, exact: true }).click());
