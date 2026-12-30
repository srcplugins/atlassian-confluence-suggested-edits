// Suggested Edits' journeys on the development installation (tests/hosted/coverage.json): text is
// selected in the real page, suggested through the real selection menu and reviewed in the real
// Suggestions popup by the administrator (an editor), the member (an editor) and the restricted
// user, who views but can't edit the journeys' pages. Every page change is proved with the
// journey's own REST reads, never from the app's answers.
import { test, expect } from './support/fixture.mjs';
import {
  answer,
  openForm,
  openOverview,
  openPage,
  openSuggestions,
  press,
  suggest,
  typeUnpublished,
} from './support/app.mjs';
import { comments, unintended } from './support/compare.mjs';
import { readPage, readVersion } from './support/pages.mjs';

test.describe.configure({ mode: 'serial' });
test.setTimeout(8 * 60_000);

const ref = /\(ref [0-9a-f]{8}\)$/;
const unpublishedWarning =
  'Someone has unpublished edits on this page. Accepting can overwrite them.';
/** The page's shared editor draft, as ADF text, read independently of the app. */
const readDraft = async (call, pageId) => {
  const { status, body } = await call(
    `/wiki/api/v2/pages/${pageId}?get-draft=true&body-format=atlas_doc_format`,
  );
  if (status !== 200) throw Error(`Draft read refused (HTTP ${status}).`);
  return String(body?.body?.atlas_doc_format?.value ?? '');
};
const displayName = async (call, accountId) =>
  (await call(`/wiki/rest/api/user?accountId=${accountId}`)).body?.displayName;

/**
 * Sends the page's next `list` request as `functionKey` with `payload` instead: the same signed-in
 * call a direct request to that resolver would make from this page.
 */
async function redirectList(page, functionKey, payload) {
  let used = false;
  /** @param {any} route */
  const handler = async (route) => {
    if (used) return route.fallback();
    const request = route.request();
    let data;
    try {
      data = request.postDataJSON();
    } catch {
      return route.fallback();
    }
    if (data?.variables?.input?.payload?.call?.functionKey !== 'list') return route.fallback();
    data.variables.input.payload.call.functionKey = functionKey;
    data.variables.input.payload.call.payload = payload;
    used = true;
    await route.continue({ postData: JSON.stringify(data) });
    await page.unroute('**/gateway/api/graphql**', handler);
  };
  await page.route('**/gateway/api/graphql**', handler);
}

/** Lets the page's next `submit` reach the app and be answered, then drops the answer. */
async function loseSubmit(page) {
  let used = false;
  /** @param {any} route */
  const handler = async (route) => {
    let name;
    try {
      name = route.request().postDataJSON()?.variables?.input?.payload?.call?.functionKey;
    } catch {
      return route.fallback();
    }
    if (used || name !== 'submit') return route.fallback();
    used = true;
    await route.fetch();
    await route.abort('connectionreset');
  };
  await page.route('**/gateway/api/graphql**', handler);
  return () => page.unroute('**/gateway/api/graphql**', handler);
}

/**
 * Presses with `send`, and sends that `submit` together with a copy that suggests `other`: the
 * same key, at the same moment. Resolves with each one's replacement and answer.
 */
async function sendTwice(page, other, send) {
  /** @type {(value: { replacement: string, answer: any }[]) => void} */
  let done = () => {};
  /** @type {Promise<{ replacement: string, answer: any }[]>} */
  const sent = new Promise((resolve) => (done = resolve));
  /** @param {any} route */
  const handler = async (route) => {
    let data;
    try {
      data = route.request().postDataJSON();
    } catch {
      return route.fallback();
    }
    const call = data?.variables?.input?.payload?.call;
    if (call?.functionKey !== 'submit') return route.fallback();
    const mine = call.payload.replacement;
    const copy = structuredClone(data);
    copy.variables.input.payload.call.payload.replacement = other;
    const responses = await Promise.all([
      route.fetch(),
      route.fetch({ postData: JSON.stringify(copy) }),
    ]);
    const answers = await Promise.all(
      responses.map(async (r) => (await r.json())?.data?.invokeExtension?.response?.body),
    );
    await route.fulfill({ response: responses[0] });
    done([
      { replacement: mine, answer: answers[0] },
      { replacement: other, answer: answers[1] },
    ]);
  };
  await page.route('**/gateway/api/graphql**', handler);
  await send();
  const result = await sent;
  await page.unroute('**/gateway/api/graphql**', handler);
  return result;
}

/**
 * Declines, as the administrator, every open suggestion on the page, so no journey leaves one in
 * the development installation's storage for the 180 days an open suggestion is kept.
 */
async function declineOpen(page, spaceKey, pageId) {
  // The popup is opened afresh for each one, so no button from a list being reloaded is pressed.
  for (let round = 0; round < 10; round++) {
    // Listing is a read, so a slow page is opened again once; each decline
    // is still sent once and only after a fresh list shows the suggestion open.
    const list = await openSuggestions(page, spaceKey, pageId).catch((error) => {
      if (error?.name !== 'TimeoutError') throw error;
      return openSuggestions(page, spaceKey, pageId);
    });
    if (!list.value.suggestions.some((s) => s.status === 'open')) return;
    await page.getByRole('button', { name: 'Decline', exact: true }).first().click();
    const declined = await press(page, 'Decline suggestion', 'decline');
    expect(declined).toEqual({ ok: true, value: { status: 'declined' } });
  }
  throw Error('Suggestions were still open after 10 declines.');
}

