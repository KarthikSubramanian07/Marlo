# Decisions

Architectural decisions with the reasoning and, where one exists, the measurement that settled it. Each entry states what would make it wrong, because a decision record that cannot be falsified is a press release.

Numbering is stable. Superseded entries stay, marked, with a pointer forward.

---

## D-001: The repository is public and MIT

**Status:** accepted.

Marlo's entire claim is that its accuracy is verifiable. An unauditable verifier is a contradiction: "trust our error rate" is the same sentence as "trust our compliance score", which is the sentence this project exists to argue against. The calibration table has to be inspectable, the corpus it was computed from has to be inspectable, and the code that computed it has to be inspectable, or the number means nothing.

Two secondary consequences, both load-bearing rather than incidental. Public repositories get unmetered GitHub Actions minutes, which is what makes it affordable to run three engines across 1134 test cases on every push. And MIT rather than a copyleft licence keeps the engine adapters usable by the tools Marlo wants to be measured against, including the commercial ones, because a calibration harness that competitors cannot legally run is not a shared standard.

**Contributor licensing is DCO, not a CLA.** A CLA is a legal document at the contribution boundary, and the contribution Marlo most wants is a false positive report from someone who is annoyed. Asking that person to sign an agreement first is how the highest-value inbound signal gets lost. `git commit -s` and a required DCO check is the entire mechanism.

**Wrong if:** a contribution turns out to require patent grants that MIT does not provide, which would be a licence problem rather than a policy problem.

---

## D-002: The codemod core is TypeScript, not Rust compiled to WASM

**Status:** accepted. Explicitly considered because the brief invited it.

The contribution funnel for this project is new ACT rule implementations. A rule is a pure function over a DOM. The property that matters more than any other is that someone can add a rule without reading the pipeline.

Rust to WASM would mean a contributor adding a rule needs a Rust toolchain, needs to reason about the WASM boundary, and cannot use the same DOM types as the rest of the codebase. That cost is paid on every contribution, forever, by people whose motivation is that one rule bothers them.

The measurement that settles it: the full pipeline over the demo app, three engines plus re-verification, completes in well under a second in-process. There is no performance problem. Choosing Rust would buy a solution to a problem this project does not have and pay for it in the only currency it cannot afford.

**Onboarding cost of the choice actually made**, since the brief asked: an engineer needs Node 22, `pnpm`, and TypeScript. No native toolchain, no cross-compilation, no `wasm-pack`. `pnpm install && pnpm test` on a clean machine with no network.

**Wrong if:** the corpus grows by an order of magnitude and calibration regeneration stops fitting in CI, or someone wants to run the engine inside a browser extension where bundle size dominates. Both would justify extracting only the edit-application path, which is the one piece with a narrow interface.

---

## D-003: Findings are routed to one engine per rule, not unioned across engines

**Status:** accepted. This is the decision the research forbade the alternative to.

Testaro integrated ten engines and roughly a thousand rules, was published at SIGACCESS, was adopted at CVS Health, and reached almost nobody. The reason is in the ensemble literature it cites: tools find largely disjoint issue sets with poor inter-rater reliability. Union them and recall rises while signal-to-noise falls. A developer handed ten engines' output has a triage problem, which is worse than the detection problem they started with.

So: where several engines implement the same ACT rule, the calibration table says which is measurably best at it and that engine's finding is the one reported. Agreement and disagreement are both recorded on the finding, because both are information. Where only one engine implements a rule, the finding carries that engine's measured accuracy for that rule and nothing more.

**The one-directional invariant limits this.** Routing decides who reports; it does not let Marlo suppress a peer. If any peer engine reports a failure for a rule, Marlo may not report clean for that rule. It may dissent, and the dissent is recorded with the engine that disagreed and the calibration evidence for preferring the router's verdict. Implemented as a property test rather than examples, because an invariant checked by three cases is an anecdote.

**Wrong if:** the calibration data shows that for some rule no engine is reliably better and their errors are uncorrelated, which is the one situation where a union genuinely beats a choice. That would be a per-rule exception with the data attached, not a change of default.

