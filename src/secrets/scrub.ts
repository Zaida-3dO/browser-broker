/**
 * Removing known secret values from text before it leaves the service.
 *
 * ── What this can and cannot do ─────────────────────────────────────────
 *
 * It removes **exact occurrences** of values it is told about, in each of the
 * spellings the service's own outputs put text into: as typed, escaped the
 * way a JSON or YAML string or serialised markup escapes it (the accessibility
 * snapshot is YAML, with white space collapsed), and percent-encoded the way a
 * URL or a submitted form carries it (the network log is addresses).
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

/** A text as an address or a form body carries it. */
function addressSpellings(text: string): string[] {
  // A URL component, and a form body or query string (spaces as `+`, and the
  // stricter set `URLSearchParams` encodes).
  const component = encodeURIComponent(text);
  // An address the page built by joining strings: the browser escapes only
  // what its address parser must, which differs by part (query, fragment,
  // path, where a backslash also becomes a slash), and `encodeURI` differs again.
  const escapeIn = (part: string, escaped: RegExp): string =>
    part.replace(escaped, (character) =>
      [...Buffer.from(character)]
        .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`)
        .join(''),
    );
  const path = text.replace(/\\/gu, '/');
  return [
    component,
    new URLSearchParams({ v: text }).toString().slice(2),
    component.replace(/%20/gu, '+'),
    escapeIn(text, /[^!$-&(-;=?-~]/gu),
    escapeIn(text, /[^!#-;=?-_a-~]/gu),
    // Parsers differ over `^` in a path, so both.
    escapeIn(path, /[^!$-;=@-\]_a-z|~]/gu),
    escapeIn(path, /[^!$-;=@-\]^_a-z|~]/gu),
    encodeURI(text),
  ];
}

/** Every spelling of one value this service's outputs might contain. */
export function spellingsOf(value: string): string[] {
  if (value === '') return [];
  // The snapshot drops soft hyphens and zero-width spaces and collapses runs of
  // white space, before it escapes what is left.
  const collapsed = value
    .replace(/[\u00ad\u200b]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  const spellings = new Set<string>();
  for (const text of new Set([value, collapsed])) {
    if (text === '') continue;
    for (const written of markupSpellings(text)) {
      // JSON and double-quoted YAML escape backslashes, quotes and control
      // characters; the inner part of the JSON form is what appears in the
      // text. Single-quoted YAML then doubles single quotes, over either.
      for (const escaped of [written, JSON.stringify(written).slice(1, -1)]) {
        spellings.add(escaped);
        spellings.add(escaped.replace(/'/gu, "''"));
      }
    }
    for (const spelling of addressSpellings(text)) spellings.add(spelling);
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
  return longest === 0 ? text : text.slice(0, -longest) + REDACTION_MARK;
}

/**
 * A function that removes every spelling of every value from a text.
 *
 * Longest spellings are replaced first, so a value that contains another
 * value is removed whole rather than leaving its remainder behind.
 */
export function scrubberFor(values: readonly string[]): (text: string) => string {
  const spellings = [...new Set(values.flatMap(spellingsOf))].sort((a, b) => b.length - a.length);
  if (spellings.length === 0) return (text) => text;
  return (text: string) => {
    let out = text;
    for (const spelling of spellings) {
      if (out.includes(spelling)) {
        out = out.split(spelling).join(REDACTION_MARK);
      }
    }
    return out;
  };
}
