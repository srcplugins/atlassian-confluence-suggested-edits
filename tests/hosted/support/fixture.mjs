// The Playwright fixture for Suggested Edits' journeys. The test's own `page` and `confluence` act
// as the administrator; `pages.member` and `pages.restricted` are the member's and the restricted
// user's saved sessions. `pagesRun` opens a journaled page run (support/pages.mjs) and always
// cleans it up, also when an assertion failed.
import {
  test as base,
  expect,
  confluenceCall,
  confluenceTarget,
} from '@srcplugins/atlassian-forge-test-framework/confluence';
import { pageRun } from './pages.mjs';

const profiles = ['member', 'restricted'];

export const test = base.extend({
  sessions: async ({ browser }, use) => {
    const contexts = {};
    try {
      for (const profile of profiles)
        contexts[profile] = await browser.newContext({
          storageState: `${confluenceTarget().authDirectory}/${profile}.json`,
          viewport: { width: 1440, height: 1100 },
        });
      await use(contexts);
    } finally {
      for (const context of Object.values(contexts)) await context.close();
    }
  },
  pages: async ({ sessions }, use) => {
    const pages = {};
    for (const profile of profiles) {
      pages[profile] = await sessions[profile].newPage();
      pages[profile].setDefaultTimeout(20_000);
      // Page loads keep the lane's longer limit: the shared site is slow to load when busy.
      pages[profile].setDefaultNavigationTimeout(45_000);
    }
    await use(pages);
  },
  calls: async ({ confluence, sessions }, use) => {
    await use({
      admin: confluence,
      member: confluenceCall(sessions.member.request),
      restricted: confluenceCall(sessions.restricted.request),
    });
  },
  pagesRun: async ({ calls, page }, use, info) => {
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(45_000);
    const r = await pageRun(calls);
    const started = Date.now();
    try {
      await use(r);
    } finally {
      r.run.state.title = info.title;
      r.run.state.exerciseMs = Date.now() - started;
      r.run.state.testStatus = info.status;
      r.run.persist();
      if (info.status !== info.expectedStatus)
        await page
          .screenshot({ path: `${confluenceTarget().runs}/${r.run.state.runId}-failure.png` })
          .catch(() => {});
      await r.cleanup();
    }
  },
});
export { expect };
