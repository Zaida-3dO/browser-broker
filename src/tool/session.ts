import { StringDecoder } from 'node:string_decoder';

import type { OperationName } from '../adapter/operations.ts';
import type { BrokerService } from '../adapter/service-seam.ts';
import { toolStdioAdapter } from './adapter.ts';
import {
  decodeMessage,
  encodeMessage,
  METHODS,
  negotiateProtocolVersion,
  NOTIFICATIONS,
  type MessageId,
  type ProtocolRequest,
  type ProtocolResponse,
} from './protocol.ts';
import { TOOLS_BY_NAME, TOOL_DEFINITIONS, type ToolDefinition } from './tools.ts';

/**
 * One session on the tool surface: read a line, answer it, exit when the
 * input ends.
 *
 * ── The lifecycle is the row ────────────────────────────────────────────
 *
 * `MILESTONES.md` #27: **the service is spawned by its caller, serves that
 * session, and exits with it.** There is no port, no daemon and no container,
 * and this file is where that is true rather than merely described. The loop
 * ends when standard input ends — which is what happens when the caller
 * closes the pipe or goes away — and the process it runs in has nothing left
 * to do.
 *
 * The consequence worth stating: **every fact two callers share lives in the
 * store**, because there is no shared process for it to live in
 * (`SCHEMA.md` §1.0a). Nothing in this file holds state between sessions, and
 * anything that appeared to would be a bug rather than a cache.
 *
 * ── Reading is a seam, not `process.stdin` ──────────────────────────────
 *
 * {@link serveSession} takes lines from an async iterable and writes with a
 * callback, so the whole loop is reachable from a test without spawning
 * anything. `MILESTONES.md` reserves spawning for the case where the process
 * boundary is itself the thing under test; the parity matrix runs in process
 * and a smaller spawned smoke subset proves the wiring.
 */

/** Where a session's output goes, injected so a test reads it. */
export interface SessionStreams {
  /** One encoded message, without its newline. */
  readonly write: (line: string) => void;
  /** Human text. Never the protocol stream — a line here would corrupt it. */
  readonly log?: (line: string) => void;
}

export interface SessionOptions {
  /** How to choose a browser on this installation, for the tool list. */
  readonly browserGuide?: string;
  readonly service: BrokerService;
  readonly streams: SessionStreams;
}

/**
 * What this surface calls itself during the handshake.
 *
 * The version was a literal `0.0.0` for as long as the package was private
 * and unversioned: reading a manifest that says "unset" would have reported
 * that as though it were a release. **That reservation expired when the
 * package was versioned and published**, which the comment here anticipated
 * as the one line that would have to agree with it — so it now reads the
 * manifest for the same reason the command line does, and the two cannot
 * disagree because there is only one of them.
 *
 * Read once at module load rather than per handshake: it cannot change while
 * the process runs, and a session serves one client.
 *
 * ── Why the read is allowed to fail ─────────────────────────────────────
 *
 * A missing or unreadable manifest must not take the surface down with it.
 * This module is imported by the executable a client spawns, so a throw here
 * happens *before* anything can be served and before the protocol exists to
 * describe it — the client sees the process exit, not an error it can act on.
 * Weighed against that, the cost of not knowing the version is a cosmetic
 * field in one handshake.
 *
 * The command line degrades this way already, and by accident rather than by
 * design: it reads the manifest inside the function behind `--version`, so
 * every other command keeps working when the file is gone. Matching that
 * behaviour deliberately is the point of the `catch` — the fallback is the
 * same literal this constant held before it read anything.
 */
const manifest = await import('../../package.json', { with: { type: 'json' } }).catch(
  () => undefined,
);

export const SERVER_INFO = {
  name: 'browser-broker',
  version: typeof manifest?.default?.version === 'string' ? manifest.default.version : '0.0.0',
} as const;

/**
 * What `initialize` returns: the negotiated revision, what this server can
 * do, and what it is.
 *
 * **`capabilities` announces `tools` and nothing else, because there is
 * nothing else.** This surface serves no resources and no prompts, and
 * claiming either would make a client offer its user a menu that answers
 * `method_not_found` when chosen. An empty object is the specification's way
 * of saying "this capability, with no optional extras" — notably not
 * `listChanged`, since the tools are fixed at build time and a surface
 * that promised change notifications would owe notifications it can never
 * have a reason to send.
 */
