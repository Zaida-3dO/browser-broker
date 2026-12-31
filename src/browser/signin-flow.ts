// The saved-login step's order (`SCHEMA.md` §3.8b), over a line into one page.
//
// **A refusal is thrown and means nothing was typed.** Once the username or the
// password may have reached the page, the answer is an outcome (`unclear` when
// nothing better is known), so that the attempt is counted as one. Whatever
// happens after the password was typed, no field is left holding it — and where
// that cannot be shown, the tab is closed.
import { AttachedError } from '../attach/errors.ts';
import {
  signInInPage,
  type PageState,
  type ScanAnswer,
  type SignInCommand,
  type StepAnswer,
} from './signin-page.ts';

export type SignInOutcome =
  'signed_in' | 'wrong_password' | 'code_needed' | 'human_check' | 'unclear';

/** The page as this step reaches it. `run` executes one in-page function outside the page's own world. */
export interface SignInPage {
  url(): string;
  run(command: SignInCommand, fn: typeof signInInPage): Promise<unknown>;
}

export interface SignInTimings {
  /** The whole step, including the clearing. */
  readonly totalMs: number;
  /** How long a page is given to finish loading before it is filled as it is. */
  readonly readyWaitMs: number;
  readonly passwordWaitMs: number;
  readonly outcomeWaitMs: number;
  readonly callMs: number;
  readonly pollMs: number;
}

export const SIGN_IN_TIMINGS: SignInTimings = {
  totalMs: 45_000,
  readyWaitMs: 10_000,
  passwordWaitMs: 15_000,
  outcomeWaitMs: 15_000,
  callMs: 4_000,
  pollMs: 300,
};

/** Kept back from the total for clearing the fields and, failing that, closing the tab. */
const CLEAR_RESERVE_MS = 8_000;
/** The part of that kept for the close. */
const CLOSE_RESERVE_MS = 3_000;

export interface SignInRequest {
  readonly username: string;
  readonly password: string;
  readonly origins: readonly string[];
  /** Asked at each step: whether a password may be typed on this host. */
  readonly hostListed: (host: string) => boolean;
  /** Called once, immediately before the password first reaches the page. */
  readonly typing: (origin: string) => void;
  /** Close the tab, for a password that cannot be cleared from it; false when it did not close. */
  readonly closeTab: (withinMs: number) => Promise<boolean>;
  readonly timings?: SignInTimings;
}

