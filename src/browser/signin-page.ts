// The in-page half of the saved-login step (`SCHEMA.md` §3.8b).
//
// `signInInPage` is **self-contained**: it is serialised and run in the page's
// isolated world, so it references nothing from this module. One function
// answers every command so that the rules it shares (which field, which
// button, where the form sends) cannot differ between looking and doing.
//
// It reads attributes and calls DOM methods **through the prototypes**: a form
// control named `action`, `elements` or `getAttribute` shadows the member of
// that name on its form (and an element can do the same to `document`), so
// `form.action` may be an input rather than the address.
//
// The elements found by a look are held on the isolated world's own global. A
// new document gets a new world, so a held element cannot outlive its page.

/** A command to the page. Secrets travel only in `fill`, `submit`, `clear` and `shown`. */
export type SignInCommand =
  | { readonly op: 'scan'; readonly phase: 'first' | 'second'; readonly origins: readonly string[] }
  | {
      readonly op: 'fill';
      readonly kind: 'username' | 'password';
      readonly value: string;
      readonly origins: readonly string[];
    }
  | {
      readonly op: 'submit';
      readonly username?: string;
      readonly password?: string;
      readonly origins: readonly string[];
    }
  | { readonly op: 'state' }
  | { readonly op: 'clear'; readonly secret: string }
  | { readonly op: 'shown'; readonly values: readonly string[] }
  | { readonly op: 'passwordValues' };

export type ScanAnswer =
  | { readonly found: 'both' | 'password' | 'username' }
  | { readonly found: 'human_check' }
  | { readonly found: 'code' }
  | { readonly found: 'refused'; readonly why: string };

export type StepAnswer =
  | { readonly ok: true }
  /** `wrote` marks a failure found after the value had gone into the field. */
  | { readonly ok: false; readonly why: string; readonly wrote?: true };

export interface PageState {
  readonly ready: boolean;
  /** Origin and path, without query or fragment. */
  readonly at: string;
  /** Whether this is still the document the last look was taken in. */
  readonly sameDocument: boolean;
  readonly humanCheck: boolean;
  readonly codeField: boolean;
  readonly passwordShown: boolean;
  readonly passwordEmpty: boolean;
  readonly usernameShown: boolean;
  readonly errors: readonly string[];
}

interface Box {
  readonly width: number;
  readonly height: number;
  readonly right: number;
  readonly bottom: number;
}

/** A node as this function uses one: a document, a shadow root or an element. */
interface El {
  readonly nodeType: number;
  readonly textContent: string | null;
  readonly innerText: string;
  readonly readOnly: boolean;
  readonly contentDocument: El | null;
  readonly body: El | null;
  readonly title: string;
  readonly readyState: string;
  getBoundingClientRect(): Box;
  dispatchEvent(event: object): boolean;
}

type Find = (this: El, selector: string) => Iterable<El>;

/** What was found by the last look, held on the isolated world's global. */
interface Held {
  readonly form: El;
  readonly button: El;
  readonly username?: El | undefined;
  readonly password?: El | undefined;
}

/** The parts of the page's global this reaches: methods come off the prototypes. */
interface PageScope {
  readonly document: El;
  readonly location: { readonly origin: string; readonly pathname: string };
  readonly scrollX: number;
  readonly scrollY: number;
  readonly Element: {
    readonly prototype: {
      getAttribute(this: El, name: string): string | null;
      getAttributeNames(this: El): string[];
      checkVisibility(this: El, options: Readonly<Record<string, boolean>>): boolean;
      getBoundingClientRect(this: El): Box;
      matches(this: El, selector: string): boolean;
      closest(this: El, selector: string): El | null;
      querySelectorAll: Find;
      setAttribute(this: El, name: string, value: string): void;
    };
  };
  readonly Document: { readonly prototype: { querySelectorAll: Find } };
  readonly DocumentFragment: { readonly prototype: { querySelectorAll: Find } };
  readonly Node: { readonly prototype: { getRootNode(this: El): El } };
  readonly HTMLElement: { readonly prototype: { click(this: El): void } };
  readonly HTMLInputElement: { readonly prototype: object };
  readonly HTMLButtonElement: { readonly prototype: object };
  readonly HTMLTextAreaElement: { readonly prototype: object };
  readonly URL: new (url: string, base: string) => { readonly origin: string };
  readonly InputEvent: new (type: string, init: Readonly<Record<string, boolean>>) => object;
  readonly Event: new (type: string, init: Readonly<Record<string, boolean>>) => object;
  __signIn?: Held;
}