export function initializeResult(
  params: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    protocolVersion: negotiateProtocolVersion(params['protocolVersion']),
    capabilities: { tools: {} },
    serverInfo: SERVER_INFO,
  };
}

/** What `tools/list` returns: the tools, with their descriptions and schemas. */
export function listTools(browserGuide?: string): Readonly<Record<string, unknown>> {
  return {
    tools: TOOL_DEFINITIONS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(
          tool.arguments.map((argument) => [
            argument.name,
            {
              type: argument.type,
              description:
                argument.name === 'browser' && browserGuide !== undefined
                  ? browserGuide
                  : argument.description,
            },
          ]),
        ),
        required: tool.arguments
          .filter((argument) => argument.required)
          .map((argument) => argument.name),
        // **The schema says what the surface enforces.** `handleRequest`
        // refuses a call carrying a name the tool does not declare, so the
        // schema advertising anything less would describe a more permissive
        // surface than the one that answers — and a validating client would
        // forward a call it could have caught itself. Saying it here lets the
        // contract be read rather than discovered by refusal.
        additionalProperties: false,
      },
    })),
  };
}

/**
 * Fields never written to the protocol stream, on any message.
 *
 * §5.6 states it for the command line — "the lease key is never printed by
 * any command, including in error output and in the machine-readable mode,
 * where the field is absent rather than masked". **The same rule holds here,
 * and holding it on one route only would be exactly the drift the parity
 * claim exists to prevent.**
 *
 * There is one deliberate exception, and it is the reason this list is not
 * simply reused from the command line: `browser_claim` **has to** return the
 * key it just issued, or the lease it granted is unreachable. So the rule is
 * enforced on the way out of every *other* tool, and the grant is the single
 * named hole.
 */
export const NEVER_RETURNED: readonly string[] = ['lease_key', 'leaseKey', 'key'];

/** Strip anything that must never be returned, at every depth. */
export function withoutSecrets(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => withoutSecrets(entry));
  }
  if (value !== null && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (NEVER_RETURNED.includes(key)) {
        continue;
      }
      output[key] = withoutSecrets(entry);
    }
    return output;
  }
  return value;
}

/**
 * One block of a `tools/call` result's content, as the specification shapes
 * it.
 *
 * Only the text block is built here, because it is the only one this service
 * has anything to put in. A capture returns a *path* rather than an image
 * (§3.9), deliberately — a caller pays for the pictures it opens — so
 * answering with an `image` block would undo that decision on this route
 * alone and make a review's worth of screenshots arrive inline.
 */
export interface TextContentBlock {
  readonly type: 'text';
  readonly text: string;
}

/**
 * What a `tools/call` answers with, per Model Context Protocol
 * {@link PROTOCOL_VERSION}.
 *
 * ── `content` is required, and its absence is the defect this type exists
 *    to make unrepresentable ───────────────────────────────────────────────
 *
 * The specification's normative schema lists `content` in `required`, and a
 * conforming client renders that array and nothing else. A bare domain object
 * — `{outcome, value}` on a success, `{outcome, code, rule, message}` on a
 * refusal — is a perfectly good description of what happened that **no client
 * can display**: the call arrives empty even though the operation ran, the
 * lease was granted and the store was written. A caller that cannot see the
 * key it was issued cannot release the lease it is holding, which is the worst
 * property this service can have.
 *
 * So `content` is non-optional *here*, in the type, rather than assembled
 * correctly by each of the two call sites below and by every one added later.
 */
