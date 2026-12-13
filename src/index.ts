import Resolver from '@forge/resolver';
import api, { route, getAppContext, privacy } from '@forge/api';
import { kvs, Sort, Filter, FilterConditions } from '@forge/kvs';
import { createCleanup } from './cleanup';
import { createStore } from './integration';
import { createPrivacyReport } from './privacy';
import { registerResolvers } from './resolvers';

const sdk = { api, route, kvs, Sort, Filter, FilterConditions };
const appContext = () => {
  const c = getAppContext();
  return { environmentType: c.environmentType, license: c.license };
};
export const handler = registerResolvers({ Resolver, appContext, ...sdk });
/** Weekly, with or without a license: Atlassian's personal data report. */
export const privacyReport = async () => {
  await createPrivacyReport({ store: createStore(sdk), privacy })();
};
/** Daily, with or without a license: deletes expired suggestions (spec, Data). */
export const cleanup = async () => {
  await createCleanup({ store: createStore(sdk) })();
};