/**
 * An element's box once the popup has stopped resizing: measured too early, a button sits where
 * the popup's first layout put it.
 */
async function settledBox(locator) {
  let last;
  for (let i = 0; i < 20; i++) {
    const box = await locator.boundingBox();
    if (box && last && box.x === last.x && box.y === last.y) return box;
    last = box;
    await locator.page().waitForTimeout(250);
  }
  return last;
}

test('SE-01 a view-only user suggests, an editor previews and accepts: one version, only that text', async ({
  page,
  pages,
  calls,
  pagesRun,
}) => {
  const { space, accounts } = pagesRun;
  const target = await pagesRun.createPage(
    'accept',
    '<h2>Reporting</h2><p>The quarterly report is due on Friday.</p><p>Send it to finance.</p>' +
      '<ul><li><p>Keep a copy.</p></li></ul>',
  );
  await pagesRun.viewOnlyForRestricted(target.id);
  const before = await readPage(calls.admin, target.id);

  await openPage(pages.restricted, space.key, target.id);
  const { locate, submit } = await suggest(pages.restricted, {
    from: 'due on Friday',
    replacement: 'due on Thursday',
    reason: 'The deadline moved.',
  });
  expect(locate).toMatchObject({ ok: true, value: { selected: 'due on Friday', count: 1 } });
  expect(submit).toMatchObject({ ok: true, value: { manual: '' } });
  await expect(pages.restricted.getByText('Suggestion sent')).toBeVisible();
  const id = submit.value.id;

  // The proposer sees their own suggestion, open, and no editor actions.
  const own = await openSuggestions(pages.restricted, space.key, target.id);
  expect(own.value.canUpdate).toBe(false);
  expect(own.value.suggestions.map((s) => [s.id, s.status, s.mine])).toEqual([[id, 'open', true]]);
  await expect(pages.restricted.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(
    0,
  );
  await expect(pages.restricted.getByRole('button', { name: 'Withdraw' })).toBeVisible();

  // The administrator previews.
  const list = await openSuggestions(page, space.key, target.id);
  expect(list.value.suggestions.map((s) => [s.id, s.state])).toEqual([[id, 'ready']]);
  await expect(page.getByText('Reason: The deadline moved.')).toBeVisible();
  const acceptButton = page.getByRole('button', { name: 'Accept', exact: true });
  const acceptAt = await settledBox(acceptButton);
  const preview = await press(page, 'Accept', 'preview');
  expect(preview).toEqual({
    ok: true,
    value: { previewId: expect.any(String), changed: false, unpublished: false },
  });
  // The confirmation puts Cancel where Accept was and focuses it: a second click or Enter cancels.
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
  await expect(cancel).toBeFocused();
  const cancelAt = await settledBox(cancel);
  expect(Math.abs((cancelAt?.x ?? -99) - (acceptAt?.x ?? 99))).toBeLessThan(2);
  await expect(page.getByText('The page changed since this was suggested.')).toHaveCount(0);

  // Calling the editor actions directly from the same signed-in page is refused for lacking edit
  // permission, accept even with the administrator's live preview.
  /** @type {[string, object][]} */
  const direct = [
    ['preview', { suggestionId: id }],
    ['decline', { suggestionId: id }],
    ['accept', { previewId: preview.value.previewId }],
  ];
  for (const [functionKey, payload] of direct) {
    await redirectList(pages.restricted, functionKey, payload);
    const refused = await openSuggestions(pages.restricted, space.key, target.id, functionKey);
    expect(refused, functionKey).toEqual({
      ok: false,
      error: 'You need permission to edit this page.',
    });
  }
  expect((await readPage(calls.admin, target.id)).version).toBe(before.version);

  // The administrator accepts.
  const accepted = await press(page, 'Accept and update page', 'accept');
  expect(accepted).toEqual({
    ok: true,
    value: { outcome: 'accepted', version: before.version + 1 },
  });
  await expect(page.getByText('Page updated')).toBeVisible();
  // The pressed button is gone: the focus moves to Reload page.
  await expect(page.getByRole('button', { name: 'Reload page' })).toBeFocused();

  const after = await readPage(calls.admin, target.id);
  expect(after.version).toBe(before.version + 1);
  expect(
    unintended(before.doc, after.doc, {
      block: 'The quarterly report',
      selected: 'due on Friday',
      replacement: 'due on Thursday',
    }),
  ).toEqual([]);
  const version = await readVersion(calls.admin, target.id, after.version);
  expect(version.authorId).toBe(accounts.admin);
  const name = await displayName(calls.admin, accounts.restricted);
  expect(version.message).toBe(`Suggested edit by ${name} (ref ${id.slice(0, 8)})`);

  // The proposer sees it accepted, by the administrator, in that version.
  const decided = await openSuggestions(pages.restricted, space.key, target.id);
  expect(decided.value.suggestions.map((s) => [s.status, s.decidedBy, s.appliedVersion])).toEqual([
    ['accepted', accounts.admin, after.version],
  ]);
  await expect(pages.restricted.getByText('Accepted', { exact: true })).toBeVisible();
});

test('SE-02 a phrase repeated three times: the proposer picks the second, only the second changes', async ({
  page,
  pages,
  calls,
  pagesRun,
}) => {
  const { space } = pagesRun;
  const target = await pagesRun.createPage(
    'repeated',
    '<p>Ask the release desk first.</p><ul><li><p>Then the release desk decides.</p></li></ul>' +
      '<table><tbody><tr><td><p>Owner: the release desk</p></td></tr></tbody></table>',
  );
  const before = await readPage(calls.admin, target.id);
  await openPage(pages.member, space.key, target.id);
  const { locate, submit } = await suggest(pages.member, {
    from: 'release desk',
    occurrence: 1,
    replacement: 'release board',
  });
  expect(locate.value.count).toBe(3);
  expect(locate.value.choices.map((c) => c.before)).toEqual([
    'Ask the ',
    'Then the ',
    'Owner: the ',
  ]);
  expect(submit.ok).toBe(true);

  await openSuggestions(page, space.key, target.id);
  await press(page, 'Accept', 'preview');
  const accepted = await press(page, 'Accept and update page', 'accept');
  expect(accepted.value.outcome).toBe('accepted');
  const after = await readPage(calls.admin, target.id);
  expect(
    unintended(before.doc, after.doc, {
      block: 'Then the',
      selected: 'release desk',
      replacement: 'release board',
    }),
  ).toEqual([]);
});

test('SE-03 manual selections: kept with their reason, applied by hand, declined with a note or withdrawn, never written', async ({
  page,
  pages,
  calls,
  pagesRun,
}) => {
  const { space, accounts } = pagesRun;
  const target = await pagesRun.createPage(
    'manual',
    '<p>Every request <strong>must be logged</strong> within two days.</p>' +
      `<p>Escalate to <ac:link><ri:user ri:account-id="${accounts.admin}" /></ac:link> after hours.</p>` +
      '<ul><li><p>First list item</p></li><li><p>Second list item</p></li></ul>',
  );
  const before = await readPage(calls.admin, target.id);
  await openPage(pages.member, space.key, target.id);
  const cases = [
    { from: 'request must be logged within', reason: /mixed formatting/ },
    { from: 'Escalate to', to: 'after hours', reason: /mention, date, status/ },
    { from: 'First list item', to: 'Second list item', reason: /more than one paragraph/ },
  ];
  const ids = [];
  for (const { from, to, reason } of cases) {
    const { locate, submit } = await suggest(pages.member, { from, to, replacement: 'Changed' });
    expect(locate.ok, from).toBe(true);
    expect(submit.value.manual, from).toMatch(reason);
    await expect(pages.member.getByText('apply it by hand', { exact: false })).toBeVisible();
    ids.push(submit.value.id);
    await pages.member.keyboard.press('Escape');
  }

  // The administrator sees each as manual: no Accept, Applied by hand and Decline instead.
  const list = await openSuggestions(page, space.key, target.id);
  expect(list.value.suggestions.map((s) => s.state)).toEqual(['manual', 'manual', 'manual']);
  await expect(page.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(0);
  const applied = await answer(page, 'applied', () =>
    page.getByRole('button', { name: 'Applied by hand' }).first().click(),
  );
  expect(applied).toEqual({ ok: true, value: { status: 'applied' } });
  // The list reloads with the applied one under the decided suggestions.
  await expect(page.getByRole('button', { name: 'Applied by hand' })).toHaveCount(2);
  await page.getByRole('button', { name: 'Decline', exact: true }).first().click();
  await page.getByLabel('Note to the person who suggested it (optional)').fill('Not needed.');
  const declined = await press(page, 'Decline suggestion', 'decline');
  expect(declined).toEqual({ ok: true, value: { status: 'declined' } });

  // The member withdraws the third and sees all three decisions.
  await openSuggestions(pages.member, space.key, target.id);
  const withdrawn = await press(pages.member, 'Withdraw', 'withdraw');
  expect(withdrawn).toEqual({ ok: true, value: { status: 'withdrawn' } });
  const mine = await openSuggestions(pages.member, space.key, target.id);
  expect(Object.fromEntries(mine.value.suggestions.map((s) => [s.id, [s.status, s.note]]))).toEqual(
    {
      [ids[0]]: ['applied', ''],
      [ids[1]]: ['declined', 'Not needed.'],
      [ids[2]]: ['withdrawn', ''],
    },
  );
  await expect(pages.member.getByText('Note: Not needed.')).toBeVisible();
  expect((await readPage(calls.admin, target.id)).version).toBe(before.version);
});

test('SE-04 a table cell and an inline-commented phrase are replaced in place; comments stay attached', async ({
  page,
  pages,
  calls,
  pagesRun,
}) => {
  const { space } = pagesRun;
  const target = await pagesRun.createPage(
    'cells and comments',
    '<p>Keep this phrase safe.</p><p>An older note stays commented.</p>' +
      '<table><tbody><tr><th><p>Hotel head</p></th></tr><tr><td><p>Juliet cell text</p></td></tr></tbody></table>',
  );
  await pagesRun.inlineComment(target.id, 'this phrase', 0, 1);
  await pagesRun.inlineComment(target.id, 'An older note', 0, 1);
  const start = await readPage(calls.admin, target.id);
  const marks = comments(start.doc);
  expect(Object.values(marks).sort()).toEqual(['An older note', 'this phrase']);

  await openPage(pages.member, space.key, target.id);
  const cell = await suggest(pages.member, {
    from: 'Juliet cell text',
    replacement: 'Juliet cell words',
  });
  expect(cell.submit.value.manual).toBe('');
  await pages.member.keyboard.press('Escape');
  // Pressing inside commented text opens the comment, so the selection is dragged from after it.
  const commented = await suggest(pages.member, {
    from: 'this phrase',
    backward: true,
    replacement: 'that phrase',
  });
  expect(commented.submit.value.manual).toBe('');

  let before = start;
  for (const [id, change] of [
    [
      cell.submit.value.id,
      { block: 'Juliet', selected: 'Juliet cell text', replacement: 'Juliet cell words' },
    ],
    [
      commented.submit.value.id,
      { block: 'Keep this', selected: 'this phrase', replacement: 'that phrase' },
    ],
  ]) {
    const list = await openSuggestions(page, space.key, target.id);
    expect(list.value.suggestions.map((s) => s.id)).toContain(id);
    // Accept this one: its Accept is the one in the same card as its text.
    const card = page.getByText(`“${change.selected}”`).first();
    await expect(card).toBeVisible();
    const index = list.value.suggestions.findIndex((s) => s.id === id);
    await answer(page, 'preview', () =>
      page.getByRole('button', { name: 'Accept', exact: true }).nth(index).click(),
    );
    const accepted = await press(page, 'Accept and update page', 'accept');
    expect(accepted.value.outcome).toBe('accepted');
    const after = await readPage(calls.admin, target.id);
    expect(unintended(before.doc, after.doc, change)).toEqual([]);
    before = after;
  }
  const now = comments(before.doc);
  expect(Object.keys(now).sort()).toEqual(Object.keys(marks).sort());
  expect(Object.values(now).sort()).toEqual(['An older note', 'that phrase']);
});

test('SE-05 a page changed elsewhere: unchanged text is still accepted, edited text is outdated, an edit after the preview stops the write', async ({
  page,
  pages,
  calls,
  pagesRun,
}) => {
  const { space } = pagesRun;
  const target = await pagesRun.createPage(
    'changed',
    '<p>Alpha line stays here.</p><p>Bravo line will vanish.</p>',
  );
  await openPage(pages.member, space.key, target.id);
  const alpha = await suggest(pages.member, { from: 'stays here', replacement: 'remains here' });
  await pages.member.keyboard.press('Escape');
  const bravo = await suggest(pages.member, { from: 'will vanish', replacement: 'will stay' });
  expect([alpha.submit.ok, bravo.submit.ok]).toEqual([true, true]);

  // Someone edits the page: a new paragraph, and Bravo's text rewritten.
  await pagesRun.edit(target.id, (doc) => {
    doc.content[1] = {
      type: 'paragraph',
      content: [{ type: 'text', text: 'Bravo line was rewritten.' }],
    };
    doc.content.push({
      type: 'paragraph',
      content: [{ type: 'text', text: 'Charlie added later.' }],
    });
    return doc;
  });
  const list = await openSuggestions(page, space.key, target.id);
  expect(Object.fromEntries(list.value.suggestions.map((s) => [s.id, s.state]))).toEqual({
    [alpha.submit.value.id]: 'changed',
    [bravo.submit.value.id]: 'outdated',
  });
  await expect(page.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(1);
  await expect(
    page.getByText('This text changed since the suggestion.', { exact: false }),
  ).toBeVisible();

  // An edit saved between the preview and the confirm: nothing is written.
  const preview = await press(page, 'Accept', 'preview');
  expect(preview.value.changed).toBe(true);
  await expect(page.getByText('The page changed since this was suggested.')).toBeVisible();
  // An edit published through REST leaves no unpublished draft behind.
  expect(preview.value.unpublished).toBe(false);
  const edited = await pagesRun.edit(target.id, (doc) => {
    doc.content.push({
      type: 'paragraph',
      content: [{ type: 'text', text: 'Delta added meanwhile.' }],
    });
    return doc;
  });
  const refused = await press(page, 'Accept and update page', 'accept');
  expect(refused).toEqual({
    ok: false,
    error: 'The page changed since you chose Accept. Choose Accept again.',
  });
  // The confirmation closes and the card shows Accept again, with no Applied by hand of its own.
  await expect(page.getByRole('button', { name: 'Accept and update page' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Applied by hand' })).toHaveCount(1);
  const unchanged = await readPage(calls.admin, target.id);
  expect(unchanged.version).toBe(edited);

  // Reviewed again, it lands on the newest version and changes only its text.
  await openSuggestions(page, space.key, target.id);
  await press(page, 'Accept', 'preview');
  const accepted = await press(page, 'Accept and update page', 'accept');
  expect(accepted.value).toEqual({ outcome: 'accepted', version: edited + 1 });
  const after = await readPage(calls.admin, target.id);
  expect(
    unintended(unchanged.doc, after.doc, {
      block: 'Alpha',
      selected: 'stays here',
      replacement: 'remains here',
    }),
  ).toEqual([]);
  await declineOpen(page, space.key, target.id);
});

test('SE-06 two editors accept the same suggestion at once: exactly one write', async ({
  page,
  pages,
  calls,
  pagesRun,
}) => {
  const { space } = pagesRun;
  const target = await pagesRun.createPage('race', '<p>Race this sentence once.</p>');
  await pagesRun.viewOnlyForRestricted(target.id);
  const before = await readPage(calls.admin, target.id);
  await openPage(pages.restricted, space.key, target.id);
  const { submit } = await suggest(pages.restricted, {
    from: 'this sentence',
    replacement: 'that sentence',
  });
  expect(submit.ok).toBe(true);

  await openSuggestions(page, space.key, target.id);
  await openSuggestions(pages.member, space.key, target.id);
  await press(page, 'Accept', 'preview');
  await press(pages.member, 'Accept', 'preview');
  const results = await Promise.all([
    press(page, 'Accept and update page', 'accept'),
    press(pages.member, 'Accept and update page', 'accept'),
  ]);
  const after = await readPage(calls.admin, target.id);
  expect(after.version).toBe(before.version + 1);
  expect(results.filter((r) => r.ok && r.value.outcome === 'accepted')).toHaveLength(1);
  for (const r of results.filter((x) => !x.ok))
    expect(r.error).toMatch(
      /^(Someone else is accepting this suggestion\.|This suggestion is no longer open\.|The page changed since you chose Accept(\. Choose Accept again\.|, and this text with it\. Apply it by hand or decline it\.))$/,
    );
  expect(
    unintended(before.doc, after.doc, {
      block: 'Race',
      selected: 'this sentence',
      replacement: 'that sentence',
    }),
  ).toEqual([]);
  const version = await readVersion(calls.admin, target.id, after.version);
  expect(version.message).toMatch(ref);
});

test('SE-07 someone who can no longer view the page learns nothing from the popup', async ({
  page,
  pages,
  pagesRun,
}) => {
  const { space } = pagesRun;
  const target = await pagesRun.createPage('hidden', '<p>Hidden text to suggest on.</p>');
  await openPage(pages.restricted, space.key, target.id);
  const { submit } = await suggest(pages.restricted, {
    from: 'Hidden text',
    replacement: 'Shown text',
  });
  expect(submit.ok).toBe(true);
  await openSuggestions(pages.restricted, space.key, target.id);
  // The replacement appears only in the popup, never in the page.
  const stored = pages.restricted.getByText('Shown text', { exact: false });
  await expect(stored).toBeVisible();
  await pagesRun.hideFromRestricted(target.id);
  const refused = await answer(pages.restricted, 'list', () =>
    pages.restricted.getByRole('button', { name: 'Refresh' }).click(),
  );
  expect(refused).toEqual({ ok: false, error: "You can't view this page." });
  await expect(pages.restricted.getByText("You can't view this page.")).toBeVisible();
  await expect(stored).toHaveCount(0);
  await expect(pages.restricted.getByRole('button', { name: 'Withdraw' })).toHaveCount(0);
  await declineOpen(page, space.key, target.id);
});

// The reduced replacement corpus (spec, Proof of concept step 5): one page shaped like a runbook,
// with every selection suggested through the real menu and every replaceable one accepted through
// the real popup. Pass: no write changes anything but the intended text, and every other
// selection is manual with no write.
const runbook = (accountId) =>
  '<h2>Release runbook heading</h2>' +
  '<p>Alpha plain sentence here. Bravo has <strong>bold words</strong> inside.</p>' +
  `<p>Charlie owner <ac:link><ri:user ri:account-id="${accountId}" /></ac:link> then more.</p>` +
  '<ul><li><p>Foxtrot list one</p><ul><li><p>Golf nested item</p></li></ul></li><li><p>Hotel list two</p></li></ul>' +
  '<table><tbody><tr><th><p>India head</p></th></tr><tr><td><p>Juliet cell text</p></td></tr></tbody></table>' +
  '<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Lima info panel text.</p></ac:rich-text-body></ac:structured-macro>' +
  '<ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">More</ac:parameter><ac:rich-text-body><p>Mike expand text.</p></ac:rich-text-body></ac:structured-macro>' +
  '<ac:structured-macro ac:name="excerpt"><ac:rich-text-body><p>November excerpt text.</p></ac:rich-text-body></ac:structured-macro>' +
  '<ac:structured-macro ac:name="code"><ac:parameter ac:name="language">bash</ac:parameter><ac:plain-text-body><![CDATA[echo "oscar code block"]]></ac:plain-text-body></ac:structured-macro>' +
  '<p>Papa closing line with Papa repeated.</p>';

test('SE-08 replacement corpus: every write changes only its text; every other selection is manual and unwritten', async ({
  page,
  pages,
  calls,
  pagesRun,
}) => {
  const { space, accounts } = pagesRun;
  const target = await pagesRun.createPage('corpus runbook', runbook(accounts.admin));
  // Written down before the run: the selection, its class and where its change must land.
  const selections = [
    {
      from: 'Alpha plain sentence',
      kind: 'replace',
      block: 'Alpha plain',
      replacement: 'Alpha simple sentence',
    },
    {
      from: 'runbook heading',
      kind: 'replace',
      block: 'Release runbook',
      replacement: 'runbook title',
    },
    { from: 'Golf nested item', kind: 'replace', block: 'Golf', replacement: 'Golf nested entry' },
    {
      from: 'Juliet cell text',
      kind: 'replace',
      block: 'Juliet',
      replacement: 'Juliet cell words',
    },
    { from: 'Lima info panel', kind: 'replace', block: 'Lima', replacement: 'Lima note panel' },
    {
      from: 'Papa',
      kind: 'choice',
      occurrence: 1,
      nth: 1,
      block: 'Papa closing',
      replacement: 'Quebec',
    },
    { from: 'Bravo has bold', kind: 'manual', reason: /mixed formatting/ },
    { from: 'oscar code', kind: 'manual', reason: /code, a macro/ },
    { from: 'November excerpt', kind: 'manual', reason: /code, a macro/ },
    {
      from: 'Foxtrot list one',
      to: 'Golf nested',
      kind: 'manual',
      reason: /more than one paragraph/,
    },
  ];
  await openPage(pages.member, space.key, target.id);
  const made = [];
  for (const s of selections) {
    const { locate, submit } = await suggest(pages.member, {
      from: s.from,
      to: s.to,
      occurrence: s.occurrence,
      replacement: s.replacement ?? 'Changed',
    });
    expect(locate?.ok, s.from).toBe(true);
    expect(submit?.ok, s.from).toBe(true);
    if (s.kind === 'manual') expect(submit.value.manual, s.from).toMatch(s.reason);
    else expect(submit.value.manual, s.from).toBe('');
    made.push({ ...s, id: submit.value.id });
    await pages.member.keyboard.press('Escape');
  }

  let before = await readPage(calls.admin, target.id);
  const start = before.version;
  for (const s of made.filter((x) => x.kind !== 'manual')) {
    const list = await openSuggestions(page, space.key, target.id);
    const appliable = list.value.suggestions.filter(
      (x) => x.state === 'ready' || x.state === 'changed',
    );
    const index = appliable.findIndex((x) => x.id === s.id);
    expect(index, s.from).toBeGreaterThanOrEqual(0);
    const preview = await answer(page, 'preview', () =>
      page.getByRole('button', { name: 'Accept', exact: true }).nth(index).click(),
    );
    // Nobody is editing: the app's own earlier writes leave no unpublished draft behind.
    expect(preview?.value?.unpublished, s.from).toBe(false);
    const accepted = await press(page, 'Accept and update page', 'accept');
    expect(accepted?.value?.outcome, s.from).toBe('accepted');
    const after = await readPage(calls.admin, target.id);
    expect(after.version, s.from).toBe(before.version + 1);
    expect(
      unintended(before.doc, after.doc, {
        block: s.block,
        selected: s.from,
        replacement: s.replacement,
        nth: s.nth ?? 0,
      }),
      s.from,
    ).toEqual([]);
    before = after;
  }
  const replaced = made.filter((x) => x.kind !== 'manual').length;
  expect(before.version).toBe(start + replaced);
  // The manual ones are still open and manual; reviewing them wrote nothing.
  const left = await openSuggestions(page, space.key, target.id);
  expect(left.value.suggestions.map((x) => x.state)).toEqual([
    'manual',
    'manual',
    'manual',
    'manual',
  ]);
  await declineOpen(page, space.key, target.id);
});

test('SE-09 unpublished edits: an unwarned accept is refused once someone types in the editor; the preview then warns', async ({
  page,
  pages,
  calls,
  pagesRun,
}) => {
  const { space } = pagesRun;
  const target = await pagesRun.createPage(
    'unpublished',
    '<p>The audit closes on Monday.</p><p>Drafts go to the auditor.</p>',
  );
  await openPage(pages.member, space.key, target.id);
  const { submit } = await suggest(pages.member, { from: 'on Monday', replacement: 'on Tuesday' });
  expect(submit.ok).toBe(true);

  // No one is editing: the preview shows no warning.
  await openSuggestions(page, space.key, target.id);
  const first = await press(page, 'Accept', 'preview');
  expect(first.value.unpublished).toBe(false);
  await expect(page.getByText(unpublishedWarning)).toHaveCount(0);

  // The member types in the editor and doesn't publish; the draft, read independently, holds it.
  // Confluence saves the draft on its own schedule, and its collaborative editor sometimes drops
  // an edit when it resyncs (seen on CI: "Saved", the typed text gone), so the member opens the
  // editor again and retypes; only that the draft holds the text matters here.
  let drafted = false;
  for (let attempt = 1; attempt <= 3 && !drafted; attempt++) {
    await typeUnpublished(
      pages.member,
      space.key,
      target.id,
      'Drafts go to the auditor.',
      ' Typed.',
    );
    drafted = await expect
      .poll(async () => (await readDraft(calls.admin, target.id)).includes('Typed.'), {
        timeout: 45_000,
      })
      .toBe(true)
      .then(
        () => true,
        () => false,
      );
  }
  expect(drafted, 'the draft never held the typed text after 3 tries').toBe(true);
  const before = await readPage(calls.admin, target.id);
  const refused = await press(page, 'Accept and update page', 'accept');
  expect(refused).toEqual({
    ok: false,
    error: 'Someone has started editing this page since you chose Accept. Choose Accept again.',
  });
  expect((await readPage(calls.admin, target.id)).version).toBe(before.version);

  // Previewed again, the warning shows, and that accept is the reviewer's informed choice.
  await openSuggestions(page, space.key, target.id);
  const second = await press(page, 'Accept', 'preview');
  expect(second.value.unpublished).toBe(true);
  await expect(page.getByText(unpublishedWarning)).toBeVisible();
  const accepted = await press(page, 'Accept and update page', 'accept');
  expect(accepted.value).toEqual({ outcome: 'accepted', version: before.version + 1 });
  const after = await readPage(calls.admin, target.id);
  expect(
    unintended(before.doc, after.doc, {
      block: 'The audit',
      selected: 'on Monday',
      replacement: 'on Tuesday',
    }),
  ).toEqual([]);
});

test('SE-10 the space overview offers the form for its home page; closed, nothing is sent', async ({
  pages,
  pagesRun,
}) => {
  const { space } = pagesRun;
  const member = pages.member;
  // Confluence names the overview's content with the type "space" and the home page's ID.
  await openOverview(member, space.key);
  const locate = await openForm(member, { from: 'Spaces help your team' });
  expect(locate.ok).toBe(true);
  expect(locate.value.count).toBe(1);
  await expect(member.getByLabel('Replace with')).toBeVisible();
  await expect(member.getByText('Suggestions work on published pages only.')).toBeHidden();
  await member.keyboard.press('Escape');
  await expect(member.getByLabel('Replace with')).toBeHidden();
});

/**
 * Types `text` once into an empty field, a 40 ms key delay with the page's CPU slowed 30 times,
 * then does `next` with no pause and still slowed. A letter lost here is a product bug: never type
 * it again. `fill()` sets the text in one event and can't show the loss.
 */
async function typeFast(page, field, text, next = async () => {}) {
  await expect(field).toHaveValue('');
  await field.focus();
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 30 });
    await field.pressSequentially(text, { delay: 40, timeout: 90_000 });
    return await next();
  } finally {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await cdp.detach();
  }
}

test('SE-11 typed fast on a slow page, a replacement, a reason and a decline note are kept whole: shown, stored and written', async ({
  page,
  pages,
  calls,
  pagesRun,
}) => {
  const { space } = pagesRun;
  const member = pages.member;
  const target = await pagesRun.createPage(
    'typed fast',
    '<p>The quarterly report is due on Friday.</p><p>Send it to finance soon.</p>',
  );
  const before = await readPage(calls.admin, target.id);
  const replacement = 'due on Thursday, before noon';
  const reason = 'The deadline moved again.';

  await openPage(member, space.key, target.id);
  expect((await openForm(member, { from: 'due on Friday' })).ok).toBe(true);
  const replaceWith = member.getByLabel('Replace with');
  const why = member.getByLabel('Reason (optional)');
  await typeFast(member, replaceWith, replacement);
  // Long enough for a late render to put older text back.
  await member.waitForTimeout(1500);
  await expect(replaceWith).toHaveValue(replacement);
  await expect(replaceWith).toBeFocused();
  // Sent with no pause after the reason's last key.
  const send = member.getByRole('button', { name: 'Suggest edit' });
  const submit = await answer(
    member,
    'submit',
    () =>
      typeFast(member, why, reason, async () => {
        await send.focus();
        await member.keyboard.press('Enter');
      }),
    { timeout: 120_000 },
  );
  expect(submit).toMatchObject({ ok: true, value: { manual: '' } });
  await member.keyboard.press('Escape');
  const other = await suggest(member, { from: 'to finance', replacement: 'to audit' });
  expect(other.submit.ok).toBe(true);
  await member.keyboard.press('Escape');
  const third = await suggest(member, { from: 'soon', replacement: 'today' });
  expect(third.submit.ok).toBe(true);

  // Stored whole, and shown to the editor in the confirmation as it is then written.
  const list = await openSuggestions(page, space.key, target.id);
  expect(list.value.suggestions.map((s) => [s.id, s.replacement, s.reason])).toEqual([
    [submit.value.id, replacement, reason],
    [other.submit.value.id, 'to audit', ''],
    [third.submit.value.id, 'today', ''],
  ]);
  await answer(page, 'preview', () =>
    page.getByRole('button', { name: 'Accept', exact: true }).first().click(),
  );
  await expect(page.getByRole('button', { name: 'Accept and update page' })).toBeVisible();
  await expect(page.getByText(`“${replacement}”`, { exact: true })).toBeVisible();
  await expect(page.getByText(`Reason: ${reason}`, { exact: true })).toBeVisible();
  const accepted = await press(page, 'Accept and update page', 'accept');
  expect(accepted.value).toEqual({ outcome: 'accepted', version: before.version + 1 });
  const after = await readPage(calls.admin, target.id);
  expect(
    unintended(before.doc, after.doc, {
      block: 'The quarterly report',
      selected: 'due on Friday',
      replacement,
    }),
  ).toEqual([]);

  // The other two are declined, with both notes open: each keeps its own text, also when the
  // first one's card leaves the list.
  await openSuggestions(page, space.key, target.id);
  const decline = page.getByRole('button', { name: 'Decline', exact: true });
  const note = page.getByLabel('Note to the person who suggested it (optional)');
  const confirm = page.getByRole('button', { name: 'Decline suggestion' });
  await decline.first().click();
  await expect(note).toBeFocused();
  await decline.click();
  await expect(note).toHaveCount(2);
  await typeFast(page, note.nth(1), 'Finance has its own copy.');
  await page.waitForTimeout(1500);
  await expect(note.nth(1)).toHaveValue('Finance has its own copy.');
  await expect(note.nth(1)).toBeFocused();
  // Sent with no pause after the last key.
  const first = await answer(
    page,
    'decline',
    () =>
      typeFast(page, note.nth(0), 'Finance keeps it.', async () => {
        await confirm.nth(0).focus();
        await page.keyboard.press('Enter');
      }),
    { timeout: 120_000 },
  );
  expect(first).toEqual({ ok: true, value: { status: 'declined' } });
  await expect(note).toHaveCount(1);
  await expect(note).toHaveValue('Finance has its own copy.');
  // Cancel keeps the note for the next Decline.
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(note).toHaveCount(0);
  await decline.click();
  await expect(note).toHaveValue('Finance has its own copy.');
  const second = await press(page, 'Decline suggestion', 'decline');
  expect(second).toEqual({ ok: true, value: { status: 'declined' } });

  // Read back by the person who suggested them.
  const mine = await openSuggestions(member, space.key, target.id);
  expect(
    Object.fromEntries(
      mine.value.suggestions.map((s) => [s.id, [s.status, s.replacement, s.reason, s.note]]),
    ),
  ).toEqual({
    [submit.value.id]: ['accepted', replacement, reason, ''],
    [other.submit.value.id]: ['declined', 'to audit', '', 'Finance keeps it.'],
    [third.submit.value.id]: ['declined', 'today', '', 'Finance has its own copy.'],
  });
  await expect(member.getByText('Note: Finance keeps it.', { exact: true })).toBeVisible();
});

test('SE-12 a submit whose answer is lost: sent again unchanged it is the first suggestion, sent again changed it is refused and says so', async ({
  page,
  pages,
  pagesRun,
}) => {
  const { space } = pagesRun;
  const member = pages.member;
  const target = await pagesRun.createPage(
    'answer lost',
    '<p>The quarterly report is due on Friday.</p>',
  );
  await openPage(member, space.key, target.id);
  expect((await openForm(member, { from: 'due on Friday' })).ok).toBe(true);
  const replaceWith = member.getByLabel('Replace with');
  const send = () => press(member, 'Suggest edit', 'submit');
  await replaceWith.fill('due on Monday');
  const restore = await loseSubmit(member);
  await member.getByRole('button', { name: 'Suggest edit', exact: true }).click();
  await expect(member.getByText('Connection failed. Try again.')).toBeVisible({ timeout: 45_000 });
  await restore();

  // Changed: refused, with what to do, and the dialog keeps the new text.
  await replaceWith.fill('due on Tuesday');
  const already =
    "An earlier version of this suggestion was already sent. To change it, withdraw it under Suggestions if it's still open, then suggest the edit again.";
  expect(await send()).toEqual({ ok: false, error: already });
  await expect(member.getByText(already)).toBeVisible();
  await expect(replaceWith).toHaveValue('due on Tuesday');

  // As first written: the first suggestion, and the only one.
  await replaceWith.fill('due on Monday');
  const again = await send();
  expect(again).toMatchObject({ ok: true, value: { manual: '' } });
  await expect(member.getByText('Suggestion sent')).toBeVisible();
  const list = await openSuggestions(page, space.key, target.id);
  expect(list.value.suggestions.map((s) => [s.id, s.replacement])).toEqual([
    [again.value.id, 'due on Monday'],
  ]);
  await declineOpen(page, space.key, target.id);

  // Two versions under one key at the same moment: one is stored, the other refused.
  await openPage(member, space.key, target.id);
  expect((await openForm(member, { from: 'quarterly' })).ok).toBe(true);
  await replaceWith.fill('monthly');
  const both = await sendTwice(member, 'yearly', () =>
    member.getByRole('button', { name: 'Suggest edit', exact: true }).click(),
  );
  expect(both.map((r) => r.answer.ok).sort()).toEqual([false, true]);
  expect(both.find((r) => !r.answer.ok)?.answer.error).toBe(already);
  const stored = both.find((r) => r.answer.ok);
  const now = await openSuggestions(page, space.key, target.id);
  expect(
    now.value.suggestions.filter((s) => s.status === 'open').map((s) => [s.id, s.replacement]),
  ).toEqual([[stored?.answer.value.id, stored?.replacement]]);
  await declineOpen(page, space.key, target.id);
});
