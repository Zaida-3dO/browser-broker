**A green run means the recurring phrasings are absent. It does not mean the prose is clean** — and
the difference is worth knowing before you trust a tick. No shape matches a private proper noun
dropped into a sentence, or a sentence that only makes sense to someone who has seen a system this
repository does not contain. The script's header records exactly where its edges are. So the check is
a backstop that keeps the recurring phrasings from eating the attention **reading the diff** needs —
not a substitute for doing it.

**Recording a deliberate exception.** Some shapes have honest in-repo uses. Waive one line at a time,
with a reason, in a comment the language already supports:

```markdown
<!-- external-ref-ok: why this one is really about this repository -->
// external-ref-ok-next-line: why this one is really about this repository
```

A waiver's own line is never scanned, so `external-ref-ok` covers the line it sits on and
`external-ref-ok-next-line` covers **that line and the one after**. A waiver covers the *whole* line,
so attach it precisely — on a long wrapped line it can silence more than you meant, and the run
summary reports how many matches a tree's waivers are silencing so creep stays visible.

**Counting waivers: say which number you mean.** The run summary's phrasing —
`N waivers active, silencing M matches` — counts **live** waivers: comment markers outside a fenced
code block. It is deliberately *not* the number of `external-ref-ok` strings a `grep` finds, because
**a waiver inside a fence is documentation rather than a waiver** (the block just above is the
example: it teaches the syntax and must not silence anything). Grepping therefore returns a larger
number than the runner reports, and both are correct about different things. Three agents have read
the two figures as a contradiction, so when quoting a count, name it as *live waivers* or as *marker
occurrences* rather than as a bare number.

**The reason is mandatory and must read as a phrase**, not padding — a waiver that says nothing fails
the check itself, so silencing it always costs an explanation that lands in the diff beside the text
it excuses. Prefer rewording: most matches are easier to fix than to justify.
