// The exploratory QA page: one persistent, run-marked page in the app's fixture space, made by the
// administrator, with one open suggestion by the member made through the app's real selection
// menu, so a read-only QA pass has a published page to select text on, a Suggestions popup with
// an open suggestion, and an Accept confirmation to open and cancel. Like Label History's
// "Production smoke page (kept)" in its fixture space, it is a FixtureRun page whose journal is marked
// `kept` and never cleaned up; the journeys' runs make and purge only their own pages.
//
// Run it again at any time: it creates the page only when its journal has none, verifies the
// page's title, space and text, and has the member suggest again only when the member has no
// open suggestion on it (after a QA pass decided it, or once the daily cleanup deleted it 180
// days after it was made). Every write is journaled before it is sent and never repeated: an
// unresolved one stops the next run for inspection. It ends by reading the page and the popup
// back as the administrator.
//   SUGGESTED_EDITS_PREPARE=1 node tests/hosted/prepare-qa-page.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { FixtureRun, markers } from '@srcplugins/atlassian-forge-test-framework/core';
import {
  confluenceCall,
  confluenceTarget,
  findSpace,
  journalFile,
  pageAdapter,
  pagePath,
  tokenRequest,
} from '@srcplugins/atlassian-forge-test-framework/confluence';
import {
  client as jiraClient,
  siteLease,
  tokenRequest as jiraTokenRequest,
} from '@srcplugins/atlassian-forge-test-framework/jira';
import { leaseUses } from '../../forge-test.mjs';
import { openPage, openSuggestions, suggest } from './support/app.mjs';

assert.equal(process.env.SUGGESTED_EDITS_PREPARE, '1', 'Explicit fixture write required');

const app = 'suggested-edits';
const kept = 'exploratory QA page';
const name = 'Exploratory QA page (kept)';
const body = [
  '<p>Synthetic data only. This page is kept for read-only exploratory QA of Suggested Edits.</p>',
  '<h2>Incident response</h2>',
  '<p>Acknowledge a page within 15 minutes and post an update in the incident channel.</p>',
  '<p>Write the incident review within 5 working days of the incident.</p>',
  '<h2>Escalation</h2>',
  '<ul><li><p>Escalate to the duty manager after 30 minutes without a fix.</p></li>',
  '<li><p>Call the vendor only when the duty manager agrees.</p></li></ul>',
  '<p>Keep this page short: link to the detailed runbooks instead of copying them.</p>',
].join('');
const suggestion = {
  from: 'within 5 working days',
  replacement: 'within 3 working days',
  reason: 'Synthetic QA suggestion: reviews are due sooner now.',
};
const suggestStep = 'member suggests on the QA page';

const target = confluenceTarget();
const request = await tokenRequest();
const admin = confluenceCall(request);

/** Holds the site as a hosted run would, with what this app's runs declare they use. */
async function holdSite() {
  const jira = await jiraTokenRequest();
  const lease = siteLease(jiraClient(jira), { holder: `${app} QA page`, uses: leaseUses });
  await lease.acquire();
  const timer = setInterval(() => void lease.renew().catch(() => {}), 5 * 60_000);
  return async () => {
    clearInterval(timer);
    await lease.release().catch(() => console.error('Lease not released; it expires on its own.'));
    await jira.dispose();
  };
}

/** The kept QA page's journal on this site, or null. More than one stops the run. */
function keptJournal() {
  if (!existsSync(target.runs)) return null;
  const found = readdirSync(target.runs)
    .filter((file) => /^[0-9a-f-]{36}\.json$/.test(file))
    .map((file) => JSON.parse(readFileSync(`${target.runs}/${file}`, 'utf8')))
    .filter((state) => state.app === app && state.site === target.host && state.kept === kept);
  assert.ok(found.length <= 1, `More than one ${kept} journal; inspect`);
  return found[0] ?? null;
}

/**
 * The suggestions popup as `page` sees it; the list index can lag a fresh submit briefly.
 * @param {any} page @param {string} spaceKey @param {string} pageId
 * @param {(value: any) => boolean} [ready]
 */
async function listed(page, spaceKey, pageId, ready = () => true) {
  for (let attempt = 1; ; attempt++) {
    const list = await openSuggestions(page, spaceKey, pageId);
    await page.keyboard.press('Escape');
    assert.equal(list?.ok, true, 'The Suggestions popup refused the list');
    if (ready(list.value) || attempt === 5) return list.value;
    await new Promise((done) => setTimeout(done, 3000));
  }
}

