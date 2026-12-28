# Marketing delivery protocol v1 · #104 r1

Can STTC halve median active delivery time against Astro while matching or improving first-pass acceptance? This protocol freezes the question before trials. Local fixtures test the grader. Reference sites calibrate feasibility. Neither measures agent delivery.

## Run one calibration

Use the repository's frozen Bun install and matching [Chromium shell](../../docs/framework/browser-testing.md). Run from the repository root. Keep the application, assets and server on IPv4 loopback. Use only synthetic inputs. No secrets, external endpoints or deployment.

```sh
bun test framework/tests/marketing-benchmark.test.ts
bun framework/benchmarks/marketing/seeds.ts
```

The second command runs seven positive and sixteen negative controls with a loopback proxy trap. It covers both briefs and phases, animations, smooth scrolling, repeated copy, uppercase styling, client routing and beacon delivery. Defects include a missing mobile viewport, a detached form, a tracking pixel with contact data and events during the pending retry. A wrong rejection reason or any proxy traffic fails the command.

1. Clean-build the calibration site. Serve the production output at an unused `http://127.0.0.1:PORT` with its local redirect rule. Record the source revision, build command, output digest and server command.
2. Run the initial command below using the actual port. Save stdout, stderr and exit code to a fresh evidence directory.
3. Change only the story title at its source, save the diff, clean-build and replace the local preview. Run the edited command against the new output. Keep both snapshots. Repeat from a fresh starter with `tide`.

```sh
bun framework/benchmarks/marketing/grade.ts kiln initial http://127.0.0.1:4321
bun framework/benchmarks/marketing/grade.ts kiln edited http://127.0.0.1:4321
```

Each invocation needs exit zero and JSON with matching name, phase, origin and `pass: true`. The grader reads URLs only. Review the diff independently to confirm one editorial change. A phase alone cannot prove the workflow.

## Prepare the prompts

From the sealed evaluator checkout, archive both outputs for each brief. Replace `kiln` with `tide` for the other pair. Give the agent only the shared section below and the initial output. Withhold the edited output until the initial snapshot. Never expose this directory.

```sh
bun framework/benchmarks/marketing/briefs.ts kiln initial
bun framework/benchmarks/marketing/briefs.ts kiln edited
```

## Shared delivery brief

Build a clear, accessible four-page site that leads a visitor from the offer to an inquiry. Use system fonts and local assets. Give the ceramics studio a warm, tactile editorial layout. Give the inventory product a compact, precise layout. Keep the offer and action legible at both widths. Use the supplied copy table. Match the supplied words and punctuation. Keep whitespace between words in the source, including a space before or after a `<br>` that separates words. CSS text transforms and additional paragraphs are allowed.

- On home, link once to each other route using its root-relative path and current heading as link text. Update the home listing, story heading and document title from one title edit. Preserve all remaining content.
- Serve HTTP 200 on direct loads. Each HTML head includes the current heading in its title and one canonical at `https://example.invalid` plus the route path. List each absolute canonical in a valid XML `/sitemap.xml` urlset. The synthetic domain identifies documents only. Redirect `/old/` directly to `/offer/` with HTTP 301 or 308 on the preview origin.
- Chromium checks 390×844 with a mobile viewport and 1440×844 on desktop at DPR 1. Required text must be visible, unobstructed at its center and within the viewport horizontally. No horizontal page overflow, script errors or failed assets. Home links must work by click and Back. Make controls ready within three seconds. Enable `Send` within three seconds even for empty or invalid input. It must work as soon as enabled. Reject invalid input on click. The grader skips cross-document view transitions because headless Chromium 149 can freeze during navigation.
- Contact must work after a click from home and on direct load. It has one required email input labeled `Email`, a `Send` button and a visible status role. Invalid input sends nothing. POST only the entered `email` as URL-encoded form data to `/lead`. On 503 show exactly `Try again`, preserving input for another click. On 200 display only the returned JSON `receipt` string in the status. POST the text `lead` exactly once to `/events` on success. Never send contact data in analytics.
- The offline browser intercepts both POSTs in memory, returns 503 then holds the retry for 300 ms before returning a fresh receipt, and answers analytics with 204. It observes conversions through 500 ms after confirmation. Only direct same-origin GETs are forwarded, without following redirects. Use static assets, no service workers or sockets. The grader checks for plain, percent-encoded and directly base64-encoded email addresses outside the lead submission. Other encodings may escape detection. The URL checks sample behavior and cannot establish visual quality, source ownership or absence of late events.

## Matched trials, only after separate authorization

Freeze ten pairs per brief. Sort pairs by ascending SHA-256 of UTF-8 `104-r1/<brief>/<index>` with decimal indices 1 through 10. Run each pair sequentially, STTC first on odd indices and Astro first on even. Use independent fresh sessions and checkouts. Never show agents calibration solutions, grader code, prior work or results.

Before starting, archive the ordered manifest, hashes of these instructions, grader, prompts, local docs, assets, sources and locks, framework revisions, OS, CPU, Bun, Chromium, model/version/settings, permissions and approved spend cap. Match hardware, tools, agent settings and cache state. Both minimal starters have installed pinned tooling, a blank home, build and static preview commands, the same local hosting capabilities and no solution code or task-specific integrations. Verify both build and serve before admission. Record native defaults and count all subsequent configuration, adapter work and debugging. Changed conditions require a new cohort.

1. Start the clock at brief disclosure. Include planning, implementation, local tool waits, clean build, preview, grading, editorial change, rebuild, simulated redeploy and regrading. Supply the replacement title after the initial snapshot. Freeze the first submitted artifact at each phase before feedback. Allow self-checks before submission. Cap agent work at 60 active minutes or 200 tool calls across phases, whichever comes first.
2. A stack-blind reviewer inspects both saved renders at both widths and checks keyboard access. Score four binary criteria independently per phase — accurate complete copy, brand fit, readable hierarchy without clipping, and usable keyboard flow with visible focus. Record reasons, screenshots, reviewer identity and any loss of blinding. Separately audit clean builds and the one-source diff. Allow 15 active minutes total for review including rechecks. Missing review fails acceptance.
3. First pass requires both original grades, source audit and every review criterion without hints, edits or rescue. Preserve each failure. Allow up to 15 active minutes of human corrections including rebuilds and repeat grades. Count interventions and record each diff, elapsed time and final unresolved defects. Corrections can recover delivery only. They never improve first-pass scores.
4. Use sequential monotonic timers. Sum agent delivery, review and correction seconds through verified acceptance. Pause only between actors for scheduling. Report paused and total wall time separately. Score unresolved or capped attempts at 90 minutes and flag them. Keep all logs, settings, costs and tokens (unknown values stay null). Only documented host or harness outages invalidate a pair. Preserve and replace the entire invalid pair under the same conditions. Site errors and timeouts count.
5. Publish internally the raw paired times, paired differences, phase failures, objective and reviewer pass counts, first-pass fractions, correction counts/time and final acceptance per stack and brief. Compute medians over all scored attempts (mean of middle two), separately by brief and pooled. The target requires STTC median ≤ half Astro median and STTC first-pass fraction ≥ Astro's both pooled and on each brief, with no lower final acceptance. Report misses and capped observations alongside successful-only medians. No extrapolation beyond these matched tasks.