export function signInInPage(command: SignInCommand): unknown {
  const scope = globalThis as unknown as PageScope;
  const doc = scope.document;

  /** A property's own accessors, so an element or form field of the same name cannot stand in. */
  const accessors = <T>(proto: object, name: string) =>
    Object.getOwnPropertyDescriptor(proto, name) as {
      readonly get: (this: El) => T;
      readonly set: (this: El, value: T) => void;
    };
  const getter = <T>(proto: object, name: string) => accessors<T>(proto, name).get;
  const attr = (element: El, name: string): string | null =>
    scope.Element.prototype.getAttribute.call(element, name);
  const lower = (text: string | null | undefined): string => (text ?? '').trim().toLowerCase();
  const tagOf = (element: El): string =>
    lower(getter<string>(scope.Element.prototype, 'tagName').call(element));
  const shadowOf = (element: El): El | null =>
    getter<El | null>(scope.Element.prototype, 'shadowRoot').call(element);
  const rootOf = (node: El): El => scope.Node.prototype.getRootNode.call(node);
  const connected = (node: El): boolean =>
    getter<boolean>(scope.Node.prototype, 'isConnected').call(node);
  const query = (root: El, selector: string): El[] => {
    const proto =
      root.nodeType === 9
        ? scope.Document.prototype
        : root.nodeType === 11
          ? scope.DocumentFragment.prototype
          : scope.Element.prototype;
    return Array.from(proto.querySelectorAll.call(root, selector));
  };

  /** Every match in the document and its open shadow roots; same-origin frames when asked. */
  const all = (selector: string, frames = false): El[] => {
    const found: El[] = [];
    const visit = (root: El): void => {
      found.push(...query(root, selector));
      for (const element of query(root, '*')) {
        const shadow = shadowOf(element);
        if (shadow !== null) visit(shadow);
        const tag = tagOf(element);
        if (frames && (tag === 'iframe' || tag === 'frame')) {
          let inner: El | null;
          try {
            inner = element.contentDocument;
          } catch {
            inner = null;
          }
          if (inner !== null) visit(inner);
        }
      }
    };
    visit(doc);
    return found;
  };

  const visible = (element: El): boolean => {
    if (!connected(element)) return false;
    if (
      !scope.Element.prototype.checkVisibility.call(element, {
        opacityProperty: true,
        checkOpacity: true,
        visibilityProperty: true,
        checkVisibilityCSS: true,
      })
    ) {
      return false;
    }
    const box = scope.Element.prototype.getBoundingClientRect.call(element);
    return (
      box.width > 1 &&
      box.height > 1 &&
      box.right + scope.scrollX > 0 &&
      box.bottom + scope.scrollY > 0
    );
  };
  const usable = (element: El): boolean =>
    visible(element) && !scope.Element.prototype.matches.call(element, ':disabled');

  const text = (element: El): string => lower(element?.textContent).replace(/\s+/g, ' ');

  const labelsOf = (input: El): string => {
    const parts = [attr(input, 'aria-label'), attr(input, 'placeholder')];
    const ids = (attr(input, 'aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
    const root = rootOf(input);
    for (const id of ids) {
      parts.push(query(root, '[id]').find((node) => attr(node, 'id') === id)?.textContent ?? null);
    }
    const labels = getter<Iterable<El> | null>(scope.HTMLInputElement.prototype, 'labels').call(
      input,
    );
    for (const label of labels ?? []) parts.push(label.textContent);
    return parts.map((part) => lower(part)).join(' ');
  };
  const namesOf = (input: El): string =>
    [lower(attr(input, 'name')), lower(attr(input, 'id')), labelsOf(input)].join(' ');
  const tokensOf = (input: El): string[] => lower(attr(input, 'autocomplete')).split(/\s+/);
  const typeOf = (input: El): string =>
    getter<string>(scope.HTMLInputElement.prototype, 'type').call(input);
  const formOf = (control: El): El | null =>
    getter<El | null>(
      tagOf(control) === 'button'
        ? scope.HTMLButtonElement.prototype
        : scope.HTMLInputElement.prototype,
      'form',
    ).call(control);

  const CODE =
    /\botp\b|one[\s_-]?time|verification[\s_-]?code|security[\s_-]?code|passcode|2fa|mfa/;
  const isCodeField = (input: El): boolean =>
    tokensOf(input).includes('one-time-code') || CODE.test(namesOf(input));
  const NOT_SIGN_IN = /search|newsletter|subscri|coupon|promo|voucher|query/;

  const formWords = (form: El): string =>
    ['role', 'action', 'id', 'class', 'name', 'aria-label']
      .map((name) => lower(attr(form, name)))
      .join(' ');

  const isUsernameField = (input: El): boolean => {
    const type = typeOf(input);
    if (type !== 'text' && type !== 'email' && type !== 'tel') return false;
    if (!usable(input) || input.readOnly === true) return false;
    const names = namesOf(input);
    if (NOT_SIGN_IN.test(names) || isCodeField(input)) return false;
    if (scope.Element.prototype.closest.call(input, '[role="search"]') !== null) return false;
    const tokens = tokensOf(input);
    return (
      type === 'email' ||
      tokens.includes('username') ||
      tokens.includes('email') ||
      /user|e-?mail|log[\s_-]?in|account|identifier/.test(names)
    );
  };

  /** A visible widget that asks whether a person is there. */
  const humanCheck = (): boolean => {
    const marked = all('iframe, [class], [id]').some((element) => {
      const marks = ['src', 'title', 'name', 'class', 'id']
        .map((name) => lower(attr(element, name)))
        .join(' ');
      if (!/captcha|turnstile|challenge-|human-check/.test(marks)) return false;
      if (scope.Element.prototype.closest.call(element, '[class*="badge"]') !== null) return false;
      if (!visible(element)) return false;
      const box = element.getBoundingClientRect();
      return box.width >= 100 && box.height >= 40;
    });
    return (
      marked ||
      /verify (that )?you('| a)re (a )?human|i('| a)m not a robot|human verification/.test(
        lower(doc.body?.innerText),
      )
    );
  };

  const codeField = (): boolean =>
    all('input').some((input) => typeOf(input) !== 'hidden' && usable(input) && isCodeField(input));

  const words = (button: El): string => {
    const own =
      tagOf(button) === 'input'
        ? [attr(button, 'value'), attr(button, 'alt')]
        : [button.innerText, ...query(button, 'img').map((image) => attr(image, 'alt'))];
    return lower([...own, attr(button, 'aria-label'), attr(button, 'title')].join(' ')).replace(
      /\s+/g,
      ' ',
    );
  };
  const submitControls = (form: El): El[] =>
    query(rootOf(form), 'button, input').filter((control) => {
      if (formOf(control) !== form) return false;
      const type =
        tagOf(control) === 'button'
          ? getter<string>(scope.HTMLButtonElement.prototype, 'type').call(control)
          : typeOf(control);
      return tagOf(control) === 'button'
        ? type === 'submit'
        : type === 'submit' || type === 'image';
    });
  const OTHER_ROUTE =
    /\bwith\b|forgot|reset|register|sign[\s-]?up|create|join|new account|help|show|hide|cancel|back|guest|passkey|magic|send/;
  const SIGN_IN_WORDS = /\b(sign[\s-]?in|log[\s-]?in)\b/;
  /** The form's own button for this stage, or null when none, or more than one, will do. */
  const buttonFor = (form: El, stage: 'username' | 'password'): El | null => {
    const allowed =
      stage === 'username'
        ? /\b(next|continue|sign[\s-]?in|log[\s-]?in)\b/
        : /\b(next|continue|sign[\s-]?in|log[\s-]?in|submit|go)\b/;
    const fits = submitControls(form).filter((button) => {
      if (!visible(button)) return false;
      const said = words(button);
      if (said === '') return stage === 'password';
      return !OTHER_ROUTE.test(said) && allowed.test(said);
    });
    if (fits.length === 1) return fits[0]!;
    const signIn = fits.filter((button) => SIGN_IN_WORDS.test(words(button)));
    return signIn.length === 1 ? signIn[0]! : null;
  };

  /** Why this form, sent by this button, must not carry a login; null when it may. */
  const targetRefusal = (form: El, button: El, origins: readonly string[]): string | null => {
    if (!origins.includes(scope.location.origin)) {
      return 'the page is not on an origin this login is for';
    }
    // A browser strips only these from an address: a no-break space stays, and
    // then resolves against the page's base, which can be anywhere.
    const resolve = (value: string | null): string => {
      const address = (value ?? '').replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
      if (address === '') return scope.location.origin;
      try {
        return new scope.URL(address, getter<string>(scope.Node.prototype, 'baseURI').call(doc))
          .origin;
      } catch {
        return 'null';
      }
    };
    if (!origins.includes(resolve(attr(form, 'action')))) {
      return 'the form sends to an address this login is not for';
    }
    const override = attr(button, 'formaction');
    if (override !== null && !origins.includes(resolve(override))) {
      return 'the button sends to an address this login is not for';
    }
    // Every one that names another window counts: which of them the browser
    // takes depends on more than their order.
    const elsewhere = (name: string): boolean =>
      !['', '_self', '_top', '_parent'].includes(name.toLowerCase());
    const bases = query(doc, 'base[target]').map((base) => attr(base, 'target') ?? '');
    // Not trimmed: a browser takes a padded name for another window's. An empty
    // one names nothing, and the browser goes on to the next.
    const target =
      [attr(button, 'formtarget'), attr(form, 'target'), bases.find(elsewhere)].find(Boolean) ?? '';
    if (elsewhere(target)) {
      return 'the form opens its answer somewhere other than this tab';
    }
    return null;
  };

  const refuse = (why: string): { found: 'refused'; why: string } => ({ found: 'refused', why });

  const scan = (phase: 'first' | 'second', origins: readonly string[]): ScanAnswer => {
    delete scope.__signIn;
    if (humanCheck()) return { found: 'human_check' };
    const passwords = all('input').filter(
      (input) => typeOf(input) === 'password' && visible(input),
    );
    if (passwords.length === 0 && codeField()) return { found: 'code' };

    if (passwords.length > 0) {
      const forms = new Set(passwords.map((input) => formOf(input)));
      if (forms.has(null)) return refuse('a password field is not inside a form');
      if (forms.size > 1) return refuse(`${forms.size} forms hold a password field`);
      if (passwords.length > 1) {
        return refuse(`the form holds ${passwords.length} password fields`);
      }
      const password = passwords[0]!;
      // Not null: a password field outside a form was refused above.
      const form = formOf(password)!;
      if (tokensOf(password).includes('new-password')) {
        return refuse('the password field asks for a new password');
      }
      if (isCodeField(password)) return { found: 'code' };
      if (!usable(password) || password.readOnly === true) {
        return refuse('the password field cannot be written');
      }
      const users = query(rootOf(form), 'input').filter(
        (input) => formOf(input) === form && isUsernameField(input),
      );
      if (users.length > 1) return refuse(`the form holds ${users.length} username fields`);
      if (users.length === 0 && phase === 'first') {
        return refuse('the form asks for a password with no username field beside it');
      }
      const button = buttonFor(form, 'password');
      if (button === null) return refuse('the form has no one submit button that signs in');
      const blocked = targetRefusal(form, button, origins);
      if (blocked !== null) return refuse(blocked);
      scope.__signIn = { form, button, password, username: users[0] };
      return { found: users.length === 1 ? 'both' : 'password' };
    }

    if (phase === 'second') return refuse('no password field is shown yet');
    const candidates = new Map<El, El[]>();
    for (const input of all('input').filter((element) => isUsernameField(element))) {
      const form = formOf(input);
      if (form === null) continue;
      if (NOT_SIGN_IN.test(formWords(form)) || NOT_SIGN_IN.test(text(form))) continue;
      candidates.set(form, [...(candidates.get(form) ?? []), input]);
    }
    const forms = [...candidates].filter(
      ([form, inputs]) => inputs.length === 1 && buttonFor(form, 'username') !== null,
    );
    const [only] = forms;
    if (only === undefined || forms.length > 1) {
      return refuse(
        forms.length === 0
          ? 'no sign-in form was found on the page'
          : `${forms.length} forms look like a sign-in`,
      );
    }
    const [form, inputs] = only;
    const button = buttonFor(form, 'username')!;
    const blocked = targetRefusal(form, button, origins);
    if (blocked !== null) return refuse(blocked);
    scope.__signIn = { form, button, username: inputs[0] };
    return { found: 'username' };
  };

  const no = (why: string) => ({ ok: false, why }) as const;
  const held = (kind: 'username' | 'password', origins: readonly string[]): string | null => {
    const stash = scope.__signIn;
    const field = stash?.[kind];
    if (stash === undefined || field === undefined) return 'the field is gone: the page changed';
    if (!usable(field) || field.readOnly === true || formOf(field) !== stash.form) {
      return `the ${kind} field is not the one that was found`;
    }
    const type = typeOf(field);
    if (kind === 'password' ? type !== 'password' : !['text', 'email', 'tel'].includes(type)) {
      return `the ${kind} field changed its type`;
    }
    return targetRefusal(stash.form, stash.button, origins);
  };

  const write = (field: El, value: string): void => {
    const proto =
      tagOf(field) === 'textarea'
        ? scope.HTMLTextAreaElement.prototype
        : scope.HTMLInputElement.prototype;
    accessors<string>(proto, 'value').set.call(field, value);
    field.dispatchEvent(new scope.InputEvent('input', { bubbles: true, composed: true }));
    field.dispatchEvent(new scope.Event('change', { bubbles: true, composed: true }));
  };
  const read = (field: El): string =>
    accessors<string>(
      tagOf(field) === 'textarea'
        ? scope.HTMLTextAreaElement.prototype
        : scope.HTMLInputElement.prototype,
      'value',
    ).get.call(field);

  const ERROR =
    /incorrect|wrong|invalid|not (valid|recogni[sz]ed|found|right|correct)|doesn.?t match|do not match|does not match|try again|failed|no account|couldn.?t (find|sign|log)/;
  const errors = (): string[] => {
    const found = all(
      '[role="alert"], [aria-live="assertive"], [class*="error" i], [id*="error" i]',
    )
      .filter((element) => visible(element))
      .map((element) => lower(element.innerText).slice(0, 200))
      .filter((said) => ERROR.test(said));
    if (all('input[aria-invalid="true"]').some((input) => visible(input)))
      found.push('invalid field');
    return [...new Set(found)];
  };

  const forms = (): El[] => all('input, textarea', true);

  switch (command.op) {
    case 'scan':
      return scan(command.phase, command.origins);
    case 'fill': {
      const why = held(command.kind, command.origins);
      if (why !== null) return no(why);
      const field = scope.__signIn![command.kind]!;
      write(field, command.value);
      return read(field) === command.value
        ? { ok: true }
        : { ...no(`the ${command.kind} field did not keep the value`), wrote: true };
    }
    case 'submit': {
      for (const kind of ['username', 'password'] as const) {
        const value = command[kind];
        if (value === undefined) continue;
        const why = held(kind, command.origins);
        if (why !== null) return no(why);
        if (read(scope.__signIn![kind]!) !== value) {
          return no(`the ${kind} field does not hold what was typed`);
        }
      }
      const found = scope.__signIn;
      if (found === undefined || !usable(found.button) || formOf(found.button) !== found.form) {
        return no('the submit button cannot be pressed');
      }
      const { form, button } = found;
      const blocked = targetRefusal(form, button, command.origins);
      if (blocked !== null) return no(blocked);
      if (all('input').filter((i) => typeOf(i) === 'password' && visible(i)).length > 1) {
        return no('a second password field appeared');
      }
      // A form sent by GET writes its fields into the address, and a script that
      // means to send it another way may not have attached yet.
      const own = attr(button, 'formmethod');
      const method = (own ?? attr(form, 'method') ?? '').toLowerCase();
      if (method !== 'post' && method !== 'dialog') {
        scope.Element.prototype.setAttribute.call(
          own === null ? form : button,
          own === null ? 'method' : 'formmethod',
          'post',
        );
      }
      scope.HTMLElement.prototype.click.call(button);
      return { ok: true };
    }
    case 'state': {
      const passwords = all('input').filter((i) => typeOf(i) === 'password' && visible(i));
      return {
        ready: doc.readyState === 'complete',
        at: `${scope.location.origin}${scope.location.pathname}`,
        sameDocument: scope.__signIn !== undefined,
        humanCheck: humanCheck(),
        codeField:
          codeField() ||
          /enter (the|your) (verification |security )?code|we('ve| have)? (just )?sent (you )?a code/.test(
            lower(doc.body?.innerText),
          ),
        passwordShown: passwords.length > 0,
        passwordEmpty: passwords.length > 0 && passwords.every((i) => read(i) === ''),
        usernameShown: all('input').some(
          (i) =>
            isUsernameField(i) && formOf(i) !== null && buttonFor(formOf(i)!, 'username') !== null,
        ),
        errors: errors(),
      } satisfies PageState;
    }
    case 'clear': {
      const holding = (): El[] => forms().filter((field) => read(field).includes(command.secret));
      for (const field of holding()) write(field, '');
      return holding().length;
    }
    case 'shown': {
      const flat = (value: string): string => value.replace(/\s+/g, ' ');
      const wanted = command.values.filter((value) => value !== '');
      const has = (value: unknown): boolean =>
        typeof value === 'string' &&
        wanted.some((secret) => value.includes(secret) || flat(value).includes(flat(secret)));
      if (has(doc.title) || forms().some((field) => has(read(field)))) return true;
      return all('*', true).some((element) => {
        const shadow = shadowOf(element);
        return (
          scope.Element.prototype.getAttributeNames
            .call(element)
            .some((name) => has(attr(element, name))) ||
          has(element.textContent) ||
          // Text directly in a shadow root is in no element's own text.
          (shadow !== null && has(shadow.textContent))
        );
      });
    }
    case 'passwordValues':
      return forms()
        .filter((field) => tagOf(field) === 'input' && typeOf(field) === 'password')
        .map((field) => read(field));
  }
}
