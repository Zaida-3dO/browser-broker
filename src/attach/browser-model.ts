/*
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// The tab/target model behind the extension protocol.
//
// Adapted from Playwright's `browserModel.ts` (Apache-2.0, Microsoft) — see
// NOTICE. It is the book half of the bridge: the extension reports *tabs and
// the debugger*, Playwright speaks *targets and sessions*, and this class is
// the mapping between them. Kept close to its source on purpose — the protocol
// it speaks is the released extension's, and every deliberate difference from
// it is a compatibility break nobody tested.

/** The `chrome.debugger` event source the extension sends with each event. */
export interface DebuggerSource {
  tabId?: number;
  sessionId?: string;
}

/** A `chrome.tabs.Tab`, as far as the relay cares. */
export interface ExtensionTab {
  id?: number;
  url?: string;
  title?: string;
}

interface TabSession {
  tabId: number;
  sessionId: string;
  targetInfo: Record<string, unknown> | undefined;
  childSessions: Set<string>;
}

/** What the automation library's isolated world is called: its contexts carry this, then a suffix of its own. */
const UTILITY_WORLD_NAME = '__playwright_utility_world';

export class BrowserModel {
  // Set only while a Playwright CDP connection is attached (see
  // `connectOverCDP`). Before that, any attempt to emit to Playwright is a
  // no-op — the model is observation-only during the extension handshake.
  private _sendToCDPClient: ((message: Record<string, unknown>) => void) | null = null;
  // Tabs observed via chrome.tabs.onCreated, whether or not the debugger is
  // attached yet. This map is also the ownership mirror: it only ever grows
  // from what the extension itself reported, and the extension only reports
  // its own group — so a foreign tab is not merely hidden here, it is absent.
  private readonly _knownTabs = new Map<number, ExtensionTab>();
  // Subset of _knownTabs the debugger has been attached to, with a sessionId.
  private readonly _tabSessions = new Map<number, TabSession>();
  // Attaches in flight, keyed by tab. `createTarget` and the extension's
  // `onCreated` event for the same tab can both ask to attach before either
  // has registered a session; without this, the tab is attached — and reported
  // to the client — twice, and a real Playwright client refuses the duplicate.
  private readonly _attaching = new Map<number, Promise<TabSession>>();
  // The automation library's own isolated world in each tab's documents, as
  // the execution contexts the tab announced for it: tab id, then context id,
  // then the frame it belongs to. Playwright keeps its element references on
  // the elements it names, in that world and no other, so this is where a
  // reader finds the element a reference means (see `AttachedRelay.utilityWorlds`).
  private readonly _utilityWorlds = new Map<number, Map<number, string | undefined>>();
  private _autoAttach = false;
  private _nextSessionId = 1;
  private readonly _sendToExtension: (method: string, params: unknown[]) => Promise<unknown>;

  /** Fired whenever _knownTabs changed, for the bridge's tabsChanged event. */
  onTabsChanged: (() => void) | undefined;
  /** Fired when Chrome detaches the debugger from a tab (his Cancel). */
  onDebuggerDetached: ((tabId: number, reason: string) => void) | undefined;
  /** Fired when the extension announces a tab again after its debugger was detached. */
  onDebuggerReattached: ((tabId: number) => void) | undefined;
  // Tabs whose debugger was detached by the browser closing the target, and
  // that have not been announced since: the one detach that is the browser's
  // own and not his, so the one a re-announce may undo.
  private readonly _closedTargets = new Set<number>();
  // Tabs whose debugger was taken off for any other reason (his Cancel, or one
  // this build has never seen). They stay off: announcing the tab again does
  // not attach it, because his revocation holds until he gives the tab back.
  private readonly _revoked = new Set<number>();
  // The exact names of the isolated worlds the automation library asked each
  // tab for. A page that outlives a connection keeps that connection's world,
  // with its own element numbering, so a context is trusted only under a name
  // this connection asked for.
  private readonly _worldNames = new Map<number, Set<string>>();

