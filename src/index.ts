import Resolver from '@forge/resolver';
import api, { route, getAppContext } from '@forge/api';
import { registerResolvers } from './resolvers';

const appContext = () => {
  const c = getAppContext();
  return { environmentType: c.environmentType, license: c.license };
};
export const handler = registerResolvers({ Resolver, api, route, appContext });