**What the measurement later showed, and what this decision now means.** Measured case by case in `calibration/analysis.json`, the invariant makes the reported outcome of a rule exactly the union of the engines' failures: a rule is reported failed when, and only when, some engine failed it, which the invariant test asserts over all 256 combinations. So routing does not choose what is detected. It chooses which engine's finding is reported for each failure, with that engine's locator, evidence and measured confidence, so a failure several engines see is listed once rather than four times, and it decides what a clean result for a rule rests on. The analysis also found that routing chosen without the case being scored is not more accurate than the best single engine on the official corpus. The decision stands as a decision about presentation and provenance, and the claim that routing is an accuracy mechanism is withdrawn until the rated real pages can test it. HONESTY.md entry 17.

---

## D-004: The calibration table publishes two accuracy views, not one

**Status:** accepted. This is the novel part and it came out of reading the grading protocol properly.

W3C defines how to grade an implementation against a rule's official test cases, in `pages/implementations/mapping.md` of the ACT rules repository:

| Example type | Allowed outcomes                     |
| ------------ | ------------------------------------ |
| Passed       | `passed`, `cantTell`, `inapplicable` |
| Failed       | `failed`, `cantTell`                 |
| Inapplicable | `inapplicable`, `cantTell`, `passed` |

`cantTell` is allowed everywhere. A tool that returns `cantTell` on all 1134 test cases is, under the official protocol, a correct implementation of all 91 rules that have test cases.

That is not a flaw in the protocol. It grades whether a tool _misleads_, and a tool that says "I do not know" has not misled anyone. It is simply not the question a developer is asking, which is whether the violation will be found and whether a clean report means clean.

So the table carries both, per rule per engine, side by side:

- **ACT consistency**: `consistent`, `partial`, or `incorrect`, by the official protocol. Comparable to W3C's published implementation reports.
- **Strict precision and recall**: `cantTell` counted as no detection. What a user experiences.

Publishing only the first would be flattering and standard. Publishing only the second would be incomparable with everyone else's numbers. The gap between them is the column nobody publishes, and it is the number most likely to embarrass Marlo, so it goes on the front page.

**Wrong if:** the strict view turns out to punish a rule for a `cantTell` that is genuinely the correct answer, where the test case is ambiguous rather than the engine being weak. That is a real possibility and the mitigation is that the table reports `cantTell` counts as their own column, so a reader can see whether low strict recall is caution or incapacity.

---

## D-005: The default renderer is a Node DOM, and rules declare the capabilities they need

**Status:** accepted.

Headless Chromium needs roughly 300 MB and hundreds of milliseconds per page. Free Cloudflare Workers give 128 MB and 10 ms of CPU. That gap is not closable by architecture.

The measurement that reframed it: axe-core, Alfa, and HTML CodeSniffer all run against `happy-dom` in Node, with no browser binary, no network, sub-second. So the question is not how to afford Chromium but which rules genuinely need it. They are the ones needing CSS layout, paint order, or interaction: contrast, visible focus, zoom clipping, orientation lock, keyboard traps. Roughly a dozen of 94. Everything Marlo auto-fixes is decidable from the DOM.

A `Renderer` therefore declares capabilities (`dom`, `layout`, `paint`, `script`) and a rule declares requirements. **A rule whose requirements the active renderer does not meet returns `unsupported`, which is reported as unsupported and never as a pass.** This is the sibling project's principle that a check which crashed must not be indistinguishable from a check that found nothing, applied to a missing capability. It is the difference between "Marlo found no contrast problems" and "Marlo did not look".

**Wrong if:** a rule that declares no layout requirement diverges between the two renderers. CI runs the corpus through both and diffs the resulting tables specifically to catch that, and such a divergence means the capability declaration is wrong, not that the renderer is.

---

## D-006: Repairs are byte-range edits against original source, and there is no code path that emits a rewritten file

**Status:** accepted.

The LLM accessibility literature catalogues "fixes drifting into UI redesign" as a dominant failure mode: asked to fix a contrast violation, a model returns a restyled component. Discouraging that in a prompt does not work, because the thing being discouraged is the model's natural output shape.

