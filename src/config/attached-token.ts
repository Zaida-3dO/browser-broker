import type { Environment } from './environment.ts';

/**
 * The connect token to hand one attached browser.
 *
 * Its own when it has one. The shared `BROKER_ATTACHED_TOKEN` only when it is
 * the sole attached browser: two attached names are two profiles, each with a
 * token of its own, and sending one profile's token to another gets it refused
 * rather than asked for approval.
 */
export function attachedTokenFor(
  environment: Pick<Environment, 'attachedBrowsers' | 'attachedToken' | 'attachedTokens'>,
  browser: string,
): string | undefined {
  const own = environment.attachedTokens?.get(browser);
  if (own !== undefined) return own;
  return environment.attachedBrowsers.length === 1 ? environment.attachedToken : undefined;
}
