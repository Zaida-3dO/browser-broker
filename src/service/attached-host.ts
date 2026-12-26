import type { HostRecord } from '../attach/session.ts';
import type { BrowserId } from '../browser/driver.ts';
import type { StoreHandle } from '../store/open.ts';

/**
 * The store's half of sharing one extension connection: a row naming the
 * process that holds it (`DECISIONS.md` §13s, schema step fifteen).
 *
 * The row decides nothing by itself. Whether its process is still there is
 * found by joining it (`attach/session.ts`), so a crash leaves a wrong row and
 * no wrong behaviour. What the store does decide is who takes over: comparing
 * and swapping happen in one immediate transaction, so of two processes that
 * found the same dead row, one is told it is the host and the other is not.
 */
export function attachedHostRecord(
  store: StoreHandle,
  browser: BrowserId,
  mayHost: boolean,
): HostRecord {
  const read = (): string | undefined =>
    store.db
      .prepare<[BrowserId], { endpoint: string }>(
        'SELECT endpoint FROM attached_hosts WHERE browser_id = ?',
      )
      .get(browser)?.endpoint;

  return {
    mayHost,
    read,
    claim: (seen, mine) =>
      store.immediate(({ db }) => {
        if (read() !== seen) return { value: false };
        db.prepare(
          `INSERT INTO attached_hosts (browser_id, endpoint) VALUES (?, ?)
           ON CONFLICT (browser_id) DO UPDATE
             SET endpoint = excluded.endpoint,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        ).run(browser, mine);
        return { value: true };
      }),
    clear: (mine) => {
      try {
        store.db
          .prepare('DELETE FROM attached_hosts WHERE browser_id = ? AND endpoint = ?')
          .run(browser, mine);
      } catch {
        // The store may be closed already: this runs as a process ends. The
        // row is then stale, which every reader of it expects.
      }
    },
  };
}