So the repair layer's output type is a list of `{ start, end, replacement }` against the original bytes, plus the ACT rule each edit serves. Before application every edit is checked against an allow-list of accessibility-relevant attributes and structural operations. Marlo cannot reformat, cannot reorder imports, cannot reflow whitespace, and cannot touch a line it did not need to touch, because there is no function that takes a file and returns a different file.

Three properties follow and are property-tested rather than example-tested:

- **Idempotent.** Applying twice produces one change; re-running on repaired source produces an empty edit list.
- **Deterministic.** Same input, same edits, same order.
- **Minimal.** The union of edited ranges contains no byte that is not part of an accessibility-relevant construct.

**Wrong if:** a legitimate repair needs a change that cannot be expressed as a bounded edit, for instance inserting a skip link that requires a new element plus a target `id` plus a style rule. That case is handled by allowing multiple edits per fix and an explicit structural-insertion operation with its own allow-list entry, and if a repair ever needs more than that it is a flag.

---

## D-007: Cloudflare Browser Rendering is the first dollar, and it is a seam rather than a dependency

**Status:** accepted.

The brief required the first dollar of variable cost identified precisely. Here it is.

Everything Marlo ships costs nothing at any volume, because the compute is either the caller's own machine, unmetered public-repository Actions minutes, or static Pages hosting with no egress charge. One component breaks that: rendering a page in a real browser on infrastructure Marlo pays for, which is what a hosted "scan this URL" service would need.

The candidate is Cloudflare Browser Rendering, and the account this was built against already has the `browser (write)` scope, so the seam is testable by anyone who chooses to pay for it. It is metered by browser time and concurrency, with a free daily allowance and per-unit charges beyond it. **Marlo does not commit those per-unit figures to this document, because Cloudflare's published rates change and a stale price in a decision record is worse than a pointer:** the current rates are at [Browser Rendering pricing](https://developers.cloudflare.com/browser-rendering/platform/pricing/), and `docs/cost-model.md` carries the arithmetic in terms of the rate rather than a hard-coded number, so it stays correct when the rate moves.

What matters architecturally is the shape, and the shape is: `RemoteRenderer` implements the same `Renderer` interface as the other two, is not imported by any default code path, and has no adapter written in this pass. Nothing Marlo currently does requires it. If a hosted scanning surface is ever built, this is the line item, and the graceful degradation is already specified by the capability model: with no remote renderer available, layout-dependent rules report `unsupported` rather than failing the run.

**Wrong if:** someone builds the hosted surface without also building the metering and the cap, at which point the first dollar becomes an unbounded number of dollars. That is why the seam is empty rather than convenient.

---

## D-008: Marlo's own engine is graded in the same table as its peers, with no exemption

**Status:** accepted.

The sibling project's worst defect survived because its auditor searched for the same incorrect URI its writer emitted. It confirmed its own bug and reported full compliance. Two of three checkers agreed and both were wrong.

`@trymarlo/rules` therefore appears in `calibration/table.json` as one engine among four, measured by the same harness against the same corpus, with the same two accuracy views. `@trymarlo/rules` does not import `@trymarlo/engines`, so it cannot see peer results while deciding, and the dependency direction is enforced by a dependency rule rather than by convention.

The uncomfortable consequence is accepted deliberately: where a peer is measurably better at a rule, the router sends that rule to the peer, and the table shows Marlo losing. That is the correct outcome and it is publicly visible.

**Wrong if:** the harness ever grants Marlo's engine a code path the peers do not get, including something as small as a different timeout.

---

## D-009: No generated alt text where the page does not supply the meaning

**Status:** accepted. Borrowed wholesale from the sibling project, and the reasoning is the borrowed part.

A confident wrong description is worse than an absent one, because a reader can detect an absence and cannot detect an error. So:

- Decorative images are marked decorative, confidently, where the evidence supports it.
- A description is written only where the page itself supplies the meaning: a `figcaption`, an adjacent heading, the text of a link the image is the sole content of, or immediately surrounding text.
- Everything else is a flag, carrying the location, the criterion, and what a human needs to decide.