export interface ToolCallResult {
  readonly content: readonly TextContentBlock[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

/**
 * Render a value as the text a client shows, and carry it structured beside.
 *
 * ── Both, not either, and the specification asks for exactly that ───────
 *
 * "For backwards compatibility, a tool that returns structured content SHOULD
 * also return the serialized JSON in a TextContent block." A client too old
 * to know about `structuredContent` still has something to render, and one
 * that does know reads the object without parsing the string back.
 *
 * **The structured half is what keeps the refusal taxonomy machine-readable.**
 * `outcome`, `code` and `rule` are the fields a caller branches on — retry a
 * capacity refusal, do not retry a typo — and flattening them into a sentence
 * would leave every caller matching on English. That taxonomy is the best
 * thing on this surface and it survives this change intact: the same four
 * fields, in the same spellings, one level further in.
 *
 * Indented rather than dense, because the text block is the half a person
 * reads.
 */
function asContent(value: unknown): readonly TextContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

/**
 * A refusal, shaped for the wire.
 *
 * ── Why a refusal is `isError: true` and still a *result* ───────────────
 *
 * It stays a JSON-RPC result — that part is unchanged and the reasoning below
 * it is unchanged. What is new is the flag, and the specification is explicit
 * about which way it goes: "Any errors that originate from the tool SHOULD be
 * reported inside the result object, with `isError` set to true, *not* as an
 * MCP protocol-level error response. Otherwise, the LLM would not be able to
 * see that an error occurred and self-correct."
 *
 * Self-correction is precisely what this service's refusals are for. They
 * name a rule and say what to do instead — `act.ref_resolves` tells a caller
 * to read the page again, `claim.browser_known` lists the browsers by name —
 * and a caller that acts on one recovers in a single attempt. Marking them as
 * errors is what puts them in front of the model rather than leaving them to
 * be mistaken for success.
 *
 * **`isError` is not a demotion of the taxonomy.** It is one boolean added
 * beside four fields that all survive; a caller reading `code` and `rule` out
 * of `structuredContent` gets everything it got before.
 *
 * What does *not* become `isError` is a protocol failure — an unknown tool,
 * an unknown method, a malformed call. The specification puts "errors in
 * finding the tool" on the protocol side, and this surface already answered
 * them there with its own name carried alongside the integer. That design is
 * untouched.
 */
/**
 * Names a tool call carries that the tool does not declare.
 *
 * Returns them in the order the caller wrote them, so the message names what
 * the caller can see in its own request rather than a re-sorted set.
 */
function undeclaredArguments(tool: ToolDefinition, args: unknown): readonly string[] {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return [];
  }
  const declared = new Set(tool.arguments.map((argument) => argument.name));
  return Object.keys(args).filter((key) => !declared.has(key));
}

/**
 * Refuse a call carrying arguments the tool does not declare.
 *
 * ── Why this is a refusal rather than silent acceptance ─────────────────
 *
 * The record of arguments reaches the bridge as an opaque set of names, and
 * the bridge reads the ones its operation knows. **A name no tool declares is
 * therefore invisible to every layer that could object to it** — so without
 * this guard it is dropped without a word while the call answers `accepted`.
 *
 * The shape that makes the cost concrete: `browser_evaluate` sent a `resize`
 * alongside its `expression`. `resize` is not a capability that failed — the
 * tool declares exactly `lease_key` and `expression`, so it is a name the
 * tool has never had. Unguarded, the evaluation runs against the viewport the
 * page already has, the reply says `accepted`, and the caller reads a number
 * produced by a resize that never happened.
 *
 * That is the defect `scripts/check-argument-reachability.mjs` exists to
 * prevent, arriving from the other side. Its header states the cost in this
 * repository's own words: an inert argument "does not merely fail to help: it
 * **manufactures evidence, and the evidence is not marked as manufactured**".
 * There, a *declared* name was read by nothing; here, an *undeclared* name is
 * accepted by everything. Both hand a caller a truthful-looking success for a
 * request that was partly ignored, and a caller cannot tell either from a
 * call that worked. The reachability check guards the first direction
 * statically; this guards the second at the only point that can see it.
 *
 * **The alternative — accept and warn — was rejected deliberately.** A
 * warning rides on a response whose `outcome` still reads `accepted` and
 * whose `isError` is still false, so a caller that branches on those two
 * fields — which is how a client decides whether its request happened —
 * cannot see the warning at all, and the false conclusion survives.
 * The one caller a warning reaches is a caller already reading the prose,
 * which is the caller least likely to have made the mistake. This surface's
 * premise is that a refusal is the service working (§5.6) and that the tool
 * list is the contract a caller discovers by trying — an argument name that
 * is not rejected cannot be distinguished from one that is supported.
 *
 * **The compatibility cost is real and is accepted.** 0.3.1 is published, so
 * a caller sending a stray key gets a refusal where it got a success. That
 * caller's stray key was doing nothing then either: the behaviour it believed
 * it had is the behaviour it never had, and the refusal is the first time it
 * is told. Nothing that sends only declared names changes at all, and the
 * conformance case table — authored in the service's spelling — is entirely
 * within the declared names, so no in-tree caller moves.
 *
 * ── The message names the keys, because a refusal that does not is the
 * defect ───────────────────────────────────────────────────────────────────
 *
 * It lists the offending names **and** what the tool does declare. A caller
 * that mistyped sees its typo beside the word it meant, and one that invented
 * a capability sees the whole of what is on offer, which is the fact it
 * needed. Neither has to call `tools/list` to act on this.
 */
function undeclaredArgumentRefusal(
  tool: ToolDefinition,
  offending: readonly string[],
): ToolCallResult {
  const plural = offending.length === 1 ? 'argument' : 'arguments';
  const declared = tool.arguments.map((argument) => argument.name);
  const offered =
    declared.length === 0
      ? `${tool.name} takes no arguments.`
      : `${tool.name} takes: ${declared.join(', ')}.`;
  return refusalResult({
    code: 'malformed_call',
    rule: 'call.arguments_declared',
    message:
      `${tool.name} does not take the ${plural} ${offending.map((key) => `"${key}"`).join(', ')}. ` +
      `${offered} An undeclared argument is refused rather than ignored, because a call that ` +
      `silently dropped it would report success for a request that did not happen.`,
    details: { tool: tool.name, undeclared: offending, declared },
  });
}

/**
 * Resolve which service operation a call to a folded tool performs.
 *
 * ── What a fold refuses, and why by name ────────────────────────────────
 *
 * A tool with `actions` takes an `action` argument that is consumed here and
 * never reaches the service. Three things are refused rather than coerced:
 * a missing `action`, an unknown one (the message lists the valid ones), and
 * an argument that belongs to a different action (named, with the action it
 * does belong to). The last matters most: the bridge reads the names its own
 * operation knows and drops the rest, so `what` sent with `action: "done"`
 * would answer `accepted` for a request that was partly ignored — the
 * inert-argument defect from the other direction (see
 * {@link undeclaredArgumentRefusal}).
 *
 * Returns the operation and the arguments with `action` removed, or a
 * refusal to send back as the result.
 */
function resolveAction(
  tool: ToolDefinition,
  args: unknown,
):
  | { readonly refusal: ToolCallResult }
  | { readonly operation: OperationName; readonly args: unknown } {
  const actions = tool.actions;
  if (actions === undefined) {
    return { operation: tool.operation, args };
  }
  const names = Object.keys(actions);
  const record =
    args === null || typeof args !== 'object' || Array.isArray(args)
      ? {}
      : (args as Record<string, unknown>);
  const action = record['action'];
  const valid = names.map((name) => `"${name}"`).join(' or ');
  if (typeof action !== 'string' || !Object.hasOwn(actions, action)) {
    return {
      refusal: refusalResult({
        code: 'malformed_call',
        rule: 'call.arguments_declared',
        message:
          `${tool.name} needs an action: ${valid}. ` +
          (typeof action === 'string' ? `"${action}" is not one of them.` : 'None was given.'),
        details: { tool: tool.name, actions: names },
      }),
    };
  }
  const misplaced = tool.arguments.filter(
    (argument) =>
      argument.forActions !== undefined &&
      !argument.forActions.includes(action) &&
      Object.hasOwn(record, argument.name),
  );
  if (misplaced.length > 0) {
    const listed = misplaced
      .map(
        (argument) =>
          `"${argument.name}" (only with action ${(argument.forActions ?? []).map((a) => `"${a}"`).join(' or ')})`,
      )
      .join(', ');
    return {
      refusal: refusalResult({
        code: 'malformed_call',
        rule: 'call.arguments_declared',
        message:
          `${tool.name} with action "${action}" does not take ${listed}. Remove ` +
          `${misplaced.length === 1 ? 'it' : 'them'}, or use the other action. An argument for ` +
          `another action is refused rather than ignored, because a call that silently dropped ` +
          `it would report success for a request that did not happen.`,
        details: { tool: tool.name, action, misplaced: misplaced.map((argument) => argument.name) },
      }),
    };
  }
  const rest = Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'action'));
  return { operation: actions[action] as OperationName, args: rest };
}

