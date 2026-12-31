/**
 * Removing known secret values from text before it leaves the service.
 *
 * ── What this can and cannot do ─────────────────────────────────────────
 *
 * It removes **exact occurrences** of values it is told about, in each of the
 * spellings the service's own outputs put text into: as typed, escaped the
 * way a JSON or YAML string or serialised markup escapes it (the accessibility
 * snapshot is YAML, with white space collapsed), and percent-encoded, any of
 * its characters or none, as an address carries it (the network log is
 * addresses).
 *
 * **It cannot remove a value a page has transformed.** A page that reverses,
 * base64-encodes or splits the password before displaying or logging it
 * produces text no exact match describes. That is a stated limit, not an
 * oversight: the service prevents the value it typed from reaching the caller
 * through the service's own outputs; it does not and cannot police what a
 * page's scripts do with a field's contents, including sending it over the
 * network. `browser_evaluate` is refused outright on a tab that has received
 * a secret for exactly this reason — it is the one output whose shape the
 * caller controls.
 */

/** What a secret is swapped for in any text the service hands back. */
export const REDACTION_MARK = '[secret redacted]';

/** A spelling this short that is not the value itself would blank ordinary text. */
const SHORTEST_OTHER_SPELLING = 4;

/** A text as serialised markup writes it: between tags, or in an attribute. */
function markupSpellings(text: string): string[] {
  const amp = text.replace(/&/gu, '&amp;');
  const angled = amp.replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
  return [text, angled, amp.replace(/"/gu, '&quot;'), angled.replace(/"/gu, '&quot;')];
}

/**
 * A value longer than this is looked for in its whole spellings only: few
 * passwords are so long, and a page could fill a field to slow every read.
 */
const LONGEST_IN_ADDRESS = 128;

/**
 * The one byte a windows-1252 page writes for each character it has beyond
 * ASCII. Written out, because some versions of Node decode it as latin-1.
 * From 0xa0 on, the byte is the character's own number.
 */
const OLDER_BYTES = new Map([
  ...[...'€ ‚ƒ„…†‡ˆ‰Š‹Œ Ž  ‘’“”•–—˜™š›œ žŸ'].map((one, at): [string, number] => [one, at + 0x80]),
  ...Array.from({ length: 0x60 }, (_, at): [string, number] => [
    String.fromCharCode(at + 0xa0),
    at + 0xa0,
  ]),
]);
OLDER_BYTES.delete(' '); // the five bytes that stand for nothing

/** Bytes percent-encoded, in either case, up to three times over. */
function percentForms(bytes: Iterable<number>): string[] {
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0'));
  return ['%', '%25', '%2525'].flatMap((percent) =>
    [hex, hex.map((digits) => digits.toUpperCase())].map((digits) =>
      digits.map((pair) => percent + pair).join(''),
    ),
  );
}

/** A text with what `only` matches percent-encoded, in each of those ways. */
function escapedForms(text: string, only: RegExp): string[] {
  const parts = text
    .split(only)
    .map((part, at) => (at % 2 === 0 ? [part] : percentForms(Buffer.from(part))));
  const ways = Math.max(...parts.map((forms) => forms.length));
  return Array.from({ length: ways }, (_, way) =>
    parts.map((forms) => forms[way] ?? forms[0] ?? '').join(''),
  );
}

/**
 * One character as an address may carry it: itself, or percent-encoded.
 *
 * Which characters are escaped depends on who wrote the address (a script, a
 * form, the browser's parser over either), on the part it is in and on the
 * browser, and one address may mix them: `encodeURIComponent` leaves an
 * apostrophe that the browser then escapes. So each character is matched on
 * its own, whatever became of its neighbours. An address inside another is
 * escaped again, one inside markup or YAML as that writes it, and one may
 * hold JSON, or JSON within JSON, whose own escapes are then escaped.
 */
function addressForms(character: string): string[] {
  const older = OLDER_BYTES.get(character);
  const forms = [
    character,
    ...percentForms(Buffer.from(character)),
    ...(older === undefined ? [] : percentForms([older])),
  ];
  const json = JSON.stringify(character).slice(1, -1);
  const unit = character.charCodeAt(0).toString(16).padStart(4, '0');
  // Any character may be written by its number; some writers do it to `&` or `'`.
  const inJson = /[a-z0-9]/iu.test(character)
    ? []
    : [json, JSON.stringify(json).slice(1, -1), `\\u${unit}`, `\\u${unit.toUpperCase()}`];
  if (character === '/') inJson.push('\\/');
  for (const text of inJson) {
    // The backslash escaped with the rest, left alone, or made a slash.
    forms.push(text, ...escapedForms(text, /([^a-z0-9])/iu));
    const others = escapedForms(text, /([^\\a-z0-9])/iu);
    forms.push(...others, ...others.map((form) => form.replace(/\\/gu, '/')));
  }
  if (/[^\0-\x7f]/u.test(character) && character.length === 1) {
    // What `escape()` writes.
    forms.push(`%u${unit}`, `%u${unit.toUpperCase()}`);
  }
  const others: Record<string, string[]> = {
    ' ': ['+', ...percentForms(Buffer.from('+'))],
    '\\': ['/', ...percentForms(Buffer.from('/'))],
    '\n': percentForms(Buffer.from('\r\n')),
    '&': ['&amp;', '&#38;'],
    '<': ['&lt;', '&#60;'],
    '>': ['&gt;', '&#62;'],
    '"': ['&quot;', '&#34;', '&#x22;'],
    "'": ['&#39;', '&#x27;', '&apos;', "''"],
  };
  return [...new Set([...forms, ...(others[character] ?? [])])];
}