  constructor(sendToExtension: (method: string, params: unknown[]) => Promise<unknown>) {
    this._sendToExtension = sendToExtension;
  }

  /** Every tab this connection owns, in the order the extension reported them. */
  knownTabs(): readonly ExtensionTab[] {
    return [...this._knownTabs.values()];
  }

  isKnownTab(tabId: number): boolean {
    return this._knownTabs.has(tabId);
  }

  /**
   * Whether a CDP target id belongs to this connection. Target ids only exist
   * once the debugger has attached, so an unattached known tab — listed, but
   * never yet debugged — answers false, which is the honest answer: nothing
   * can hold a handle to a target that does not exist.
   */
  isKnownTarget(targetId: string): boolean {
    for (const session of this._tabSessions.values()) {
      if ((session.targetInfo as { targetId?: string } | undefined)?.targetId === targetId) {
        return true;
      }
    }
    return false;
  }

  // Wires the model's CDP output sink. Called by the handler once the
  // extension handshake is done and a Playwright CDP client is ready to
  // receive events. Before this call the model is observation-only —
  // `Target.attachedToTarget` etc. would be answered into a black hole.
  connectOverCDP(sendToCDPClient: (message: Record<string, unknown>) => void): void {
    this._sendToCDPClient = sendToCDPClient;
  }

  private _emit(message: Record<string, unknown>): void {
    this._sendToCDPClient?.(message);
  }

  // ─── Extension → model inputs ─────────────────────────────────────────

  onTabCreated(tab: ExtensionTab): void {
    if (tab.id === undefined) return;
    this._knownTabs.set(tab.id, tab);
    this.onTabsChanged?.();
    // The extension announces a tab again once it has taken it back (it does
    // so a moment after a `target_closed` detach), so the tab is drivable
    // again from here and whoever marked it detached may let that go.
    const returned = this._closedTargets.delete(tab.id);
    if (returned) this.onDebuggerReattached?.(tab.id);
    if (this._revoked.has(tab.id)) return;
    if (this._autoAttach) {
      void this._attachTab(tab.id).catch(() => {
        // An attach failure leaves the tab listed but undebuggable; Playwright
        // will report it as an error on the target, which is the honest answer.
      });
    }
  }

  onTabRemoved(tabId: number): void {
    this._knownTabs.delete(tabId);
    this._closedTargets.delete(tabId);
    this._revoked.delete(tabId);
    this.onTabsChanged?.();
    this._detachTab(tabId);
  }

  onDebuggerEvent(
    source: DebuggerSource,
    method: string,
    params: Record<string, unknown> | undefined,
  ): void {
    if (source.tabId === undefined) return;
    const tabSession = this._tabSessions.get(source.tabId);
    if (!tabSession) return;
    if (!source.sessionId) this._noteExecutionContexts(source.tabId, method, params);
    const childSessionId = params?.sessionId as string | undefined;
    if (method === 'Target.attachedToTarget' && childSessionId) {
      tabSession.childSessions.add(childSessionId);
    } else if (method === 'Target.detachedFromTarget' && childSessionId) {
      tabSession.childSessions.delete(childSessionId);
    }
    const sessionId = source.sessionId || tabSession.sessionId;
    this._emit({ sessionId, method, params });
  }

  onDebuggerDetach(source: DebuggerSource, reason = 'detached'): void {
    if (source.tabId !== undefined) {
      this._detachTab(source.tabId);
      if (reason === 'target_closed') this._closedTargets.add(source.tabId);
      else this._revoked.add(source.tabId);
      this.onDebuggerDetached?.(source.tabId, reason);
    }
  }

  // ─── Playwright → model commands ──────────────────────────────────────

