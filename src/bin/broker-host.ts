#!/usr/bin/env node
/**
 * The shared process (`DECISIONS.md` §13u): started by a caller that found
 * nothing listening, and ended by itself once nobody needs it.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { browserChoiceGuidance } from '../config/browser-names.ts';
import { readEnvironment } from '../config/environment.ts';
import { hostAddress } from '../host/address.ts';
import { createHost } from '../host/serve.ts';
import { createRuntime } from '../service/runtime.ts';

const TIDY_MS = 30_000;

const runtime = await createRuntime({ adapter: 'tool-stdio', holdsEveryConnection: true });
const { environment } = runtime;
const address = hostAddress(process.env, environment.databasePath);

const host = createHost({
  service: runtime.service,
  attachedBrowsers: environment.attachedBrowsers,
  hasClaim: runtime.hasClaim,
  holds: runtime.holds,
  detach: runtime.detach,
  sweep: runtime.sweep,
  browserGuide: browserChoiceGuidance(environment),
  log: (line) => process.stderr.write(`${line}\n`),
  actSitesOf: (raw) => {
    if (raw === undefined) return [];
    try {
      // Read through the same reader, so a list that would refuse a spawn
      // gives nothing here.
      return readEnvironment({ env: { ...process.env, BROKER_ATTACHED_ACT_SITES: raw } })
        .attachedActSites;
    } catch {
      return [];
    }
  },
});

const server = net.createServer({ allowHalfOpen: true }, (socket) => {
  socket.on('error', () => undefined);
  void host
    .serve(socket, (line) => {
      if (socket.writable) socket.write(`${line}\n`);
    })
    .catch(() => undefined)
    .finally(() => socket.end());
});

const stop = (): void => {
  server.close();
  runtime.close();
  // Connections to a browser keep the loop alive for as long as they are let.
  setTimeout(() => process.exit(0), 2_000).unref();
};

server.on('error', () => {
  // Somebody else is listening: two callers started a host at once.
  stop();
});

// A socket file left by a process that was killed would refuse the listen.
if (process.platform !== 'win32') {
  await new Promise<void>((resolve) => {
    const probe = net.connect(address);
    probe.once('connect', () => {
      probe.destroy();
      resolve();
    });
    probe.once('error', () => {
      fs.rmSync(address, { force: true });
      resolve();
    });
  });
}

server.listen(address, () => {
  // Started in whichever folder its first caller was in, which it must not hold.
  process.chdir(path.dirname(environment.databasePath));
  let tidying = false;
  const timer = setInterval(() => {
    if (tidying) return;
    tidying = true;
    void host
      .tidy()
      .then((finished) => {
        if (!finished) return;
        clearInterval(timer);
        stop();
      })
      .catch(() => undefined)
      .finally(() => {
        tidying = false;
      });
  }, TIDY_MS);
});