const release = await holdSite();
let browser;
try {
  const space = await findSpace(admin, app);
  assert.ok(space, 'Fixture space missing: run forge-test prepare.');
  const me = await admin('/wiki/rest/api/user/current');
  assert.equal(me.status, 200, 'Administrator unavailable');

  let state = keptJournal();
  const runId = state?.runId ?? randomUUID();
  const adapter = pageAdapter(admin, space, runId);
  const journal = journalFile(runId);
  let run;
  if (state) {
    assert.equal(state.projectId, space.id, 'QA page journal is for another space; inspect');
    run = new FixtureRun({ state, save: journal.save, adapters: { page: adapter } });
  } else {
    run = FixtureRun.create({
      app,
      site: target.host,
      projectId: space.id,
      save: journal.save,
      adapters: { page: adapter },
      runId,
    });
    run.state.kept = kept;
    run.persist();
    state = run.state;
  }

  let entry = state.resources.find((r) => r.kind === 'page');
  if (!entry) {
    const marker = markers.runMarker(runId, 1);
    entry = await run.create('page', { marker, title: `${marker} ${name}`, body });
    console.log(`Created the QA page ${entry.id}.`);
  } else {
    assert.equal(entry.status, 'created', `QA page ${entry.status}; inspect its journal`);
    await adapter.verify(entry);
  }
  const page = await admin(`/wiki/api/v2/pages/${entry.id}?body-format=storage`);
  assert.equal(page.status, 200, 'QA page unreadable');
  assert.equal(page.body.status, 'current', 'QA page is not published; inspect');
  const occurrences = page.body.body.storage.value.split(suggestion.from).length - 1;
  assert.equal(occurrences, 1, 'QA page text changed; inspect its history');

  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const open = async (profile) => {
    const context = await browser.newContext({
      storageState: `${target.authDirectory}/${profile}.json`,
      viewport: { width: 1440, height: 1100 },
    });
    const tab = await context.newPage();
    tab.setDefaultTimeout(20_000);
    return tab;
  };
  const accountOf = async (tab) => {
    const user = await confluenceCall(tab.context().request)('/wiki/rest/api/user/current');
    assert.ok(user.status === 200 && user.body?.type === 'known', 'Signed-in account unavailable');
    return user.body.accountId;
  };
  const member = await open('member');
  const memberId = await accountOf(member);
  assert.notEqual(memberId, me.body.accountId, 'The member session is the administrator');
  const mine = (value) => value.suggestions.filter((s) => s.status === 'open' && s.mine);
  const own = mine(await listed(member, space.key, entry.id));
  assert.ok(own.length <= 1, 'The member has more than one open suggestion here; inspect');
  const last = state.checks.filter((c) => c.name === suggestStep).at(-1);
  if (own.length === 1) {
    if (last?.value === 'sending') run.check(suggestStep, `listed ${own[0].id}`);
  } else {
    assert.notEqual(last?.value, 'sending', 'An earlier suggestion was not confirmed; inspect');
    run.check(suggestStep, 'sending');
    await openPage(member, space.key, entry.id);
    const { locate, submit } = await suggest(member, suggestion);
    assert.equal(locate?.ok && locate.value.count, 1, 'The text is not one place on the page');
    assert.ok(submit?.ok && submit.value.manual === '', 'The suggestion was refused or manual');
    run.check(suggestStep, `submitted ${submit.value.id}`);
    console.log(`The member suggested ${submit.value.id}.`);
  }

  // Read back as the administrator, an editor: exactly the member's suggestion, ready to accept.
  const reviewer = await open('admin');
  const value = await listed(reviewer, space.key, entry.id, (v) =>
    v.suggestions.some((s) => s.status === 'open'),
  );
  const shown = value.suggestions.filter((s) => s.status === 'open');
  assert.equal(value.canUpdate, true, 'The administrator cannot review here');
  assert.equal(shown.length, 1, 'Expected exactly one open suggestion');
  assert.equal(shown[0].proposer, memberId, 'The open suggestion is not the member’s');
  assert.equal(shown[0].selected, suggestion.from);
  assert.equal(shown[0].replacement, suggestion.replacement);
  assert.equal(shown[0].state, 'ready');
  run.check('read back', `${shown[0].id} open, ready, version ${page.body.version.number}`);
  console.log(
    `QA page "${page.body.title}" (${entry.id}) at ${target.site}${pagePath(space.key, entry.id)}: version ${page.body.version.number}, one open suggestion ${shown[0].id} by the member, ready.`,
  );
} finally {
  await browser?.close();
  await request.dispose();
  await release();
}
