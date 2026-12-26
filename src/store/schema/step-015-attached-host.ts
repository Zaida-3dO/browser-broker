import type { Database } from 'better-sqlite3';

import type { Step } from './steps.ts';

/**
 * Step fifteen: which process holds an attached browser's one connection
 * (`DECISIONS.md` §13s).
 *
 * The extension makes a tab group per connection, so the processes on a
 * machine share one. The process holding it writes the address the others join
 * it at here; a row whose process has ended is replaced by the next process
 * that finds nobody answering.
 *
 * **Not `browsers.endpoint`**, which is where a launched browser's debugging
 * address goes: `status` and `doctor` read an attached row as a browser this
 * service holds no address for, and that stays true — this is the address of a
 * broker process, not of a browser.
 *
 * **No foreign key**, because the connection is opened before the claim that
 * needs it is granted, and a first claim's browser has no row yet.
 *
 * `endpoint` carries an unguessable path and is the whole key to that door. It
 * is read by the code that joins and by nothing that reports.
 */
export const STEP_FIFTEEN_SQL: readonly string[] = [
  `
CREATE TABLE attached_hosts (
  browser_id  TEXT PRIMARY KEY,
  endpoint    TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT
`,
];

export const stepFifteen: Step = {
  version: 15,
  summary: 'Which process holds an attached browser’s shared connection, and where to join it.',
  apply: (db: Database) => {
    for (const statement of STEP_FIFTEEN_SQL) {
      db.exec(statement);
    }
  },
};
