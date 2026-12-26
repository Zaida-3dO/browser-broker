// The contract every consumer of the attached layer codes against.
//
// `README.md` in this directory is that contract in prose; this file is it in
// TypeScript. The session layer (`src/browser/attached.ts`) sees nothing below
// here — not the relay, not the model, not the wire.

import { AttachedRelay } from './cdp-relay.ts';
import type { DebuggerDetachedDetail } from './cdp-relay.ts';
import { AttachedError } from './errors.ts';
import type { ExtensionTab } from './browser-model.ts';

export type OwnedTab = ExtensionTab;
export type { DebuggerDetachedDetail };

/** An extension id is 32 lowercase letters a–p; anything else is a config typo. */
const EXTENSION_ID_SHAPE = /^[a-p]{32}$/;

export interface ConnectOptions {
  /** Shown in the extension's tab group title. */
  clientName: string;
  /** The extension's store id — also the Origin its upgrade must carry. */
  extensionId: string;
  /** From `BROKER_ATTACHED_TOKEN`; passed through, never logged. */
  token?: string;
  /** Coloured tab group for the connection (default true). */
  tabGroup?: boolean;
  /** Never foreground his tabs (default true). */
  background?: boolean;
  /** Log sink. Nothing written here contains the token. */
  log?: (message: string) => void;
  /**
   * Where the machine's broker processes agree on whose extension connection
   * they all use. Absent, this bridge has one of its own.
   */
  host?: HostRecord;
}

/**
 * The one record of who holds the shared extension connection: the address
 * other processes join it at. Kept by the caller, because this layer has no
 * store. **As secret as the token**: the address is the whole key to that
 * door, so it is written down where only this service reads and never logged.
 */
export interface HostRecord {
  read(): string | undefined;
  /**
   * Record `mine`, if `seen` is still what is there. Answers whether it did;
   * two processes asking at once are never both told yes.
   */
  claim(seen: string | undefined, mine: string): Promise<boolean>;
  /** Take `mine` out, if it is still there. */
  clear(mine: string): void;
  /**
   * Whether this process may be the one others join. A process that serves one
   * command and exits would take everybody's tabs with it, so it joins when it
   * can and otherwise connects for itself alone.
   */
  readonly mayHost: boolean;
}

/** How long a recorded host has to answer before it is taken for gone. */
const JOIN_TIMEOUT_MS = 3_000;

/** Enough for any real race: each loss means another process won. */
const HOST_ATTEMPTS = 5;

export interface BridgeEventListeners {
  extensionConnected: () => void;
  extensionDisconnected: (reason: string) => void;
  tabsChanged: (tabs: readonly OwnedTab[]) => void;
  debuggerDetached: (detail: DebuggerDetachedDetail) => void;
  /** The extension took a detached tab back: it can be driven again. */
  debuggerReattached: (detail: { tabId: number }) => void;
}

/**
 * One attached session's bridge. See README for what each member means and
 * for the rules behind it — in short: loopback only, alive only while the
 * lease is, extension-verified on one path and uuid-verified on the other.
 */
export interface AttachedBridge {
  readonly cdpEndpoint: string;
  readonly extensionEndpoint: string;
  /**
   * Whether this bridge uses another process's extension connection. It then
   * has no connect page to open: that process has opened it, or is about to.
   */
  readonly joined: boolean;
  /** The extension's connect URL for this bridge; token included when set. */
  connectUrl(): string;
  extensionConnected(): boolean;
  extensionProtocolVersion(): number | undefined;
  waitForExtension(timeoutMs?: number): Promise<void>;
  openConnectPage(request: { browserPath: string; profileDirectory?: string }): void;
  /**
   * Send one `Runtime.evaluate`, returned by value, to a tab's debugger and
   * return its raw answer. The way the session reads a page that has replaced its own
   * `eval`, which Playwright's evaluate cannot get past. Absent on a bridge
   * that cannot do it; the session then reads through Playwright alone.
   */
  readInTab?(tabId: number, method: string, params: unknown): Promise<unknown>;
  /**
   * The execution contexts of the automation library's own isolated world in a
   * tab: the top document's, and each other frame's. A page cannot reach or
   * change that world, and the library keeps its element references there, so
   * it is where a reference is turned back into an element. Present with
   * {@link readInTab}.
   */
  utilityWorlds?(tabId: number): { top: number | undefined; frames: readonly number[] };
  tabs(): readonly OwnedTab[];
  isOurs(tabId: number): boolean;
  isOursByTargetId(targetId: string): boolean;
  on<K extends keyof BridgeEventListeners>(event: K, listener: BridgeEventListeners[K]): () => void;
  close(reason?: string): void;
}

/**
 * Open a bridge: bind the loopback listener and return. **Does not wait for
 * the extension** — `waitForExtension` does, and refuses rather than hangs.
 * Nothing is listening before this call and nothing after `close()`.
 */
export async function connect(options: ConnectOptions): Promise<AttachedBridge> {
  if (!EXTENSION_ID_SHAPE.test(options.extensionId)) {
    throw new AttachedError(
      'attached.bad_extension_id',
      `the configured extension id is not shaped like one: expected 32 characters a-p`,
    );
  }
  if (!options.clientName.trim()) {
    throw new AttachedError(
      'attached.no_client_name',
      'a connected client needs a name for the tab group title',
    );
  }
  const relay = new AttachedRelay({
    extensionId: options.extensionId,
    clientName: options.clientName,
    token: options.token,
    tabGroup: options.tabGroup,
    background: options.background,
    log: options.log,
  });
  await relay.start();
  if (options.host !== undefined && !(await joinOrHost(relay, options.host))) {
    relay.close('no shared connection');
    throw new AttachedError(
      'attached.not_connected',
      'other processes kept taking over the shared extension connection, and none of them could be joined; try again',
    );
  }
  return relay;
}

/**
 * Join the recorded host, or become it.
 *
 * A record is only ever a claim about a process, so it is tried rather than
 * trusted: one whose process has ended does not answer, and is replaced by
 * comparing and swapping. Losing that swap means somebody else is the host
 * now, and the next turn of the loop joins them.
 */
async function joinOrHost(relay: AttachedRelay, host: HostRecord): Promise<boolean> {
  for (let attempt = 0; attempt < HOST_ATTEMPTS; attempt += 1) {
    const seen = host.read();
    if (seen !== undefined && (await relay.joinHost(seen, JOIN_TIMEOUT_MS))) return true;
    if (!host.mayHost) return true;
    if (await host.claim(seen, relay.shareEndpoint)) {
      relay.on('sharingEnded', () => {
        host.clear(relay.shareEndpoint);
      });
      return true;
    }
  }
  return false;
}
