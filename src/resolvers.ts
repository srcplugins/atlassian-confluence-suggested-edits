import { resolveSafely } from './shared/resolver.mjs';
import { createConfluence, type ConfluenceDeps } from './integration';
import { requireLicense, type AppLicense } from './license';
import { createService, UserError } from './service';

type ResolverRequest = { context?: unknown; payload?: unknown } | null | undefined;

export function registerResolvers({
  Resolver,
  api,
  route,
  appContext,
}: ConfluenceDeps & {
  Resolver: typeof import('@forge/resolver').default;
  appContext(): AppLicense;
}) {
  const service = createService({ confluence: createConfluence({ api, route }) });
  const resolver = new Resolver();
  resolver.define('load', (request: ResolverRequest) =>
    resolveSafely(
      () => {
        requireLicense(appContext());
        return service.load(request?.context, request?.payload);
      },
      (error) => error instanceof UserError,
    ),
  );
  return resolver.getDefinitions();
}
