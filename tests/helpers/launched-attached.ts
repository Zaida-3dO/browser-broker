/**
 * The real attached session over a real launched Chromium.
 *
 * The fake relay answers commands and cannot run a page, so what depends on a
 * page's own behaviour — filling a form, what a snapshot holds, what a capture
 * would show — is run here: the session and its Playwright connection are the
 * shipped ones, and only the bridge is replaced, by one that answers its two
 * debugger members from a protocol session per page.
 */
import { chromium, type BrowserContext, type CDPSession, type Page } from 'playwright-core';

import type { AttachedBridge } from '../../src/attach/session.ts';
import { AttachedBrowserSession } from '../../src/browser/attached.ts';

const WORLD = 'broker-test-world';

interface Tab {
  readonly id: number;
  readonly page: Page;
  readonly cdp: CDPSession;
  world: number | undefined;
}

export interface LaunchedAttached {
  readonly session: AttachedBrowserSession;
  readonly context: BrowserContext;
  /** The page behind one of the session's tab handles. */
  pageOf(driverTabId: string): Page;
  /** Keep a closed tab on the bridge's list, as one that only lost its debugging is. */
  stillListed(driverTabId: string): void;
  close(): Promise<void>;
}

export async function launchedAttached(
  options: Omit<
    ConstructorParameters<typeof AttachedBrowserSession>[0],
    'browser' | 'bridge' | 'connection' | 'context'
  > & { browser?: string },
): Promise<LaunchedAttached> {
  const connection = await chromium.launch({ headless: true });
  const context = await connection.newContext();
  const tabs: Tab[] = [];
  let next = 1;

  const register = async (page: Page): Promise<void> => {
    const cdp = await context.newCDPSession(page);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const tab: Tab = { id: next++, page, cdp, world: undefined };
    cdp.on('Runtime.executionContextCreated', ({ context: made }) => {
      const data = made.auxData as { frameId?: string } | undefined;
      if (made.name === WORLD && data?.frameId === frameTree.frame.id) tab.world = made.id;
    });
    cdp.on('Runtime.executionContextsCleared', () => {
      tab.world = undefined;
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: '', worldName: WORLD });
    await cdp.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: WORLD,
    });
    tabs.push(tab);
  };
  context.on('page', (page) => {
    void register(page).catch(() => undefined);
  });

  const listed = new Set<number>();
  const open = (): Tab[] => tabs.filter((tab) => !tab.page.isClosed());
  const find = (id: number): Tab => {
    const tab = open().find((candidate) => candidate.id === id);
    if (tab === undefined) throw new Error('no such tab');
    return tab;
  };
  const bridge = {
    cdpEndpoint: 'ws://127.0.0.1:1/cdp',
    tabs: () => open().map((tab) => ({ id: tab.id, url: tab.page.url() })),
    isOurs: (id: number) => listed.has(id) || open().some((tab) => tab.id === id),
    isOursByTargetId: () => false,
    extensionConnected: () => true,
    on: () => () => undefined,
    close: () => undefined,
    readInTab: (id: number, method: string, params: unknown) =>
      find(id).cdp.send(method as 'Runtime.evaluate', params as { expression: string }),
    utilityWorlds: (id: number) => ({ top: find(id).world, frames: [] }),
  } as unknown as AttachedBridge;

  const session = new AttachedBrowserSession({
    ...options,
    browser: options.browser ?? 'mine',
    bridge,
    connection,
    context,
  });
  return {
    session,
    context,
    stillListed: (driverTabId) => void listed.add(Number(driverTabId.slice(4))),
    pageOf: (driverTabId) => find(Number(driverTabId.slice(4))).page,
    close: async () => {
      await connection.close();
    },
  };
}