  // Turn auto-attach on and attach to every tab we already know about.
  // Called in response to Playwright's `Target.setAutoAttach` on the root session.
  async enableAutoAttach(): Promise<void> {
    this._autoAttach = true;
    const tabIds = [...this._knownTabs.keys()];
    await Promise.all(
      tabIds.map((tabId) =>
        this._attachTab(tabId).catch(() => {
          // See onTabCreated: an unattachable tab stays listed, and Playwright
          // sees the error on its own attach attempt.
        }),
      ),
    );
  }

  async createTarget(
    url: string | undefined,
    active: boolean,
  ): Promise<{ targetId: string | undefined }> {
    const tab = (await this._sendToExtension('chrome.tabs.create', [{ url, active }])) as
      ExtensionTab | undefined;
    if (tab?.id === undefined) throw new Error('Failed to create tab');
    this._knownTabs.set(tab.id, tab);
    this.onTabsChanged?.();
    const tabSession = await this._attachTab(tab.id);
    return { targetId: tabSession.targetInfo?.targetId as string | undefined };
  }

  async closeTarget(targetId: string | undefined): Promise<{ success: boolean }> {
    const tabSession = targetId
      ? this._findTabSession(
          (s) => (s.targetInfo as { targetId?: string } | undefined)?.targetId === targetId,
        )
      : undefined;
    if (!tabSession) return { success: false };
    await this._sendToExtension('chrome.tabs.remove', [tabSession.tabId]);
    // The listing drops when the extension's chrome.tabs.onRemoved arrives,
    // as it does for any tab closed any other way — one removal path, so the
    // mirror cannot drift depending on who closed the tab.
    return { success: true };
  }

  getTargetInfo(sessionId: string | undefined): Record<string, unknown> | undefined {
    if (!sessionId) return undefined;
    return this._findTabSession((s) => s.sessionId === sessionId)?.targetInfo;
  }

  // Forward a browser-level CDP command (Storage.*, Browser.*, etc.) that is
  // not associated with a specific tab. chrome.debugger.sendCommand requires a
  // target, so route through any attached tab; the command itself is
  // browser-scoped and returns the same result regardless of which tab is used.
  async sendBrowserCommand(method: string, params: unknown): Promise<unknown> {
    const tabSession = this._tabSessions.values().next().value;
    if (!tabSession) throw new Error(`No attached tab to forward browser-level command: ${method}`);
    return await this._sendToExtension('chrome.debugger.sendCommand', [
      { tabId: tabSession.tabId },
      method,
      params,
    ]);
  }

  /**
   * The execution contexts of the library's isolated world in a tab: the top
   * document's (a page target's main frame is named by its target id) and
   * every other frame's. Empty until the library has made them.
   */
  utilityWorlds(tabId: number): { top: number | undefined; frames: readonly number[] } {
    const worlds = this._utilityWorlds.get(tabId);
    const targetId = (this._tabSessions.get(tabId)?.targetInfo as { targetId?: string } | undefined)
      ?.targetId;
    let top: number | undefined;
    const frames: number[] = [];
    for (const [contextId, frameId] of worlds ?? []) {
      if (top === undefined && frameId !== undefined && frameId === targetId) top = contextId;
      else frames.push(contextId);
    }
    return { top, frames };
  }

  private _noteExecutionContexts(
    tabId: number,
    method: string,
    params: Record<string, unknown> | undefined,
  ): void {
    if (method === 'Runtime.executionContextCreated') {
      const context = params?.context as
        { id?: number; name?: string; auxData?: { frameId?: string } } | undefined;
      if (context?.id === undefined || context.name === undefined) return;
      if (!this._worldNames.get(tabId)?.has(context.name)) return;
      let worlds = this._utilityWorlds.get(tabId);
      if (!worlds) {
        worlds = new Map();
        this._utilityWorlds.set(tabId, worlds);
      }
      worlds.set(context.id, context.auxData?.frameId);
    } else if (method === 'Runtime.executionContextDestroyed') {
      this._utilityWorlds.get(tabId)?.delete(params?.executionContextId as number);
    } else if (method === 'Runtime.executionContextsCleared') {
      this._utilityWorlds.delete(tabId);
    }
  }

