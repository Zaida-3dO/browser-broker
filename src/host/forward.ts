/**
 * A caller's process as a pipe into the shared one (`DECISIONS.md` §13u).
 *
 * It holds nothing of its own: lines go in, answers come out. If the shared
 * process goes away, what was waiting on it is answered with an error and the
 * next line connects again.
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import type { Duplex } from 'node:stream';

import { encodeMessage, type MessageId } from '../tool/protocol.ts';
import { linesFrom } from '../tool/session.ts';
import { hostScript } from './address.ts';
import { helloLine } from './serve.ts';

const CONNECT_TIMEOUT_MS = 10_000;
const RETRY_MS = 200;

function dial(address: string): Promise<net.Socket | undefined> {
  return new Promise((resolve) => {
    const socket = net.connect(address);
    socket.once('connect', () => {
      socket.removeAllListeners('error');
      // A later failure arrives as the end of the stream.
      socket.on('error', () => undefined);
      resolve(socket);
    });
    socket.once('error', () => {
      resolve(undefined);
    });
  });
}

/**
 * Start the shared process so that it outlives its starter.
 *
 * A supervisor that ends a caller often ends everything the caller started.
 * Where that is so, the operator names a command that asks the system to start
 * the process instead (`BROKER_SHARED_HOST_START`).
 */
export function startHost(command: readonly string[] | undefined): void {
  const [program, ...args] = command ?? [process.execPath, hostScript()];
  if (program === undefined) return;
  const child = spawn(program, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: false,
  });
  child.on('error', () => undefined);
  child.unref();
}

/** Reach the shared process, starting it if nothing is listening. */
export async function connectHost(
  address: string,
  start: () => void,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<net.Socket | undefined> {
  const listening = await dial(address);
  if (listening !== undefined) return listening;
  start();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    const socket = await dial(address);
    if (socket !== undefined) return socket;
  }
  return undefined;
}

export interface ForwardOptions {
  readonly input: AsyncIterable<string | Buffer>;
  readonly write: (line: string) => void;
  readonly connect: () => Promise<Duplex | undefined>;
  /** A connection already made, so the first line does not dial twice. */
  readonly first: Duplex;
  readonly actSites: string | undefined;
}

/**
 * Forward until the input ends. When the shared process goes and cannot be
 * reached again, answers with the input not yet sent, for the caller's own
 * process to serve.
 */
export async function forwardSession(
  options: ForwardOptions,
): Promise<AsyncIterable<string> | undefined> {
  const pending = new Set<MessageId>();
  let socket: Duplex | undefined;
  let drained: Promise<void> = Promise.resolve();

  const fail = (id: MessageId): void => {
    options.write(
      encodeMessage({
        id,
        error: {
          code: 'host_unavailable',
          message:
            'The shared broker process went away before answering. The call may or may not have run: check, then call again.',
        },
      }).trimEnd(),
    );
  };

  const attach = (next: Duplex): void => {
    socket = next;
    next.write(`${helloLine(options.actSites)}\n`);
    drained = (async () => {
      try {
        for await (const raw of linesFrom(next)) {
          const line = raw.trim();
          if (line === '') continue;
          const id = idOf(line);
          if (id !== undefined) pending.delete(id);
          options.write(line);
        }
      } catch {
        // A broken connection ends the answers exactly as a closed one does.
      }
      if (socket === next) socket = undefined;
      for (const id of pending) fail(id);
      pending.clear();
    })();
  };

  attach(options.first);
  const lines = linesFrom(options.input);
  for (let turn = await lines.next(); turn.done !== true; turn = await lines.next()) {
    const line = turn.value.trim();
    if (line === '') continue;
    const id = idOf(line);
    if (socket === undefined) {
      const next = await options.connect();
      if (next === undefined) return rest(line, lines);
      attach(next);
    }
    if (id !== undefined) pending.add(id);
    socket?.write(`${line}\n`);
  }
  socket?.end();
  await drained;
  return undefined;
}

async function* rest(line: string, lines: AsyncIterable<string>): AsyncGenerator<string> {
  yield `${line}\n`;
  for await (const next of lines) yield `${next}\n`;
}

/** The identifier of a message that carries one, whichever direction it travels. */
function idOf(line: string): MessageId | undefined {
  try {
    const id = (JSON.parse(line) as { id?: unknown }).id;
    return typeof id === 'string' || typeof id === 'number' ? id : undefined;
  } catch {
    return undefined;
  }
}