export interface SignInResult {
  readonly outcome: SignInOutcome;
  readonly tabClosed: boolean;
  /** The password is still in the page and the tab would not close. */
  readonly notCleared?: true;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const originRefusal = (why: string): AttachedError =>
  new AttachedError('signin.saved_login_origin', `${why}. Nothing more was typed.`);
const formRefusal = (why: string): AttachedError =>
  new AttachedError(
    'signin.saved_login_form',
    `The saved login was not used: ${why}. A person can sign in on this tab instead.`,
  );

export async function runSignIn(page: SignInPage, request: SignInRequest): Promise<SignInResult> {
  const timings = request.timings ?? SIGN_IN_TIMINGS;
  const end = Date.now() + timings.totalMs;
  const workEnd = end - Math.min(CLEAR_RESERVE_MS, timings.totalMs / 4);
  const clearEnd = end - Math.min(CLOSE_RESERVE_MS, timings.totalMs / 8);
  const until = (ms: number): number => Math.min(Date.now() + ms, workEnd);

  /** One bounded in-page call. Its failure says nothing of what was sent with it. */
  const call = async <T>(command: SignInCommand, deadline = workEnd): Promise<T> => {
    const left = Math.min(timings.callMs, deadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (left <= 0) throw new Error('late');
      const running = page.run(command, signInInPage);
      running.catch(() => undefined);
      return (await Promise.race([
        running,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('late')), left);
        }),
      ])) as T;
    } catch {
      throw new AttachedError(
        'signin.saved_login_form',
        'The page could not be read or written in time, so the saved login was not used further.',
      );
    } finally {
      clearTimeout(timer);
    }
  };

  const requireAllowed = (): string => {
    let url: URL;
    try {
      url = new URL(page.url());
    } catch {
      throw originRefusal('The tab has no address a login could be for');
    }
    if (!request.origins.includes(url.origin)) {
      throw originRefusal('The page is not on an origin this login is for');
    }
    if (!request.hostListed(url.hostname)) {
      throw originRefusal("The page's host is not on the list of sites that may be acted on");
    }
    return url.origin;
  };

  /** Set once anything may have reached the page: from then on nothing is a refusal. */
  let sent = false;

  const step = async (command: SignInCommand): Promise<void> => {
    requireAllowed();
    let answer: StepAnswer;
    try {
      answer = await call<StepAnswer>(command);
    } catch (error) {
      // No answer is no proof that the page was not written or pressed.
      sent = true;
      throw error;
    }
    if (answer.ok || answer.wrote === true) sent = true;
    if (!answer.ok) throw formRefusal(answer.why);
  };

  const { origins, username, password } = request;
  let typed = false;
  let tabClosed = false;
  let notCleared = false;

  const stepState = async (deadline: number): Promise<PageState | undefined> => {
    try {
      return await call<PageState>({ op: 'state' }, deadline);
    } catch {
      return undefined; // the page is between documents
    }
  };

  const fillPassword = async (): Promise<void> => {
    const origin = requireAllowed();
    typed = true;
    request.typing(origin);
    await step({ op: 'fill', kind: 'password', value: password, origins });
  };

  /** After the username alone: the password form, or why it will not come. */
  const awaitPassword = async (
    before: ReadonlySet<string>,
  ): Promise<SignInOutcome | { readonly withUsername: boolean }> => {
    const deadline = until(timings.passwordWaitMs);
    while (Date.now() < deadline) {
      await sleep(timings.pollMs);
      const state = await stepState(deadline);
      if (state === undefined) continue;
      if (state.humanCheck) return 'human_check';
      if (state.passwordShown) {
        await awaitLoaded();
        requireAllowed();
        // The wait to load may have used up this one's time, so it is not held to it.
        const found = await call<ScanAnswer>({ op: 'scan', phase: 'second', origins });
        if (found.found === 'password' || found.found === 'both') {
          return { withUsername: found.found === 'both' };
        }
        if (found.found === 'human_check') return 'human_check';
        if (found.found === 'code') return 'code_needed';
        if (found.found === 'refused') throw formRefusal(found.why);
        continue;
      }
      if (state.codeField) return 'code_needed';
      if (state.ready && state.errors.some((said) => !before.has(said))) return 'wrong_password';
    }
    requireAllowed();
    return 'unclear';
  };

  /** The order the outcomes are asked in: human check, code, signed in, wrong password. */
  const awaitOutcome = async (
    startPaths: ReadonlySet<string>,
    before: ReadonlySet<string>,
  ): Promise<SignInOutcome> => {
    const deadline = until(timings.outcomeWaitMs);
    let left = 0;
    let emptyAgain = 0;
    let last: PageState | undefined;
    // A fresh copy of the page it was sent from, with nothing said, may only have
    // been pressed before its script was listening: not the password's fault.
    const cameBackEmpty = (state: PageState): SignInOutcome =>
      !state.sameDocument && startPaths.has(state.at) ? 'unclear' : 'wrong_password';
    while (Date.now() < deadline) {
      await sleep(timings.pollMs);
      const state = await stepState(deadline);
      if (state === undefined) continue;
      last = state;
      if (state.humanCheck) return 'human_check';
      if (state.codeField && !state.passwordShown) return 'code_needed';
      const newError =
        state.ready &&
        (state.sameDocument
          ? state.errors.some((said) => !before.has(said))
          : state.errors.length > 0);
      const gone =
        state.ready && !state.passwordShown && !state.usernameShown && !startPaths.has(state.at);
      left = gone && !newError ? left + 1 : 0;
      if (left >= 3) return 'signed_in';
      if (newError) return 'wrong_password';
      // A fresh document with the form back and nothing in it.
      emptyAgain = state.ready && !state.sameDocument && state.passwordEmpty ? emptyAgain + 1 : 0;
      if (emptyAgain >= 3) return cameBackEmpty(state);
    }
    // Emptied in place and still so when the wait ran out.
    return last?.ready === true && last.passwordEmpty ? cameBackEmpty(last) : 'unclear';
  };

  /** A page's own handlers may not be attached until it has loaded. */
  const awaitLoaded = async (): Promise<void> => {
    const deadline = until(timings.readyWaitMs);
    while (Date.now() < deadline) {
      if ((await stepState(deadline))?.ready === true) return;
      await sleep(timings.pollMs);
    }
  };

  const attempt = async (): Promise<SignInOutcome> => {
    requireAllowed();
    await awaitLoaded();
    const found = await call<ScanAnswer>({ op: 'scan', phase: 'first', origins });
    if (found.found === 'human_check') return 'human_check';
    if (found.found === 'code') return 'code_needed';
    if (found.found === 'refused') throw formRefusal(found.why);

    const first = await call<PageState>({ op: 'state' });
    const before = new Set(first.errors);
    const startPaths = new Set([first.at]);

    await step({ op: 'fill', kind: 'username', value: username, origins });
    let withUsername = found.found === 'both';
    if (found.found === 'username') {
      await step({ op: 'submit', username, origins });
      const next = await awaitPassword(before);
      if (typeof next === 'string') return next;
      withUsername = next.withUsername;
      // A second page that shows the username again gets it again.
      if (withUsername) await step({ op: 'fill', kind: 'username', value: username, origins });
      const second = await call<PageState>({ op: 'state' });
      startPaths.add(second.at);
      for (const said of second.errors) before.add(said);
    }
    await fillPassword();
    await step({ op: 'submit', password, ...(withUsername ? { username } : {}), origins });
    return await awaitOutcome(startPaths, before);
  };

  /** Empty every field that holds the password; close the tab where that cannot be shown. */
  const clear = async (): Promise<void> => {
    for (let tries = 0; tries < 3; tries += 1) {
      try {
        if ((await call<number>({ op: 'clear', secret: password }, clearEnd)) === 0) return;
      } catch {
        // Between documents, or a page that will not answer: try again.
      }
      await sleep(timings.pollMs);
    }
    if (await request.closeTab(Math.max(end - Date.now(), 0))) tabClosed = true;
    else notCleared = true;
  };

  let outcome: SignInOutcome;
  try {
    outcome = await attempt();
  } catch (error) {
    if (!sent) throw error;
    outcome = 'unclear';
  }
  if (typed) await clear();
  return { outcome, tabClosed, ...(notCleared ? { notCleared: true as const } : {}) };
}
