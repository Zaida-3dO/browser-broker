/**
 * Where the shared process listens (`DECISIONS.md` §13u).
 *
 * A named pipe on Windows and a socket beside the store elsewhere. The name
 * carries a digest of the store, the build and the configuration, so a caller
 * only ever reaches a process that reads them as it does: after an upgrade or
 * an edit to the settings, the next caller starts a new one, and one already
 * running keeps serving only the callers it has. The act-site list is left out, because callers may differ on it and
 * hand theirs over when they connect.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ACT_SITES_VARIABLE = 'BROKER_ATTACHED_ACT_SITES';

/** The host's own entry point, beside this build. */
export function hostScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const extension = path.extname(fileURLToPath(import.meta.url));
  return path.join(here, '..', 'bin', `broker-host${extension}`);
}

function buildStamp(): string {
  try {
    return String(fs.statSync(hostScript()).mtimeMs);
  } catch {
    return 'unbuilt';
  }
}

export function hostAddress(
  env: Readonly<Record<string, string | undefined>>,
  databasePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const settings = Object.keys(env)
    .filter((key) => key.startsWith('BROKER_') && key !== ACT_SITES_VARIABLE)
    .sort()
    .map((key) => [key, env[key]]);
  const digest = createHash('sha256')
    .update(JSON.stringify([databasePath, buildStamp(), settings]))
    .digest('hex')
    .slice(0, 16);
  return platform === 'win32'
    ? // external-ref-ok-next-line: the platform's named-pipe namespace, not a machine path
      `\\\\.\\pipe\\browser-broker-${digest}`
    : path.join(path.dirname(databasePath), `host-${digest}.sock`);
}
