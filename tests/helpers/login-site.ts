/**
 * A small sign-in site on loopback, for the saved-login tests. Each page is
 * one shape a sign-in form takes; every submission is recorded.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const USERNAME = 'dummy@example.com';
/** Chosen to have a different spelling in every encoding an output uses. */
export const PASSWORD = `zq7 Pä'Qx7vkW9"rd&1\\x`;
/** A stretch of it that nothing escapes, so a search for it needs no list of spellings. */
export const PASSWORD_CORE = 'Qx7vkW9';

export interface Submission {
  readonly path: string;
  readonly fields: Record<string, string>;
}

export interface LoginSite {
  readonly origin: string;
  /** Every form or script submission the site received. */
  readonly received: Submission[];
  close(): Promise<void>;
}

const html = (body: string, script = ''): string =>
  `<!doctype html><meta charset="utf-8"><title>Sign in</title><style>input,button{display:block;width:220px;height:28px}</style>${body}` +
  // Every value any field has held, so a test can ask what was ever typed.
  `<script>addEventListener('input',(e)=>{(window.typed??=[]).push(e.target.value)},true);${script}</script>`;

const EMAIL = '<input type="email" name="email" autocomplete="username">';
const PASS = '<input type="password" name="password" autocomplete="current-password">';

/**
 * A page that keeps its own copy of each field, the way a rendering framework
 * does: the value setter on the element is replaced, and an input event counts
 * only when the value differs from what that setter last saw.
 */
const FRAMEWORK = `
const state = {};
const track = (input) => {
  const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  let seen = '';
  Object.defineProperty(input, 'value', {
    get() { return native.get.call(this); },
    set(value) { seen = String(value); native.set.call(this, value); },
  });
  input.addEventListener('input', () => {
    if (input.value === seen) return;
    seen = input.value;
    state[input.name] = input.value;
  });
};
document.querySelectorAll('input').forEach(track);
const form = document.querySelector('form');
let step = 1;
form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (step === 1) {
    step = 2;
    setTimeout(() => {
      const password = document.createElement('input');
      password.type = 'password';
      password.name = 'password';
      track(password);
      form.querySelector('button').before(password);
      form.querySelector('button').textContent = 'Sign in';
    }, 200);
    return;
  }
  fetch('/spa-done', { method: 'POST', body: new URLSearchParams(state) })
    .then(() => location.assign('/account'));
});`;

/** A handler that arrives after the page is parsed, and sends the form itself. */
const LATE = `
const form = document.querySelector('form');
form.addEventListener('submit', (event) => {
  event.preventDefault();
  fetch('/spa-done', { method: 'POST', body: new URLSearchParams(new FormData(form)) })
    .then(() => location.assign('/account'));
});`;

const BOTH = (extra = '', attributes = 'action="/done" method="post"'): string =>
  `<form ${attributes}>${EMAIL}${PASS}<button>Sign in</button>${extra}</form>`;

export async function loginSite(pages: Record<string, string> = {}): Promise<LoginSite> {
  const received: Submission[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    let body = '';
    request.on('data', (chunk) => (body += String(chunk)));
    request.on('end', () => {
      const fields = Object.fromEntries(
        new URLSearchParams(request.method === 'POST' ? body : url.search),
      );
      if (request.method === 'POST' || url.search !== '') {
        received.push({ path: url.pathname, fields });
      }
      const send = (page: string): void => {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'set-cookie': 'seen=1; Path=/',
        });
        response.end(page);
      };
      const redirect = (to: string): void => {
        response.writeHead(303, { location: to });
        response.end();
      };
      const right = fields['email'] === USERNAME && fields['password'] === PASSWORD;

      const given = pages[url.pathname];
      if (given !== undefined) return send(given);
      switch (url.pathname) {
        case '/late.js':
          response.writeHead(200, { 'content-type': 'text/javascript' });
          setTimeout(() => response.end(LATE), 1_000);
          return;
        case '/never':
          return; // left open until the server closes
        case '/two-step':
          return send(
            html(
              `<form action="/step2" method="post">${EMAIL}<button>Next</button></form>` +
                '<form role="search" action="/find"><input type="search" name="q"><button>Search</button></form>',
            ),
          );
        case '/step2':
          return send(
            html(
              `<form action="/done" method="post"><input type="hidden" name="email" value="${fields['email'] ?? ''}">${PASS}<button>Sign in</button></form>`,
            ),
          );
        case '/framework':
          return send(html(`<form>${EMAIL}<button>Continue</button></form>`, FRAMEWORK));
        case '/both':
          return send(html(BOTH()));
        case '/done':
          return right
            ? redirect('/account')
            : send(html(`<div role="alert">Incorrect password</div>${BOTH()}`));
        case '/spa-done':
        case '/account':
          return send(html('<h1>Welcome</h1>'));
        default:
          response.writeHead(404);
          response.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    received,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export { BOTH, EMAIL, PASS, html };