This is a narrower claim than most tools make. It is also the one that survives contact with a screen reader user.

**Wrong if:** nothing currently foreseeable. A model good enough to describe an arbitrary image correctly would still not know whether the description is the one this page needs, which is a context problem rather than a vision problem.

---

## D-010: The site is generated static HTML with no framework, and it reads its numbers from the table

**Status:** accepted.

The sibling project's third defect was a web page asserting a hard-coded one hundred percent in static markup, with a progress indicator advancing on `setTimeout` while nothing happened, and a real audit result that came back from the API and was never read. It now carries two tests that exist only because of that: no `setTimeout` in the script, and no static tick in the markup.

Marlo's site displays accuracy numbers. The failure mode is identical, so both tests are copied directly into `apps/site/test/no-theatre.test.ts`, plus a third: **every number rendered on the site is traced to a field in `calibration/table.json`, and the test fails if a numeral appears in a claim position without a source.** A site about verifiable accuracy that types its accuracy into HTML would be the joke the whole project is about.

No framework because the site is nine pages and a build script, and a client runtime would be more code than the content. Server-rendered by definition, which is also the fastest path to the SEO requirements and to an LCP budget that CI can enforce.

**Wrong if:** the site grows an interactive surface complex enough that hand-written DOM code becomes the larger risk, for instance a live scanner. That would be a Worker with a small client bundle, not a rewrite.

---

## D-011: Pull request remediation is opt-in and off by default, and the safety boundary is enforced in code

**Status:** accepted.

Unsolicited pull requests are how tools get uninstalled. The permission is earned by the accuracy number, not assumed at install time.

The boundary is not a policy, it is a set of assertions. Marlo opens pull requests. It never merges, never pushes to a default branch, never deploys, never force pushes, never rewrites history. Encoded in the token scopes the Action requests, documented scope by scope with the reason each is needed in [SECURITY.md](SECURITY.md), and asserted by tests that fail if a forbidden operation becomes reachable.

**Wrong if:** someone wants an auto-merge mode. The answer is no, and it is a brand decision rather than a technical one: the two permanent rules are that Marlo never sells remediation services and never sells a conformance report to anyone it rates, and merging its own diffs is the same conflict of interest in a smaller box.

---

## D-012: The corpus is vendored, not fetched

**Status:** accepted.

The W3C Software and Document Licence permits it, with the notice travelling along and modifications marked, which `corpus/act/NOTICE.md` and `scripts/fetch-act-corpus.mjs` handle.

Two reasons it is not a convenience. CI has to be green with no network, which the brief required and which is also the only way the offline stub story is true rather than claimed. And a calibration number that silently changes because an upstream file changed is not a calibration number; it is a reading. Regeneration is a deliberate commit with a diff someone reviews, and `pnpm corpus:verify` fails if the vendored corpus does not match its recorded counts.

**Wrong if:** the corpus starts changing often enough that vendoring produces constant churn, at which point pinning to an upstream tag would be better than a copy. It does not currently.

---

## D-013: Commit credit follows Git Author, with a written rewrite policy

**Status:** accepted.

GitHub's contributor graph and commit pages attribute work by the Author name and email on each commit, and by `Co-authored-by:` trailers that use a GitHub-linked address. Pull request openers, issue assignees, and CODEOWNERS lines are not Authors. Treating them as Authors without commits is how credit becomes theatre.

The policy in CONTRIBUTING.md is the operational form: contributor commits keep the contributor as Author; maintainers prefer rebase merges; a substantial rewrite either lands the original commits first or carries a required `Co-authored-by:` for the person whose work was replaced; machine emails and AI co-author trailers are refused by `scripts/check-signoff.mjs`. CREDITS.md is the human-readable roll for people with write access who have not yet committed, so Aarush Chavali, Ishan Garg, and the other collaborators are visible without inventing history.

**Wrong if:** a contributor's measured work routinely lands under a maintainer Author with no trailer and no prior commits of theirs on the branch, or if the check starts accepting `*.local` Author emails again.

---

