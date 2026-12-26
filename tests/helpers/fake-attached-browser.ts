import fs from 'node:fs';

import { FakeExtension } from '../attach/fake-extension.ts';

/**
 * A stand-in for a person's browser, as a program: preloaded into every Node
 * process a test starts, it does nothing except in the one started with a
 * connect page's address, which is how the service "opens" that page. That
 * process then is the browser: it connects the fake extension where the page
 * says, and writes down what the extension is asked for.
 *
 * It ends when its connection does, as nothing else would end it.
 */
// Node reads the address as a script's path and has resolved it as one by now,
// so it is recognised, and put back together, from the part that survives.
const asPath = process.argv[1]?.split(/chrome-extension:[\\/]+/)[1];
if (asPath !== undefined) {
  const url = new URL(`chrome-extension://${asPath.replaceAll('\\', '/')}`);
  const log = (entry: Record<string, unknown>): void => {
    fs.appendFileSync(process.env['FAKE_BROWSER_LOG'] ?? '', `${JSON.stringify(entry)}\n`);
  };
  const extension = await FakeExtension.connect(url.searchParams.get('mcpRelayUrl') ?? '', {
    origin: `chrome-extension://${url.host}`,
    // One browser hands out one run of ids across every connection made to it.
    firstTabId: Date.now() % 1_000_000_000,
  });
  let written = 0;
  extension.onCall = () => {
    for (const { method, params } of extension.calls.slice(written)) {
      if (method.startsWith('chrome.tabs.')) log({ method, params });
    }
    written = extension.calls.length;
  };
  log({ method: 'connected', title: url.searchParams.get('client') });
  await extension.initialize();
  await extension.onceClosed();
  log({ method: 'disconnected' });
  process.exit(0);
}
