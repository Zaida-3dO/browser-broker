### A rejection test asserts the physical side-effect, not just the response

This is the rule most specific to this codebase, and the reason a **fake browser driver lands early**
rather than arriving late as a testing convenience.

Every operation here has a physical consequence: a tab opens, a page navigates, a capture is written.
So an assertion that a call returned `denied` proves almost nothing on its own — **a guard that
returns "denied" after the tab has already opened is worse than no guard**, because it reports a
refusal that did not happen and everything downstream believes it.

So a rejection test asserts two things: the response the caller got, **and** that the driver was
never asked to do the thing. Same for capacity — refusing an over-budget claim means the tab count
did not move. If the test cannot observe the side-effect, the test is not finished; wire the fake
driver's call log into it.

### Every gating script ships a self-test

Any script used as a gate — the checks under `scripts/` that CI runs on every pull request — must
ship a test proving it **fails on a seeded violation**, not merely that it passes on clean input. A
gate only ever proven to pass has never been run against the thing it exists to catch, and a check
that cannot fail is a no-op with a green tick beside it.

That test must also **state plainly what a green result does, and does not, mean.** A check written
against a fixed set of known shapes can only certify the absence of those shapes; it was never taught
to look for anything else, and a shape it was never given cannot be caught by widening intent alone.
`scripts/check-external-refs.mjs` and its test are the precedent: the script's header states outright
that a green run means the recurring phrasings are absent rather than that the prose is clean, and
the test both seeds a violation to prove the gate fires and pins the exemption lists so they cannot
be widened quietly.
