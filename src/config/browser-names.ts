/**
 * What browsers are **called**, as opposed to what they are.
 *
 * A browser's name is the key a caller claims by and the store's identifier, so
 * it stays a short slug. What an operator wants a person or an agent to read is
 * something else — a label, a sentence about when the browser is the right one,
 * other slugs that keep working — and all of it is configuration, so nothing
 * about anybody's installation is written into this project.
 */
import { BROWSER_CHOICE_GUIDANCE } from '../browser/driver.ts';

export interface BrowserNaming {
  /** Browser name → what to call it (`BROKER_BROWSER_<NAME>_LABEL`). */
  readonly browserLabels?: ReadonlyMap<string, string>;
  /** Browser name → when it is the right one (`BROKER_BROWSER_<NAME>_USE`). */
  readonly browserUses?: ReadonlyMap<string, string>;
  /** Other accepted name → browser name (`BROKER_BROWSER_<NAME>_ALIASES`). */
  readonly browserAliases?: ReadonlyMap<string, string>;
  /** What a claim that names no browser gets (`BROKER_DEFAULT_BROWSER`). */
  readonly defaultBrowser?: string;
}

export interface NamedBrowserLists extends BrowserNaming {
  readonly regularBrowsers: readonly string[];
  readonly privateBrowsers: readonly string[];
  readonly attachedBrowsers?: readonly string[];
}

/** A browser as a sentence names it: the label and the name, or the name alone. */
export function displayName(browser: string, naming: BrowserNaming): string {
  const label = naming.browserLabels?.get(browser);
  return label === undefined ? JSON.stringify(browser) : `"${label}" (${browser})`;
}

/** The name behind an alias or a label, or what was asked when it is neither. */
export function canonicalName(requested: string, naming: BrowserNaming): string {
  const alias = naming.browserAliases?.get(requested);
  if (alias !== undefined) return alias;
  const wanted = requested.toLowerCase();
  for (const [browser, label] of naming.browserLabels ?? []) {
    if (label.toLowerCase() === wanted) return browser;
  }
  return requested;
}

/**
 * How to choose a browser, for the tool description and the refusals.
 *
 * With nothing named in configuration it is the fixed guidance. Otherwise it
 * lists what this installation has **in the order to prefer them**: the
 * default, the other browsers belonging to a person, a clean one for privacy,
 * and the service's own signed-in browser last.
 */
export function browserChoiceGuidance(lists: NamedBrowserLists): string {
  const configured =
    lists.defaultBrowser !== undefined ||
    (lists.browserLabels?.size ?? 0) > 0 ||
    (lists.browserUses?.size ?? 0) > 0;
  if (!configured) return BROWSER_CHOICE_GUIDANCE;

  const attached = lists.attachedBrowsers ?? [];
  const chosen = lists.defaultBrowser ?? lists.regularBrowsers[0] ?? '';
  const entry = (browser: string, fallbackUse: string): string => {
    const label = lists.browserLabels?.get(browser);
    const use = lists.browserUses?.get(browser) ?? fallbackUse;
    return `${browser}${label === undefined ? '' : ` ("${label}")`}: ${use}`;
  };

  const ranked = [
    entry(chosen, 'the default, for most work'),
    ...attached
      .filter((browser) => browser !== chosen)
      .map((browser) => entry(browser, "a person's own, only when the task needs it")),
    ...lists.privateBrowsers
      .filter((browser) => browser !== chosen)
      .map((browser) =>
        entry(browser, 'a fresh visitor signed in to nothing, when privacy is needed'),
      ),
    ...lists.regularBrowsers
      .filter((browser) => browser !== chosen)
      .map((browser) => entry(browser, "tied to nobody's profile, only as a last resort")),
  ];

  const label = lists.browserLabels?.get(chosen);
  return (
    `Omit this for the default, ${label === undefined ? chosen : `"${label}" (${chosen})`}. ` +
    `In order of preference: ${ranked.map((line, at) => `${String(at + 1)}) ${line}`).join('; ')}. ` +
    (attached.length === 0
      ? ''
      : `${attached.join(' and ')} ${attached.length === 1 ? 'is' : 'are'} a person's own browser: ` +
        'reading is open, acting works only on the sites the operator listed. ') +
    'Tabs in one browser share its cookie jar.'
  );
}