  // Send one CDP command to a tab's own session, by the extension's tab id —
  // for a caller that is not Playwright (see `AttachedRelay.readInTab`). The
  // answer is the debugger's own, so it never passes through the page.
  async sendToTab(tabId: number, method: string, params: unknown): Promise<unknown> {
    if (!this._tabSessions.has(tabId)) {
      throw new Error(`Tab ${tabId} has no debugging session on this connection`);
    }
    return await this._sendToExtension('chrome.debugger.sendCommand', [{ tabId }, method, params]);
  }

  // Forward a CDP command from Playwright to the tab its sessionId resolves to.
  async sendCommand(sessionId: string, method: string, params: unknown): Promise<unknown> {
    let tabSession = this._findTabSession((s) => s.sessionId === sessionId);
    let cdpSessionId: string | undefined;
    if (!tabSession) {
      tabSession = this._findTabSession((s) => s.childSessions.has(sessionId));
      cdpSessionId = sessionId;
    }
    if (!tabSession) throw new Error(`No tab found for sessionId: ${sessionId}`);
    if (method === 'Page.createIsolatedWorld') {
      const worldName = (params as { worldName?: unknown } | undefined)?.worldName;
      if (typeof worldName === 'string' && worldName.startsWith(UTILITY_WORLD_NAME)) {
        let names = this._worldNames.get(tabSession.tabId);
        if (!names) {
          names = new Set();
          this._worldNames.set(tabSession.tabId, names);
        }
        names.add(worldName);
      }
    }
    return await this._sendToExtension('chrome.debugger.sendCommand', [
      { tabId: tabSession.tabId, sessionId: cdpSessionId },
      method,
      params,
    ]);
  }

  // ─── Internals ────────────────────────────────────────────────────────

  private async _attachTab(tabId: number): Promise<TabSession> {
    const existing = this._tabSessions.get(tabId);
    if (existing) return existing;
    const inFlight = this._attaching.get(tabId);
    if (inFlight) return inFlight;
    const attaching = this._doAttachTab(tabId);
    this._attaching.set(tabId, attaching);
    try {
      return await attaching;
    } finally {
      // A failed attach must be retryable: drop only this attempt's promise.
      if (this._attaching.get(tabId) === attaching) this._attaching.delete(tabId);
    }
  }

  private async _doAttachTab(tabId: number): Promise<TabSession> {
    await this._sendToExtension('chrome.debugger.attach', [{ tabId }, '1.3']);
    const result = (await this._sendToExtension('chrome.debugger.sendCommand', [
      { tabId },
      'Target.getTargetInfo',
    ])) as { targetInfo?: Record<string, unknown> } | undefined;
    const targetInfo = result?.targetInfo;
    const sessionId = `pw-tab-${this._nextSessionId++}`;
    const tabSession: TabSession = { tabId, sessionId, targetInfo, childSessions: new Set() };
    this._tabSessions.set(tabId, tabSession);
    this._emit({
      method: 'Target.attachedToTarget',
      params: {
        sessionId,
        targetInfo: { ...(targetInfo as Record<string, unknown>), attached: true },
        waitingForDebugger: false,
      },
    });
    return tabSession;
  }

  private _detachTab(tabId: number): void {
    const tabSession = this._tabSessions.get(tabId);
    if (!tabSession) return;
    this._tabSessions.delete(tabId);
    this._utilityWorlds.delete(tabId);
    this._worldNames.delete(tabId);
    this._emit({
      method: 'Target.detachedFromTarget',
      params: {
        sessionId: tabSession.sessionId,
        targetId: (tabSession.targetInfo as { targetId?: string } | undefined)?.targetId,
      },
    });
  }

  private _findTabSession(predicate: (session: TabSession) => boolean): TabSession | undefined {
    for (const session of this._tabSessions.values()) {
      if (predicate(session)) return session;
    }
    return undefined;
  }
}