## D-014: The real pages are rated by two language models, a third resolves, and the raters are graded

**Status:** accepted.

The real-page corpus needs ground truth, and two independent people were never available to give it. Waiting for them left the one test this project most needed, accuracy on pages people actually scan, permanently open. So the cells are rated by two different language models, each in its own context, with the protocol written for people unchanged: four answers, a note for every failure and every `cantTell`, the pre-screen treated as a suggestion, and every disagreement written down and settled by a third model that saw only the disagreements. The raters received the page, the normative rule text and the ACT glossary, and nothing from this repository, and were instructed to write any check from the rule text rather than run an engine.

Three things keep this from being the circularity it sounds like. Every sheet, resolution and published figure names the kind of rater and the model, and the schema refuses a rated cell without them, so model ground truth cannot be read as human judgment. The raters are graded: the same raters, under the same instructions, rated every ACT test case of every implemented rule, renamed so nothing revealed the answer, and their agreement with the W3C's human-written expected outcomes is published in `corpus/real/adjudication/RATER-VALIDITY.md`. And the protocol for people still stands: a person who rates later uses fresh sheets, and the two sets of figures are published side by side.

**Wrong if:** the raters' agreement with the W3C outcomes is low enough that the error in the ground truth is comparable to the error being measured, or a person rating a sample of the pages disagrees with the adjudicated labels much more often than the ACT measurement predicts. Either would mean the real-page figures measure the raters as much as the engines, and they would be withdrawn, not adjusted.

## D-015: The playground fetches a page's HTML, with a real browser when a site refuses, and the rules still run in the visitor's browser

**Status:** accepted.

Pasting a page's source is a step almost nobody can take, so the playground on `/try/` accepts a web address. A browser may not read another site's HTML, so something has to fetch it, and `/try/fetch` on the site's own Worker does: it returns that one page's bytes, and the rules run in the visitor's browser as they do for a paste. The plain fetch is one request through Workers, inside the free allowance at any volume this site sees, and when that allowance runs out requests fail rather than bill.

The limits are what stop it being an open proxy. It serves callers whose browser reports a same-origin request, so another website's script cannot use it. It fetches only http and https URLs on default ports, by public hostname, never an IP literal, `localhost` or a local suffix, and it re-checks every redirect against the same rules, stopping after five. It returns HTML only, under three megabytes, within ten seconds, labelled as bytes so no browser renders the response as a page of this origin, and it stores nothing. The page's own scripts never run: the preview frame has no `allow-scripts`. A GitHub repository needs no fetch at all, because GitHub's API and raw file host allow browsers to read them directly, and the page's content security policy names exactly those destinations.

Some sites refuse every request from Cloudflare's Workers, by network or by the `CF-Worker` header Workers add: the W3C's own inaccessible demo answers 403 whatever the user agent, and Hacker News answers 419. Others build themselves with JavaScript, so their HTML holds little to check. A plain fetch cannot get either from this site, and a playground that only works for some addresses is not one people trust. So for those two cases, and only those, the site asks `marlo-fetcher`, a Worker with no public address reachable only through the site's service binding, to load the page in Cloudflare Browser Run and return the HTML the browser ended up with. It applies the same address rules again, skips images, fonts and media, waits once if Browser Run is rate limiting it, and returns at most three megabytes. A refusal for a reason a browser cannot change, such as a page that is missing, not HTML or too large, never starts a browser.

This is the first use of the line item D-007 named, and it is deliberately narrow: fetching one page's HTML, not rendering pages on Marlo's behalf as a hosted scanner would. Its cap is its own, not only the plan's. The Worker keeps a daily budget of browser time in a KV namespace, charges each render what Browser Run reports it used, and refuses once the day's budget is spent, with no browser started. The budget defaults to ten minutes a day, the Workers Free allowance, so on that plan nothing changes, and on a paid plan thirty-one such days stay inside the hours the plan includes. Without the KV binding the Worker refuses to render at all, so a misconfigured deploy fails closed. KV is eventually consistent, so the budget can be overrun by the renders already in flight when it runs out; that is a few browser minutes, and it is why the default is not set any closer to the paid allowance. The current limits and rates are on Cloudflare's [Browser Run pricing](https://developers.cloudflare.com/browser-run/pricing/) page rather than restated here, for the reason D-007 gives. What is left uncovered, and the page says so: a site that refuses a real browser too. The bookmarklet covers that, because it runs on the page as the visitor's own browser drew it.

