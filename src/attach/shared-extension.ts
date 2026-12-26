// One extension connection, shared by every broker process on the machine.
//
// The extension makes one tab group per connection, so processes that should
// share a group have to share a connection. The process holding it runs this
// router between the extension and its *parties*: its own model, and one guest
// per other process that joined. What is shared is the extension's protocol —
// tabs and the debugger, every message naming a tab — and not CDP, so nothing
// here translates ids or sessions: each process keeps its own model, its own
// mirror and its own Playwright connection, and only the last hop is common.
//
// **A party sees and commands the tabs it made, and no others.** The
// extension keeps separate connections apart and knows nothing of parties, so
// over a shared one that is `_owners`' to do, with one rule per direction: an event goes to its tab's owner or to nobody, and a command
// naming a tab its sender does not own never reaches the extension.

/**
 * CDP methods that **change browsing state the person owns**, refused by name
 * at every door (§7.1 `attached.no_cookie_write`, §13n).
 *
 * The relay forwards every method it is not told otherwise about, and the
 * session-layer read-only rule sits above it, so the doors are what close
 * these, and they close them for **every** client, whatever it framed. A
 * cookie jar is browsing state in the strongest sense: it is
 * who he is signed in as, on pages this service was pointed at to *look* at.
 * Reads — `Network.getCookies` and friends — are not on this list: the read
 * promise was never a promise not to see.
 *
 * Matched as this fixed set, never as a denylist grown from anything real;
 * the names are Chrome's own protocol, not anybody's site.
 */
export const STATE_WRITING_METHODS: ReadonlySet<string> = new Set([
  'Network.setCookie',
  'Network.setCookies',
  'Network.deleteCookies',
  'Network.clearBrowserCookies',
  'Storage.setCookies',
  'Storage.clearCookies',
  'Storage.clearDataForOrigin',
]);

/** One user of the connection: where the events for its tabs go. */
export interface Party {
  readonly deliver: (method: string, params: unknown[] | undefined) => void;
}

interface OwnedTab {
  readonly party: Party;
  /**
   * Still in the group. A tab that left it (closed, or dragged out by the
   * person) is not this service's to close, and keeps its owner so that
   * handing it back returns it to the same party.
   */
  present: boolean;
}

/** The commands a party may send that name a tab; `chrome.tabs.create` names none. */
const TAB_COMMANDS: ReadonlySet<string> = new Set([
  'chrome.tabs.remove',
  'chrome.debugger.attach',
  'chrome.debugger.sendCommand',
]);

export class SharedExtension {
  private readonly _host: Party;
  private readonly _sendToExtension: (method: string, params: unknown[]) => Promise<unknown>;
  private readonly _log: (message: string) => void;
  private readonly _guests = new Set<Party>();
  private readonly _departed = new WeakSet<Party>();
  private readonly _owners = new Map<number, OwnedTab>();
  /** Whether anybody ever joined. Until then every tab here is the host's. */
  private _shared = false;
  /** The extension's handshake, kept for the guests that join after it. */
  private _initialized: unknown[] | undefined;

  constructor(
    host: Party,
    sendToExtension: (method: string, params: unknown[]) => Promise<unknown>,
    log: (message: string) => void,
  ) {
    this._host = host;
    this._sendToExtension = sendToExtension;
    this._log = log;
  }

  join(guest: Party): void {
    this._shared = true;
    this._guests.add(guest);
    if (this._initialized) guest.deliver('extension.initialized', this._initialized);
  }

  /**
   * A guest's process ended. Its tabs close with it, as they would have with a
   * connection of its own.
   */
  leave(guest: Party): void {
    if (!this._guests.delete(guest)) return;
    this._departed.add(guest);
    for (const [tabId, owned] of this._owners) {
      if (owned.party === guest && owned.present) this._closeTab(tabId);
    }
  }

  /** One command from a party, refused here unless it is about that party's own tab. */
  async send(party: Party, method: string, params: unknown[]): Promise<unknown> {
    if (method === 'chrome.tabs.create') {
      const tab = (await this._sendToExtension(method, params)) as { id?: number } | undefined;
      if (tab?.id !== undefined) {
        this._own(tab.id, party);
        // The process that asked is gone and nobody will ever use this one.
        if (this._departed.has(party)) this._closeTab(tab.id);
      }
      return tab;
    }
    if (!TAB_COMMANDS.has(method)) {
      throw new Error(`${method} is not a command this connection carries`);
    }
    const named = params[0];
    const tabId =
      typeof named === 'number' ? named : (named as { tabId?: number } | undefined)?.tabId;
    if (tabId === undefined || this._owners.get(tabId)?.party !== party) {
      throw new Error(`Tab ${String(tabId)} does not belong to this connection`);
    }
    // Refused at the CDP door already, for the client of that door. A guest
    // arrives by another one.
    if (method === 'chrome.debugger.sendCommand' && STATE_WRITING_METHODS.has(String(params[1]))) {
      throw new Error(`attached.no_cookie_write: ${String(params[1])} is not forwarded`);
    }
    return await this._sendToExtension(method, params);
  }

  /** One event from the extension, handed to the party whose tab it is about. */
  onEvent(method: string, params: unknown[] | undefined): void {
    if (method === 'extension.initialized') {
      this._initialized = params ?? [];
      for (const party of [this._host, ...this._guests]) party.deliver(method, params);
      return;
    }
    const subject = params?.[0] as
      number | { id?: number; tabId?: number; openerTabId?: number } | undefined;
    const tabId = typeof subject === 'number' ? subject : (subject?.id ?? subject?.tabId);
    if (tabId === undefined) return;

    if (method === 'chrome.tabs.onCreated') {
      const opener = typeof subject === 'object' ? subject.openerTabId : undefined;
      const owner =
        this._owners.get(tabId)?.party ??
        (opener === undefined ? undefined : this._owners.get(opener)?.party) ??
        // Nobody else can have asked for it: a tab the person picked on the
        // connect page, or any tab of a connection that is not shared.
        (this._shared && this._initialized ? undefined : this._host);
      if (owner === undefined) {
        // Either a create still being answered, which is owned the moment the
        // answer arrives and needs no event, or a tab nothing ties to a
        // party. Giving that one to somebody would be a guess about whose
        // page it is, so nobody gets it.
        this._log(`tab ${tabId} is not attributed to any party`);
        return;
      }
      this._own(tabId, owner);
      if (this._departed.has(owner)) {
        this._closeTab(tabId);
        return;
      }
    }
    const owned = this._owners.get(tabId);
    if (!owned) return;
    if (method === 'chrome.tabs.onRemoved') owned.present = false;
    if (!this._departed.has(owned.party)) owned.party.deliver(method, params);
  }

  private _own(tabId: number, party: Party): void {
    this._owners.set(tabId, { party, present: true });
  }

  private _closeTab(tabId: number): void {
    void this._sendToExtension('chrome.tabs.remove', [tabId]).catch(() => {
      // It is gone already, or the whole connection is.
    });
  }
}