function refusalResult(refusal: {
  readonly code: string;
  readonly rule: string;
  readonly message: string;
  readonly details?: unknown;
}): ToolCallResult {
  const structured = {
    outcome: 'refused' as const,
    code: refusal.code,
    rule: refusal.rule,
    message: refusal.message,
    ...(refusal.details === undefined ? {} : { details: withoutSecrets(refusal.details) }),
  };

  return {
    // **The sentence alone, not the serialised object.** A refusal's message
    // is written to be read — it says what was refused and what to do next —
    // and wrapping it in JSON braces would bury the one part of this result a
    // person or a model acts on. The machine-readable half is directly below
    // it, so nothing is lost by rendering this half plainly.
    content: [{ type: 'text', text: `refused (${refusal.rule}): ${refusal.message}` }],
    structuredContent: structured,
    isError: true,
  };
}

/**
 * Answer one request.
 *
 * Exported so a test can drive a single exchange, and so the conformance
 * driver can go through the real handler rather than around it.
 */
export async function handleRequest(
  request: ProtocolRequest,
  options: SessionOptions,
): Promise<ProtocolResponse> {
  if (request.method === METHODS.initialize) {
    return { id: request.id, result: initializeResult(request.params ?? {}) };
  }

  if (request.method === METHODS.listTools) {
    return { id: request.id, result: listTools(options.browserGuide) };
  }

  if (request.method !== METHODS.callTool) {
    return {
      id: request.id,
      error: {
        code: 'method_not_found',
        message: `This surface answers ${METHODS.initialize}, ${METHODS.listTools} and ${METHODS.callTool}. It has no "${request.method}".`,
      },
    };
  }

  const params = request.params ?? {};
  const name: unknown = params['name'];
  if (typeof name !== 'string') {
    return {
      id: request.id,
      error: { code: 'malformed_call', message: 'A tool call names the tool it is calling.' },
    };
  }

  const tool = TOOLS_BY_NAME.get(name);
  if (tool === undefined) {
    return {
      id: request.id,
      error: {
        code: 'tool_not_found',
        message: `There is no tool named "${name}". Call ${METHODS.listTools} for the tools this surface offers.`,
      },
    };
  }

  // Checked before the service is called, so an undeclared name cannot reach
  // an operation and be dropped there. See {@link undeclaredArgumentRefusal}
  // for why this refuses rather than warns, and what that costs.
  const undeclared = undeclaredArguments(tool, params['arguments']);
  if (undeclared.length > 0) {
    return { id: request.id, result: undeclaredArgumentRefusal(tool, undeclared) };
  }

  const resolved = resolveAction(tool, params['arguments']);
  if ('refusal' in resolved) {
    return { id: request.id, result: resolved.refusal };
  }

  const outcome = await toolStdioAdapter.invoke(options.service, resolved.operation, {
    name,
    arguments: resolved.args,
  });

  if (outcome.outcome === 'accepted') {
    // A grant has to carry the key it issued or the lease is unreachable;
    // everything else is stripped. The exception is named rather than
    // implicit, so widening it is a visible change.
    const value = resolved.operation === 'claim' ? outcome.value : withoutSecrets(outcome.value);
    const structured = { outcome: 'accepted' as const, value };
    const result: ToolCallResult = {
      // The whole outcome is serialised, `outcome` and `value` together,
      // rather than the value alone. A client showing only the inner object
      // would leave a caller unable to tell an acceptance from a refusal
      // without reading `isError`, and the two spellings agreeing is what
      // makes the text and the structure the same answer.
      content: asContent(structured),
      structuredContent: structured,
    };
    return { id: request.id, result };
  }

  // **A refusal is a successful response carrying a refusal, not a protocol
  // error.** `SCHEMA.md` §5.6: a refusal is the service working, and the
  // command line gives it its own exit code rather than the malformed-command
  // one for exactly this reason. A caller can retry a capacity refusal
  // intelligently; it cannot retry a typo. Collapsing the two would take that
  // distinction away from every caller on this route and from nobody on the
  // other, which is the drift the parity claim exists to catch.
  //
  // It is marked `isError` so a model sees it and self-corrects — see
  // {@link refusalResult}, which is also where the taxonomy is kept intact.
  return {
    id: request.id,
    result: refusalResult({
      code: outcome.code,
      rule: outcome.rule,
      message: outcome.message,
      ...(outcome.details === undefined ? {} : { details: outcome.details }),
    }),
  };
}