**Wrong if:** the endpoint is used for something other than the playground at a volume that matters, or a request can be made to reach an address the rules refuse. Either would mean it is a proxy with a playground attached, and it would be removed rather than patched around. Or the daily budget stops being the binding limit: if it is raised past what a paid plan includes, the fallback starts costing money per visitor, which is exactly what D-007 warns about.

## D-016: A rule may read resolved display and visibility to narrow its scope, and still declare only `dom`

**Status:** accepted. Narrows the "wrong if" of D-005.

Several ACT rules leave out what is not rendered or not perceivable: an element that is not in the sequential focus navigation (6cfa84), a control with no visible text content (2ee8b8), an owned element or an image outside the accessibility tree (bc4a75, 5c01ea, e88epe). From the DOM alone those rules can see the `hidden` attribute and inline styles, and nothing a stylesheet does. Declaring `layout` would make each of them `unsupported` on the static renderer, which publishes no verdict at all for a rule that is otherwise decidable from the markup.

So they declare `dom`, and `isNotRendered` and `isVisibilityHidden` in `packages/rules/src/dom.ts` read the resolved `display` and `visibility` where the renderer supplied them, and the attribute and inline styles where it did not. The test for whether that is allowed is the direction of the gap. Each of these rules uses the answer only to take an element out of scope, so on the static renderer a stylesheet-hidden element stays in scope and the rule over-reports, naming an element a reader can check. It does not turn a failure into a pass nobody can see, which is the false negative AGENTS.md's `layout` rule exists to prevent, with one known exception: an element carrying the `hidden` attribute that a stylesheet displays anyway reads as unrendered on the static renderer, as it always has for `isHiddenFromAssistiveTech`, which already read the resolved `display` this way.

This does mean these rules can give different answers under the two renderers, which D-005 named as the sign of a wrong declaration. The divergence is expected for them, it is always the browser seeing a stylesheet the static renderer cannot, and the error analysis counts it under the renderer rather than under the rule. The accessible name computation is the exception: it reads markup only in both renderers, because CSS generated content can name an element whose only text a stylesheet hides, and no renderer here reports generated content.

**Wrong if:** a rule using these helpers passes on the static renderer where it fails in a browser for any reason other than that exception, or uses them for anything other than leaving an element out. Either is a hidden false negative, and that rule declares `layout`.

## D-017: Criteria no ACT rule reaches are named on every report, and no peer check is reported for them

**Status:** accepted 2026-11-10. Settles issue #162.

Marlo reports ACT rules only, because every number it publishes rests on official test cases. 25 of the 55 level A and AA success criteria in WCAG 2.2 have no published ACT rule in the corpus retrieved 2026-07-29, among them all six that WCAG 2.2 added at those levels: 2.4.11 Focus Not Obscured, 2.5.7 Dragging Movements, 2.5.8 Target Size, 3.2.6 Consistent Help, 3.3.7 Redundant Entry and 3.3.8 Accessible Authentication. A scan never examines them, and until now a report did not say so, so a clean report read as a pass of them. That is not hypothetical. A WCAG 2.2 AA pass over 54 repositories found 2.5.8 failing in 21 and 2.4.11 in 6, and axe-core's `target-size` caught only four of those 21 automatically.

Two answers were on the table. Reporting a peer engine's findings for these criteria in a separate section with no confidence figure is what the evidence asks for, and it is refused for now: it publishes a finding no harness has measured, which is the defect this project exists to argue against, and a section without a number still reads as Marlo's word. Saying plainly that the criteria are not examined costs nothing and is true today, so that is what ships. `CRITERIA_WITHOUT_ACT_RULE` in `packages/act/src/wcag.ts` subtracts every criterion a published rule maps to from the WCAG 2.2 list, so the list shortens on its own when the corpus gains a rule. Every coverage figure carries it, `formatCriteriaWithoutActRule` in `@trymarlo/schema` is the one sentence that states it, and the terminal, the pull request body, SARIF, the MCP server and the playground all print that sentence.

