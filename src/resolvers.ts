import { resolveSafely } from './shared/resolver.mjs';
import { createConfluence, createStore, type ConfluenceDeps, type StoreDeps } from './integration';
import { requireLicense, type AppLicense } from './license';
import { caller, createService, UserError, type Caller, type Service } from './service';

// Forge passes { context, payload }; anything else fails the context check.
type ResolverRequest = { context?: unknown; payload?: unknown } | null | undefined;

// The selection menu's resolvers and the byline's; each checks its module from the context.
const menu = ['locate', 'submit'] as const;
const byline = ['list', 'preview', 'accept', 'check', 'decline', 'withdraw', 'applied'] as const;
const modules = {
  'confluence:contextMenu': new Set<string>(menu),
  'confluence:contentBylineItem': new Set<string>(byline),
};

function moduleOf(context: unknown) {
  const extension =
    context && typeof context === 'object' && 'extension' in context
      ? (context as { extension?: { type?: unknown } }).extension
      : undefined;
  const type = extension?.type;
  return typeof type === 'string' && type in modules
    ? modules[type as keyof typeof modules]
    : undefined;
}

export function registerResolvers({
  Resolver,
  appContext,
  now = Date.now,
  ...deps
}: ConfluenceDeps &
  StoreDeps & {
    Resolver: typeof import('@forge/resolver').default;
    /** This invocation's environment and license, from the Forge runtime. */
    appContext(): AppLicense;
    /** The clock, in milliseconds; tests inject one. */
    now?: () => number;
  }) {
  const service = createService({
    confluence: createConfluence(deps),
    store: createStore({ ...deps, now }),
    now,
  });
  const resolver = new Resolver();
  const define = (
    name: (typeof menu)[number] | (typeof byline)[number],
    run: (s: Service, who: Caller, payload: unknown) => Promise<unknown>,
  ) =>
    resolver.define(name, (request: ResolverRequest) =>
      resolveSafely(
        () => {
          const who = caller(request?.context);
          if (!moduleOf(request?.context)?.has(name))
            throw new UserError('This action isn’t available here.');
          requireLicense(appContext());
          return run(service, who, request?.payload);
        },
        (error) => error instanceof UserError,
      ),
    );
  define('locate', (s, who) => s.locate(who));
  define('submit', (s, who, payload) => s.submit(who, payload));
  define('list', (s, who) => s.list(who));
  define('preview', (s, who, payload) => s.preview(who, payload));
  define('accept', (s, who, payload) => s.accept(who, payload));
  define('check', (s, who, payload) => s.check(who, payload));
  define('decline', (s, who, payload) => s.decline(who, payload));
  define('withdraw', (s, who, payload) => s.withdraw(who, payload));
  define('applied', (s, who, payload) => s.applied(who, payload));
  return resolver.getDefinitions();
}