/**
 * How far a value written from `start` reaches, if it is there whole, and
 * whether the text ends part of the way through it.
 */
function reach(
  text: string,
  start: number,
  value: readonly (readonly string[])[],
): { readonly end?: number; readonly cut: boolean } {
  let cut = false;
  let at = new Set([start]);
  for (const forms of value) {
    const next = new Set<number>();
    for (const from of at) {
      for (const form of forms) {
        if (text.startsWith(form, from)) next.add(from + form.length);
        else if (form.length > text.length - from && form.startsWith(text.slice(from))) cut = true;
      }
    }
    if (next.size === 0) return { cut };
    at = next;
  }
  return { end: Math.max(...at), cut };
}

/** The value as typed, and as the snapshot collapses it. */
function textsOf(value: string): string[] {
  // The snapshot drops soft hyphens and zero-width spaces and collapses runs of
  // white space, before it escapes what is left.
  const collapsed = value
    .replace(/[\u00ad\u200b]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return [...new Set([value, collapsed])].filter((text) => text !== '');
}

/** The values as {@link reach} takes them; one too short would blank ordinary text. */
function inAddresses(values: readonly string[]): string[][][] {
  return [...new Set(values.flatMap(textsOf))]
    .filter((text) => text.length >= SHORTEST_OTHER_SPELLING && text.length <= LONGEST_IN_ADDRESS)
    .map((text) => [...text].map(addressForms));
}

/**
 * The whole spellings of one value this service's outputs might contain. An
 * address mixes its own, which {@link addressForms} covers; the two here are
 * the ones a script and a form write.
 */
export function spellingsOf(value: string): string[] {
  const spellings = new Set<string>();
  for (const text of textsOf(value)) {
    for (const written of markupSpellings(text)) {
      // JSON and double-quoted YAML escape backslashes, quotes and control
      // characters; the inner part of the JSON form is what appears in the
      // text. Single-quoted YAML then doubles single quotes, over either.
      for (const escaped of [written, JSON.stringify(written).slice(1, -1)]) {
        spellings.add(escaped);
        spellings.add(escaped.replace(/'/gu, "''"));
      }
    }
    spellings.add(encodeURIComponent(text));
    spellings.add(new URLSearchParams({ v: text }).toString().slice(2));
  }
  return [...spellings].filter(
    (spelling) => spelling === value || spelling.length >= SHORTEST_OTHER_SPELLING,
  );
}

/**
 * The same for a text that was cut to a length before it could be scrubbed:
 * a value that straddled the cut left only its beginning, which no whole
 * spelling matches, so an ending that begins any spelling goes too.
 */
export function withoutCutValue(text: string, values: readonly string[]): string {
  let longest = 0;
  for (const spelling of values.flatMap(spellingsOf)) {
    for (let length = Math.min(spelling.length - 1, text.length); length > longest; length -= 1) {
      if (text.endsWith(spelling.slice(0, length))) longest = length;
    }
  }
  let from = text.length - longest;
  for (const value of inAddresses(values)) {
    for (let start = 0; start < from; start += 1) {
      if (reach(text, start, value).cut) from = start;
    }
  }
  return from === text.length ? text : text.slice(0, from) + REDACTION_MARK;
}

/**
 * A function that removes every spelling of every value from a text.
 *
 * Everything found is marked before anything is removed, and what overlaps
 * goes as one, so a value that contains or runs into another leaves nothing
 * of either behind.
 */
export function scrubberFor(values: readonly string[]): (text: string) => string {
  const spellings = [...new Set(values.flatMap(spellingsOf))];
  if (spellings.length === 0) return (text) => text;
  /** By the first character it can begin with, so most of a text is passed over. */
  const beginning = new Map<string, string[][][]>();
  for (const value of inAddresses(values)) {
    for (const first of new Set(value[0]?.map((form) => form.charAt(0)))) {
      beginning.set(first, [...(beginning.get(first) ?? []), value]);
    }
  }
  return (text: string) => {
    const found: [start: number, end: number][] = [];
    for (const spelling of spellings) {
      for (let at = text.indexOf(spelling); at >= 0; at = text.indexOf(spelling, at + 1)) {
        found.push([at, at + spelling.length]);
      }
    }
    for (let start = 0; start < text.length; start += 1) {
      for (const value of beginning.get(text.charAt(start)) ?? []) {
        const { end } = reach(text, start, value);
        if (end !== undefined && end - start >= SHORTEST_OTHER_SPELLING) found.push([start, end]);
      }
    }
    let out = '';
    let done = 0;
    let marked = false;
    for (const [start, end] of found.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
      if (!marked || start >= done) {
        out += text.slice(done, start) + REDACTION_MARK;
        marked = true;
      }
      done = Math.max(done, end);
    }
    return out + text.slice(done);
  };
}