**Wrong if:** a real-page corpus is rated for one of these criteria, at which point a peer check for it can be measured and reported with its number, as any other rule is. Or a reader still takes a clean report as a pass of 2.5.8, which would mean the sentence is in the wrong place rather than missing.

---

## Working agreements

Outside the D-series numbering on purpose, because these are not architectural decisions. They are the things the code does not record: approaches already tried and refused, areas that are settled, and what finished means here. The file exists so the same proposal does not arrive twice.

### Already tried and refused

**An inline suppression comment for the forbidden-claims scanner**, and the variant that excludes the checker scripts from scanning. The first is an escape hatch on the whole check, and the first phrase anyone reaches for it with is the one that should not ship. The second leaves the checker's own explanatory comments unscanned, and a comment is where a claim would hide. The pattern data moved into one file instead, and that file is the only exclusion either checker has.

**A `runScripts: false` option on the default renderer.** Deleted in the belief that happy-dom executes inline script under every combination of its flags. That belief came from a test that could not fail, and it was wrong: page script does not run unless it is switched on, and Marlo never switches it on ([HONESTY.md](HONESTY.md#1-a-security-option-that-did-nothing)). The option stays out because there is nothing left for it to turn off.

**Tests that construct impossible inputs to reach defensive branches.** Two such branches were deleted instead. One guarded a routing state the schema now refuses to parse; the other was a second fallback narrowing a value the logic had already narrowed. Prefer making the state unrepresentable.

**An audit check stricter than the criterion it implements.** The harness flagged links inline in a sentence, which WCAG 2.2 success criterion 2.5.8 exempts. Rejected as noise rather than rigour: a check the standard disagrees with produces reports nobody acts on.

**Playwright as a declared dependency.** SETUP.md says a browser is optional and `pnpm check` needs none, and a devDependency would make that sentence untrue for everybody who clones the repository. It is installed inside the two CI jobs that need a real browser, and the lockfile they write is discarded with the runner.

D-002 through D-012 record the other refusals already: a codemod core compiled to WASM, unioning findings across engines, publishing one accuracy view rather than two, generated alt text where the page does not supply the meaning, a framework for the site, and fetching the corpus at test time.

### Settled, and not open for a redesign

The corpus bytes, and the single-path exclusion in the prose and claims checkers.

This project's own engine is graded in the same table as its peers with no exemption, and the table is published while it places third of four. That table is the product, and a table where the author's engine happened to win would be worth nothing. D-008.

Branch protection on `main`. History and required checks have no bypass actor at all, including the repository owner, and that has been tested by attempting a force push and being refused. The review requirement is overridden per merge with `gh pr merge <n> --rebase --admin`, which gets past the review and not past the checks or the force-push rule.

### What finished means here

`pnpm check` green. It is what CI runs, and nothing CI runs sits outside it.

Anything that ships is confirmed in the served artifact rather than in the source that was written, and anything visual is confirmed in a browser at real size.

A fix for a class of defect arrives with a test for the class, not for the one instance that was reported.

No figure is published unless something measured it. A measured figure that is unflattering is publishable. An estimate is not.

When the environment is broken, that is said out loud rather than worked around, and it is never allowed to read as a code failure.

### Working preferences, recorded because they are nowhere in the code

One recommendation rather than a menu. Where alternatives were weighed, name the one chosen and the reason, in a sentence.

Where the official or simplest path is asked for and none exists, say so plainly and say where you looked, rather than offering a workaround as though it were the answer.

Report outcomes as they happened. Failing tests get their output pasted, a skipped step is stated, and nothing is called finished that was not verified.

Quote paths, line numbers and command output rather than describing behaviour from memory.

State an uncertainty in one line and continue on a stated assumption. Stop and ask only where a wrong guess would be unsafe or would waste the work.
