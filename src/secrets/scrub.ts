/**
 * Removing known secret values from text before it leaves the service.
 *
 * ── What this can and cannot do ─────────────────────────────────────────
 *
 * It removes **exact occurrences** of values it is told about, in each of the
 * spellings the service's own outputs put text into: as typed, escaped the
 * way a JSON or YAML string escapes it (the accessibility snapshot is YAML),
 * and percent-encoded the way a URL or a submitted form carries it (the
 * network log is addresses).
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

/** Every spelling of one value this service's outputs might contain. */
export function spellingsOf(value: string): string[] {
  if (value === '') return [];
  const spellings = new Set<string>([value]);
  // JSON and double-quoted YAML escape backslashes, quotes and control
  // characters; the inner part of the JSON form is what appears in the text.
  spellings.add(JSON.stringify(value).slice(1, -1));
  // Single-quoted YAML doubles single quotes.
  spellings.add(value.replace(/'/gu, "''"));
  // A URL component, and a form body or query string (spaces as `+`, and the
  // stricter set `URLSearchParams` encodes).
  spellings.add(encodeURIComponent(value));
  spellings.add(new URLSearchParams({ v: value }).toString().slice(2));
  spellings.add(encodeURIComponent(value).replace(/%20/gu, '+'));
  // An address the page built by joining strings: the browser escapes only
  // what its address parser must, which differs by part (query, fragment,
  // path, where a backslash also becomes a slash), and `encodeURI` differs again.
  const escapeIn = (text: string, escaped: RegExp): string =>
    text.replace(escaped, (character) =>
      [...Buffer.from(character)]
        .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`)
        .join(''),
    );
  spellings.add(escapeIn(value, /[^!$-&(-;=?-~]/gu));
  spellings.add(escapeIn(value, /[^!#-;=?-_a-~]/gu));
  spellings.add(escapeIn(value.replace(/\\/gu, '/'), /[^!$-;=@-\]_a-z|~]/gu));
  spellings.add(encodeURI(value));
  return [...spellings].filter((spelling) => spelling !== '');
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