/**
 * Serve one session: answer every line until the input ends, then return.
 *
 * Returns the number of requests answered, so a caller — or a test — can tell
 * a session that served nothing from one that served something without
 * parsing what it wrote.
 */
export async function serveSession(
  lines: AsyncIterable<string>,
  options: SessionOptions,
): Promise<number> {
  let answered = 0;

  for await (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === '') {
      continue;
    }

    const decoded = decodeMessage(line);

    // **A notification draws no response, and that is the whole handling.**
    // `notifications/initialized` is the client saying the handshake is
    // complete; there is nothing to do with it and — the part that matters —
    // nothing to send back. A strict client that receives a reply to a
    // message it sent without an identifier is entitled to treat the stream
    // as broken, so this branch deliberately writes nothing and does not
    // count toward the answered total, which is what makes "answered
    // nothing" assertable by a test.
    if (decoded.kind === 'notification') {
      const known = (Object.values(NOTIFICATIONS) as readonly string[]).includes(
        decoded.notification.method,
      );
      options.streams.log?.(
        known
          ? `noted ${decoded.notification.method}`
          : // An unknown notification is still a notification. Answering it
            // with `method_not_found` would be a reply to something that must
            // not be replied to, so it is logged and dropped — which is what
            // the specification asks of a receiver that does not recognise
            // one.
            `ignored an unrecognised notification: ${decoded.notification.method}`,
      );
      continue;
    }

    if (decoded.kind === 'malformed') {
      // `decoded.id === undefined` means the id KEY itself was absent — a
      // notification-shaped line this surface could not otherwise read —
      // so there is nobody to answer, and it is reported on the log stream
      // rather than dropped in silence. `decoded.id === null` is different:
      // the key was present but unusable (not a number or a string), which
      // is a request with an id this surface cannot echo back — answered
      // below with `id: null`, JSON-RPC's own way of saying so, rather than
      // silently read as the notification it is not.
      if (decoded.id === undefined) {
        options.streams.log?.(`ignored a message that could not be answered: ${decoded.why}`);
        continue;
      }
      options.streams.write(
        encodeMessage({
          id: decoded.id,
          error: { code: 'malformed_message', message: decoded.why },
        }),
      );
      answered += 1;
      continue;
    }

    const response = await answerOrReportFailure(decoded.request, options);
    options.streams.write(encodeMessage(response));
    answered += 1;
  }

  return answered;
}

