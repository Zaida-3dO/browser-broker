# Browser Broker — decision log

Every decision with its reasoning, including what was rejected and why. Written so nothing depends on
a conversation surviving, and appended to in dated sections rather than edited in place — **check
here before re-litigating anything.**

**Companion documents:** `PLAN.md` (how it works, in prose) · `SCHEMA.md` (the concrete shape of
every table, tool, endpoint, command, setting and guard) · `MILESTONES.md` (the work queue).

---

## 0. Name

**Browser Broker.** The command is `broker`.

The name has to survive two things the design already settled. It must not name the automation
library, because that is a dependency the requirements never mandated and a later decision should be
free to change without the product being misnamed. And it must not describe capacity as a *pool of
slots*, because the unit of allocation here is a **lease over tabs**, and a name that says "slot"
teaches every reader the wrong model on the first line.

"Broker" says what it does: it stands between callers and a scarce resource, decides who gets it, and
refuses the rest.

---

## 1. What it is

One service holding a bounded set of browsers, one place the lease state lives, one place the rules
are checked, and every surface a thin adapter over that one place.

**The point:** a rule a client is asked to honour is a rule that drifts, because each client honours
it slightly differently and nothing notices. These rules are enforced — the service refuses the call.

**The service is useful without the capture policy and without diffing.** Arbitration alone is a
whole product; the policy and the comparison are value stacked on top of the fact that the service is
already the thing holding the browser.

---

## 2. The governing principle: the service owns the contract

Everything else in this document is downstream of one choice: **the caller talks to a contract this
project defines, not to a general-purpose automation surface.**

That is worth stating as the *primary* reason, because there is a tempting secondary one — a curated
contract is cheaper in tokens — and leading with the cheap-and-cheerful argument invites a bad future
optimisation. It goes: *"this particular operation is cheap, so let the caller reach the raw tool for
that one."* Every such shortcut reopens the hole the service exists to close, because arbitration
that can be bypassed for one operation can be bypassed.

Control is the driver. Cost is a constraint managed inside it, not the other way round.

**The corollary is the load-bearing part: the contract must be unbypassable, or it is a convention
again.** A caller that can reach the automation binary directly can also attach to a browser nobody
launched through the service — including a person's own, signed in to everything they use. That is
not closable at the tool layer, because an attach creates a *new* automation session pointing at a
foreign process. It is closable only by the binary being unreachable. `PLAN.md` ranks the four
available measures and says plainly that only one of them is a mechanism.

**Rejected: publishing an "escape hatch to the raw tool for advanced use."** It is the same decision
as above wearing a friendlier name. If an operation is needed, it becomes a contract operation with a
guard and an audit row.

---

## 3. References, not payloads

A tool result that arrives in an agent's conversation stays there and is re-read on every subsequent
turn. So the expensive property of a result is not what it costs once; it is that it is **resident**.

- `capture` returns `{path, width, height, bytes}` — never the image.
- `read` returns a path to the snapshot, console or network log on disk. The caller greps what it
  needs.
- `evaluate` returns small JSON inline, spilling to a path past a byte cap. This is the cheap path
  and it exists to be used.
- Lease operations return inline; they are tiny.

**This is orthogonal to whether the surface is an MCP or a command line**, and an early framing
claiming otherwise was wrong. Whatever holds the lease also takes the capture, so it can downscale,
cap counts and refuse over-budget requests either way. The real difference is **where results land**:
an MCP result enters the conversation automatically. A tool that writes an artefact to disk and hands
back a path does not. Choosing MCP and returning paths takes the discoverable, typed, schema-checked
surface *and* the property that made the alternative attractive.

**Independent confirmation this is the right shape:** a third-party browser-pool project arrived at
the same answer from the same pressure, offloading screenshots and PDFs above a size threshold to
blob references and reporting a drop from tens of thousands of tokens to roughly a hundred for the
reference. Different codebase, same conclusion. (It is cited as prior art, not adopted — see §10.)

**The expected landing, stated so nobody misreports it later:** results-in-context are eliminated;
schema residency is shrunk, not removed. The number should land much closer to a
write-to-disk-and-return-a-path tool than to a forty-tool general automation server, but not equal to
either. **Measure it. Do not trust a published figure, including this paragraph.**

---

## 4. Arbitration is the whole app

The automation ecosystem solves **routing**: which browser does this command reach, how do named
sessions work, how do profiles persist. It has no concept of **arbitration** — no bound, no lease, no
queue, no expiry, no explicit release, no ownership check, no capture policy.

So the split is clean, and it is the reuse rule doing its job rather than a preference:

| Concern | Call | Why |
|---|---|---|
| Driving a browser: launch, sessions, tabs, persistence, navigation, snapshot-to-disk | **Reuse** | First-party, actively developed, and already the routing half of what is needed |
| Bound, lease, queue, expiry, reclamation, explicit release, ownership, capture policy, curated contract | **Build** | Genuinely unowned — the survey found nothing shipping the combination |
| Pixel comparison itself | **Reuse** a diff library | Well-trodden; writing a differ would be a vanity project |
| Changed-region extraction from a diff mask | **Build** | Libraries emit a mask or a count; a reviewer needs rectangles. Connected components over the mask is small |

---

## 5. No browser-scoped destructive operation, ever — and no current tab

Two structural rules, both of which delete a bug class rather than guard against it.

**Nothing browser-scoped is exposed to callers.** No close-browser, no close-all, no kill-everything,
no delete-profile-data. With browsers shared between callers, every browser-scoped operation is a
**shared-fate** operation: one caller ends every other caller's work, and on the signed-in profile it
destroys an authenticated session that a person has to restore by hand. Browsers are lifecycle-managed
by the service. A caller can close its own tabs and nothing else.

**Every operation is addressed by an opaque tab identifier. There is no current tab.** An implicit
cursor shared between callers is a defect waiting for concurrency: one caller navigates, and the page
another caller was working in — possibly the one holding the signed-in session — is silently
replaced, with no error and nothing in any log to say what happened.

**And the destructive operation keeps its own name.** Closing a tab is `tab_close`, not
`tabs{action:"close"}`. Folding a destructive operation into a general one under an action parameter
is how a guard that matches on operation name becomes invisible, and the failure is silent by
construction: the guard does not fire, so nothing is recorded, so nothing looks wrong.

> **Principle upheld 2026-08-24 (§13f); its example is gone.** The rule — a destructive operation
> keeps its own name and is never folded under an action parameter — is unchanged and still binds
> every operation on the surface. **The tab-close tool it names is deleted**, because with a lease
> fixed at one tab (§13e) closing your tab left you holding a lease that owned nothing, and §13f
> removes the state rather than guarding it. Release is the verb that ends a lease. Read this
> paragraph for the rule, not for the tool.

**Consequence for testing, and it is why the fake driver is early work:** *every rejection test
asserts the physical side-effect, not just the response.* A guard that returns "denied" after the tab
already opened is worse than no guard, because it reports a refusal that did not happen and
everything downstream believes it.

---

## 6. Exactly two browsers; concurrency is expressed in tabs

> **Overturned 2026-08-31 (§13i): the fixed pair becomes a bounded list per kind, at most three
> each, defaulting to one of each.** The sentence below — *"exactly two browsers, no exceptions,
> ever"* — **stops being true**, and so does the rejection of a library of purpose-named profiles.
> Both are rewritten there rather than reinterpreted here, because no reading of "exactly two, ever"
> accommodates six.
>
> **What survives untouched is the technical reasoning, and most of this section is that.** One
> persistent browser really does hold many sign-ins at once, a purpose-named profile really is a
> purpose-named tab, and process count really is bounded by configuration rather than by caller
> count — that last property is preserved verbatim, the bound being a configured number rather than
> the literal two. What §13i buys is the case this section explicitly declines to cover: **two identities at
> once.** The support that gave way is the one below that named its own condition — *"if a case
> genuinely arises, it is a decision to take then"* — and the case arose.
>
> **The tab budget below is untouched and is not part of the reversal.**

**Verified, not assumed.** A named automation session **is a browser instance** — its own process,
its own cookies, local storage, history and console. Tabs live inside a session and share its storage
partition. So "sign in once, every tab inherits it" is the documented behaviour, and an *isolated
session* costs a whole browser rather than a renderer.

| Browser | Profile | Uses | Count |
|---|---|---|---|
| regular | persistent, signed in | everything stateful, as tabs | 1 |
| private | ephemeral | clean-room work, as tabs | 1 |

Two processes is a **hard ceiling that does not move with caller count**. Memory grows by a renderer
per tab rather than by a browser per caller, so ten concurrent tabs is a gigabyte or two, flat in the
number of connected clients. **Process count is bounded by configuration, not by how many clients
connect** — that is the property, and it is the one worth defending against every future convenience.

### The tab budget is a single total, not an allowance per browser

**One counter across both browsers. Default 15.** A claim is admitted if
`total open tabs + requested ≤ budget`, whichever browser it asked for.

> **Simplified 2026-08-18 (§13e): `requested` is always 1.** The single-counter decision is
> upheld — the argument below about renderers being the scarce thing is untouched — but the
> per-claim tab allowance is **deleted rather than re-tuned**, so a grant is exactly one tab and a
> caller wanting two claims twice. The predicate collapses to `live claims + 1 ≤ budget`, and the
> budget, the pool bound and the count of live claims become **the same integer**. The keeper tab
> (§13e) is never counted against it.

The scarce resource is renderer processes and the memory they hold, and a renderer costs the same
whichever browser owns it. A per-browser cap would ration something that is not the scarce thing: it
would refuse a fourteenth regular tab while a private allowance sat unused — a refusal that protects
nothing and costs a caller its work. With one counter the split falls out of demand (14/1, 5/10,
whatever the day is), and there is exactly one number to reason about, which is the one that maps to
memory.

**Rejected: per-browser caps.** They look like fairness and are actually two budgets, each of which
can be exhausted while the machine is idle.

**The behaviour change this implies must be stated rather than discovered.** "Private" means *not
signed in as the operator*. It does **not** mean isolated from other callers: tabs in the private
browser share its cookie jar, so two concurrent reviewers are clean-room relative to the regular
profile and not relative to each other. Fine for design review. Not fine for multi-account work or
two parallel sign-in flows.

**Rejected: an isolated third browser as an escape hatch.** An earlier draft held one open — granted
for the duration of a single claim, explicitly requested and explicitly released — for the
multi-account case. It is **dropped, not deferred**, and the reasoning is better than the exception
was:

- **Sequential execution already solves it.** Two independent authenticated sessions can be run one
  after the other. The escape hatch buys parallelism, not capability.
- **An exception that mints a browser on demand undoes the bound it sits inside.** "Exactly two,
  except when someone asks" is the same thing as "as many as are asked for", with a politer name and
  a delay before anyone notices.
- **A capability held open in advance, on the chance it might be wanted, is a surface with no
  caller.** If a case genuinely arises, it is a decision to take then, with the real requirement in
  front of it rather than an imagined one.

**Exactly two browsers, no exceptions, ever.** What is given up is stated rather than buried:
**testing two independent authenticated sessions in parallel is not possible through this service, by
design.**

**Rejected: a library of purpose-named profiles**, one per site or per account. It sounds like it
buys isolation and mostly buys processes: one persistent browser holds many sign-ins simultaneously,
because that is what a shared cookie jar is. A purpose-named profile becomes a **purpose-named tab**
on the regular browser. **There is no profiles table and no profile registry** — adding one would
turn a fixed two-row fact into an unbounded collection, which is the same decision reversed by
accident.

**One caveat no design removes:** per-tab session storage is per-tab in every browser, whatever is on
disk. A site binding its session to it loses that on a new tab. The service reports this as a field
on the response rather than pretending to guard it.

---

## 6a. Bidirectional isolation — a first-class property, not a rule about behaviour

**The service runs its own two browsers, and is isolated from everything else on the host in both
directions.**

Other browsers exist on the same machine. A person's own. Automation that is not part of this system
at all, which typically takes the default profile. **The service does not manage any of them, and
leaves them entirely free for whoever is using them.** It runs its own.

**Outward: nothing this service does can disturb a browser it does not own.** It never adopts,
attaches to, closes or reaches any process it did not start, and it refuses any operation naming one.

**Inward: nothing outside can block this service either.** This half is the one that changes the
design, because it is not a rule about what the service does — being blocked is something done *to*
it, and no amount of careful behaviour prevents it. Three consequences, all structural:

- **The service always launches with an explicit profile directory of its own, and never relies on a
  default path.** This is a **hard requirement**, not a precaution. The default persistent profile
  location is shared by anything else that also takes the default, and two processes on one profile
  contend on its lock file — so an unrelated run that happened to start first would stop the service
  starting at all. That is precisely the inward failure, arriving through the most ordinary door
  there is.
- **No shared lock file, no shared port, no shared temporary directory.** Anything the service has to
  acquire, it acquires somewhere it owns.
- **No assumption that a browser it did not launch is absent.** The service has to be correct on a
  machine where three unrelated browsers are already running, because it never looks for "the
  browser" — only for the ones it started.

**Why this framing rather than a list of things not to touch:** a list of prohibitions can only be
reviewed, and reviews are exactly the mechanism this design is trying to stop depending on. *"Do not
disturb the wrong browser"* has no test. *"Starts successfully while an unrelated process holds the
default profile"* is a test, and it fails loudly the day someone removes the explicit path because it
looked redundant.

---

## 7. Self-hosted only

No hosted or remote browser service. Page content stays on the machine that renders it.

This is a **privacy** decision, not a cost one, and the distinction matters because a cost decision
can be reversed by a better price. Sending a page to a third party sends whatever is on it: an
authenticated dashboard, an account page, a document. There is no price at which that becomes fine,
so it is not a trade-off being managed — it is a boundary.

---

## 8. One machine

**The service, the browsers and the database all run on the host that renders the pages.**

The automation tool is machine-local: no listening socket, no server mode. Sessions persist because
the browser processes stay up, and attaching over a debugging port is a client-side attach rather
than a server. So a service on machine A cannot drive a browser on machine B by shelling out, and any
design that splits them has to invent a remote-call protocol, a liveness model and failure semantics
**before it can arbitrate anything**.

Once the service must sit beside its browsers, putting the database elsewhere buys very little: a
lease is a ten-minute fact, not an archive.

**The trade, stated rather than glossed: lease state lives and dies with the host.** A property worth
having — the record surviving the machine that holds the browsers — is deliberately given up in
exchange for the simplest first version that works. With no browsers there is nothing to arbitrate,
so the outage is self-limiting, and state reconciles on the next call rather than needing anything
to have stayed running — §13e makes that reconciliation the first thing every call does.

**Sharpened 2026-08-18 (§13e), and this section is strengthened rather than overturned.** Everything
above holds, and holds harder: with the service spawned per session, there is not even a process
that *could* have been put on another host. One machine stops being a choice made for simplicity
and becomes the only topology the deployment model admits. What changes underneath is the store —
SQLite in a file rather than a database server — and the reason is the same one this section gives:
a lease is a ten-minute fact whose entire value is a browser on that same host.

**What preserves the option is the driver interface**, and after this decision it is the *only* thing
that does. The browser driver sits behind an interface with a fake implementation beside it; a remote
implementation is an addition rather than a redesign. Keep that seam even when it looks like
ceremony.

---

## 9. Measure your own numbers before migrating on someone else's

A published figure comparing two ways of driving a browser is evidence that a mechanism exists. It is
not evidence about **this** service, which is a third thing that shares properties with both.

Two measurements, and it is worth being exact about what each can and cannot claim:

- **Schema residency.** Count the curated tool block's tokens and compare it against a general
  automation server's. Available immediately, needs nothing built, and is the number the small-surface
  decision predicts.
- **End-to-end, on real review work.** Compare matched pairs — the same review target reviewed twice,
  once each way, several pairs — rather than population means, because difficulty varies enormously
  between runs and a blind population comparison measures which runs happened to be hard.

**What that number means, written down so nobody misreports it later:** it measures *this service
against whatever the deployment did before*, which is the decision-relevant comparison. It does not
measure "command line versus MCP" in the abstract and never will, because no arm of the experiment is
a stock command line.

---

## 10. What was surveyed, and what was rejected

Recorded because "we looked" is worthless without "and here is what we found."

