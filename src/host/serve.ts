/**
 * One process serving every caller (`DECISIONS.md` §13u).
 *
 * An attached browser shows one tab group per connection to its extension, and
 * two connections cannot share a group. A process per caller is therefore a
 * group per caller. Here one process holds the connection and each caller is a
 * stream into it, speaking the same protocol it would speak to a process of its
 * own.
 *
 * What a process of its own did by exiting, this does when a caller's stream
 * ends: the caller's attached tabs are given back. It also does what nothing
 * did while no process outlived a call: lapsed leases are swept on a timer, and
 * an attached connection nobody holds a lease on is let go, which closes its
 * tabs and removes its group.
 */
import type { BrokerService } from '../adapter/service-seam.ts';
import { runForCaller } from '../config/act-sites.ts';
import { linesFrom, serveSession } from '../tool/session.ts';

/** How long an attached browser with no lease keeps its connection. */
export const IDLE_BROWSER_MS = 2 * 60_000;

/** How long the process stays with no caller and nothing held. */
export const IDLE_HOST_MS = 10 * 60_000;

export interface HostParts {
  readonly service: BrokerService;
  readonly attachedBrowsers: readonly string[];
  /** Whether any live lease or queue place names this browser. */
  readonly hasClaim: (browser: string) => boolean;
  /** Whether a connection to this browser is held. */
  readonly holds: (browser: string) => boolean;
  readonly detach: (browser: string) => Promise<void>;
  /** Expire lapsed leases and close their tabs. */
  readonly sweep: () => Promise<void>;
  /** Read a caller's act-site list, as it arrived in its environment. */
  readonly actSitesOf?: (raw: string | undefined) => readonly string[];
  readonly browserGuide?: string;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
}

export interface Host {
  /** Answer one caller until its stream ends, then give back what it held. */
  readonly serve: (
    input: AsyncIterable<string | Buffer>,
    write: (line: string) => void,
  ) => Promise<void>;
  /** One turn of the timer. Answers whether the process has nothing left to stay for. */
  readonly tidy: () => Promise<boolean>;
}

export function createHost(parts: HostParts): Host {
  const now = parts.now ?? Date.now;
  const log = parts.log ?? (() => undefined);
  const idleBrowsers = new Map<string, number>();
  let callers = 0;
  let idleSince = now();

  const serve: Host['serve'] = async (input, write) => {
    callers += 1;
    /** The attached leases this caller was granted and has not given back. */
    const held = new Set<string>();
    const service: BrokerService = {
      perform: async (request) => {
        const outcome = await parts.service.perform(request);
        if (outcome.outcome !== 'accepted') return outcome;
        const value = outcome.value;
        if (
          request.operation === 'claim' &&
          typeof value['key'] === 'string' &&
          parts.attachedBrowsers.includes(String(value['browserId']))
        ) {
          held.add(value['key']);
        }
        if (request.operation === 'release') {
          held.delete(String(request.arguments['lease_key'] ?? request.arguments['key']));
        }
        return outcome;
      },
    };

    try {
      const lines = linesFrom(input)[Symbol.asyncIterator]();
      // The first line is the caller introducing itself, not a message.
      const first = await lines.next();
      if (first.done === true) return;
      const hello = readHello(first.value);
      if (hello === undefined) return;
      // No list, or nothing to read one with, is an empty one: never another's.
      await runForCaller(parts.actSitesOf?.(hello.actSites) ?? [], () =>
        serveSession(
          { [Symbol.asyncIterator]: () => lines },
          {
            service,
            streams: { write, log },
            ...(parts.browserGuide === undefined ? {} : { browserGuide: parts.browserGuide }),
          },
        ),
      );
    } finally {
      for (const key of held) {
        await parts.service
          .perform({ operation: 'release', adapter: 'tool-stdio', arguments: { lease_key: key } })
          .catch(() => undefined);
      }
      callers -= 1;
      idleSince = now();
    }
  };

  const tidy: Host['tidy'] = async () => {
    await parts.sweep();
    let holding = false;
    for (const browser of parts.attachedBrowsers) {
      if (!parts.holds(browser) || parts.hasClaim(browser)) {
        idleBrowsers.delete(browser);
      } else {
        const since = idleBrowsers.get(browser) ?? now();
        idleBrowsers.set(browser, since);
        if (now() - since >= IDLE_BROWSER_MS) {
          await parts.detach(browser);
          idleBrowsers.delete(browser);
        }
      }
      holding ||= parts.holds(browser);
    }
    return callers === 0 && !holding && now() - idleSince >= IDLE_HOST_MS;
  };

  return { serve, tidy };
}

/** The introduction a caller sends first. */
export function helloLine(actSites: string | undefined): string {
  return JSON.stringify({ brokerHello: actSites === undefined ? {} : { actSites } });
}

function readHello(line: string): { actSites: string | undefined } | undefined {
  try {
    const hello = (JSON.parse(line) as { brokerHello?: { actSites?: unknown } }).brokerHello;
    if (hello === undefined) return undefined;
    return { actSites: typeof hello.actSites === 'string' ? hello.actSites : undefined };
  } catch {
    return undefined;
  }
}