/**
 * Answer a request, turning an unexpected throw into a protocol error.
 *
 * **A session that died on one bad call would take the caller's whole session
 * with it**, including a lease it is holding, which the caller then cannot
 * release. So an unexpected failure is answered and the loop continues. This
 * is not swallowing: the caller is told, by identifier, that the call failed.
 */
async function answerOrReportFailure(
  request: ProtocolRequest,
  options: SessionOptions,
): Promise<ProtocolResponse> {
  try {
    return await handleRequest(request, options);
  } catch (error) {
    return {
      id: request.id,
      error: {
        code: 'unexpected_failure',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/** Split a byte stream into lines, for the real standard input. */
export async function* linesFrom(input: AsyncIterable<string | Buffer>): AsyncGenerator<string> {
  let buffer = '';
  // A character may be split between two chunks.
  const decoder = new StringDecoder('utf8');
  for await (const chunk of input) {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      yield buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  }
  // A final line with no trailing newline is still a message. Dropping it
  // would make the surface's behaviour depend on whether the caller's last
  // write happened to end in a newline, which is not a distinction any caller
  // knows it is making.
  buffer += decoder.end();
  if (buffer.trim() !== '') {
    yield buffer;
  }
}

/** Every message id this module answers to, re-exported for a test. */
export type { MessageId };