| Considered | Call | Why |
|---|---|---|
| **`@playwright/cli`** — first-party automation with named sessions, persistent profiles, tab operations, snapshot-to-disk | **Adopt as the driver** | It is the routing half of the requirement, actively developed, and distributed as a plain binary |
| **A general automation MCP server, one per session** | **Rejected** | Spawned per connecting session, so process count scales with clients — the exact property §6 exists to bound. Also exposes every destructive operation §5 removes |
| **`playwright-parallel-mcp`** — per-session process isolation with a session timeout | **Rejected** | A timeout is not a lease. No bound, no queue, no ownership, no persistent profiles |
| **`concurrent-playwright-mcp`** — session-isolated contexts sharing one browser process | **Rejected** | Right instinct on process count, but no bound, queue or expiry, and isolated contexts do not share a sign-in, which is the property the regular browser exists to provide |
| **`browser-pool-mcp`** — dynamic port per session | **Rejected** | Same gaps, and unvetted |
| **`nickweedon/playwright-proxy-mcp`** — browser pool with first-in-first-out leases and blob references for large results | **Cited as prior art, not adopted** | Genuinely closest, and independent confirmation of §3. But: one star, no licence file (the listing claims one, the platform's API reports none), and unmaintained for months. Its expiry is on *blobs*, not leases — so it does not reclaim from a caller that died. No queue, no explicit release. It proxies the full upstream tool list, reinstating every destructive operation. And a pool of N means N browser processes, which is the topology §6 rejects |
| **`chrome-devtools-mcp`** — first-party, debugging-oriented, with performance tracing | **Rejected as a substitute; complementary** | Tuned for debugging rather than arbitration. Nothing about it addresses the bound, the lease or the queue |
| **Hosted browser services** | **Rejected** | §7 — privacy, not cost |
| **Named-session support arriving upstream** | **Checked, and it is not coming** | Two separate upstream requests for named multi-session support are closed — one as *not planned*, one pointing at "run multiple servers, or use the command line". Both are the *routing* answer, and neither is arbitration |

**Upstream requests, for anyone re-checking:**
<https://github.com/microsoft/playwright/issues/40585> ·
<https://github.com/microsoft/playwright-mcp/issues/1530> · prior art:
<https://github.com/nickweedon/playwright-proxy-mcp> · session semantics:
<https://playwright.dev/agent-cli/sessions>

**The honest counter-argument to building at all:** upstream could ship arbitration later and leave
this owning something redundant. The mitigation is the same as the reuse rule — keep it **thin**, so
retiring it costs a configuration change rather than a migration.

---

## 11. Facts the design rests on

Each was checked rather than assumed, and each one a decision above leans on. Where something could
only be read from documentation rather than proved, it says so — that is the difference between a
fact and a plan.

| | |
|---|---|
| **A named session is a browser** | Documented explicitly: each session has its own browser instance, cookies, local storage, history and console; tabs are session-scoped state. This is what makes §6's arithmetic work |
| **The automation tool is machine-local** | No listening socket, no server mode. Sessions persist because processes stay up; attaching over a debugging port is a client-side attach. §8 rests entirely on this |
| **A stdio server is spawned per connecting session; an HTTP server is not** | **Still true as a fact; its conclusion is overturned — see §13e.** It was read as the structural reason to keep a listening process, on the assumption that per-session spawning was the thing to design away from. §13e takes the opposite lesson: per-session spawning is the deployment model, and the cross-caller ownership check is made meaningful by the *shared store* rather than by a shared process |
| **The raw tool surface is large and includes credential operations** | Roughly fifty commands, including arbitrary code evaluation, whole storage-state save and load, full cookie and storage CRUD, and attach-to-an-external-browser. This is why §2's corollary is a precondition rather than hygiene |
| **The default persistent profile path is not documented as session-keyed** | Two processes taking the default therefore contend on one profile directory and its lock file. **Unverified — needs a live run**, and it does not matter that it is unverified, because §6a makes an explicit profile path a hard requirement either way: relying on a default is how something outside the service blocks it from starting |
| **High-resolution vision tiers bill an image at up to roughly 4,800 tokens** at a 2576-pixel long edge, against roughly 1,600 at the 1568-pixel tier | Why the ceiling is a service-enforced number rather than advice, and why full-page capture is off by default: unbounded page height crosses the boundary more often than width |
| **A page snapshot is text** | Headings, labels, alternative text, focus order, element geometry and touch-target size are all readable from the accessibility tree, and a large share of a design-review checklist is measurable from the document rather than from a picture |
| **Changed-region extraction is not off-the-shelf** | Diff libraries emit a mask, a count or a boolean; test-runner-shaped tools are built to *fail a build*, not to hand crops to a reader. Connected components over the mask is the missing piece and it is small |

---

## 12. Where the research was wrong

Recorded because a document that only contains the conclusions it kept is a document nobody can
calibrate. Three findings overturned something an earlier pass had asserted, including one the same
pass had asserted itself.

**The deployment split does not survive contact with the tool.** An earlier design put the state in
one place and the execution in another, with a coordinating half on each machine. That shape assumes
the automation tool can be reached across a network. It cannot — there is no daemon and no port —
so the "brain here, hands there" design would have had to build its own remote-call protocol,
liveness model and failure semantics before arbitrating anything. The substance of the original
constraint was *"the durable thing and the volatile thing should not be the same thing"*, and §8
records that this was reconsidered again and given up outright in exchange for a single-host first
version. **The lesson worth keeping is the general one: verify a component's deployment model before
designing a topology around it.**

**The cost case was overstated by roughly ten times, in one specific respect.** The claim that an
image captured early is re-read on every subsequent turn is **exactly right as a statement about the
context window**, and a resident image genuinely does get re-ingested tens of times over a long run.
But as a statement about *money* it is roughly a tenth of its apparent size, because a resident
result on later turns is a cache read at a small fraction of the base input price rather than a fresh
bill. This does not change the recommendation — the context-window axis is the one that drives
compaction, truncation and quality loss, and it is the one that matters — but the case should be made
honestly rather than inflated. **An argument that is true on one axis does not become stronger by
being restated on an axis where it is weak.**

**A sequencing gate was written that nothing could satisfy.** An earlier constraint said: do not
commit to this until the ratio has been verified against a particular measurement. That measurement
had not been built, was not scheduled, and had no owner — so the gate was not a gate, it was an
indefinite hold wearing the costume of rigour. It is re-expressed in §9 as **a measurement this
repository owns and can run**, which preserves everything the constraint was actually protecting.
**A precondition that depends on work nobody has started is a decision to stop, stated as a decision
to be careful.**

**And one thing the research got right that is worth naming, because it generalises.** A capacity
pool documented as holding sign-ins, but configured to run every browser isolated, holds no sign-ins
at all — and the guards written to protect those sign-ins were protecting a property that was never
there. **A property that is only written down is not a property.** Every invariant in `SCHEMA.md`
must be enforced somewhere executable, or it is a comment.

---

## 13. Public repository, and the writing rules that keep it publishable

This repository is public from its first commit, so the scanning rules and the writing rules in
`CLAUDE.md` are part of the design rather than a policy bolted on later.

The rule that takes the most discipline: **nothing is described by what it succeeds.** Not because
the history is embarrassing, but because it is unverifiable — a reader of a public repository can
check what the code does and cannot check a claim about a system that is not here. Every requirement
is therefore restated as a capability or a principle, and the exercise is not a loss: *"a shared
authenticated profile must not be destroyable by any single client's action"* is a better sentence
than any account of the incident that motivated it, and it survives the incident being forgotten.

**Enforced by a check that matches pattern shapes, never a denylist of real values**, because writing
the real names into a check so they can be grepped for publishes exactly what the rule protects. The
one exception is the opposite construction — an **allowlist** of hosts this repository may name —
which publishes nothing, and it is used for exactly one shape.

**One shape class is specific to this codebase and earns its place.** A browser-automation repository
accretes example URLs, example sign-ins and example profile directories by the nature of the work,
and each one is a fact about where somebody really goes, what their machine is called, and which
account is signed in. So absolute paths, browser-profile locations, private address literals and
unlisted URL hosts are matched as shapes alongside the phrasing rules.

**What a green check does not mean** is stated in the script's own header and in its test: it
certifies the absence of the shapes it was taught, not that the prose is clean. A private proper noun
in an ordinary sentence passes every pattern. Reading the diff is the mechanism; the check exists so
the recurring phrasings do not eat the attention that reading needs.

---

## 13a. Design interview, round one (2026-08-13)

Four questions answered by the owner. Two changed what the documents say.

### The name is settled, and it is not a slot model

**`browser-broker`, command `broker`.** Reasoning in §0. Recorded here as well because the earlier
working name did two harmful things at once — it named the automation library, and it described
capacity as a pool of slots when the unit is a lease over tabs.

### Time to live: one rule, two defaults

**Settled: uniform mechanism, differentiated durations.** *Keep pinging or lose it* applies
identically to an active holder and to a queued client, and any keyed call renews. The durations
differ: **active 10 minutes, queued 5**, both configurable.

The mechanism is one rule because two rules would be two things to reason about for no gain. The
durations differ because the **failure costs are asymmetric**: expiring an active holder destroys
work in progress and can strand a half-finished authenticated flow, whereas expiring a queued client
costs it a place it can retake by asking again. Same rule; different price for getting it wrong.

> **Mechanism upheld, durations reopened 2026-08-18 (§13e).** *Keep pinging or lose it* is
> unchanged and is now the mechanism reclamation rests on. The **numbers** are reopened: the
> reasoning above prices an expired queued client at *a place it can retake by asking again*,
> which was true of a queue that could be re-entered cheaply. Under strict first-in-first-out
> ordering, losing a place means losing everything ahead of it. §13e also records the structural
> asymmetry the original pair missed — a holder renews on its own work, a waiter has no work to
> renew from — and rules that **queued must not default to the same value as active.** Listed in
> §14.
>
> **Settled 2026-08-24 (§13f), and both numbers above are overturned: ten minutes each,
> deliberately equal.** The differentiated pair is gone and so is the asymmetry argument that
> replaced its reasoning. A queued caller polls, **and polling is renewing** — the status call
> already renews, so a waiter has exactly the same means of holding its place that a holder has.
> The cost also runs opposite to the direction both earlier arguments assumed: under strict
> first-in-first-out a queue place held longer **blocks everyone behind it**, so a longer queued
> lifetime is worse rather than kinder. §13f also adds the two things that make equality safe: the
> release verb releases a queue place as well as a lease, and the queued response carries an
> explicit scheduling nudge.

### No profiles table

> **Overturned 2026-08-31 (§13i), with §6, which this restates.** Browsers are a bounded list per
> kind read from configuration, so `SCHEMA.md` does carry a named-browser concept: the name is free
> and the *kind* is the column that stays database-enforced. The sentence below about a fixed
> two-row table and no named-profile concept is the one that moves.

Confirmed as written. One persistent browser holds many sign-ins simultaneously, so a purpose-named
profile is a purpose-named **tab**. Reasoning and the rejected alternative are in §6. The concrete
consequence for the next document: `SCHEMA.md` has a fixed two-row browsers table and **no profiles
table, no profile registry and no named-profile concept**.

### Pixel diffing belongs in this service — reversing the research recommendation

> **Conclusion upheld, mechanism overturned 2026-08-24 (§13f).** Diffing belongs in this service
> — that half is untouched, and the argument for it below is the argument §13f still runs on.
> **What fails is the premise underneath it: that a baseline is pool state.** §13f deletes the
> baseline concept outright. There is no canonical picture per view; every capture is a capture
> with an identifier, and a diff is an explicit request naming which earlier capture to compare
> against, carried as an optional argument on the capture tool rather than as an operation of its
> own. So *"baselines are pool state"* stops being the reason, and the reason that survives is the
> sentence after it — this service holds the browser and takes every capture, so it is the only
> thing with both images to hand. Two specific consequences: the baselines store below is deleted,
> and the **generated-baseline-name question is moot** rather than answered, because it existed
> only to give a lineage-bearing baseline a stable name.

The research pass recommended deferring changed-region diffing to a separate small tool, on the
grounds that it is a second-visit optimisation and that the diff itself is a library call. **The
owner chose the opposite, and the reasoning is better than the recommendation's:** baselines are pool
state. This service already holds the browser, already takes every capture, and is already the only
place a per-view identity can be recorded. A separate tool would have to be handed images by
something that has them, which is this.

So the service gains a baselines store keyed by view and breakpoint, a compare operation, changed-
region bounding-box extraction, region cropping, and a tunable anti-aliasing threshold. The diff
itself is a library; the bounding-box extraction is the part that needs writing.

**Two things to hold onto rather than smooth over.**

**It widens a tool surface that was deliberately kept small.** §3 argues surface area is a standing
tax on every connected session, and this adds to it. The mitigation is that it is *one* operation
rather than a family — a compare that takes a capture and a view identity and returns regions — and
that the baseline management belongs on the operations surface rather than in the agent-facing tool
list. That constraint should be defended in review, because "one more diffing tool" is exactly the
shape of request that arrives next.

**It is useless on a first visit.** Diffing pays off on **repeat** review of the same views and does
nothing at all where there is no baseline, so it is a second-visit feature living inside a service
whose other features are first-visit ones. The honest answer is not that the tension is imaginary; it
is that repeat review is the common case and the feature is opt-in per call. It should never become
a default path that quietly fails open on a first run.

**Consequence for the work queue:** diffing gets its **own milestone** rather than being appended to
the capture-policy one. Its store, its tuning and its extraction step are a feature, not a policy
setting, and the dependency graph reads more honestly with the split. See `MILESTONES.md`.

---

## 13b. Design interview, round two (2026-08-13)

Three more answered. One is another reversal.

### Stack: Node, TypeScript, Prisma, Postgres — **overturned 2026-08-18**

> **Overturned in §13e (2026-08-18).** The database and the storage access layer are both
> reversed: **SQLite in a single file, reached with raw SQL over the synchronous driver.** The
> premise below — *"a long-lived process"* — is the thing that stopped being true, and
> Postgres was chosen because of it. The rest of the row survives: Node, TypeScript, and a
> driver that shells out to a binary distributed for this ecosystem are unchanged. **The
> partial-index constraint recorded below is settled too** — §13e records it as verified
> working, and the two unfree answers it offers are both unnecessary. Read this subsection
> as the reasoning that was correct for a server, and §13e for why the shape changed.

Settled. It matches what the operations need — a long-lived process, a small relational schema with
real constraints, and a driver that shells out to a binary distributed for this ecosystem.

**Known constraint, recorded now so the pull request that hits it is not surprised.** Prisma **cannot
express partial unique indexes**, and this schema wants at least two: *one live claim per session*
and *one active lease per tab*. Both are exactly the constraint a partial index exists for — unique
among the rows in a particular state, unconstrained among terminal ones. There are two answers and
neither is free:

- **A hand-written migration** carrying the raw index, with the schema-drift check taught to tolerate
  that one documented exception. Race-proof, at the cost of a permanent exception in a check whose
  value comes from having none.
- **Application-level enforcement.** No exception needed, and **not race-proof on its own** — two
  concurrent claims can both read "no live claim" and both write one. Only acceptable with a
  serialised transaction or an advisory lock around the check, which is a real mechanism and should
  be named as one rather than assumed.

**This is not solved here.** It belongs to the pull request that lands the constraint, decided with
the actual transaction shape in front of it. What is decided is that it will not be skipped.

> **Solved 2026-08-18 — see §13e.** All three indexes were measured working on the engine that
> ships, and with raw SQL the constraint is expressed directly, so neither of the two answers
> above is needed: no drift-check exception, and no application-level enforcement. The
> limitation named here stopped being a cost to be managed and became **a reason for the
> storage decision itself.**

### Everything on one host, including the database

A further change, and **not** the research recommendation, which had kept the durable state on a
separate always-on box. Reasoning and the trade are in §8: one machine, no network dependency, and
lease state that lives and dies with the host.

Worth being explicit that a real property is being surrendered rather than optimised away. The
argument that wins is that a lease is a short-lived fact whose entire value is a browser that is also
on that host, so surviving the host buys an accurate record of leases over browsers that went down
with it. The driver interface remains, and after this decision it is **the only thing** preserving
the option of ever splitting them.

### The visual surface is one read-only page, and no framework behind it — **premise changed 2026-08-18; reopened**

> **Reopened in §13e (2026-08-18), not decided against.** Every option weighed below — the
> chosen one included — assumes a process that is always listening: a static file has to be
> *served* by something, and the JSON endpoint it fetches has to be *answered* by something.
> With the service spawned per session and gone when that session ends, there is nothing
> holding a socket open for a browser to point at. **No answer is invented here.** The
> reasoning below stays on the record because the test it applies — *what does this buy a page
> that displays six numbers?* — outlives the transport, and whatever answers the question next
> should have to pass the same test. Listed as open in §14.
>
> **Closed 2026-08-24 (§13f): nothing is served at all.** The operations view is a **generated
> self-contained HTML file** — styling and behaviour inlined, produced by a command, opened from
> disk by a person. No server, no port, nothing left running once the command exits. It is a
> **snapshot, labelled as one**, and it does not refresh. So the choice below is overturned in
> both halves — there is no static file being served and no JSON endpoint being fetched — while
> the test it applied is what selected the answer: a page displaying six numbers buys nothing from
> a transport, so it gets none. Two things go with it: the **settings-write endpoint is deleted**
> (§13f deletes the settings table it wrote to) and the **health endpoint is deleted** as an
> artefact of a process that stays up, its job already done in the right shape by the doctor
> command. It also **moots the unauthenticated-off-machine question** entirely, since every option
> there concerned binding a served surface to an address.

**One page: live claims, queue depth, tab budget, and each claim's stated purpose. No controls, no
sign-in story.** An operations view answers *"what is holding what, and how long is the queue"*, and
that question needs no buttons.

**Chosen: a single static HTML file served by the HTTP adapter, fetching the JSON endpoint that has
to exist anyway and rendering it client-side.** No application framework, no build step, no bundler,
no dependency tree, no second release surface. The alternatives were considered and rejected on the
same test — *what does this buy a page that displays six numbers?*

- **A full application framework** brings routing, rendering modes and a build pipeline for one
  route, and a permanent upgrade obligation for something with no interactivity.
- **A separate front-end application** adds a second deployable and a cross-origin story to a page
  served by a process that already answers HTTP.
- **Server-rendered templates** would work, and were rejected only because a fetch-and-render page is
  fewer moving parts than a template engine plus a refresh strategy, and it makes the page a plain
  consumer of the public JSON endpoint — which is the property that lets another system fetch the
  same data later as a read-only widget without anything here changing.

**Deliberately not built:** that widget. The endpoint is designed so it stays possible; nothing is
written for it.

---

## 13c. Design interview, round three (2026-08-13)

Three rulings. One changed the capacity model, one deleted a planned feature, and one corrected a
premise the research had wrong.

### The tab budget is one total, not one per browser

**Settled: a single counter across both browsers, default 15.** Reasoning and the rejected
alternative are in §6. The short version: the scarce thing is renderer processes, a renderer costs
the same in either browser, and two budgets can each be exhausted while the machine is idle.

**Consequence for the work queue:** the capacity pull request builds one admission predicate over one
counter, not a per-browser allowance table.

> **Simplified further 2026-08-18 (§13e).** The ruling here stands. What changed is the predicate
> it produces: with a grant fixed at one tab, the admission test is `live claims + 1 ≤ budget`,
> and there is no requested-count term in it at all.

### The isolated third browser is dropped, not deferred

**Settled: exactly two browsers, no exceptions, ever.** Reasoning in §6, including the plain
statement of what it costs — two independent authenticated sessions cannot run in parallel through
this service, and the answer is to run them sequentially.

Worth recording *why this is a better outcome than deferring it*, because "we'll add it if anyone
asks" sounds like the safe option and is not. A deferred exception still shapes the design: every
capacity decision has to leave room for it, every count is really a count-plus-maybe-one, and the
first time anything is tight somebody argues the exception is the fix. Dropping it outright makes the
bound a fact rather than a default.

### The unmanaged browser: the premise was wrong, and the correction is better

The research framed the browser outside the service as *the owner's own everyday browser*, and built
a guard-and-exception story around not touching it. **That premise was wrong.** What actually sits
outside is a **default browser profile used by automation that is not part of this system**, and the
ruling is not "guard it" but *"leave it alone entirely — the service runs its own two"*.

The requirement attached to it is the valuable part, and it is **bidirectional**: the service must
neither disturb what is outside it nor be blocked by it. That is written up as a first-class property
in **§6a**, because it is a cleaner boundary than a list of prohibitions and — the reason it earns
its own section — it is **testable**, which a list of prohibitions is not.

The concrete thing this changes: an explicit profile directory stops being a sensible precaution
against an unverified quirk and becomes a **hard requirement**, because a default path is the most
ordinary way for something outside the service to stop it starting.

### Capture policy: the shape, without the numbers

**Settled in shape:** low resolution **by default, with no parameter required to get it**; higher
resolution by **explicit opt-in**; and a **strong warning rather than a refusal** once a lease has
taken a lot of captures.

Each half of that is a decision. Low-by-default with nothing to pass means the cheap path is the path
of least effort, which is the only version of a default that actually holds. Opt-in for the expensive
path means the cost is a decision somebody made rather than something that happened to them. And a
warning rather than a refusal because a refusal mid-review strands work that is already half-done —
the goal is to change what the next capture looks like, not to destroy the run. A warning that names
the cheaper alternative does that; a bare refusal teaches a caller to ask for a bigger budget.

**The numbers are still open** (§14).

---

## 13d. Capture policy, settled (2026-08-13)

**This reverses the research recommendation**, which was a hard service-enforced ceiling with a
refusal past a per-lease budget. What ships instead is a low default, an explicit opt-in to go
higher, and a warning that never becomes a wall.

### The tiers

**Measured defaults.** These were reasoned to rather than measured, and the resolution-ladder study
(`MILESTONES.md` #34) has since settled them with evidence — **it kept all three unchanged.** The
property they rest on held: a downscale destroys a feature once its period falls below roughly two
and a half *destination* pixels, so layout-scale features survive the whole ladder while fine text
detail does not. Evidence and the per-rung table are in `src/capture/tiers.ts`.

What the study did **not** settle is the absolute legibility floor — what a reader can actually read
— because the instruments measure what the pipeline destroys, which bounds that question without
answering it. That much is still open and is still labelled so, on the same principle that kept these
numbers labelled before: a number presented as settled fact stops being questioned.

| Tier | Long edge | How a caller gets it | What #34 measured it delivering |
|---|---|---|---|
| default | 1024 px | **passes nothing** | layout and headings intact; small body copy damaged |
| `detail` | 1568 px | asks for it — the ceiling of the cheap vision tier | ordinary body copy recovered |
| `max` | 2576 px | asks for it **and gives a mandatory `reason`**, which is recorded | everything, at every font size tested |

> **Extended 2026-08-24 (§13f), not overturned: the reason is free text.** The tiers, the default
> and the mandatory reason all stand. What §13f settles is the reason's *shape* — prose the caller
> writes, never a choice from a fixed set — and it adds a second obligation on the response: when
> a caller lands on the default tier, the service tells it **how** to escalate, including that
> escalation costs a written reason.

Full-page capture is off by default: unbounded page height crosses the long edge far more often than
width does, and a full-page capture of a long page is the worst offender there is.

### Why a default beats a ceiling

**1. Defaults are a stronger lever than refusals.** Most callers never pass an optional parameter, so
a low default does nearly all of the work of a ceiling without blocking anyone. And it removes the
one failure mode that would genuinely kill this service: an agent stopped mid-run on a legitimate job
concludes the service is an obstacle and starts looking for a way around it. A service that is
occasionally expensive survives that; a service that is occasionally *unusable* does not.

**2. An opt-in teaches something a refusal cannot.** Escalating to a higher tier is a deliberate act
that lands in telemetry with its reason attached, so what accumulates is *who* escalates and *why* —
which is precisely the data needed to tune the default. A refusal produces one fact: somebody hit a
wall. It cannot distinguish a caller who needed the pixels from a caller who was being careless, and
those want opposite responses.

**3. The cheap path and the correct path coincide, and that is designed rather than lucky.** Text
legibility breaks at a **higher** resolution than layout critique does — spacing, alignment and
rhythm are judgeable on an image far too coarse to read the labels on. So a low default naturally
pushes a caller that needs to *read* something toward the snapshot or the evaluate, which return text
and cost almost nothing. The policy does not have to argue anyone into the cheaper tool; the default
makes the expensive tool bad at the job the cheaper one is good at. **State it as a property, because
a property survives someone raising the default and a coincidence does not.**

### What is still enforced

The default, the opt-in and the mandatory reason are all service-side, because the service takes the
capture. What is given up is only the *refusal* — and giving that up is the point, not a concession.

---

## 13e. Design round four — the service stops being a server (2026-08-18)

The largest round so far, and the one that moves the most already-written text. A single ruling —
**the service does not run as a long-lived process** — pulls the ground out from under several
decisions that were correct given a server and are wrong without one. Everything here is settled;
what remains genuinely undecided is listed in §14 rather than hedged in place.

Two conventions for reading this section. **Where a decision below overturns one above, the earlier
one keeps its text and gains a dated banner** — the reasoning that was right at the time is worth
more than a tidy document, and a decision quietly deleted is a decision that gets proposed again.
And **every number here was measured.** Where something was reasoned to rather than measured, it says
so; nothing unverified is written as fact.

### The service is spawned by its caller and dies with the session

**Settled: no long-running process.** The service installs and runs the way a per-session tool does
— the client starts it, it serves that session, and it exits when the session ends. **There is no
daemon to install, no service to configure, and nothing to monitor for having stopped.**

The property this buys is that **installation is the whole of deployment.** There is no second
lifecycle to get wrong: no start-on-boot, no restart-on-crash, no supervisor, no port to keep free,
no version of the service running that differs from the version that was installed, and no class of
failure that consists of the process being dead while everything depending on it assumes otherwise.
For a tool meant to be picked up and used, that removes the entire category of setup that makes
people not bother.

**What it costs is stated rather than discovered, because it is the source of most of this
section.** With no process that outlives a session:

- **Nothing can happen on a timer.** No sweeper, no expiry loop, no background reconciliation.
  Everything that has to happen eventually has to happen *on a call* — see the reclamation ruling
  below.
- **There is no shared memory between callers**, so every fact two callers must agree on lives in
  the store, and the store is the only synchronisation primitive there is. Concurrency is therefore
  **between operating-system processes**, not between connections inside one.
- **Per-process startup cost is paid on every call rather than once.** A cost that rounds to nothing
  in a server is paid every time here, which is what decides the storage layer below.
- **Nothing is listening**, so anything that assumed a socket — an operations page, a JSON endpoint
  a second system could poll — has lost its premise.

**Rejected: keeping a small resident helper "just for the timer".** It reintroduces exactly the
lifecycle the ruling removes, and it does so for the one responsibility that turns out not to need
it: lazy reclamation is not a workaround for a missing timer, it is a better model than the timer
was, because it makes the store's state provisional by design rather than accidentally stale between
sweeps.

### State is SQLite in a single file, and its location is an environment variable only

> **Extended 2026-08-24 (§13f), not overturned — the rule below generalises to every setting.**
> The store's location keeps its environment-variable-only ruling, and gains company: **there is
> no settings table at all**, and every configurable value is an environment variable with a
> working default. The argument below — *a value that configures where the store lives cannot
> live in the store* — was the narrow case of a wider one, and §13f records the wider one.

**Settled: SQLite, one file.** The default location is **the operating system's application-data
directory, resolved per platform.** No path is written into this repository — the location is
resolved at runtime and documented as a key, never as a value.

**It is overridable by environment variable, and by nothing else.** Specifically **not** by a setting
stored in the database, and the reason is worth keeping because it generalises: **a value that
configures where the store lives cannot live in the store.** A bad value there breaks the very
surface you would have to reach to correct it, and the failure presents as the store being missing
rather than as a setting being wrong. Configuration that determines reachability is bootstrap
configuration, and bootstrap configuration comes from the environment.

**Hard refusal at startup: a network path is not a valid location.** If the resolved path is a UNC
path or sits on a mapped network drive, the service **refuses to start**, with the reason. This is a
refusal rather than a warning, and §13d's preference for warnings over refusals does not reach it —
that preference is about a caller mid-run whose work a refusal would strand, whereas this fires
before there is any work to strand, and what it prevents is not an expensive result but a **silently
corrupt** one.

The reason it is hard: **the write-ahead log does not function on a network filesystem.** Its
shared-memory index requires every process touching the database to be on the same host, which a
network share is precisely not (sqlite.org/wal.html). And this design has *many* processes touching
one file by construction, so the single condition the mechanism requires is the one thing the
topology cannot promise. A warning would be read, dismissed, and followed by intermittent corruption
that looks like anything but its cause.

**Detection needs two checks, and the second is the one that gets forgotten.** Resolve the path
first — the resolution is what makes the rest meaningful — then:

1. **Check for a UNC root**, remembering that the forward-slash spelling normalises to the same
   thing, so matching one spelling catches half the cases.
2. **Check that the drive type is not a network drive.** This one cannot be skipped, because **a
   mapped drive is lexically identical to a local one.** No amount of string inspection distinguishes
   them; it takes asking the operating system what the drive actually is.

A check that does only the first is the worst of both worlds: it looks like a guard, and it passes
the most ordinary way there is of getting this wrong.

### The storage access layer is raw SQL over the synchronous driver, not the ORM

**Settled, and it overturns §13b.** The measurements, all taken rather than cited:

| | Raw SQL over the synchronous driver | The ORM |
|---|---|---|
| Process startup | **28 ms** | 126 ms |
| First query | **0.04 ms** | ~35 ms |
| Install weight | **27 MB, 1 package** | 325 MB, 129 packages |

**The ~35 ms is the number that decides it**, and it decides it only because of the ruling above.
That figure is per-process initialisation — in a long-lived server it is paid once at boot and is
invisible forever after, which is exactly why §13b was right to disregard it. **Spawned per session,
it is paid on every spawn**, against a first query costing 0.04 ms the other way. A fixed cost
becomes a per-call cost when the process becomes per-call; that is the whole argument, and it is a
consequence of the deployment model rather than a complaint about the ORM.

**Correcting a wrong reason explicitly, because dropping it quietly would leave it available to be
re-argued.** An earlier reading rejected the ORM for shipping a heavy native query engine. **That
reasoning is wrong and must not be repeated.** The ORM's current major version has **no query engine
for SQLite at all** — it uses driver adapters, and its SQLite adapter **depends on the same
synchronous driver** chosen here. It is a layer sitting on top of the accepted dependency, not an
alternative to it, so **the native-module rebuild risk is taken either way** and cannot be scored
against one side. The decision has to stand on the reasons that survive that correction, and it does:

1. **The measured startup cost, paid per spawn** — above.
2. **Install weight for a public repository.** 325 MB and 129 packages against 27 MB and one is a
   real difference to anyone cloning this to try it, and it is 129 more things to have an opinion
   about in a dependency audit.
3. **The partial-index limitation §13b already conceded** — which is **decisive now rather than a
   known constraint**, because partial unique indexes turn out to be this schema's most important
   guarantee. A limitation you route around is a cost; a limitation in the exact mechanism your
   correctness rests on is a disqualification.

**What the ORM genuinely won, recorded so the trade is honest: migrations.** That was a real
advantage and it is given up deliberately. In its place: **a schema-version stepper that self-heals
on every spawn** — the service checks the schema version as it starts and steps it forward if it is
behind. That fits the deployment model better than a migration command does, because there is no
deploy step to hang a migration off and no operator moment at which to run one. Every spawn is the
deploy.

### The partial-index question is resolved, and it was the good outcome

**Measured working on SQLite 3.53.4:** two partial **unique** indexes, plus one partial
**non-unique** index that makes the capacity count a true **index-only (covering index) scan**. Not
reasoned to, not read in documentation — run.

> **Count corrected 2026-08-24 (§13f): three measured indexes became two.** The third belonged to
> the baselines store, and §13f deletes the baseline concept, so it has nothing left to index. The
> measurement was sound and the two that remain are the two the correctness argument actually
> rests on — one live claim per session, one active lease per tab — but **the evidence for the
> storage decision is genuinely thinner than it reads below**, and thinning it quietly by editing
> a number would be the exact dishonesty this document exists to prevent. What is untouched:
> the measured startup cost (**28 ms against 126 ms**), the install weight (**27 MB and 1 package
> against 325 MB and 129**), and the self-healing schema stepper. The decision stands on those,
> **weakened by one index rather than broken.**

**Double-issue is structurally impossible across processes.** Two processes racing to claim the same
thing do not both succeed: the engine returns a **uniqueness-constraint error** to one of them rather
than accepting two claims. The guarantee sits in the storage engine, which is the only place a
guarantee survives a caller doing something nobody anticipated.

This closes §13b's open question by removing it rather than by answering it. §13b offered two unfree
answers — a hand-written migration with a permanent exception in the drift check, or
application-level enforcement that is not race-proof without a serialised transaction or an advisory
lock. **With raw SQL the constraint is expressed directly, so neither compromise is bought.** Worth
noticing as a pattern: the option that looked like more work at the schema layer removed a compromise
at two other layers.

### Concurrency is between processes, and the transaction mode is load-bearing

**Measured: 30 concurrent operating-system processes, each taking an IMMEDIATE transaction, all
succeed** — the counter increments cleanly, with no repeats and no lost writes.

**The same test with a DEFERRED transaction and a widened read-then-write window fails 15 times out
of 25**, with a busy-snapshot error that **the busy-timeout setting cannot retry.** That last clause
is the important one: the usual reflex for a contention error is to raise the timeout, and here the
timeout does not apply — the transaction is holding a read snapshot it has lost the right to
upgrade, so there is nothing to wait for.

**The trap is that deferred passes at low contention.** It is not subtly wrong in a way a test
catches; it is *correct* until enough callers arrive at once, which is exactly the condition a test
suite does not reproduce and a real machine does. And the shape of this application's hot path —
**sweep, then count, then insert** — is a wide read-then-write window **by construction**, not by
carelessness. The mode is therefore not a tuning choice; it is part of the correctness argument.

#### Standing invariant: the guarantee is writer serialisation, not serialisability

**Record this as an invariant, not a note.** What the immediate transaction buys is that **writers
are serialised.** It is *not* full serialisability, and the difference stays invisible only while one
condition holds:

> **Every arbitration path writes.**

That is the whole load-bearing premise. Because every path takes a write lock — the reclamation
ruling below guarantees it, since every call expires whatever has lapsed — every path is serialised
against every other, and the weaker guarantee is indistinguishable from the stronger one.

**A future read-only fast path would silently reopen the hole.** The tempting version is obvious and
will be proposed: *"checking status does not need to sweep, so let it skip the transaction."* Such a
path takes a read snapshot without a write lock, and the guarantee stops covering it — **and it will
pass a low-contention test suite**, because that is precisely what the deferred measurement above
demonstrates. Anything added to the arbitration surface must either write, or be argued against this
paragraph explicitly.

### Reclamation is lazy and global, and derived state is the truth

With nothing running on a timer, **nothing expires by itself.** So: **any arbitration call first
expires every lapsed claim and every lapsed queue entry across the whole store** — everything whose
`last_seen + ttl` has already elapsed, not merely the rows the caller asked about — **in the
same transaction**, and only then answers from the reconciled state.

**Global, not scoped to the caller**, because a caller asking about its own lease is often the only
call that will arrive for a while, and capacity held by something that died must come back on the
next call from *anyone*. Scoping the sweep to the asking caller would leave a machine's capacity
pinned by a process nobody is ever going to ask about again.

**Same transaction, not before it**, because a reconciliation whose result is read by a separate
statement is a race against every other process doing the same reconciliation.

#### Standing rule: stored state is provisional; derived state is the truth

The rows in the store are **a record of what was last written, not a statement of what is true.** A
claim row with a lapsed timestamp is not a lease; it is a lease-shaped row awaiting its next reader.
The truth is what falls out of applying expiry to the record.

**Every reader that touches the store directly must apply the same expiry derivation** — an
operations view, a health check, a diagnostic command, anything at all. A reader that skips it does
not merely lag: it **reports leases that do not exist**, which is the most misleading failure
available, because it looks like the arbitration being wrong rather than the report being wrong. If a
reader cannot apply the derivation, it must not read the store.

### Hard rule: never do browser input or output inside the arbitration transaction

**Settled, and it is a hard rule rather than a guideline.** Expiring a claim implies closing its tab,
and closing a tab is **a round trip to a browser process that can hang** — a wedged browser does not
refuse, it simply does not answer.

If that round trip happened inside the arbitration transaction, **one unresponsive browser would
block every arbitration call on the machine.** Not degrade: block. Every caller, including every one
with no interest in that browser, because they all need the same write lock and the transaction
holding it is waiting on a process that is never going to reply. A single wedged tab would become a
total outage, and the failure would look like the service being broken rather than a browser being
stuck.

So the order is fixed: **the transaction reclaims capacity; tab cleanup happens after commit, on a
best-effort basis.** The consequence is worth stating in the form that makes it acceptable:

> **A tab that fails to close is a leaked tab, not a leaked lease.**

The capacity is already back — the transaction did that, and it committed. What is left behind is a
window nobody owns, which is untidy and recoverable by hand. That is a strictly better failure than a
lease nobody can reclaim, and the asymmetry is the entire justification for accepting best-effort
cleanup.

### Browsers are adopted, not owned

**The ceiling stands: exactly two browsers (§6), and no exceptions.** What changes is **who owns
them**, and it changes because a process that dies with its session cannot own anything that has to
outlive it.

**Settled: browsers are launched on demand by whichever caller finds none running, and attached to
by everyone afterwards.** The first caller to need a browser starts it; every caller after that
attaches to what is already there. There is no designated owner, because there is no process durable
enough to be one.

**Cold start must spawn the browser binary detached, rather than through the automation library's
launcher.** This is not a preference — it is measured behaviour: **the owning-launch call kills the
browser when its client closes**, whereas the attach call does not own what it attaches to. Launched
through the library, the browser would die with the very session that started it, which is the one
thing it must not do.

**Measured, on a live run:** a browser spawned detached in this way **survived its launching process
being killed uncleanly**, stayed healthy, and remained attachable over the debugging protocol for
roughly **90 minutes**, with its pages intact. **Attach and detach cycles are non-destructive** to
tabs, cookies and local storage — also measured, and it is the property that makes serial attachment
by unrelated processes safe at all.

**The consequence is the part that changes other decisions: profile identity moves to disk.** The
persistent browser cannot be defined as *the process this service launched*, because no process here
is durable enough to have launched it. It is defined as **whatever is running against this profile
directory.** Identity is a path, not a process handle.

That makes **an explicit profile directory mandatory, and for a second independent reason.** §6a
required it so that nothing outside could block the service by holding the default profile; that
reasoning stands untouched. This adds to it: **without an explicit path there is no stable identity
to attach to**, and the whole adoption model has nothing to name. Two separate arguments now converge
on the same requirement, which is the strongest position a requirement can be in.

### A profile collision fails silently, so the launch needs a positive assertion

> **Corrected 2026-09-01 (§13k): the losing process does NOT exit.** Everything below about the
> silent failure and the need for a positive assertion is unchanged and still measured. The one
> clause that was wrong is *"exits successfully — exit code zero"*: measured on Windows, the losing
> process stays alive indefinitely, and that error propagated into a kill-condition table that
> declined to reap it **because** it was believed already gone. §13k.

**Measured, and it is worse than a bad error message.** A second browser launched against a profile
directory already in use **does not report a lock error.** It hands its URL to the browser already
holding the profile and **exits successfully** — exit code zero, nothing on the error stream, and
**no debugging endpoint opened**. A launcher waiting on its own endpoint therefore waits for
something that will never appear, and times out with nothing anywhere explaining why.

**And the obvious cross-platform check does not work.** The single-instance lock file that a POSIX
system leaves in the profile directory **does not exist on Windows**, so a check looking for it does
not report "no lock" there — it **always passes**, on every platform where that file is simply not
the mechanism. A guard that cannot fail on one platform is worse than no guard, because it is trusted
equally on both.

**So an explicit profile path is necessary but not self-verifying.** The rule that falls out:

> **Never infer that a launch worked. Assert positively that a debugging endpoint was obtained.**

Success is *having the endpoint, and having it answer*. It is not *the launch command returning
zero* — which is the one signal a caller is most likely to trust, and the one measured to be actively
misleading.

### Discovery: an ephemeral port the browser records itself, matched by identity

**Settled: ask the browser to take an ephemeral port, and read back the port it chose from the file
it writes inside the profile directory.** Not a fixed port, and not a port this service picks.

Two reasons, and the second would not have been obvious in advance:

1. **A fixed port collides with whatever else on the host happened to want it**, which is the inward
   half of §6a's isolation arriving through the most ordinary door there is. An ephemeral port cannot
   collide with anything, because nothing else was promised it.
2. **The record lives inside the profile directory, so it cannot drift from the identity it
   describes.** Since profile identity is a path (above), keeping the endpoint record beside the
   profile puts the answer to *"what is running against this profile?"* in the one place that cannot
   get out of step with the question. A registry kept anywhere else is a second source of truth about
   the same fact.

**Measured, and it changes how the file must be read: the file survives a hard kill.** After the
browser was killed outright, the file remained, naming a port that answered nothing. So:

> **The record is a claim, not proof.**

A caller must **verify liveness before trusting it**, and must **match the recorded browser
identifier, not merely the port.** Matching on the port alone is unsound because ports are reused: a
stale file plus an unrelated process that happened to be given the same port reads as a successful
match, and the service would attach to something it has no business touching — the exact outward
violation §6a forbids. The identifier is what makes a match mean *this browser* rather than *this
port number*.

### A grant is one tab

**Settled, and the per-claim tab allowance is deleted rather than re-tuned.** Capacity, grants and
tabs collapse into **one integer**:

> **pool bound = tab budget = count of live claims.**

A claim is for exactly one tab. **Need two tabs, claim twice.**

**What this buys is that release becomes unambiguous** — one lease, one tab, one close — and **the
reservation arithmetic disappears entirely.** There is no partial release, no question of what a
lease still holds after a caller closed some of its tabs, no admission predicate summing a requested
count against a budget, and no way for the number of leases and the number of open windows to
diverge. Three quantities that had to be kept consistent with one another become one quantity that
cannot disagree with itself.

**Default guidance, to be encoded in the tool descriptions rather than left as folklore:** *work in
your own single tab and navigate it between URLs; parallel tabs are for genuine concurrency only.*
The cheap path and the correct path coincide again — a caller doing ordinary sequential work needs
exactly one claim and never touches the queue.

**Open, and deliberately not solved here:** a caller that claims several tabs can **hold and wait,
and deadlock against another doing the same** — two callers each holding one tab, each waiting on a
second that the other holds. It needs either **all-or-nothing admission** for a multi-tab request, or
**a specified acquire-everything-before-working protocol, with release-all on failure.** Both are
real designs, and neither should be picked without the transaction shape in front of it. Listed in
§14.

### The queue is strict first-in-first-out, and queue entries expire

**Settled: strict first-in-first-out, with no aging and no priority.**

**It is close to trivially correct, and that is a consequence of the ruling above rather than a claim
about queues in general.** Because **every request is the same size — one tab — there is no large
request for a small one to skip ahead of.** Head-of-line blocking has nothing to block on: the entry
at the head needs exactly what the entry behind it needs. Aging exists to stop a big request starving
behind a stream of small ones, and where there is one size there is no such thing as a big request,
so aging solves a problem that cannot occur. Uniform request size is what makes the simplest possible
queue also the correct one.

**Queue entries expire by the same lazy sweep as leases, and this is load-bearing rather than
hygiene.** A caller that dies while queued holds a place and consumes nothing, so nothing else
notices it is gone — and **it blocks everyone behind it indefinitely** under strict ordering. A
strict queue without entry expiry is a queue with a permanent head. Expiry is what makes strictness
safe.

**The consequence must be explicit in the response to a queued caller**, and this is a contract
detail rather than a nicety: **keep asking, or lose your place.** A caller that does not know this
drops to the back for reasons it cannot see — and, the part that matters, **it cannot distinguish
that from the queue being broken.** From the inside, "I was ordered fairly and my entry lapsed" and
"this service is not serving me" look identical. Anything the service knows that a caller needs in
order to interpret its own experience belongs in the response.

**Flagged for design (§14): the queue-entry lifetime should probably be more generous than the lease
lifetime, and the two must not default to the same value.** The asymmetry is structural rather than a
matter of taste. **A lease renews on every call because its holder is working** — it is doing things,
and each thing is a renewal. **A queued caller is by definition only waiting**, so its sole means of
renewal is asking again about nothing having changed, and it has no work generating those calls
naturally. Giving the two the same duration demands the same attentiveness from a waiting caller as
from a working one, while giving it far less to be attentive with. §13a set active at 10 minutes and
queued at 5, reasoning that expiring a queued caller is cheap because it can retake its place by
asking again; that reasoning was sound where a place was freely retakable, and is worth re-deriving
now that strict ordering means losing a place means losing everything ahead of it.

> **Overturned 2026-08-24 (§13f): both lifetimes are ten minutes, deliberately equal.** The
> paragraph above is wrong in its load-bearing clause. *"A queued caller has no work to renew
> from"* is false — **a queued caller polls, and polling is renewing**: the status call renews,
> and asking about nothing having changed is precisely the work a waiter has. The direction of the
> cost was inverted too. Under strict first-in-first-out a queue place held longer **blocks every
> entry behind it**, so a more generous queued lifetime is the harsher setting rather than the
> kinder one, and the sentence flagging it for design was arguing for the wrong end. §13f settles
> the number at ten and adds the two things equality needs: **release must release a queue place**
> — a queued caller changing its mind otherwise has no exit — and the queued response must carry a
> **scheduling nudge** naming when to check back.

### The keeper tab is structural, and the test asserting it must run headed

**Settled: one blank, never-leased tab stays open at all times, and is never counted against the
budget.**

**It was carried as belt-and-braces and turned out to be load-bearing.** Measured: **headless,
closing the final tab leaves the browser process alive**; **headed, the browser dies within 500 ms.**

The persistent, signed-in browser is headed. So without a keeper tab, **the last caller to release
its lease destroys the shared authenticated session** — not through any destructive operation, but
through the single most ordinary and most correct thing a caller ever does. §5 removes every
browser-scoped destructive operation from the surface precisely so no caller can end another
caller's work; releasing the final tab would walk through that guarantee by the front door. **A
shared authenticated profile must not be destroyable by any single client's action** — and without
the keeper tab, releasing correctly *is* that action.

**Record the testing hazard, because it is how this gets deleted later.** **A headless test suite
would find the keeper tab redundant.** Every test would pass without it — the behaviour it protects
against does not occur headless — so a future cleanup pass would read it as dead weight, remove it,
and get a green run confirming the removal. Therefore:

> **The test asserting the keeper tab must run headed, and must say in a comment why it runs headed.**

Both halves are required. Running headed is what makes the test capable of failing; the comment is
what stops someone converting it to headless for speed and being rewarded with a green tick. This is
§5's rule about rejection tests asserting the physical side-effect, in a second setting: a test that
cannot fail on the thing it names is a comment with a runtime cost.

### Licence: MIT

**Settled: MIT**, closing §14's second open item. **A real `LICENSE` file is required** — the
decision is not made by writing it in a document, and a public repository without the file grants no
rights to anyone who reads it, which is almost never what publishing was for.

MIT is the permissive default for a tool meant to be picked up, used and vendored without anyone
having to read a lawyer's opinion first. Nothing about this project argues for a copyleft obligation:
it is a small arbitration service, not a platform whose value depends on downstream improvements
coming back.

---

## 13f. Design round five — nine open questions closed, and three concepts deleted (2026-08-24)

Every question §14 carried is answered here, and the answers were mostly **deletions**. Three
concepts leave the design outright — the baseline, the settings table, and the served page — and in
each case what remains is smaller than what the open question was asking to specify. That pattern is
worth naming before the rulings, because it recurs: **several of these questions were hard only
because the thing they were about did not need to exist.**

The two reading conventions from §13e carry forward unchanged. **A decision here that overturns one
above leaves the earlier text in place and adds a dated banner**, because reasoning that was correct
at the time is worth more than a tidy document and a decision quietly deleted is a decision that
gets proposed again. And **every number here was measured**; where something was reasoned to rather
than measured it says so, and one ruling below is explicitly marked unverified.

One round-level correction is recorded before anything else, because it changes how much weight the
rest of the round can carry.

### Method: a scan window of 20–40 sessions would have produced a confidently wrong answer

The tool-surface rulings below rest on counting what callers actually did. The first attempt at that
count sampled **20–40 recent session transcripts and found zero browser-automation calls** — a
result that reads as a clean finding and would have justified building nothing. It was wrong.

The real figure came from scanning **all 2,007 transcripts**, and the reason the sample missed is
structural rather than bad luck: **88% of the sessions that used browser automation were subagents
rather than top-level sessions.** A recency window over top-level sessions is sampling the wrong
population, and it cannot tell that from an empty one — zero calls found and zero calls made look
identical from inside the sample.

> **A sample that returns zero is not evidence of absence until the sampling frame has been
> checked against the population it claims to represent.**

Two rulings below exist only because the full scan was run. Neither would have been proposed on the
sample.

### The baseline concept is deleted; a diff names its own comparison target

**Settled: there is no canonical picture per view, and no blessed capture.** Every capture is a
capture with an identifier. **A diff is an explicit request naming which earlier capture to compare
against**, and it is carried as an **optional argument on the capture tool** rather than as a tool
of its own.

What this deletes is the whole apparatus a baseline needs: the store keyed by view and breakpoint,
the promotion step that decides which capture becomes the blessed one, the lineage that makes a
baseline the descendant of an earlier baseline, and the question of what a caller means by "the"
baseline for a view it has captured at three widths.

**§13a's conclusion survives; only its mechanism fails.** Diffing still belongs in this service, and
for the reason §13a gave second rather than first: this service holds the browser and takes every
capture, so it is the only thing with both images to hand. §13a's *leading* reason — *baselines are
pool state* — is the one that goes, because there are no baselines to be state. The banner on §13a
says so precisely rather than implying the whole subsection fell.

**It also moots the generated-baseline-name question rather than answering it.** That question —
lineage recorded in the store, name derived from it — existed only because a baseline had ancestry
worth naming. A capture identifier has no lineage to encode.

**And it costs the storage argument one measured index, which is recorded rather than absorbed.**
§13e's case for raw SQL over the object-relational mapper cited **three partial indexes, verified
working**. The third indexed the baselines store, so the honest count is now **two**. The
correctness guarantees that argument leans on are both intact — one live claim per session, one
active lease per tab — and the rest of the case is untouched: **28 ms against 126 ms** of process
startup, **27 MB and 1 package against 325 MB and 129** of install weight, and a self-healing schema
stepper that fits a deployment with no deploy step. **The decision is weakened by one index, not
broken**, and editing the number quietly would have been the failure this document exists to
prevent.

### Every setting is an environment variable; the settings table is deleted

**Settled, and it reverses §13e's own settings ruling** — which was itself a rebuild of an earlier
argument, so this is the second time the question has moved. Recording the reversal with its reason
matters more than usual here, because the argument that produced the table is **still correct** and
will be raised again by anyone who reads it.

**What survives from §13e: several concurrent processes must agree on one tab budget**, or the
ceiling silently stops being a ceiling. That is a real correctness property and it is not being
waived. **What fails is the inference that it needs a table** — see the ruling immediately below,
which preserves the property with a one-row check.

**What removes the table's last reason is that it has no consumer.** The editing surface §13e named
was a configuration command; with no served surface at all (below), there is nothing to edit
settings *from*, no endpoint that writes them, and no reader that would prefer a stored value to an
environment one. A table nothing writes and nothing reads is a schema with a maintenance cost.

So: **every value has a working default, and a fresh install runs with nothing set.** A
`.env.example` documents every variable, its options and its defaults — the file being the
documentation surface a settings table was standing in for.

**Retention is deleted with it.** No retention setting, no sweep of capture files, no sweep of crop
files. The agent supplies the identifier of the capture it wants to diff against; **if that file is
missing, the service returns the full screenshot and explains why** rather than refusing. That is
the §13d instinct applied to storage: a caller mid-review is not stranded by an absence, it is told
what happened and handed the thing it can still use.

### The tab budget needs no table and no tool — an environment variable plus a one-row check

**Settled.** The budget is an environment variable. **The first process to open the store writes its
value in, and any later process whose environment disagrees refuses to start and says so.**

This is the whole of §13e's correctness property, bought without a settings table and without a
tool. The failure it prevents is specific and quiet: two processes running with different budgets do
not produce an error, they produce a ceiling that is whichever number the admitting process happened
to hold — so the bound stops being a bound while every process involved believes it is enforcing
one. A one-row check turns that into a startup refusal naming both values, which is the loudest
place it can possibly surface and the cheapest to fix.

**Lease lifetime deliberately gets no such check.** Disagreement there is milder in kind: processes
running different lifetimes reclaim at different times, which is **degraded behaviour rather than a
broken invariant** — no lease is double-issued and no capacity is lost, some things simply expire
sooner than their holder expected. A refusal to start is too heavy a response to that, so lifetime
is a plain environment variable. **The distinction to carry forward: a value that several processes
must agree on to keep an invariant gets the check; a value they merely ought to agree on for
consistent behaviour does not.**

### There is no served web surface; the operations view is a generated file

**Settled, and this closes §13b's reopened question rather than deferring it again.** The operations
view is **a self-contained HTML file, styling and behaviour inlined, generated by a command and
opened from disk by a person.** No server, no port, nothing left listening once the command exits.

**It is a snapshot, and it is labelled as one.** It does not refresh, it does not poll, and it
states the moment it describes. That property is the honest one for a document read from disk: a
page that looks live and is not is worse than a page that says plainly it is a photograph, because
only the second one tells a reader when to regenerate it.

Two things go with it, both deleted rather than relocated:

- **The settings-write endpoint**, which has no table left to write to.
- **The health endpoint**, which was an artefact of a process that stays up — something has to be
  askable *whether it is alive* only if it is supposed to be alive continuously. The doctor command
  already does that job in the shape this deployment actually has, by being run.

**It also moots the unauthenticated-off-machine question entirely.** Every option that question
weighed — bind to loopback only, require a token, put it behind something else — was a way of
deciding what a served surface may be reached by. Nothing is served, so nothing is reachable, and
the most sensitive question in the design closes by subtraction.

**At generation time the process is alive, and that is what makes the file worth anything.** Because
the command runs inside a live session, it can talk to the browsers, so it **reads each tab's
current address directly from the browser** instead of from any stored copy. That read is bounded by
a timeout, and **a browser that does not answer renders as unreachable rather than hanging the
generation** — the report degrades to a named gap, which is the behaviour §13e's rule about browser
round trips demands everywhere else.

### The stored page-address column is deleted

**Settled.** The store keeps no copy of what page a tab is on.

The column was **a cached copy of something the browser already knows**, and the ruling above shows
the cache never paid for itself: the only reader was the operations view, which generates while the
browser is reachable and can therefore ask the source. A cache read exclusively at moments when the
source is available is not a cache, it is a second version of the truth waiting to disagree with the
first.

Three consequences, and the middle one is the reason this is a decision rather than a tidy-up:

- **It removes the most sensitive column in the design.** A page address is the single field most
  likely to record where somebody actually went.
- **It makes the private browser trivially leak-free.** The clean-room browser's whole promise is
  that it leaves nothing behind, and a promise kept by *storing nothing* needs no guard, no test and
  no reviewer to notice when a later change quietly widens it. **Nothing stored is nothing to
  leak.**
- **It makes a clear-history command unnecessary.** A command to erase the record is only needed
  where there is a record.

### The tool surface is nine, plus a command-line-only snapshot generator

**Settled at nine agent-facing tools**, with the operations-view generator reachable from the
command line only — it is a thing a person runs, not a thing an agent calls, and putting it in the
tool list would spend schema residency (§3) on an operation no caller has a use for.

**Deleted, both for reasons that follow from earlier rulings:**

- **The separate comparison tool**, now an optional argument on capture. One fewer tool, and it
  removes the class of call that asks to compare something that was never captured.
- **The tab-close tool.** With a lease fixed at one tab (§13e), closing your tab left you holding a
  **lease that owned nothing** — a state the caller could reach by doing something perfectly
  reasonable, and which every capacity count then had to be correct about. §13f removes the state
  rather than guarding it: **a lease is a tab**, and the verb that ends one is release. §5's rule
  that a destructive operation keeps its own name is untouched; it simply has one fewer operation to
  govern.

**The tab-replace tool survives, for one named reason: a crashed tab.** That is the case navigation
cannot fix — a wedged or dead tab does not navigate — and it is why the operation is not merely a
worse spelling of navigate. Recording the reason matters because without it this reads as a
duplicate and gets proposed for deletion in the next round.

#### A viewport-resize capability is added, and measurement is what found it

**This is the round's clearest case of measurement correcting a design nobody had reason to doubt.**
The nine tools were reasoned about carefully and none of the reasoning was obviously wrong. The
count says otherwise.

**Measured across 2,007 session transcripts: 578 resize calls across 140 sessions** — **58% of every
session that used browser automation at all**, and the **sixth most-used verb**. Against that, the
surface as designed had **no path to it whatsoever.**

**It is not workaroundable, and that is the part that makes it a defect rather than an omission.**
Viewport size is context-scoped, so **evaluating an expression on the page cannot reach it** — the
escape hatch that absorbs so many missing capabilities is structurally incapable of absorbing this
one. The measured dominant loop is **resize → navigate → evaluate → screenshot, once per
breakpoint**, which means the surface as designed made **responsive review inexpressible.** Not
awkward: impossible.

So resize is added as an action on the general action tool, and the lesson is worth more than the
tool: **a design can be internally coherent, carefully argued, and missing the sixth most common
thing its users do.** Nothing in the reasoning would have surfaced it. Only the count did.

#### Dialog handling is added at 8 measured calls, for lease integrity rather than convenience

**Measured at 8 calls** — far below anything that would justify a tool on demand, and it is added
anyway, because the argument is not about frequency.

**An unhandled dialog blocks a tab, and a blocked tab burns the lease.** The tab is unusable, the
caller cannot make progress, and the capacity stays held until the lifetime expires — so a rare
event consumes a scarce resource for its full duration and the caller cannot explain why. Frequency
is the wrong axis for a capability whose absence damages the arbitration itself.

> **Add a capability at low measured usage when its absence costs the invariant rather than the
> caller's convenience.**

#### Measured and deliberately skipped, with the numbers

Recorded because a surface that lists only what it includes cannot be reviewed for what it omits.

| Capability | Measured calls in the scanned month | Call |
|---|---|---|
| Drag | **0** | Skipped |
| Drop | **0** | Skipped |
| Back-navigation | **0** | Skipped |

Zero is a strong result over 2,007 transcripts, and it is a very different claim from *we did not
think of it*. Should one of these arrive as a real request later, it arrives with this table to
argue against, which is the correct burden.

#### The read tool gains filtering, and the filter is free

**Settled: the accessibility snapshot by default; console, network and cookies by explicit opt-in.**

The property that makes this cheap rather than a trade is where the work happens. **Console and
network are continuously accumulated rather than fetched on request** — the service is watching
them regardless, because it holds the browser. So the filter is a **write-time** decision about what
enters the response, not a read-time decision about what to go and collect. **The cost of not asking
for something is zero**, and the cost of asking for it later is that it was already there. A filter
that saved collection work would be a trade-off worth arguing about; this one only saves residency
(§3), which is exactly the thing worth saving.

### The lease key stays explicit on every call

**Settled, and implicit or session-derived identity was considered and rejected.** Every call
carries its key.

**The deciding argument is delegation.** An orchestrator may want to hand **one specific subagent**
the key so that agent, and only that agent, can drive the tab. Implicit identity makes that either
**impossible** — the key is welded to whoever holds the session — or **automatic for every
subagent**, which grants it to all of them by default. Neither is wanted, and an explicit key gives
both behaviours by choosing who receives it.

**The key is not merely addressing; it is the ownership check.** That framing is what makes the
extra argument on every call worth its weight: it is not saying *which* lease, it is proving
*entitlement* to the lease, and a proof that the transport supplies invisibly is a proof nobody can
delegate or withhold.

Two pieces of supporting evidence, offered as support rather than as the reason:

- **The protocol forbids using sessions for authentication**, so deriving authority from a session
  identifier would be building the thing the specification tells implementers not to build.
- **Under a standard-input transport, ownership is carried by the operating-system process
  boundary** — which works, and **would not survive a move to a shared network-facing broker**. An
  explicit key survives that move unchanged; an implicit one has to be reinvented at exactly the
  moment the system got harder.

### Lease lifetime and queue-place lifetime are both ten minutes, deliberately equal

**Settled: ten minutes each. This reverses §13e's "they must not be equal" and the reopened-durations
note in §13a**, and it reverses them because **the argument that produced the asymmetry was
wrong**, not because the numbers were retuned.

**The false premise: "a queued caller has nothing to renew with."** It does. **Polling is renewing**
— the status call already renews, and asking whether anything has changed is precisely the work a
waiting caller has. The asymmetry rested on a waiter having no natural source of calls, and a waiter
that is waiting properly generates exactly one kind of call, continuously.

**And the cost runs the other way from the direction both earlier arguments assumed.** Under strict
first-in-first-out, **a queue place held longer blocks everyone behind it.** A generous queued
lifetime is therefore the *harsher* setting: it protects one distracted waiter by stalling every
caller behind it for the same duration. §13e read a longer queued lifetime as kindness. It is the
opposite, and equality is the setting that treats the queue as the shared resource it is.

Two additions make equality safe rather than merely defensible:

**Release must also release a queue place.** A queued caller that changes its mind has no exit
otherwise — it can only stop polling and wait out its own lifetime, blocking everything behind it
for the full duration while having already decided it does not want the tab. The verb that means *I
am done* has to mean it in both states.

**The queued response must carry a scheduling nudge**, naming a check-back time just under the
lifetime. This is a contract detail of the same kind §13e identified for *keep asking or lose your
place*, and it exists because of an observed behaviour worth stating plainly: **agents assume they
will wake themselves and then do not.** A caller told only *your place expires in ten minutes* will
agree, intend to return, and be gone. A caller told *check back in nine* has an instruction it can
act on immediately. The service knows the number; withholding it and expecting the caller to derive
it is how a fair queue produces unfair outcomes.

### The capture escalation reason is free text

**Settled: free text, not a fixed set of options.**

The behaviour is that the service **defaults to the lower resolution tier and tells the caller how
to escalate**, including that escalation requires a written reason. The default does the work (§13d)
and the message makes the escalation path discoverable to a caller that genuinely needs it.

**Free text because the resolution study needs to learn why callers escalate, and a fixed set cannot
teach it that.** A fixed set can only report which of the author's guesses each caller picked — its
entire output is a distribution over categories somebody invented before seeing any data, and the
one thing it can never surface is a reason nobody thought to list. The asymmetry decides it:
**free text can be classified into categories later, and a fixed set's discarded nuance cannot be
recovered.** Given a study whose purpose is to settle provisional numbers with evidence
(`MILESTONES.md` #34), throwing away the evidence at collection time is the one irreversible
mistake available.

### One image endpoint, one return shape

**Settled: an image request always returns an image the same way.** Whether what comes back is a
full capture or a diff depends only on whether a comparison identifier was passed.

**Rejected: returning crops inline under a size cap.** It sounds safe — a small crop is cheap, so
inline it — and the flaw is that **you cannot know a diff is small.** A change to a shared component
changes every view that uses it, so the diff of a one-line change is the whole page, and the size
cap is discovered at the worst possible moment: after the work is done, on the results that matter
most. A conditional return shape also makes every caller handle two cases forever, to save a path
lookup on the cases that were cheap anyway.

One shape, one endpoint, no conditional.

---

## 13g. Two intermittent test failures, diagnosed (2026-08-26)

`MILESTONES.md` #72. Two failures had each been sighted **once**, during unrelated builds, and
neither could be reproduced by repeating the failing case on its own. Both were therefore at risk of
being attributed to whatever change happened to be in front of them. They turned out to have
**nothing in common except the conditions that expose them**, and one of the two is a defect on a
shipped route rather than a test fault.

### They do not share a cause; they share a shape

The row asked whether the two shared a cause and whether that cause was shared temporary state
between cases. The answer to both halves is **no**, and the second half is worth stating plainly
because it was the leading theory: **no state is shared between cases.** The conformance runner
builds a fresh subject with its own temporary directory and its own store per case-and-route pair,
and a subject's live-claim count was measured at zero at birth. Every temporary directory in the
test tree comes from `mkdtempSync`, so no two runs can collide on a path. Nothing under `src/`
writes to `process.env`, and nothing binds a fixed port.

What they do share is that **`node --test` runs test files in separate child processes,
concurrently**, up to the machine's processor count. That is what makes both failures load-dependent,
and it is the reason repeating a single case never reproduced either: running one case alone removes
the ~30 concurrent peers that create the conditions. **A single-case loop is the one probe that
cannot find either of these**, which is worth remembering, because it is the probe both earlier
investigations reached for.

### The browser suite: a teardown that could not wait

`tests/browser/sign-in-evidence.test.ts` removed its profile directory with
`fs.rmSync(root, { recursive: true, force: true })` in a `finally`. `force` suppresses `ENOENT` and
nothing else, so a handle the operating system has not finished releasing surfaces as `EPERM`.
Thrown from a `finally`, that error is attributed by `node --test` to the **file** rather than to any
test, which is why the sighting showed every assertion passing and the file failing.

Measured: launch a persistent context, send `Browser.close`, remove the root immediately. Bare
`rmSync` failed **5 times in 5**; the repository's own `removeDirectory` helper failed **0 times in
5** over the same race in the same loop. The bare arm is the control that shows the race was present
on every trial. Under artificial processor contention the unfixed test failed **13 runs out of 13**.

The fix is to use the retrying helper that already existed for exactly this — `removeDirectory`,
whose own header documents this failure mode, as does `service-subject.ts`. **The three-second wait
before it is deliberately left alone**: that wait exists so the signed-in assertion can read a
flushed cookie store, which is a different requirement from removing a directory.

### The conformance suite: a lease key that began with two dashes

This one is a **real defect on the command-line route**, not a test fault, and it would have reached
users.

A lease key is 32 random bytes rendered as base64url, and **the base64url alphabet contains `-`**.
So about **one key in 6,250** begins with `--` (measured: 32 in 200,000). The command line's parser
decided that an option was a boolean whenever the following word started with `--`. A key of that
shape was therefore read as the next option: `lease_key` arrived as `true`, the key never reached the
service, and the caller was refused for a **missing key** while holding a perfectly good one, with
nothing in the message pointing at the cause.

It was caught by instrumenting the runner to print the refusal's rule and then running the
conformance suite 25 rounds of 16 concurrent processes: two hits, both `key_missing` / `key.present`,
and both seed keys began with `--`.

Two consequences worth recording:

- **It explains why the failure never named a consistent case.** The seed mints a fresh key per
  case-and-route pair, so the case that fails is whichever pair happened to draw an unlucky key —
  observed on `read`, on `evaluate`, and on `tab_replace` across different runs. A reader looking for
  the bug in the failing case was looking in the wrong place every time.
- **The tool surface is immune**, because it carries JSON rather than a word list, and this was
  verified rather than assumed. That asymmetry is the parity suite doing its job: the same input
  reached the same service through two doors and only one door mangled it.

The parser now decides "is the next word an option?" by **shape rather than by the leading dashes**:
an option's name is lower-case letters, digits and hyphens, which every option this command line has
satisfies and no base64url key does. Two real flags in a row still parse as two booleans.

### The finding that named no rule

A contributing cause deserves its own note, because it is what made the conformance failure resist
two investigations. The runner's `outcome-mismatch` finding recorded only *"expected accepted, got
refused"* — it discarded the refusal's code and rule one line before reporting them. The rule name
was the entire diagnosis. It is now carried in the finding, so the next occurrence names its own
cause.

## 13h. The handshake: hand-rolled, not imported (2026-08-31)

The tool surface had ten tools, a conformance suite proving each of them behaves identically to its
command-line twin, and **no way for any client to reach a single one of them.** `protocol.ts`
declared exactly two methods — `tools/list` and `tools/call` — over bare JSON objects, one per line.
A Model Context Protocol client opens with `initialize`, waits for the server's `protocolVersion`,
`capabilities` and `serverInfo`, sends `notifications/initialized`, and only then asks what tools
exist. Against that surface the first message came back `method_not_found` and the client hung up.

The defect is worth naming precisely, because it is a shape that recurs: **every layer was tested and
the composition was not.** Nothing was broken. The tools worked, the framing worked, the refusals
were correct on both routes, and the parity claim held. What did not exist was the doorway, and no
test could have failed because no test spoke as a client — the conformance driver and the spawned
smoke subset both open with `tools/list`, which is the second thing a client says, not the first.

> **A surface tested only by callers who know its conventions is not tested as a surface.** The
> question that would have caught this is not "does each method work" but "what does the first
> message a stranger sends get back".

### The dependency question, decided rather than defaulted

The real choice was whether to adopt `@modelcontextprotocol/sdk` and let it own the handshake, or to
write it out here. **Settled: hand-rolled**, and the argument for the other side is strong enough to
record properly rather than dismiss.

**What the SDK would have bought** is the thing that actually matters here: the specification moves,
and a maintained client library moves with it. Spec drift is a class of bug this repository is now
exposed to and has no instrument for — nothing in the test suite can notice that a revision published
next year changed what `initialize` must return. That is a real, permanent cost and it is accepted
with open eyes.

**What decided it against** was three things, in order of weight:

1. **The dependency would not have been small.** The SDK brings a server abstraction, a transport
   abstraction and a registration model, and adopting it means the session loop, the framing and the
   dispatch all become its rather than this repository's. That is not adding a dependency; it is
   handing over the surface. This service has **four runtime dependencies**, each doing something
   genuinely hard — a native SQLite binding, a browser driver, an image decoder, a pixel comparison.
   A protocol envelope is not in that category.
2. **The thing being imported is a documented wire format, and the subset used is small.** What was
   missing is one request, one notification, an envelope with four fields and a version comparison.
   It came to roughly a hundred lines including the reasoning. A framework earning its place has to
   do more than that.
3. **The existing refusal taxonomy would have been the price.** See below — this is the part that
   would have been quietly lost.

The honest summary: **the SDK is the better answer for a service that expects to track the
specification closely, and the worse answer for one that implements a small fixed subset and wants to
keep its own error semantics.** This is the second kind. If that stops being true — if the surface
grows resources, prompts, sampling or server-initiated messages — the balance flips, and this entry
should be read as the thing to overturn rather than as settled forever.

### Two code spaces, because flattening one would have cost a real distinction

JSON-RPC requires numeric error codes from a small fixed set. This surface already had a vocabulary:
`method_not_found`, `tool_not_found`, `malformed_call`, `malformed_message`, `unexpected_failure`.
Those are not decoration — `SCHEMA.md` names `unexpected_failure` when describing what a caller sees
if a constraint is reached by a path that should have refused earlier, and two build checks read
these names to distinguish a structured refusal from a crash.

Mapping them onto five integers is many-to-one and lossy: `method_not_found` and `tool_not_found`
both become `-32601`, and they are genuinely different facts about what the caller did wrong.

**Settled: both travel.** The numeric code goes in `error.code` where the transport requires it, and
this surface's own name goes in `error.data.code`, which is the field JSON-RPC reserves for exactly
this. A generic client reads the integer and behaves correctly. A caller that knows this service
reads the name and keeps every distinction it had before. Nothing was flattened, and the mapping is
one function rather than a rewrite.

This is the same principle §5.6 already holds elsewhere: **a refusal is the service working, and a
caller that cannot tell a typo from a capacity refusal will retry the one and give up on the other.**
Collapsing the taxonomy to satisfy a transport would have taken that distinction away from every
caller on this route to buy nothing.

### The notification is the part most likely to be got wrong

`notifications/initialized` has no identifier, and a message with no identifier **must not be
answered**. A surface that treats it as a request with a missing field will either reject it as
malformed or — worse — invent an identifier and reply, which a strict client is entitled to read as a
broken stream.

So the absence of the identifier is decoded as a *kind* rather than as a defect, and the type
carrying it **cannot express an identifier at all**. That is deliberate: the failure mode is
answering one by accident, and a type that has no field to answer to cannot do it accidentally. The
test asserting this counts messages in against messages out — four in, three out — because the
absence of a response is the whole claim and it is not observable any other way.

### Version negotiation answers; it does not refuse

A client asking for a revision this surface does not implement is told which revision it does speak,
and decides for itself whether to go on. **That is a negotiation rather than a rejection**, and it is
what the specification asks for. The alternative — refusing an unfamiliar version string — would
break this surface on the next revision of the specification rather than on anything wrong with the
client, which is a failure mode that arrives on somebody else's release schedule.

`SUPPORTED_PROTOCOL_VERSIONS` is a list of revisions this surface has actually been made to speak,
newest first. A revision is added to it when that is true and not before: the point of the list is
that it is a claim.

### What is still owed

**The version in `serverInfo` is the literal `0.0.0`**, and it is a literal rather than a read of
`package.json` because that file says `"version": "0.0.0"` and `"private": true` — reading it would
report a value meaning *unset* as though it were a release. The packaging question behind that
(whether this is ever published, given `README.md`'s position that installation is the whole of
deployment) is untouched here and is recorded in §14 rather than decided in passing.

## 13i. Named browsers — two recorded decisions overturned (2026-08-31)

Two rulings here, and both **overturn decisions this document argued for and defended**. They are
written as reversals rather than as refinements, because each overturns a sentence that was meant
to settle its question permanently, and a reversal presented as a clarification is a reversal nobody
can audit.

The reading conventions from §13e and §13f carry forward unchanged. **The earlier text keeps its
place and gains a dated banner**; nothing above is deleted. What is unusual about this round is that
neither reversal rests on new measurement contradicting old measurement — the measurements
underneath §6 are all still true. **What changed is that a condition §6 named out loud has been
met.**

### The shape of the change, before either argument

Configuration gains two variables:

```
BROKER_REGULAR_BROWSERS=regular          # comma-separated names, at most 3
BROKER_PRIVATE_BROWSERS=private          # comma-separated names, at most 3
```

**Two lists split by kind, rather than one list with a per-entry private flag.** This removes the
per-entry attribute entirely, which is what makes it satisfy §1.2's own reasoning rather than
bending it: *"No `persistent` flag. Whether a browser uses a persistent profile is a property of
which browser it is… A column would let the row disagree with the word in it."* Which list a name is
written in **is** its kind, so there is nothing for a name and its kind to disagree about, and
nothing needs encoding to carry.

**This is not the parser §6.1 declines to buy.** §6.1 asks for *"plain strings and enums, nothing
nested, nothing needing a parser"*. A comma-separated list of names cannot nest, has no quoting and
no escaping, and has no syntax error available to it: every token either is a legal name or is not,
which is the check a single enum runs, run once per token. Splitting on a comma is a different
object from a grammar.

**One engine per kind, never per browser**, for the same reason there is no per-entry private flag:
an engine per entry puts the attribute back on the entry.

A lease resolves in three forms, and the first is new:

| Caller states | Gets |
|---|---|
| nothing | the first entry of `BROKER_REGULAR_BROWSERS` |
| `regular` / `private` | the first entry of that kind |
| a configured name | that browser exactly |

**Four configurations refuse the spawn, each naming the offending entry:** a duplicate within one
list, the same name in both lists, more names than the cap, and an unrecognised engine. The
authority is §6.3's own table — *"refuse to start, naming the variable and what was expected. Not
the default silently: a caller that set a value and got the default would be running a configuration
it did not choose and has no way to notice."* This costs nothing at runtime: configuration is read
once on the way in, before any browser exists or any lease is held.

**A name in both lists is refused rather than resolved**, because the name is the lease-time key, so
a name written in both kinds has no single answer to *which browser is this*.

### Reversal one: the fixed pair becomes a bounded list per kind

> **What is overturned.** §6's *"Exactly two browsers, no exceptions, ever"*, and §6's **"Rejected:
> a library of purpose-named profiles"** with its consequence *"There is no profiles table and no
> profile registry — adding one would turn a fixed two-row fact into an unbounded collection."*
> §13a's "No profiles table" restates the same ruling and is overturned with it.

**This is the thing §6 rejected, and it is argued on those terms.** It is not a relaxation of §1.2's
table, and presenting it as one would be the politer name §6 warned about.

The original ruling stood on two supports. They did not fare the same way, and separating them is
the whole of the argument:

| The original argument | What became of it |
|---|---|
| *"Sequential execution already solves it — the escape hatch buys parallelism, not capability."* | **True, and it does not answer the requirement.** Capability was never the question. The requirement is **six concurrent stateful browsers**, and that figure is a high-water mark taken from real use rather than a round number. Parallelism *is* the requirement, so an argument that concedes parallelism concedes the point |
| *"A capability held open in advance, on the chance it might be wanted, is a surface with no caller. If a case genuinely arises, it is a decision to take then, with the real requirement in front of it rather than an imagined one."* | **This is the support that gave way, and it gave way exactly as it said it would.** It is not an argument that the capability is wrong; it is an instruction about *when* to take the decision, and it names its own condition — a case genuinely arising, with a real requirement in front of it. That condition is met |

**What is not claimed, because §6's technical reasoning is untouched.** One persistent browser
really does hold many sign-ins at once — that is what a shared cookie jar is — and a purpose-named
profile really is a purpose-named tab. Both statements are true and neither is argued with here.
**They are true of the single-identity case.** The case §6 explicitly declines to cover, in the same
paragraph, is **two identities at once**, and that is the only thing being bought. Nothing in this
ruling suggests §6 was wrong about the case it was about.

**What keeps §6's real fear away is the bound, and it has to be the bound rather than good
intentions.** §6's sharpest sentence is the one owed an answer: *"'Exactly two, except when someone
asks' is the same thing as 'as many as are asked for', with a politer name and a delay before anyone
notices."* That is a description of an **on-demand escape hatch**, and it is exactly right about
one. A bounded list is a different object:

- **Nothing mints a browser on request.** There is no call that creates one and no argument on any
  tool that widens the set. A browser exists because configuration named it before the process
  started.
- **The cap cannot be moved at request time.** It is a constant in `src/config/environment.ts`, read
  once on the way in, and a list over it refuses the spawn and names the entries.
- **The property §6 was defending survives verbatim: process count is bounded by configuration, not
  by how many callers connect.** That sentence is still true. What changes is that the bound is a
  small number somebody sets rather than the literal two.

**Given up, stated plainly rather than softened.** *"Exactly two browsers, no exceptions, ever"*
**stops being true.** It is rewritten rather than reinterpreted, because there is no reading of
"exactly two, ever" that accommodates six, and pretending otherwise would leave this document
asserting something the code contradicts. §6 keeps its text and gains a banner saying so.

**Also given up, and it is what that sentence was really protecting:** a reader could know the
process count from this document without consulting a configuration. That was worth something and it
is genuinely gone. What stands in its stead is a bound readable in one line of `.env.example`, and a
refusal that fires before anything launches.

#### The cap is three per list, and per-list rather than a shared total

**Six browsers worst case**, sized to an observed high-water mark of six concurrent stateful
browsers rather than picked round.

**Per-list rather than one total, deliberately.** The two kinds are not interchangeable. A shared
total of six could be spent entirely on signed-in browsers, leaving **no clean-room browser at all**
— and clean-room is the one that cannot be substituted for, because a signed-in browser cannot show
what a page does for somebody who has never been there. A cap per list keeps both kinds reachable.
The memory concern that would have argued for a single total is answered by six being small enough
either way.

#### Rows are created on first use, not from configuration at startup

> **Corrected 2026-08-31, before this shipped.** This section first said *on first launch*, which is
> where the reasoning below lands if you follow it from the configuration end. It is not what the
> code does, and it could not be: `claims.browser_id` carries a foreign key to `browsers (id)`, so a
> claim naming a configured-but-never-launched browser fails as a raw constraint violation — invisible
> under the default pair, and appearing the moment anybody configures a third. **The row is therefore
> created at claim time, inside the arbitration transaction that is already open.** The argument below
> is unchanged and still the reason; only the moment moved, from launch to the first use of either
> kind. Recorded rather than quietly amended, because a ruling that describes an unbuilt mechanism is
> worse than one that was never written down: the next reader consults it and finds it confirms them.

**A browser's row appears when that browser is first used.** Nothing seeds rows from the
configured lists.

Seeding from configuration on the way in was considered, and it is wrong here for a reason worth
recording: **two processes on one machine may hold different configurations**, so a process that
seeded from its own environment would write its own beliefs into a store the other one shares.
Creating a row on first launch means a row exists only for a browser somebody actually started,
which is a fact both processes can agree about because it happened.

**This needs no new arbitration.** §1.2a already resolves the launch race through the same
transaction that arbitrates claims — *"one row, one winner"* — so row creation is serialised by a
mechanism that exists. Creating the row at claim time sits **inside that same transaction**, which is
why moving the moment costs nothing: the insert inherits the serialisation rather than needing its
own, and the configured lists are validated before it, so a name nobody configured never reaches the
insert at all.

#### The browser list is not given the tab budget's stored-agreement row

§1.10's rule is that **a value several processes must *agree* on gets the row; a value they merely
each *use* does not.** The browser list is the second kind, and the test is what each disagreement
actually does:

- **A process holding a stale configuration asks for a browser this one does not have** → refused,
  by name.
- **A process arbitrating capacity** → the budget is one total, and it is already protected by its
  own row.
- **One process launches a browser another has never heard of** → the other never touches it. §1.2:
  the service *"acts on processes recorded here and on nothing else."*

Every disagreement is a **nameable refusal rather than a silently broken invariant.** That is the
`BROKER_LEASE_SECONDS` category, not the budget's. The budget needed its row because a disagreement
there is *undetectable*: each process stays internally consistent while the ceiling quietly stops
being a ceiling. Nothing here has that shape.

### Reversal two: `browser` becomes optional, and unstated means signed-in

> **What is overturned.** `SCHEMA.md` §3.2's *"No default, deliberately. Defaulting to private would
> silently give clean-room behaviour to a caller that needed a sign-in; defaulting to regular would
> put unnecessary work on the profile that has something to lose."*

**The original treats the two wrong guesses as symmetric. They are not, and that is the whole
argument.**

- **Defaulting to clean-room when a sign-in was needed produces a login redirect** — a wrong page
  that looks like a right page. It surfaces later, somewhere else, as somebody reading a screenshot
  of a login form and wondering why.
- **Defaulting to signed-in when clean-room was needed produces a personalised page** — also wrong,
  and **it is the page most callers were asking for**. It is wrong visibly, in the place the caller
  is already looking.

A default cannot avoid being wrong sometimes. What it can choose is which wrongness it buys, and one
of these two is recoverable by the person reading the result.

**The design's own measurement points the same way.** §1.2 records **25 sessions that hand-seeded
authentication tokens into an isolated browser while the signed-in browser sat unused** — 25 callers
who wanted signed-in behaviour and did not find it. **No population was measured wanting a
stranger's view and accidentally receiving an identity.** The asymmetry in the failure modes and the
asymmetry in the measured demand point the same way, which is the strongest form this argument comes
in.

It also matches what a person already believes about browsers: **you get your ordinary window unless
you deliberately open a private one.** A design whose default contradicts that spends caller
attention teaching something they will keep forgetting.

**What must survive, and it becomes more load-bearing rather than less: the shared-cookie-jar
caveat.** Tabs in one browser share its jar, so concurrent callers there are clean-room relative to
other browsers and **not to each other**. A default routes *more* traffic into the signed-in
browser, which is precisely the condition the caveat describes. §3.2 already names where it has to
live — the tool's description text, *"the only place a calling agent reliably reads"* — and that
text is rewritten around the default rather than merely kept.

**There is a second reason that text carries more weight now, and it is easy to miss:** a caller
that states nothing **never sees the unknown-browser refusal**, so the refusal stops being a surface
that can reach it at all. For a defaulting caller the description is not one of two places the
guidance lives. It is the only one.

**Given up:** a caller can hold a lease on the signed-in browser without ever having typed the word.
That is the cost of a default and it is real. The argument is not that it does not happen — it is
that the other failure is worse, and the measurement says it is also commoner.

### The engine choice: there is none, and that is the decision

**Every browser launches the automation library's own Chromium**, which a machine fetches once.
Configuration names browsers; it does not name engines. A caller choosing `regular` or `checkout` is
choosing an identity and a profile directory, never a different binary.

**Per-engine executable resolution is considered and declined.** Chrome, Brave and Edge are all
Chromium over the same remote-debugging protocol, so choosing between them is choosing a binary path
— and `src/browser/real.ts` takes an injectable one, which is why the hook half always looks cheap.
The expensive half is the rest of it: executable discovery per engine on three operating systems,
per-engine discovery-record locations, per-engine doctor checks, and a decision about what a named
engine does when it is absent from the machine. That work is separable from what is actually wanted,
which is **more addressable identities** — and that want is met by the configured browser **lists**,
which are keyed on browser names. No caller has asked to name an engine.

**An engine setting is the surface-with-no-caller §6 warns against, and there is a sharper reason to
decline it than cost.** A name that is accepted, validated against a set of words, and then reaches
no launch is worse than an absent setting: the validation is itself evidence that the setting works,
so somebody sets it, is refused for a typo, concludes the mechanism is live, and believes their
browser is Edge. `scripts/check-argument-reachability.mjs` exists to fail the build on exactly that
shape, across both the tool surface and configuration, and it takes no waiver for it.

**What it would cost if the want ever arrives is worth recording, because it is not the cheap half it
looks.** One driver is built per process while the executable is resolved per launch, so honouring a
signed-in and a clean-room engine separately needs either a driver per kind or the engine moved to
launch time. Wiring only the clean-room half is *more* expensive than the signed-in one, not less.

**One caveat that is NOT a reason, and has been wrong twice:** an engine cannot sign anyone out or
move a profile. Discovery joins the profile root to the **browser name**
(`src/browser/discovery.ts`). If resolution is ever built, the real question is whether a profile
written by one Chromium build is readable by another — a different question, and one that only
arises once resolution exists.

**If resolution is built, the fallback must not be silent.** A named engine that cannot be found and
quietly launches Chromium instead is the same defect as a setting nothing reads: the caller is told
nothing and believes something false. Refuse at startup naming the engine and the machine, which is
what §6.3 already requires of every other configuration refusal.

> **↻ REVERSED IN PART (2026-09-16). The premise above is false, and it was the load-bearing one.**
>
> Everything above stays on the page because most of it still holds and because the reversal is only
> legible next to it. What changed is one sentence: **"No caller has asked to name an engine."** A
> caller has now asked — Ope, explicitly as a product capability, and explicitly *not* as
> bot-detection or evasion (an earlier framing that reached this topic through a blocked retailer is
> retired). The stated reasons are enterprise and managed browsers, using the browser a machine
> already has, reusing profiles and extensions, and not fetching ~150MB per machine.
>
> A decision resting on *nobody wants this* does not survive somebody wanting it. So the want is
> served — and the cost argument, which was the other half and is still correct, is what decides
> **how**.
>
> **What is now built: a literal path per configured browser.** `BROKER_BROWSER_<NAME>_PATH`, keyed
> on the browser names that already exist. A path skips every expensive thing the paragraphs above
> priced: there is no discovery, no per-engine record location, no per-engine doctor check, and no
> question about what a named engine does when it is absent from the machine — because the caller
> names a file and the file is either there or it is not.
>
> **What is still declined, unchanged and for the reasons above:** per-operating-system executable
> **discovery**, and engine names as a **vocabulary** (`'chrome' | 'brave' | 'msedge'`). The
> vocabulary is the part that was deleted in #87 and it stays deleted. A path covers Island, Arc,
> Vivaldi and a build nobody here has heard of; an enumeration covers whichever names somebody
> thought of, and validates them into looking live.
>
> **The pre-condition this section set for its own reopening was met rather than waived.** "If
> resolution is built, the fallback must not be silent" is implemented as the refusal in
> `src/config/environment.ts`: a configured path with no file at it stops the service at startup,
> naming the variable *and* the path it tried, and says in the same sentence that it is not falling
> back to the bundled build. That is the whole point of the row — the silent fallback is the defect,
> not the missing feature.
>
> **The caveat above that was "wrong twice" was wrong a third time, and this is the correction.** It
> says an engine "cannot sign anyone out or move a profile", and asks whether a profile written by
> one Chromium build is readable by another as a question for later. Later arrived, and the answer is
> that it is **not** safe in two directions. `Local State` holds an `os_crypt.encrypted_key` the
> operating system binds to the installing application, so a different vendor's build opens the
> profile, runs normally, and **cannot decrypt the cookie store** — which presents as a silent
> sign-out of the shared signed-in profile. And an older build opening a newer profile shows a modal
> dialog and never opens a debugging endpoint at all. So an engine *can* sign someone out, by exactly
> the route the caveat said was not available. Both are refused before the spawn, from Chromium's own
> `Last Version` and `Last Browser` markers — read, never written, because
> `src/browser/discovery.ts` already settled that a record kept anywhere else is a second place the
> truth lives.
>
> **One limit, recorded rather than implied:** `Last Browser` is confirmed written on Windows. Where
> it is absent the marker reads as absent, and absent proceeds — so on macOS and Linux the swap guard
> degrades to nothing rather than to something wrong, and `.env.example` says so.

> **Per-*browser* doctor coverage is a different question, and it is built (2026-09-01).** The
> paragraph above declines per-**engine** checks and that still stands. It should not be read as
> also declining to report on every configured **browser**: this change shipped with `doctor`
> iterating the fixed pair, so an installation naming a third browser got a health report that was
> **silently** partial — no line said which browsers went unexamined. The doctor now walks
> `regularBrowsers` then `privateBrowsers`, in configured order.
>
> **The cap a reader will actually meet is three per kind, six in total**, enforced by
> `environment.ts` — which refuses at startup naming the variable, rather than truncating. The
> doctor's contract is unchanged by this: several failures still report the **lowest** code, and a
> browser nobody probed still reports unevaluated and **does not move the exit code**, so
> configuring a browser can never fail a run merely by existing.

### Explicitly unchanged: the tab budget

**One counter across all browsers, default 15.** Per-browser caps stay rejected — *"they look like
fairness and are actually two budgets, each of which can be exhausted while the machine is idle."*
The scarce thing is renderer processes, and a renderer costs the same in any browser. `requested` is
always 1, so the budget, the pool bound and the count of live claims remain the same integer. Keeper
tabs stay uncounted.

**Fifteen tabs across six browsers is the same tab memory as fifteen across two, so a variable
browser count does not disturb this.** An earlier claim that a variable browser list "breaks the tab
budget" was wrong, and it is **withdrawn** rather than quietly dropped.

**But the memory figure is said out loud in `.env.example`, because the budget does not bound it.**
The budget counts *tabs*, and each browser costs a process **before any tab exists**. So
`BROKER_TAB_BUDGET=15` with six browsers is six browser processes, plus up to fifteen tabs, plus six
uncounted keeper tabs. Somebody setting all six should meet that number before they meet the
consequences of it — and the budget will not tell them, because it is doing its job, and its job is
tabs.


## 13j. Signing in on demand — the mechanism that was built and left unreachable

One ruling, and it is unusual for this document in that **it overturns nothing.** Every decision
below is consistent with §5.5.1 as written; what changed is that a capability the design already
had turned out to have no door on the side callers stand.

### The thing that was wrong, stated as the measurement

§5.5.1 built a complete sign-in state machine. A browser moves to `signing-in`, callers are refused
with a retry hint, queued callers keep their places and their timers, and a sign-in whose owning
process died is recoverable. All of it works.

**None of it is reachable by an agent.** The two operations behind it are called by `broker login`,
which is a command a person types. The tools contain nothing that moves a browser into `signing-in`.
So a caller that navigated somewhere and got a login form had exactly two moves available: **abandon
the task, or fabricate a session.**

**§1.2 measured which one they took.** Over one month, **25 sessions hand-seeded authentication
tokens into an isolated browser while the signed-in browser sat unused** — reaching for arbitrary
code execution to manufacture a signed-in session, with a real one sitting there.

§13i reads that measurement as a browser-choice failure and answers it with a default. **That
reading is right and it is not the whole of it.** A caller that chose the signed-in browser
correctly and *still* hit a login wall — because the profile's session had expired, or that
particular site had never been signed into — was in exactly the same position, and had exactly the
same two moves. Guidance tells a caller which browser to pick. It does nothing for one that picked
correctly and still needs a human.

**What none of those 25 sessions could do was ask.** There was nobody to ask and no call to ask
with, and a person was very often sitting right there.

### Ruling one: an eleventh and twelfth tool, not an argument on an existing one

The alternative considered seriously was a flag — `browser_navigate` with `on_login_wall: 'ask'`, or
an `action` on `browser_act`. It is rejected, and **this document's own §3.1 supplies the test**:

> *A destructive operation keeps its own name; a non-destructive one may be an argument on another.*
> The earlier wording implied the rule was about collapsing, and it is about consequences.

Asking for a sign-in **takes a shared browser away from every other caller on the machine**. That is
the most consequential thing available on this surface — more so than closing your own tab, which
§3.13 names as the previous ceiling. Folding it under a parameter is precisely how *"a rule matching
on the operation's name becomes invisible"*: the ledger would record a navigate, the parity suite
would drive a navigate, and an operator asking *when did somebody take the browser* would have
nothing to grep for.

**Two names rather than one, for the same reason.** Finishing is also a state change every other
caller can observe — it is the moment the browser comes back — so it is `browser_sign_in_done`
rather than a `done: true` argument on the first. A single tool with a flag would hide the exact
transition somebody reading the ledger is looking for.

*Amended when the tool surface was folded:* the agent-facing tool is now one, `browser_sign_in` with
`action: "request" | "done"`, but the **operations stay two** — the tool layer maps the action to
`sign_in` or `sign_in_done` and strips it — so the ledger and every rule keyed on the operation name
still see the transition. The reasoning above is about the operation, and it still holds.

**What this costs, stated rather than implied away.** §3.1 opens with *"surface area is a standing
tax"*, and this is a 20% increase in the tool list — two descriptions in every connected session's
context on every turn, forever, whether or not anybody signs in. That is a real and permanent cost
and it is not waved away by the feature being good. It is accepted because the measurement is
specific: 25 sessions in a month took a worse path, and **the description text is the only surface
that can reach a caller who does not know to ask** — a caller stuck at a login wall never makes the
call that a refusal could correct.

### Ruling two: the requesting lease is exempted, and it alone

This is the part with no prior art, and the part most likely to be got wrong.

§5.5.1's first step refuses a sign-in **while any live lease holds a tab on that browser**, and the
reason is exact: *"doing that underneath a caller's work would corrupt it. That refusal is why
signing in is a service operation."*

**The requesting caller is such a lease.** It is holding the very tab sitting on the login page —
that is the point, since the person has to sign in where the work already is. So an agent calling
`begin_sign_in` is refused by its own request, every time, naming itself as the obstacle. The
refusal is not wrong; it is answering a question about a different situation.

**So the exemption is exactly one lease wide.** Every other live lease still refuses. The corruption
§5.5.1 protects against is real for all of them and is not real for the one whose work the sign-in
is for.

**Rejected: a flag on the browser meaning "this one was requested, skip the check."** It is the
obvious implementation and it exempts *all* of them — a second caller working in another tab would
have its page driven out from under it by a person who was told the window was free. The asking
lease's identifier goes into the row instead, so the exemption is a comparison against one value
rather than a mode the browser is in.

**Rejected: sharing the holder query between the two operations with an "except this one"
parameter.** The query is written out twice, which is duplication and is deliberate. A shared helper
taking an exemption argument makes the exemption look like a parameter *of the original rule* — and
the original must keep refusing every live lease without exception, because a person typing `broker
login` holds no lease and is exempt from nothing. Two callers, two questions, two queries.

### Ruling three: the wait is bounded, and §5.5.1's "no expiry" is not overturned

§5.5.1 says a sign-in has no expiry: *"a person takes as long as they take, and a timeout would end
a sign-in that was going fine."* **That is upheld, and it does not transfer**, because of what is on
the other end of each.

| | `broker login` | A requested sign-in |
|---|---|---|
| Who is waiting | a person, at the keyboard | nobody on this machine |
| What holds it | a **process**, blocked | a **deadline** |
| How it recovers | ask whether the process is running (§5.5.1, step eight) | the deadline passes |

`broker login` blocks a process on a person who is sitting there, and that process is the evidence
somebody is still present — which is exactly what makes an abandoned one recoverable. **A requested
sign-in has no such process.** The service returns immediately; the request is relayed onward by the
calling agent to a person who may be in another room, may not read it for an hour, and may never
read it at all. **Nothing on this host can be asked whether they are coming.**

Left unbounded, one unanswered request holds the browser against every other caller **forever** —
which is the same unrecoverable state the owner column was added to remove, arriving through a door
that column cannot watch.

**So the deadline is the evidence-substitute: no process to interrogate, so a number instead.**

**Fifteen minutes, and the number is relative rather than round.** It is the lease lifetime plus a
margin. The requesting caller survives the wait by polling, and polling renews — so a deadline
*shorter* than a lease would let the request lapse while the caller that made it was still healthy
and still waiting, which is the confusing failure: told to keep waiting by its own live lease and
told the request is gone by the browser. Longer than the lease, the caller notices its own expiry
first, which is a failure it can explain.

**What the number is not:** a claim about how quickly people answer. It is not tuned to human
behaviour at all, and it should not be defended as though it were. It bounds **what one unanswered
request costs everybody else**, and the cost of erring generously is a browser nobody can use.

**A lapse costs the request and not the work**, which is the property that makes the bound
acceptable. The lease and the tab are untouched; the caller finds out by being refused when it tries
to finish, and the refusal says to look at the page and ask again.

**Rejected: no bound, matching §5.5.1 exactly.** It is the consistent-looking answer and it
reinstates the unrecoverable browser. The two situations differ in the one respect the original rule
depended on, so copying the rule copies the words and not the reasoning.

**Rejected: ending the caller's lease when the request lapses.** Symmetrical, and wrong in the way
that matters most: a caller that lost its work by asking for help is a caller that never asks again,
and not asking is the entire failure being fixed.

**Rejected: a caller-settable deadline.** The argument exists and is **clamped, never widened** — a
caller may ask for less time and may not ask for more. A bound a caller can raise is not a bound; it
is a default, and the first caller to pass a large number reinstates the state above. Clamping
rather than refusing is the one place this departs from §6.3's *"refuse, never silently default"*,
and the distinction is that §6.3 governs **configuration** — a value an operator set and would
otherwise never learn was ignored — while this is a per-call argument whose effective value comes
back on the very same response, in the field the caller reads to know when to stop waiting.

### What is given up

**A person can now be interrupted by an agent.** Before this, every sign-in began with a human
deciding to type a command. That was worth something — nothing could ask for attention — and it is
genuinely gone. What stands in its place is that the alternative was measured: the callers who could
not ask did not wait politely, they **fabricated sessions**, which is worse in every direction
including the one this property was protecting.

**And the tool surface is 20% larger, permanently.** §3.1's standing tax, paid on every turn of
every session forever, for a capability most sessions never use. Named here rather than discovered
later by somebody counting tokens and wondering what happened.

---

## 13k. The collision path's premise was false, and the rule built on it was right anyway (2026-09-01)

A documentation-versus-reality gap in the one path in this codebase where getting it wrong destroys
somebody else's signed-in browser. **The premise was false, the conclusion it supported was correct,
and the fix is neither a reversal nor a no-op** — which is an awkward enough shape that it is worth
writing down rather than quietly patching.

### What was claimed, and what is actually true

`launch.ts` stated in five places — most consequentially in its kill-condition table, and in the
refusal a caller actually reads — that on a profile collision the process this call spawned **has
already exited zero on its own**. The table then declined to reap it *because* it was already gone:

> **Profile collision** … | **NEVER** | The process this call spawned **has already exited zero on
> its own** — that is what a collision *is*.

**Measured on Windows, in the production path, and it does not exit.** Instrumenting the collision
branch itself:

```
COLLISION losingPid=61264 aliveAtRefusal=true
COLLISION losingPid=61264 aliveAfter3s=true
...long after the spawning process had exited:
61264  HasExited=False  Responding=True
```

One leaked root browser — around eleven processes — on every collision. Nothing reaps it: no row
names it, and the lazy global sweep reconciles claims and tabs rather than orphaned operating-system
processes. It is the **same** unreachability the readiness-timeout row already kills for; it was
simply believed not to apply here.

### A note on how this was measured, because the instrument lied first

The first three measurements said the losing process **did** exit, cleanly, five times out of five.
They were wrong, and the reason is worth recording: they injected a tracing `spawnImpl` to capture
the identifier. **Holding that extra reference changed the child's lifetime**, so the instrument
manufactured the reassuring answer. Only in-place instrumentation of the real branch — no injection,
no wrapper — reproduced what production does.

That is the second measuring tool on this question to invent a result. The other counted
`chrome.exe` without filtering `HasExited`, and reported a leak of processes that had already
exited. **On this path, prefer the instrument that changes nothing**, and treat agreement between a
convenient method and a convenient answer as a reason for suspicion rather than confidence.

### The ruling: kill the identifier this call spawned; never what holds the profile

> **What is corrected.** §6's *"exits successfully — exit code zero"*, and the `NEVER` in
> `launch.ts`'s kill-condition table. The banner on §6 records the first; this section records the
> second.

**The `NEVER` is not reversed, because it was never one rule — it was two, welded together.**
Separating them is the whole of the argument:

| The rule as written | What it actually contained |
|---|---|
| *"Never kill on the collision path, because our process already exited."* | **Two claims.** One about *what may be killed* — never the browser holding the profile — which is correct, load-bearing, and unchanged. One about *what is left to kill* — nothing — which is false |
| The reason given for the prohibition | **The false half.** A reader who checks the premise and finds it false has every reason to conclude the prohibition is also wrong, and to "tidy" the branch into killing whatever holds the profile. A prohibition resting on a false premise warns against precisely the mutation it supplies the argument for |

So the collision branch now ends the process **by the identifier the spawn returned**, and by
nothing else. What is forbidden stays exactly as forbidden as before:

- **The browser behind the answering endpoint is never signalled, on any path.** It belongs to
  somebody else and is quite possibly the signed-in one whose keeper tab holds the shared sign-in
  open. It is reached only through the discovery record, which is read and never acted on
  destructively.
- **Nothing matches by profile directory or by image name.** Those read as equivalent to "the
  identifier we spawned" and are the opposite act on precisely this path.

**Measured, and this is the assertion the ruling stands on:** with the losing identifier signalled,
the browser behind the answering endpoint keeps serving `/json/version`. Three runs, three times
confirmed, no survivors.

### What this is not

**It is not a widening of what may be killed.** The kill was already aimed at "a process this call
spawned that never became adoptable", on three rows. The collision path always satisfied that
description; it was excluded by a factual error, not by a different principle. After this change all
four killing rows share one construction, which is easier to defend than an exception justified by a
claim that turned out to be untrue.

### What is given up, and what is still unknown

**The residual risk is identifier reuse.** An operating system may reuse a process identifier
between the spawn and the signal, in which case this signals an unrelated process. That risk is
real. It is also **identical on the three rows that already kill**, so this change does not
introduce it — but it now applies on one more path, and it is named here rather than left for
somebody to discover.

**POSIX is unestablished, and is not being claimed either way.** Every measurement here is Windows.
The build's Linux runners skip every browser suite — no display, no binary — so **continuous
integration cannot answer this question, and a green pipeline is not evidence about it.** The
previous crew recorded the same gap honestly and it is recorded again rather than quietly closed:
the correction above is written as a fact about Windows, and the kill is safe on any platform
regardless, because on a platform where the losing process really does exit on its own the signal
simply finds nothing and is swallowed.

### The test-side workaround this retires

A helper existed in the browser fixture that swept a profile directory by command line, because the
collision test leaked exactly this browser. It **matched by profile directory**, so it also killed
the *winning* browser — the shape of thing this ruling forbids in production, living in the test
suite as a workaround for the defect the production code was declining to fix.

It is deleted. Verified rather than assumed: with the sweep removed and the production kill in
place, the collision test goes from leaking twelve-to-fifteen processes per run to leaking none,
measured across repeated runs from a verified-empty baseline.

---

## 13l. A media preference ends with the connection, and the design document said it ends with the tab (2026-09-04)

`act emulate` reported `accepted` with `pageDriven: true` and had no effect a later command-line call
could see. The mechanism, measured rather than reasoned: `page.emulateMedia()` becomes CDP
`Emulation.setEmulatedMedia`, **an override scoped to the connection that issued it**. The tab
survives, the page survives, and the binding does not — proved per-Page (it does not reach a sibling
page on the same context), reload-durable within one connection, and gone from a separate process
reading the same never-reloaded tab.

**What was wrong in this repository was a sentence, and it is worth naming precisely.** §3.8 argued
`emulate` needed no separate tool partly because *"the preference belongs to the browsing context the
lease already owns, and it ends with the tab"*, and `driver.ts`'s `MediaPreferences` comment carried
the same premise in different words. The half about unreachability from inside the page is true and
still load-bearing. The half about the tab is false. So per-tab preference state was never
consciously deferred — **it was asserted unnecessary on a premise nobody had measured**, which is a
worse failure than deferring it, because it left both files telling the next reader the opposite of
the truth. Both are corrected.

### What the defect actually cost, which decided the fix

Not inconvenience — **manufactured evidence.** A reviewer set `--colour-scheme dark`, captured from a
separate invocation, got a light page, and filed a high-severity bug against an application that had
done nothing wrong. The report had to be withdrawn. That is the same defect class as the capture that
wrote no row and the dialog test that could not tell accept from dismiss: a check that cannot observe
the thing it checks for is indistinguishable from the thing working.

**The harm is caused by the silence, not by the impersistence**, and that distinction is what makes
the cheap fix sufficient. A caller told plainly that the preference will not outlive this call does
not file the bug. So an `emulate` result now carries `emulationScope`, naming the boundary and the
two paths that work — emulate and capture within one invocation, or the tool surface, where one
connection spans the calls.

It follows `pageDriven`'s own documented design rather than inventing a shape: the surprising state
is the one that has to be spelled out, in a field present only when the surprise applies. It is
unconditional on `emulate` rather than conditional on the surface, because the service cannot tell
from inside one call whether the caller's *next* call shares this connection.

### Rejected: persisting the preference per tab and re-applying it on connect

**Rejected on cost, and it is important that the record says so, because the difficulty that stopped
an earlier attempt was not a real one.** The `no-preference`-versus-unset ambiguity is already solved
in the code: `MediaPreferences` uses optional properties and `real.ts` spreads each key only when it
is defined, so *never mentioned* and *explicitly none* are already distinct and already load-bearing,
and nullable columns map onto that one-to-one. Anyone re-opening this should not re-open it on that.

It was rejected because it costs a schema migration, changes across three driver-seam files, and a
re-application on every operation to serve a preference that **19 calls across 9 sessions** used —
and because of what that buys: only convenience, since the advisory field already removes the false
evidence. The decisive objection is architectural. The service is daemonless (§1.0) and owns no
browser-side state; `pending-seeds.ts` meets this identical process-scoped hole and accepts it
explicitly on that premise, and `real.ts`'s in-memory dialog map makes the same choice again. Storing
media preferences would make them **the sole piece of browser-side state the store reaches out to
own**, spending an invariant that does not appear in a diffstat.

Refusing the verb on the surface where it cannot persist was rejected too: it would delete a
capability that genuinely works on the tool surface — the primary one — to fix a secondary one, and
the refusal would have to be conditioned on surface, which no refusal in `pages.ts` is. §3.8's case
that the capability is *absent rather than awkward* still stands.

`pageDriven` was deliberately left alone. It means *whether a browser was genuinely reached*, a
browser was reached, and `emulateMedia` did take effect for that connection's life. Inverting it
would misreport a different thing to fix this one.

### The test bar, and why it is honest about what it does not cover

A `fake.ts` test **cannot** catch the impersistence: that lives in a CDP session lifetime the fake
does not model, and observing it needs a real browser and two real processes. That bar stands and is
not claimed to be met. What is tested is the thing that was missing — that an accepted `emulate`
always carries the field, that no other action does, and that the sentence names the working path —
all of which are deterministic against the faked driver and need no browser. That asymmetry is itself
one of the reasons this option won: the rejected one is the one needing a rig nothing else in the
suite requires.

---

## 13m. Secrets are resolved by the service at the sink, never handed to the caller (2026-10-11)

**The need:** an agent driving a sign-in form had to be given the password in order to type it, which
puts the credential in its context, its transcript and every log of its arguments. §3.8a lets it name
the secret instead.

### Why the service, and why at the sink

A rewrite of the caller's arguments before they reach the service — the obvious alternative — cannot
see the page, so it cannot bind a secret to the origin it is typed on without racing the page; it
cannot scrub anything the service returns, and the snapshot after a fill is the largest leak there is
(an accessibility snapshot shows a password field's value in clear); and it holds for one client and
not the others. Resolving inside the after-commit work, immediately before the field is typed into,
means every rule is checked against the page as it is at that moment, and nothing upstream — the
ledger, the result, a refusal — can ever have held the value, because it did not exist yet.

### Why a command, and why no cache

The service has no business knowing where secrets are kept. A command answering a two-word request
with JSON is the narrowest contract that lets an operator put any store behind it, and spawning it
without a shell means the configured words are the whole of what runs. Nothing is cached because the
service is spawned per caller anyway, and a value that is not held cannot be read out of the process
holding it; the cost is one short-lived process per secret per operation on a secret-bearing tab.

### Why the store holds names and the values are re-resolved

A command-line read is a different process from the command-line fill before it. Scrubbing needs the
values, and the only safe place to keep them is nowhere — so the store records which **names** a tab
received, and an operation that must scrub resolves them again. If it cannot, it fails rather than
writing unscrubbed: an output that cannot be cleaned is not produced.

### Why evaluate is refused rather than scrubbed

Every other output has a shape the service chose, so exact-match removal over its spellings is a real
guarantee for it. An expression's result has whatever shape the caller asks for — `btoa(field.value)`
defeats any scrub — so the only honest rule for it is no. The cost is that a tab which received a
secret cannot be evaluated for the rest of its lease; a fresh lease starts clean.

### Rejected

- **Embedding a sentinel in other text** (`prefix{{secret:x}}`). The binding is about what goes into
  a field, and a value that is part secret and part caller text has no single answer to that.
- **Typing a misplaced sentinel literally.** A caller who wrote one into a key press meant a secret to
  go there; typing the sentinel's text would report success for something that did not happen.
- **Marking a tab only once a secret was typed successfully.** A typing that fails half way has still
  put characters in the page, so the tab is marked when the fill is decided.

## 13n. The attached kind — a person's own browser, read over a relay (2026-11-15)

**The need:** some work can only be answered from a browser that is already open and already signed
in — a page that belongs to a session this service must not own. The launched kinds cannot answer it:
a second copy of the browser would not carry the sign-in, and being handed the profile directory
would mean being handed the login as well, with everything that follows from a shared authenticated
profile being destroyable by any single caller's action. So a third kind attaches to the live browser
through an extension and a relay (`src/attach/`), and nearly every decision below is about what that
makes dangerous: the browser is somebody's, and this service borrows it.

### Why a kind rather than a setting on a browser

`regular` and `private` are both defined by ownership: the service launches the browser, owns its
profile, and reclaims capacity by ending processes when a caller dies. None of those verbs exists for
a browser the person is using. The difference is not a flag on the same object — capacity accounting,
reconciliation, the driver seam and the doctor all have to ask a *different question* about this
browser — so it is a third kind, recorded as such (`browsers.kind`) so every guard can ask which
kind's rules apply before it decides anything.

### Why every attached setting is off by default, and why an unnamed claim never lands here

All three variables default to empty, and **an empty list is the capability off**: nothing listens for
an attach, and no browser on the machine is reachable this way. A default that *could* name a
person's own machine is a default that eventually does. The same principle decides claim resolution:
an attached browser is matched **only** by an explicit kind word or by its configured name, and a
claim that names no browser resolves against the two launched kinds and never lands on an attached
one. A caller must reach for this browser by name; it can never fall to it. A name may also appear in
only one of the three lists — a name is what a caller claims by, and one name cannot answer two kinds.

### Why the attached cap refuses rather than queues

`BROKER_ATTACHED_TABS` (default 3) answers a question the shared budget cannot see: *how much of a
person's visible browsing may be held at once?* Those pages still count against `BROKER_TAB_BUDGET`
exactly as any other page does — capacity stays one pool; this is the one per-kind cap, and it is a
cap on *whose pages*, not on cost. It is enforced by refusing an over-cap claim **before any row is
written**, never by queueing it, and a claim that is under cap but queued for the *budget's* reason
counts against the cap from the moment it arrives — the queue's promotion arithmetic weighs the
shared budget alone, so a waiting place that did not hold its slot would be promoted the moment
capacity freed anywhere and the cap would exist on the request and not on the outcome. Live-plus-
waiting against one attached browser is therefore the invariant: bounded at the claim, unchanged by
promotion, lowered by release and expiry. The refusal is `attached.tab_cap`, and the tests pin the
side effect — the tab count did not move — not just the answer.

### Why not-connected refuses too, and why the wait is bounded

A queue's whole promise is that capacity frees up. An extension that is not connected has promised
nothing of the kind — the person may never open that browser again this session — so a wait there is
a queue against a slot that will not open. So the open belongs at the **claim, ahead of every row**:
connect page, bounded wait for the extension, and the bound is honest about **who answers it** — a
few seconds when the connect URL carries the token, because that reconnect needs no person, and
tens of seconds when it does not, because the one who presses *connect* on the approval page is a
person. The bound protects the spawn, not the store: a service started by a command must not wait
indefinitely on a browser that is not there, and because the attempt runs before arbitration, the
wait holds no claim, no queue position and no cap slot — the refusal leaves every count where it was
and writes only its ledger row. `attached.no_binary` refuses at the same place as its own rule rather
than as a connect timeout, because its bound is the opposite kind: waiting changes nothing.

**One residual, owned rather than glossed.** Opening the connect page hands that URL to the
configured binary as an **argument**, and on platforms where one process can read another's
arguments, the URL — the per-lease extension path, and the token when one is set — is visible to anything
already on the machine for as long as that launcher lives (a browser already running takes the
request and its launcher exits quickly), just as it sits in that browser's own address bar for a
person looking at it. It is stated rather than engineered away because nothing behind the URL
changes: the door past it is still the loopback Host, the extension's exact Origin, the CDP path's
no-Origin rule and unguessable per-lease paths, and the token's whole power is to spare a person the
approval page. A process that can enumerate other processes' arguments is already at the machine's
own threshold — and one machine is where this kind has always drawn its boundary: the relay listens
on loopback only, for the life of one lease.

### Why read-only is enforced at the seam, with the call log as the proof

Every verb that would write to the page — a seed, a click, a typed value, an injected
style, a secret — is refused **inside the session, before the bridge is asked**, so the refusal and
the absence of the side effect are one fact rather than two promises that can drift. What remains is
an allow-list, not a deny-list: scroll, hover, and key presses restricted to the keys a person
watching a page would press (`PageUp`, `PageDown`, the arrows, `Escape`). Whether *this* press may
go out is the page's fact, not the key name's: over a focused select, radio group or range input the
same arrows move a value and fire its change — so before every press the session asks the
browser what holds focus, refuses while a form control holds it, and refuses just as hard when the
answer does not arrive: a key whose focus cannot be seen is a key that could reach his field, and
this kind does not press on trust. A frame or a shadow tree the read cannot see **through** counts
as focused-control state rather than as a pass — the alternative is pressing a key blind — and a
press refused on the page's answer writes its own `deny` row for the verb **after** its `allow`
row: the decision was true and stays committed, but the ledger still shows that the page refused.
`Escape` runs through the same read rather than standing exempt: over a focused
search field it is not only a dismissal — the field's own behaviour clears the text
and fires the events live-search pages act on — so dismissing over a focused control
is editing, and over plain focus it is still the dismissal the allow-list carries it
for. Navigate is allowed but
waits only for the commit — arrival-with-network-idle over a page this service does not own can never
be guaranteed — and the snapshot render is bounded, because an unbounded wait over somebody else's
page holds a lease on his browser indefinitely; the bound fails the read and leaves the browser
untouched. The refusals each name their rule (`attached.no_evaluate`, `attached.no_seed`,
`attached.no_secrets`, `attached.no_keeper`, `attached.no_full_page`, `attached.read_only`), and
**every rejection test asserts the relay's call log shows the bridge was never asked** — per this
repository's rejection rule, a refusal that still performed the action is worse than no refusal.

`evaluate` gets §13m's shape argument and one on top: §13m refuses it on any tab that received a
secret because the result's shape is the caller's choice; on attached the page itself is not this
service's either, so a script run in a page where a person is signed in is held to the act list **and**
to the owner's approval of its exact text (§13q) — never to a vocabulary of permitted expressions.

**The relay door's own limit, owned beside the argv residual.** The service sends a caller's
expression only past §13q's two fences, but the relay forwards `Runtime.evaluate` and
`Runtime.callFunctionOn` to any client, because the session's fixed reads — the scroll instruction,
the focus question — cross it. A raw client
holding the CDP path could therefore write cookies, storage or a form submission by script; what
§7.1's `attached.no_cookie_write` closes is the named cookie and storage methods, and the row says
exactly that rather than promising that nothing writable crosses the port. The doors are about the
commands the service speaks and the methods named at the relay; the evaluate residual is the
protocol's, and it is stated here rather than left for someone to discover.

**Downloads, owned beside the same door.** The relay answers `Browser.setDownloadBehavior`
locally with an empty success and forwards nothing, so no download policy this service could
set ever reaches his browser: a download the browser performs — one a page starts itself, or
one a navigation answers as an attachment — is governed entirely by his own browser's settings.
This kind clicks nothing and no verb starts a download by name, but `browser_navigate` can
reach a URL a server answers as an attachment and a page's own script can begin one under the
allowed verbs, and a file landing in his Downloads folder is a write to his machine that the
read-only rule does not reach. It is stated here rather than engineered at this seam: deciding
the download question needs a tool that can be proved against a real extension — the fake
relay answers commands, not behaviour — and that proof belongs with the gated browser job, not
with this slice.

### Why the handle names the browser's own tab id

The launched session mints handles from the debugging protocol's target id because that id is
identical across every connection to one browser. The relay cannot supply one: `Target.getTargetInfo`
is answered for a tab's own protocol session only, and opening an extra session through the bridge
has no child session to answer. What the relay *can* supply is the extension's tab id — the
browser's own name for the tab, stable across connections and processes for the browser's life — and
the bridge's ownership test, `isOurs`. So an attached handle is `tab-<tabId>`, and the ownership
mirror doubles as the address book. Pages and mirror tabs are paired at connect time by address where
the address is unambiguous and by order otherwise. The honest limit of that pairing: it cannot
mispair tabs this connection owns, and it cannot mispair tabs it does not — a foreign tab is absent
from the mirror entirely, so `listTabs` never shows one and reconciliation closes nothing foreign. A
handle from a different connection reads as foreign, and closing one is refused rather than reported
as not found: that is a rule doing its job, not a lookup that missed.

### Why the doctor reads the configuration and never opens a connection

The attached group answers from environment values and one file existence test: is the extension id
configured (and of the shape Chrome assigns), is the relay token set, is the binary the attach page
opens present. The connectivity row exists but reports `unknown` **by construction** — a connection
is precisely what this command never makes, and the protocol version is only knowable at lease time,
where the refusal `attached.not_connected` carries it instead. Group exit code 18. No report line
echoes the token, the extension id or a configured path: the remedy names the *variable*, never the
value, because a report that quotes secrets is a leak with a green exit code.

### Rejected

- **Queueing an over-cap or not-connected claim.** Capacity that frees is capacity someone held and
  released; attached capacity is pages in a person's window, and nothing here can make it free.
- **Defaulting the attached name, or letting an unnamed claim fall through to it.** See above.
- **Scrubbing `evaluate` results on attached.** Scrubbing needs a shape this service chose; the page
  is not this service's either.
- **A keeper tab on attached.** Establishing one would open a tab in his browser that he did not ask
  for and that no cap counts — the kind has no page it owns to hold capacity with.
- **Starting or ending his browser, ever.** Launch and close do not exist for this kind; reclaim
  ends leases and the bridge, and closes only tabs this connection created.

### What is given up

The fake relay in `tests/attach/` answers the *refusal* axis completely and the *completion* axis
partly: it does not finish a navigation, an accessibility snapshot, a screenshot or a cookie read.
So the happy paths where an attached verb *completes* await the gated browser job that owns a real
attached browser, and what ships now proves the refusals, the call logs, handle identity and
ownership. The conformance subject for this kind therefore skips exactly five properties by stated
reason — the four keeper properties, which could only come out green by the session inventing a
keeper the kind refuses, and the cookie property the fake cannot answer — and a subject that skipped
*everything* is reported as a finding, so a skip list can never become a quiet pass. Two guards,
`attached.no_context` (a page the bridge cannot command) and `attached.tab_untracked` (a
handle this session never issued and the mirror does not show), defend states that cannot be reached
against the fake; `SCHEMA.md` §7.1's rule is that a row owes a test that fires it, so they are
recorded here rather than in that table.

## 13o. Acting on a listed site: two doors, one gate, and a grant that spends itself (2026-11-16)

**The need:** §13n's read-only posture makes the attached connection useful and powerless at the
same time, and some work genuinely needs one click in the browser that already holds the session.
"Never write" refuses that work; "may write" hands a stranger's browser to an agent with nothing
between. The shape that answers both is a **fence the operator sets** (which sites may be acted
on at all), a **guard the page decides** (what the control actually is), and for the steps that
change something the owner cares about, a **human approval with a physical expiry**.

### Why the decision is one pure function, asked at two doors

The gate (`src/attach/gate.ts`) is pure: inputs in, verdict out, no I/O — because §13n's
two-door finding is that a refusal decided only at the session arrives **after** the ledger said
`allow` and possibly after a tab opened, and a refusal that arrives late is a refusal that did
not happen. So the service's decide step calls the gate with exactly the facts a service can
honestly hold — verb, host, configured list — and refuses with a `deny` row and no closure, no
tab. The session then re-asks the same function with the facts only the page holds — what the
control is, whether the page carries a secret field, whether this replays across a navigation,
what the grant says — and its refusals write their own `deny` rows beside the decision row. One
function at both doors is what keeps the doors from drifting the way two hand-maintained
allow-lists do; the fact-set each door holds is written down in the call-site comments so a
reader can see *why* the two answers are allowed to differ.

### Why the fence asks about the arrival, not the request

The service door needs a host **before any browser call**, and the only honest source is the
store. `tabs.last_url` (step 13) records what the last navigation **reported arriving at** —
never the requested address. `decideNavigate`'s header already carries the redirect lesson in
prose; a site fence asked against the caller's *intent* would fence a page that a redirect had
carried somewhere else, and — the direction that matters here — could wave through an act on a
page that was carried **into** a listed site from an unlisted one. A tab that never navigated
answers blank, blank is on no list, and "this site is not listed" is the true sentence for a
blank page.

### Why the grant is a signature over a tuple, and spent before the decision

A consequential step's approval must not be replayable, retargetable, or mintable by the agent
asking. So the grant is
`HMAC-SHA256(secret, lease | ref | accessible-name | host | issued-at | verb | value-digest)` —
opaque on the wire (`<issued-at>.<tag>`) and verified against **the live call's own tuple**: the
name the page reports for that ref right now, the verb the call carries, and the digest of the
value it carries (the key, the typed text, the option; empty for a verb with none). A grant for
"click Pay" is a grant for a click: it does not verify for a `type`, a `select` or a `press` on
the same ref, and a grant for typing `12` does not verify for typing `1200`. Retargeting any
component is not a smaller verdict, it is `forged` — there is deliberately no per-component answer
to leak and trade on. The stamp is checked one-sided: a few seconds of clock skew ahead, the
grant's life behind, never a life *ahead* of it. A caller that cannot read the secret cannot mint
a grant, which is what makes `needs_owner` (the seam was never engaged — ask the owner via
`browser_sign_in`) and `no_grant` (the operator side engaged and carried nothing verifiable —
not a second ask) two different refusals with two different audiences. Validity spends the token
**before** any verdict is returned: a lost grant costs the caller a re-ask, an unspent one costs
the owner a second consequential act on one approval, and those are not comparable mistakes. The
registry is per session, so the memory of spent grants ends exactly where the lease does.

### Why the secret and the token appear nowhere, and the audit appears everywhere

Neither the secret nor any token reaches a ledger row, a log line, a refusal message, or a
result — refusals name the **verdict** ("forged", "replayed") and nothing else, under the same
carried-never-echoed discipline the attach token and the secret sentinels live by. What *is*
written, per acting decision, is one `attached_actions` row: lease, verb, ref, the accessible
name the page reported, host, and the outcome — `acted` or the refusing rule. The refusal rows
are the point as much as the acted ones: the visibility promise of the attached kind (§3.5) is
that a person can read what a lease tried to do and what stopped it. There is deliberately **no
foreign key** on the claim: an audit that vanishes when the thing audited ends audits nothing.

### Why the repeat guard exists, and why it needs a navigation

Thirty seconds, same tab, same verb, same refs — and only refused when a navigation happened in
between. That last condition is the whole guard: replaying an act after the page moved is the
tell of acting on a snapshot that the navigation invalidated, and the fix belongs to the caller
(read the page again), not to the broker waiting it out. The same act twice with no navigation
is not a repeat, and a navigation that was asked for counts even when its load later fails —
the counter bumps before the goto, because erring toward "the page moved" is the safe direction
for a guard about stale references.

### Why the word table normalizes typography, and what it still honestly misses

A consequence word can be hidden in the page's own typography, so the classifier strips invisible
characters before tokenizing — zero-width joins and separators, the bidi embedding controls, the
soft hyphen — normalizes each run (compatibility forms folded, combining marks dropped), and keeps
letters and numbers of any script as one run, so a CJK label survives as a token and the shape a
CJK word in the table needs already exists. `Pay` with a zero-width space, `Päy`, a fullwidth `P`:
all of them are "pay" to the table now.

The fold stops where Unicode's stops, and the table says so in its own comment rather than
claiming more: a Cyrillic `а` that looks like `a` is a different letter to every normalizer, and
the table speaks Latin — a consequence word written in another script's look-alikes is **not**
caught by this half of the fence. That is a known residual, not an oversight to widen away: a
hand-rolled transliteration would invent matches Unicode refuses and drift the moment anyone
reviewed it. The site fence is the first line against a page like that (the operator listed the
site knowing its audience), and the table is the second; over-firing costs an ask, under-firing a
look-alike costs the fence standing where it was drawn. The pinned rows name both directions.

### Where the grant secret lives is the whole of the seam's strength

The service is started by its caller and reads the signing secret from its own environment. The
seam is therefore a boundary **only against a caller that cannot read that environment**: an
agent that can read its own launch configuration, the service's process environment, or run a
shell as the same user can read the secret, and with it every field of the tuple (lease, ref and
name from its own snapshot, host, time, and the verb and value it chose), so it can mint a grant
for any step it likes. Nothing in the service can tell a token minted by the operator's tooling
from one minted by an agent holding the same key.

So the seam is stated as what it is: **advisory against a hostile agent that shares a user
context with the service, and a real boundary when the secret reaches the service by a channel
the agent cannot read** (a launch path the agent does not control, a secret file only the
operator's account can read). Nothing in the repository sets that condition up; it is the
operator's to meet. A stronger shape would have the service verify an approval it can attribute
to the owner's own channel rather than a key present in the agent's process tree; that is a design
of its own and is not built here. Until it is, a deployment that lets an agent read the secret
should treat `needs_owner` as a guard against mistakes, and the site list as the actual fence.

### A key is a step, and the gate reads the page the way the page is read

The consequential table classifies a **control's name**. The steps that have no control to name
are keys and typed text, so they are classified on their own terms. `Enter` and `NumpadEnter`
submit the form they are typed in; a Control, Meta or Alt chord sends, deletes or archives in
most web applications; a bare letter on a page whose focus is not a text field is a site
shortcut; Space presses a focused button; a newline inside a `type` is an `Enter`. Each of those
is consequential — `needs_owner` without a grant, an allow with a valid one. A letter typed into a
text field, `Tab`, and the movement keys are not. Movement keys are one list, shared by the gate
and by the session that performs them, so the two can never disagree about which keys scroll.

A `press`'s key string is read by a **grammar** before anything classifies it: modifier names in
exactly one spelling, base names matched exactly, and a one-character base only inside the
printable ASCII band — outside it the library cannot press the base at all, and it holds the
earlier modifiers down, fails on the base and releases nothing, leaving Shift or Control stuck on
the page for every later key of the session. A string the grammar refuses is not a key: it is
refused as `attached.key_unparseable` before the site fence and before the page, grant or no
grant, and a press that fails part-way through a real one lifts every modifier the grammar says
it pressed down.

The facts the gate decides on come from **one real reader per fact**, and the same reader serves a
named ref and a ref-less press: the focused control's type and `autocomplete` are read exactly as
a named control's are, because a field that arrives without them is read as plain text. An input
reported with no type is refused, not cleared. A control is also judged on **every name it answers
to** — its snapshot name, its visible text, `title`, `aria-label`, a button-type input's value, the
names beneath it, and the element sitting under its click point — because a page decides what a
control is called in several places and the snapshot shows one of them. The snapshot's unquoted
`: text` tail is a name (a clickable `div` has no other); the tail of a text box is what someone
typed, and is not.

For the verbs that put characters into a field, the field's kind is also read from what it is
called (`name`, `id`, `placeholder`, its label): a card number or a code box that declares no
`autocomplete` is still one. Over-firing there costs a refusal; under-firing is the leak. A click
is not subject to it.

A ref inside a frame is fenced on **the frame's host**, not only the top document's; a click that
lands on a frame element is refused because what is inside it cannot be read; and the page's
secret-field scan matches list-valued `autocomplete`, walks open shadow roots and same-origin
frames, and counts a frame it cannot enter as holding one. All refs of one call are read from one
whole-page snapshot: the library resolves a ref against the last snapshot taken in its frame, and
a snapshot of one element becomes the frame's whole ref map, holding only that element's own subtree.

### The consequence table's reach

A word matches as a whole token, in the forms listed: each table word and its regular inflections
(`pay`, `paying`, `paid`, `payment`; `submit`, `submitted`), plus the verbs real labels use for a
purchase, a booking, a gift, a signature, a withdrawal, a removal or a publication. The words
that name something else stay out on purpose — `cancellation` (a policy page), `reorder`,
`postcode`, `bookmark`, `signature` — and each has a row on the allow side. For a `select`, the
**option chosen** is classified, by value and by label; a dialog's own message goes through the
table before it is answered. Every Unicode format character is invisible to the table, plus the
fillers that are letters or symbols but draw nothing.

### The dialog answer has a lifetime

An armed `dialog` answer is dropped when the page moves **for any reason** — the session's own
navigation, a followed link, a submitted form, a script's redirect, a same-document history change
— because the page that armed it is gone. At the moment of answering, the site fence is asked again
against the live address and the dialog's message is classified; a dialog that fails either is
left where it is, for the person. The repeat guard's navigation counter moves on the same events,
and records the generation from **before** an act, so a page the act itself moved counts as moved.

### What these rules still do not cover

- **A hostile agent that can read the grant secret** (above).
- **Navigation is an unfenced act.** A plain GET to an address with a one-click side effect
  (an unsubscribe link, a sign-out, an old-style delete link) runs on any site. Navigation is free
  by design, and the act list does not cover it.
- **A dialog raised from a frame inside a listed page** is answered under the page's host: the
  automation library does not say which frame raised a dialog, so the gate cannot fence it. The
  message classifier is the defence that remains.
- **A control hidden under an overlay that is not in its own subtree**, when the control is
  scrolled out of view: the click-point read needs the control on screen, and the page is not
  scrolled to read a name.
- **Closed shadow roots** hide their contents from every reader here, and a focused host is
  refused for that reason.
- **Look-alike letters from other scripts** (§13o above) remain a residual of the table.
- **A grant for a ref-less press binds the focused control's own name** as the page reports it, and
  the operator-side minter rarely sees the same string; such grants verify as `forged`. A step
  worth granting is better named by ref.
- **Text typed into a field is not classified.** Typing the word "send" into a search box is
  typing; the step that submits it is the one the table sees.
- **A hostile page can move focus between characters of a sequential `type`.** The performer
  proves the named control holds the focus before the first key crosses, so the check makes the
  agent's **own targeting** honest, not the page's; a page that steals focus mid-string stays
  outside what any pre-key check can see.
- **`fill` and `fill_form` have no pre-write focus proof.** They set values through the library's
  own fill, which focuses the named element itself and writes at whatever then holds focus — the
  performer's proof-before-the-first-key check covers the verbs that type as if by keyboard, not
  these; the harm is consistency with `type`, since a page that redirects its own focus on focus
  could route the written value elsewhere and could set that field itself anyway.

The asking these rules do — "Sign in", "Post", "Accept cookies", modifier chords, Space on a
focused button — over-fires **by design**: an ask costs the owner a click and a wrong act costs
something that cannot be clicked back.

### Deliberately not here

`resize`, `emulate` and `upload` stay refused on every site on the list — they change his browser
or read his filesystem, not the page. A call naming more than one control (`drag`'s pair,
`fill_form`'s fields) carries **no grant**: the tuple binds one ref, and a token that cannot say
which control it approved approves none of them. The completion-side acting paths against a real
attached browser ride the same gated browser job as §13n's read paths: the fake relay answers
commands but cannot render, so the fake proves the refusals and the crossings, and the real
browser owes the performed acts.

## 13p. `browser_download`: the page fetches the file, the service keeps it (2026-11-21)

**The need:** a page behind a login very often *links* the thing the caller actually wants — an
invoice, an export, a signed document — rather than rendering it. Everything this service offers reads
the page; the file sits one fetch away that no caller can take. Reaching it from outside the browser
means an HTTP client without the page's session cookie, and building an HTTP client into this service
is exactly what §3.10's measured finding refuses. The route that answers both asks **the page itself**
to fetch its own link, and keeps what comes back as an artifact of the lease.

### Why an in-page fetch rather than the browser's own download machinery

Both routes can put a file on disk, and the obvious one is the browser's: fire a download event, let
the browser save it, point the service at the result. Four differences settle it, and every one points
the same way:

- **Landing place.** A browser download lands wherever that browser saves — the person's own Downloads
  folder on an attached browser — which this service neither controls nor may retarget: moving where a
  person's browser saves is a write to their machine, and §13n's whole posture forbids the relay making
  it. A browser-side route would therefore work for launched browsers and **not** for attached ones.
  The fetch route is **one route for both lease kinds**, and the file lands in the lease's artifact
  folder, which is the only directory this service writes to.
- **Who names the file.** A browser download takes its name from the response — `Content-Disposition`
  is an input to a filesystem, and so is any filename the caller guessed. The fetch route assembles the
  name from §1.7a's rules and a hash of the bytes: label, page slug, moment, hash tail, and an
  extension the bytes earned by their own signature. Nothing the caller typed or the server sent
  becomes a path.
- **Where the cap is enforced.** A ceiling on a save the service does not control is a promise about
  somebody else's behaviour. On the fetch route the ceiling is asked **at both points the bytes
  cross**: the in-page fetch stops streaming past it, and the service re-measures the decoded body
  before anything is written — and a refusal provably writes nothing, down to the non-existence of
  the `downloads/` directory.
- **What the ledger describes.** A decision row that ends with "the browser may have saved something
  somewhere" records an intent, not an act. The fetch route's rows describe this service's own act,
  and the artifact index matches it.

**The honest cost:** bodies travel the page→service seam base64-encoded, about a third more bytes
than raw, held in the process that arbitrates every lease. That is why `BROKER_DOWNLOAD_MAX_BYTES` is
the one configurable number this design bounds with a hard **ceiling of 16 MiB** above its default —
every other number can be set as high as its type allows because none of them carries a file; this one
does, and an unbounded version of it turns one oversized link into an out-of-memory death for every
caller on the machine.

### Why a tool rather than a verb or an argument

§3.1's rule, applied without new effort: a download must be **refusable by name**. It reaches a file,
not a rendering; it has its own ledger kind (the events table grew it, schema step 14), its own fence,
and its own folder. Under `browser_act` its refusals would arrive wearing the acting gate's rules in
name only, and the queue of questions — *was the download rule reached, how many downloads ran
against this lease* — would answer itself by filtering the wrong verb.

### Why the fence is in front, because no net stands behind

Everything else this service writes to disk passes `artifact.write_scanned` — a shape-matcher for
text material, chosen because a snapshot can capture a rendered credential with nobody having asked.
**A downloaded body does not, and cannot honestly.** Redaction works on material whose shapes can be
recognised; against an arbitrary PDF, archive or image, a shape scan is a way to be *fooled*, not a
way to be safe — an attacker needs one format quirk. So the protection moves in front of the fetch:
the scheme fence always, **both hosts** on an attached lease, and the bytes then stay out of every
reply, every ledger row and every name. A downloaded file is the one artifact this service stores
unexamined, and that is admissible exactly because reaching it required a decision that was made,
named and recorded **before a single byte moved**.

### Why an attached download asks for two hosts, and a launched one asks for one fence

On an attached browser the cookies are a person's live session, and a file fetch is an exfiltration
route with a receipt: act on a listed page, fetch from an unlisted host, and the page's credentials
ride along happily — the page's own origin policy is no help when the *service* composes the fetch.
So the gate is asked twice, page host and file host, and **both** must be on
`BROKER_ATTACHED_ACT_SITES`. The refusal names are **reused, not minted** — `attached.read_only` and
`attached.act_site_off_list` — because the operator's decision is one list and one question
(*may this lease do page-side work here*), and an operator who set the variable deserves the same
sentence whichever verb reached them.

A launched lease gets the scheme fence and the ceiling only. **The asymmetry is chosen, and the
honest reason is capability, not freshness:** on a launched lease the caller can already run its own
code in the page through `browser_evaluate` — a `fetch` with that browser's cookies included — so a
host list on this one verb would fence nothing the lease does not already have, and would fence it
inconsistently: download fenced, evaluate not, same page, same cookies. On the attached browser
an expression is held to the same list and to the owner's approval (§13q), so there the site list
*is* the difference between reach and no reach, and it earns its maintenance cost. The fence is placed exactly where it fences anything.

### And the fence is asked again of the host the bytes *arrived* on

The address that passes the door fences is the address that was **asked for**; fetch follows
redirects, and a listed host's 302 can hand back bytes from an off-list host with his session
cookies riding along. So both doors ask the gate a **third time** — after the fetch returns and
*before a single byte is written* — of the arrived host. An off-list arrival refuses under the
gate's own name; the decision row stays because the call really was allowed, the completion carries
the rule in `notDrivenReason`, and the `downloads/` folder is not empty: it does not exist.

**What the check does not claim, said rather than glossed:** the intermediate hops still received
the request. A redirect away from the list is a contact an off-list host got; refusing after
arrival does not un-contact it, and a listed page can already send his browser visiting any link.
The fence decides what gets **saved and handed back**, not what gets contacted. `redirect: 'error'`
would narrow the contact too, at the cost of breaking the signed-CDN hops ordinary download links
ride on — the artifact is what gets fenced, and that is the smaller, honest promise.

**A residual the same honesty requires:** the fixed expression runs in the page's **main world**, so
page script there can replace `fetch` or `btoa` and answer with chosen bytes and a chosen
`finalUrl` — the arrival-host check rests on a value the page could forge. The mitigation that is
real rather than rhetorical: on an attached lease the page reached that list *by the operator's own
decision*, and a listed page able to forge the seam could also carry his credentials to an off-list
address with its own `fetch` — the forgery opens no route the listed page did not already have; it
buys a false label, not new reach. Closing the seam completely means running the expression in an
isolated world (or fetching relay-side), and that is recorded here as the open item it is.

### Gaps, stated

- **Click-triggered, `POST`-generated and object-URL files** exist only after an interaction; at call
  time they have no address, and this route fetches addresses. A caller that needs one needs an acting
  verb and then a capture of where the interaction landed.
- **The page's origin policy stays the page's.** A cross-origin fetch the browser would refuse is
  refused, and this service does not override the browser's policy to smuggle one through.
- **A one-time link minted on click cannot be fetched** — for the same reason as the first gap: this
  route never clicks, so it is never shown the mint.
- **Attached completions ride the gated browser job**, exactly as §13n's reads and §13o's acts did:
  the fake relay proves the refusals, the crossings and the saved file; the real attached browser owes
  the performed download.

## 13q. The act list is read at each decision, and an expression needs the owner (2026-11-22)

**The need:** two things an operator wants that a list read once at startup cannot give. An
operator who decides one more site may be acted on should not have to end every running session to
say so; and a caller sometimes needs a fact about a page that only a script can read, on a browser
where a script is the most powerful thing it could be asked to run.

### Why the list is a file, read each time it is asked

A spawned service is handed its environment when its caller starts it, and no edit to a launcher
or an environment file reaches a process that is already running. So a list that must change
without a restart has to live somewhere the process looks again. The options, and why this one:

- **A file the operator edits.** Read again at each decision, it needs no tool and no restart, and
  the only thing that can change it is something that can write to it.
- **A tool that reloads the list.** Rejected: it is a surface an agent can reach, and this list is
  the fence the agent is held inside (§13o). A fence the fenced party can ask to be moved is a
  suggestion.
- **Parsing the launcher.** Rejected: a launcher is a program in whatever shell its host runs, and
  reading hosts out of one is a guess about text nobody promised to keep stable.

**The file adds to the environment variable and never lowers it.** The variable is the floor, so
an operator can always say "these sites, whatever the file holds", and a mistake in the file can
only fail to add. **A file that is missing, unreadable, too large or holds one malformed line
contributes nothing at all** — not its good lines. Taking the lines above the typo would make the
fence depend on where somebody stopped typing, and a fence that widens on a typo is the one failure
this must not have. The same strictness the variable has at startup applies (one parser, so the two
spellings cannot drift), and the first bad line's number is logged once per state of the file —
never the line's content and never the path, and not once per call, which would be a line per
tool call.

The cost is one `stat` per decision. The file is parsed again only when its modification time,
change time or size is not what the last parse saw; there is no watcher and no timer, so nothing
runs between decisions. Every door — the service's, the session's, the download's two — asks for the
list **at its own moment** and holds no copy across calls. Two doors in one call can therefore read
the file at different moments and disagree. Both directions land safely: the service door refusing
what the session would have allowed is a refusal with a ledger row, and the service door allowing
what the session then refuses is the session's own denial row. Neither widens a second door
silently.

**The trust note.** The file is as trusted as the environment: whoever can write it can widen the
fence. It belongs where the agent cannot write — the same advisory-versus-boundary line §13o draws
for the grant secret, and for the same reason.

### Why an expression is held to two fences and recorded whole

An expression is a program. On an attached browser it runs in a person's signed-in session and can
read everything the page can read, which makes it the verb where "what exactly was run" matters
most and where a list of permitted words matters least: §3.10 rejected a vocabulary for launched
browsers on the argument that every measurement nobody guessed becomes a screenshot, and that
argument is no weaker here. So the control is not on the content.

1. **The site.** The page's host is on the act list, asked at the service door against the address
   the tab last *arrived* at and again at the session against the page's own address. An empty
   list or a page off it answers `attached.no_evaluate`, with or without a grant: an approval cannot
   widen the fence it is checked against, and an off-list refusal does not spend the grant.
2. **The owner.** The call carries a grant for **this exact expression**: the §13o grant over the
   lease, an empty ref and an empty name (an expression names no control), the page's host, the verb
   `evaluate` and the SHA-256 of the expression exactly as sent — no trimming, no normalising, so a
   grant for one spelling is not a grant for another. The owner approves text they can read, shown
   whole within the expression bound. An agent's call carries none and is answered
   `attached.needs_owner` at the service door, before any `allow` row, tab or browser work; its
   sentence names no tool, because nothing an agent can call gives that approval. The grant is
   verified and **spent before** the expression runs: a lost grant costs a re-ask, an unspent one
   would cost a second run on one approval.
3. **The record.** The ledger carries the expression text on the `allow` row and on every `deny` row
   for an attached evaluate, capped at the expression bound the call was already held to. It can
   contain page data, or a secret the agent pasted into it; the rule that refuses stored-secret
   sentinels still runs first and catches only those. The text is recorded because the ledger is
   the answer to "what ran in that session", and an unrecorded program is not answerable.

**What this does not close, said rather than glossed.** The owner sees the code, not what it
returns; the result flows to the agent. An approval is therefore an approval of a program's *text*,
and an owner who approves a program that prints a credential has approved printing it. The grant
secret is a boundary only where the agent cannot read it (§13o). And the relay still forwards
`Runtime.evaluate` to a client that holds the protocol path (§13n's relay-door note); this decision
governs the commands the service speaks.

### A read just after the page moved

A snapshot taken the moment an acting verb, a navigation commit or a page-reported navigation
returns can be of a page that has not finished drawing, and `find` is a pure filter: its "no match"
is only as good as the render under it. So inside a short window after any of those the session
waits (bounded) for the document to report itself parsed and renders until two consecutive renders
agree, at most three; a `find` that still matches nothing is retaken **once** before the miss is
written, because two renders that agree on a half-built page are agreement and not completeness.
Outside the window a read renders exactly once, and a page that really lacks the text still says so.
The waits and the render count are bounded for the reason every wait over this bridge is: an
unbounded one holds a lease on a person's browser.

### Rejected

- **A tool that reloads or edits the list.** An agent-reachable surface for the fence.
- **A file that overrides the variable when set.** A bad file would then lower the floor.
- **Taking the valid lines of a partly malformed file.** The fence would depend on where somebody
  stopped typing.
- **A watcher or a timer.** Nothing needs to run between decisions, and a stat at the decision is
  the freshest answer there is.
- **Word tables or rules on an expression's content.** The approval of the exact text is the
  control; a table would teach a reader that a hole is closed when it is not.
- **Showing the owner the result before the agent has it.** The result's shape is the expression's
  choice and the agent is the caller; the residual above is the honest statement of it.

## 13r. A consequential click is asked about, and a button no form can receive is not a submit (2026-12-14)

**The need:** on a listed site, a click the word table or the submit rule called consequential
ended in `attached.needs_owner` and nothing more, so a person had to do each such step themselves
even for an ordinary download. Two things were wrong. A `<button>` with no `type` reports `submit`
whether or not any form can receive it, so on a page whose frames the broker cannot look into (and
which therefore counts as holding a secret field) every plain button became a submit and was
refused. And there was no way to say yes.

**The decision:**

1. A `<button>` that has no form owner (not inside a form, no `form` attribute naming one) and no
   explicit `type=submit` is read as an ordinary button. A button in a form, one a `form` attribute
   points at, and one that says `type=submit` stay submits. Nothing else about the secret-field
   rule moves.
2. For a click, a tick or a key press, a consequential step comes back `attached.needs_approval`
   instead of `attached.needs_owner`, when the caller is identified (the acting call carries a
   lease). The refusal says in plain words what would be clicked, on which site and page (the path
   only, never a query), why it counts as consequential, and the exact question to put to the
   owner, and gives an id. It carries nothing typed on the page.
3. The caller asks the owner by whatever means reaches them and repeats the call with
   `owner_grant` set to `approval:<id>`; a no, or no answer, is `decline:<id>`. The session matches
   the id to the exact step (lease, site, the whole page address, verb, control, ref, key)
   and its freshness (ten minutes), performs the step, and only then uses the approval up; a
   step that is refused further on costs the owner nothing. An approved step is remembered for
   the rest of the claim, for that same click on that same page, so it is not asked twice. A declined ask, a lapsed one, an id issued for another step and a spent one are
   each refused by name (`attached.approval_declined`, `attached.approval_expired`,
   `attached.grant_invalid`).
4. A step that may move money (a payment, transfer, trade, order or booking word on the control,
   a page path or host label that names one, or a submit or Enter over a page holding a password or
   card field or a frame the broker cannot look into) is asked in capital letters, and so is one
   that destroys something (delete, remove, cancel and their kind). Both are approved **one click
   at a time**: the approval is spent by the click, never remembered, and the next click is a new
   question. A key chord that pastes is never approvable, because what it would paste is a value
   the owner is not shown.
5. Not approvable, so still the owner's: any verb that carries a value (type, fill, select,
   fill_form, drag), every password, one-time-code and card field, a frame the broker cannot look
   into, a site off the act list, and the repeat guard. An operator's signed grant is unchanged.

**What this does not do, plainly:** the answer reaches the broker through the caller, because the
broker is a separate process that its client cannot be asked through. The broker therefore checks
that an answer belongs to the step it was asked for and has not been replayed, but it cannot tell
a real yes from an invented one. Each ask and each step performed is a row in the action log. Closing
the gap means the client answering an approval request on the broker's behalf, which the broker can
adopt without changing this contract.

**Considered and not built: a click-word tier that lets benign-looking words through.** The refused
labels it was meant for (a navigation tab called "Invest", an export row naming "Orders", an instrument row, a currency row) cannot be told
from the real thing by their words, and the structure that would tell them apart (a tab, a list
row) was never seen on a page that could be examined. With asking in place each of them is an
approvable step, remembered for the claim, and plural and gerund labels ("Orders", "Trading") are
not marked as money.

## 13s. One browser option per attached profile — a bounded list, and a profile identified by name and directory (2026-12-28)

**The need:** the attach extension is something an operator sets up in the profiles they use, and one
installation should be able to offer **one browser option per profile** — two profiles of one browser,
each with its own option, so work is pointed at the right identity by name. §13n's attached list was
capped at one name, on the reason given at the time: *one installation's relay answers for one
browser, and a second name would describe a second machine this build has no way to address
separately.* That reason was true only while a name could not say which browser it meant.

**The decision:**

1. **The cap rises to three, bounded like the other two lists.** The bound's reason generalises
   rather than disappearing: the count of processes and ports an installation answers for is a
   property of configuration, not of how many callers connect, and a name describing a browser
   nobody gave it facts for is configuration guessing — §6.1's refusal, applied to the list. What
   dissolved the one-browser reason is that each name can now carry the facts that make it a browser
   of its own (point 2), and that every attached session binds **its own** relay — its own loopback
   port, its own unguessable per-lease paths (§13n) — so N names describe N separately-addressable
   browsers.

2. **A profile is identified by its configured name, and the facts the name carries.** The name is
   what a caller claims by, the store's key and the tab group's label. The name's facts are the
   binary (`BROKER_BROWSER_<NAME>_PATH`) and, for the attached kind, the **profile directory**
   (`BROKER_BROWSER_<NAME>_PROFILE` — the sibling family of the binary family, declared as a shape
   for the same reason): the name of one profile directory inside the browser's own user-data
   directory, the value Chromium's `--profile-directory` flag takes. Unset means the browser's own
   default profile — a single-profile configuration needs no configuration. The extension's
   connection identity is **not** how a profile is identified: it is a property of the extension's
   installation, not of the profile (point 3).

3. **The extension id stays one global value, with one documented requirement.** An unpacked
   extension's id derives from the extension's directory path: the same directory loaded into two
   profiles carries the **same** id, and different directories carry different ids. So the supported
   configuration is to load the extension from **one directory** into every configured profile, and
   one id is the id everywhere. **Rejected: a per-name extension id family.** It would serve a setup
   — separate copies of the extension per profile — that this build declines, and it would add a
   configuration surface for a fact that belongs to the installation rather than the profile; and no
   startup check could see a mismatch, because a wrong id is shaped correctly. The failure mode when
   the requirement is broken is at the door where it happens: the extension's upgrade is refused by
   the Origin check, and the connect page is not found.

4. **Why two profiles carrying the same id do not collide — proved, not asserted.** The relay's
   admission is per-session: each attached session binds its own loopback port with its own
   per-lease uuid paths, and the Origin check (`chrome-extension://<id>`) belongs to the relay that
   session configured, not to the id as a global key. Two relays can both be configured with the
   same id and both admit it, and neither ever sees the other's traffic. `tests/attach/relay.test.ts`
   pins it: two bridges, one extension id, each admitting its own extension; a tab opened through
   the first reaches only the first mirror and the first extension's call log; and an impostor
   Origin is refused by each relay while the other's real extension stays connected.

5. **Two names must describe different browsers.** The (binary, profile) pair must differ across the
   attached list: two names resolving to the same pair are one browser described twice, and the list
   would say a number it does not have — the name-list reader's duplicate refusal, one level over.
   Refused at startup, naming both names and the ways out: a profile directory of each one's own, a
   different binary, or one name. This is the *a second name without the facts that make it a second
   browser* case, caught before any lease. **Rejected: requiring a profile directory for every
   attached name whenever there is more than one** — that would refuse two different binaries on
   their default profiles, which are two browsers. Distinctness of the pair is the honest rule.

6. **The profile family is walked for the attached kind only.** A launched browser's profile
   directory is computed from the profile root and the name (§1.2), so there is nothing there to
   configure — and a profile variable set for a configured launched name **refuses the spawn rather
   than being ignored**: a configured value that is quietly ignored is worse than an absent one,
   because the operator believes the mechanism is live. A value that is not one directory name —
   blank, a null byte, a path separator, a dot segment — refuses at startup naming the variable.

**What this does not do, plainly:** the service never touches the profile directory — the browser
resolves it against its own user-data directory when the connect page opens — so a name that does
not exist in that browser is a fact the browser reports, not one configuration can check. And the
same-directory requirement of point 3 is documentation, not enforcement: nothing at startup can see
which directory an extension was loaded from.

### 13s, continued: a token per profile, names, and a chosen default

The extension makes its token per profile and answers a wrong one by refusing rather than asking, so
one shared value cannot serve two attached browsers. Each may hold its own, and the shared one is
sent only when a single browser is attached: with two, nothing says whose it is.

Which browser to prefer is the operator's knowledge, not this service's, so labels, the line saying
when each is the right one, and the default are configuration. An operator may make an attached
browser the default, which is their explicit choice and the only way an unnamed claim reaches one.
An unreachable default falls back to the first signed-in browser and says so on the result, because
a silent swap would read as the person's sign-ins having lapsed.

## 13t. Running the broker on the person's device — remote spawn over stdio, one store per device, and what does not cross (2026-12-28)

**The question:** a person is physically at one machine while a chat runs on another; when they run
the broker, it should be able to run on either and default to the one they are at. The design below
decides *where the broker may run* when the two machines differ and what crosses between them when
it does — and, stated first so it is not discovered later, what this entry does **not** deliver.

**The design: remote spawn over an ssh transport the two machines already have.** The broker process
runs on the person's device; its standard input and output cross an ssh session. The remote device
needs node and this build installed, and the environment passed to it explicitly. Nothing new
listens anywhere: the service is still spawned per session and dies with it (§13e), the no-socket
ruling stands (§13f), and the browsers stay beside the service (§8). §8's one machine is not split —
service, browsers and store all sit on the person's device, exactly as if the caller were sitting at
it; what moves is the caller's terminal, not the service's neighbourhood. Nor is this the driver
interface's remote implementation (§8's preserved option): no browser is driven across machines —
the whole service moves, and the driver stays machine-local.

Two consequences of the transport, stated because they are easy to miss. An ssh session forwards
neither the caller's environment nor the caller's working directory, so the remote environment is
passed explicitly — and **every path in it is absolute**: the one place the service reads the
working directory is `path.resolve` on a *relative* configuration value, so the same relative value
means a different place depending on where the process was started. Both halves are proved rather
than asserted. A spawned case starts the real shim from a foreign working directory on a minimal
explicit environment and shows it serves, exits, and writes its store only where the environment
said (`tests/tool/spawned.test.ts`). A configuration case pins a relative value resolving against
the working directory — two directories, one variable, two answers
(`tests/config/environment.test.ts`). And when the ssh session drops, the broker's standard input
closes, the session ends, and leases reconcile the way §13e intends — a drop is a caller going
away, which the design already answers.

**The store treatment, complete.** One store per device. There is no shared or synchronised store:
a write-ahead-logged SQLite file over a network share is a concurrency contract this design does
not buy, and §8's lease state was never an archive. A device that stops running the broker keeps
its store as orphaned history — stranded tabs, the recorded tab budget and the lease rows stay
there until that device runs the broker again; nothing merges, and no other device's hand cleans up
after it. A chat that also has a store on its own device keeps it: two stores, two arbitrations,
no coordination between them. That is §8's partition — lease state lives and dies with the host —
stated rather than hidden.

**What crosses the wire, and what does not.** Read, capture and download answers return a path to
the artefact — relative to the broker's artefact root, never bytes and never absolute (SCHEMA
§1.7a: no absolute path is ever stored anywhere). With the broker on the person's device and the
chat elsewhere, those paths name files the chat cannot open. So the answers split, and the split is
the point:

- `browser_read`'s `inline` mode is the only cross-device route: the artefact text comes back in
  the answer itself. The path that still comes back alongside it is machine-local.
- `browser_capture` and `browser_download` have no inline mode — they return the path and nothing
  else — so their results stay machine-local, and a chat that cannot open the file gets a path it
  cannot use.

Plainly: with the broker away from the chat, *content* crosses only when a read asks for it inline;
everything else the surface writes stays on the machine that wrote it. The doctor report says which
machine it ran on — the host's hostname and nothing more — because "where did this land" is the
first question this topology raises, and the hostname is a hint for a caller that meant to reach one
machine and can see which one answered. It is not an identity: it may differ from any name a person
has given a device, and it carries no path and no username.

**Rejected: a relay reachable across machines.** It is the socket §13f deleted, with a new listening
surface and a new attack surface, and on top of that a partitioned-lease problem: a relay standing
between two arbitrations is a third thing that has to survive, be trusted, and be reconciled with
both. An existing device port-forward — opening another machine's loopback port on this one over a
connection the two already have — does not change the answer, for three reasons. The broker's relay
port is **ephemeral per lease**, not a fixed port on offer, so there is no port to forward. A
forward's lifecycle hangs off a user-facing switch, so it would be plumbing a person has to operate
for a session that should be invisible. And ssh carries the session's stdio with no plumbing at
all — nothing to open, nothing to keep open, nothing to authenticate beyond the ssh access the
design already assumes.

**What this design does not deliver, plainly.** No change in this repository alters where any chat's
broker runs. The defaulting — *which* machine the caller spawns on — is the caller's decision, made
by the application that spawns the broker, and it is not built here. What ships is the design and
the proof that its runtime assumptions hold: the service starts and serves from whatever working
directory and environment it is handed. A reader must not read this entry as "the default works";
the default is caller-side, and this repository only describes it.

## 14. Still open

Closed items keep their place here as struck-through pointers rather than being deleted, because
**an item that vanishes from this list reads as forgotten rather than settled** — and a reader who
cannot tell the two apart will raise it again.

**Closed 2026-08-18 (§13e):**

- ~~**The partial-index question in §13b.**~~ **Closed** — measured working, and with raw SQL neither
  of the two unfree answers is needed. §13e. *(Count corrected 2026-08-24: three verified indexes
  became two when the baselines store was deleted — see §13f, which records the weakening rather
  than editing the number.)*
- ~~**The licence.**~~ **Closed: MIT.** A real `LICENSE` file is still required before publication;
  the decision does not grant anything on its own. §13e. Blocks `MILESTONES.md` #2.

**Closed 2026-08-24 (§13f).** Nine questions were answered in one round, and most were answered by
deleting the thing that raised them:

- ~~**The visual surface, reopened by the daemonless ruling.**~~ **Closed: nothing is served.** The
  operations view is a generated self-contained HTML file, opened from disk, labelled as a snapshot.
  §13f. It applied the original test — *what does this buy a page that displays six numbers?* — and
  the answer was *nothing*.
- ~~**How an unauthenticated surface should behave off-machine.**~~ **Moot, not decided.** Every
  option concerned binding a served surface to an address, and nothing is served. §13f.
- ~~**How a baseline gets its generated name.**~~ **Moot, not decided.** The question existed only
  because a baseline carried lineage; the baseline concept is deleted. §13f.
- ~~**Where settings live and what may edit them.**~~ **Closed: environment variables only, no
  settings table.** Every value has a working default and `.env.example` documents the set. §13f.
- ~~**How several processes agree on one tab budget.**~~ **Closed: a one-row check.** The first
  process to open the store writes the value; a later process whose environment disagrees refuses to
  start. §13f.
- ~~**Whether the stored page-address column is worth its sensitivity.**~~ **Closed: deleted.** It
  cached something the browser knows and was read only when the browser was reachable anyway. §13f.
- ~~**Whether the lease key could be implicit.**~~ **Closed: explicit on every call.** Delegation
  decides it — an orchestrator must be able to hand one specific subagent the key. §13f.
- ~~**The queue-entry lifetime, and how far it should exceed the lease lifetime.**~~ **Closed: both
  ten minutes, deliberately equal.** The asymmetry argument was wrong — polling is renewing, and
  under strict ordering a longer queued lifetime blocks everyone behind it. §13f.
- ~~**Whether the escalation reason should be a fixed set.**~~ **Closed: free text**, because the
  resolution study needs to learn reasons nobody thought to list. §13f.
- ~~**Multi-tab hold-and-wait deadlock.**~~ **Closed, and nothing was added to admission.** Neither
  all-or-nothing admission nor an acquire-everything protocol was taken: the first buys back the
  reservation arithmetic a grant-is-one-tab deleted, and the second is advice the service cannot
  enforce. What the case actually needed was information, not scheduling — a caller only starves
  here when it does not realise the capacity it waits for is partly capacity it holds. So a refusal
  names the leases the asking session already holds, advises starting with those, and offers
  release-and-retry; the transaction that counts live leases already knows the session, so detection
  is one comparison. It is recorded as a decision, because each occurrence resolves itself invisibly
  and only the ledger can show it becoming common. §2.3a.

**Open:**

0. **Whether this is ever published, and what `serverInfo` should then say.** `package.json` is
   `"private": true` with `"version": "0.0.0"`, no `files` field, and a `bin` pointing at a raw
   TypeScript file. `README.md`'s position — *installation is the whole of deployment* — is coherent
   and matches a service that binds nothing, but it makes install git-clone-only: it cannot be
   installed or run from the registry by anyone. That is very likely the intended design; what makes
   it worth an entry is that `private: true` and `0.0.0` read as *not yet considered* rather than as
   *decided*, and §13h now has a `serverInfo` version literal that has to agree with the answer.
   **Not a defect and not blocking the handshake** — a client spawns a path and never consults a
   registry.
1. **Whether the four capabilities added in §13f cover what the refused arbitrary-code verb was
   being used for.** The arguments **have since been sampled**, and the presumption they were tested
   against was half right. Of **328 calls across 53 sessions**, 186 (56.7%) are expressible on the
   surface as designed — the largest single group, 54 calls, being a bare page-expression wrapper,
   which is somebody reaching for the unsafe verb to get the safe one. The remaining 142 drove the
   four additions: storage seeding (40 calls / 25 sessions), media emulation (19 / 9), console
   collection, and browser choice. **What is not yet known is whether those four close the
   remainder** — and unusually, the design ships the instrument that answers it: the feedback tool's
   `no-path` category, filtered, is exactly this question asked of the callers who hit it. Not owed
   before launch; owed before the feedback tool is retired.
2. **The capture-policy numbers (§13d) — now largely answered.** The resolution-ladder study
   (`MILESTONES.md` #34) has run and **kept all three rungs**, so the numbers themselves are settled
   with evidence rather than argument. §13f settles the escalation reason's *shape* as free text,
   which is what let that study learn anything. **What remains open is narrower than the original
   question:** the absolute legibility floor, which the study bounds but cannot answer, because no
   automated instrument can establish what a reader can read.

## 13u. One process for every caller, when an attached browser should show one group

The extension makes one tab group per connection and a connection cannot join another's group. A
process per caller therefore puts each caller's tabs in a group of their own, and nothing the service
does inside a process changes that. So an operator may have one process serve them all.

It is off by default, because it gives up "nothing is kept running". What it keeps: no port (a named
pipe or a socket beside the store), one protocol (a caller's process only forwards lines), and every
rule in the service layer. A caller that cannot reach the process serves itself, at the start or
later, if the process goes and cannot be had again.

What one process must keep apart, since a process each kept it apart for free: the act-site list is
each caller's own, sent when it connects and read at every call; an arbitration transaction commits
in the turn it began, so two callers never share one; and whether a page moved is counted per tab.
It also never opens a browser connection only to close a tab: those of an ended connection are
already closed.

A process of its own gives its attached tabs back by exiting, so the shared process does that when a
caller's stream ends, sweeps lapsed leases on a timer, lets an idle attached browser go, and ends
itself when nothing is left. Launched browsers' leases outlive their caller as before.

The connect page's own tab becomes the blank tab of the group, so the first lease is given that tab
instead of a second one beside it.

Rejected: shipping a changed extension that merges groups by title. It moves the fix into something
the operator must install by hand in every profile and keep in step with the upstream one.

## 13v. A saved login is signed in by the service, from a sealed ticket (2026-12-31)

A caller should be able to sign in to a shop on a person's browser without ever holding the password.
The app that keeps the logins seals one into a ticket under the owner-grant secret it already shares,
bound to the lease, one minute, once; the service opens it and does the whole step (§3.8b). Nothing
new listens, and whatever forwards the call sees only ciphertext.

**The step is one fixed order, not a use of `act`.** The acting verbs keep refusing password fields.
Fields are filled and the button pressed inside an isolated world by one function that holds the
elements it found: a reference or a selector resolved again could land on another element, and keys
typed land on whatever holds focus. A refusal is always preferred to a guess about which form,
field or button is meant.

**A refusal means nothing was typed.** The app holding the logins stops using one that keeps failing,
so that an account is not locked; it can only count attempts if an attempt is never reported as a
refusal. Once the username or password may have reached the page the answer is an outcome.

**The value stays in memory for as long as the tab does**, so the outputs can be scrubbed of it, and
whatever cannot be scrubbed (a picture showing it, a file, an expression's result) is refused.
Scrubbing is by exact match over every value the browser's session holds, because tabs paired by
position can be swapped.

Rejected: a resolver command the service runs (it would answer any lease asking by name, on every
read); painting over fields in a capture (an attached page is never written to for a picture);
keeping the value in the store (the store holds names only).

