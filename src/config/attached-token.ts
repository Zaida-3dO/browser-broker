import type { Environment } from './environment.ts';

/**
 * The connect token to hand one attached browser.
 *
 * Its own when it has one. The shared `BROKER_ATTACHED_TOKEN` only when it is
 * the sole attached browser: two attached names are two profiles, each with a
 * token of its own, and sending one profile's token to another gets it refused
 * rather than asked for approval.
 *
 * The extension offers its token as a whole assignment to copy. Pasted after
 * the `=` of a setting here, that would be sent as the token and refused, so
 * the assignment's own name is taken off.
 */
export function attachedTokenFor(
  environment: Pick<Environment, 'attachedBrowsers' | 'attachedToken' | 'attachedTokens'>,
  browser: string,
): string | undefined {
  const own = environment.attachedTokens?.get(browser);
  const token =
    own ?? (environment.attachedBrowsers.length === 1 ? environment.attachedToken : undefined);
  return token?.replace(/^PLAYWRIGHT_MCP_EXTENSION_TOKEN=/u, '');
}
