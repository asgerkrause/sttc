# SNZ performance benchmarks

Dependency-free Bun benchmarks for the renderer live here. Generated fixtures and raw results belong under `.snz/benchmarks/` and must not be committed.

Treat 10× as a stretch goal. Optimize verified bottlenecks across the workflow and report each measured change separately.

Public performance claims are limited to the tested tools, pinned versions, fixtures, machines, and metrics. Freeze methodology before measured runs, validate equivalent output, include process startup and production checks, publish every raw sample and invalidation reason, and never remove outliers silently.

Internal runs measure process wall time through exit, CPU time, peak RSS and output bytes. Raw JSON includes the Bun executable and revision, a framework digest and every completed sample. On error the command exits nonzero and prints the path to the partial record with the failing iteration and reason. Retain the failure when rerunning.

- `clean` removes output and resets the fixture's image cache. `warm` retains both across full builds.
- `route-edit` writes a different visible paragraph before each full build and checks it in HTML and both Markdown copies.
- `images` generates synthetic 2400×1600 PNGs outside the timer. Verify five WebP files per master, including the canonical image and its matching 1200 px variant. Compare on the same Bun version and machine.
- The separate browser gate times a single save through a visible heading on `/docs/` and checks its Markdown and JSON. This includes browser automation overhead. Save the raw log for repeated comparisons.

Category runs require separate approval to install peers and controlled Linux x64 and arm64 hosts.

A category-leading claim requires 30 valid randomized samples per cell, correct output for every peer, SNZ fastest in every claimed cell, and a bootstrap 95% confidence interval for `SNZ / next-best` below `0.95`, followed by independent reproduction.

```bash
bun framework/benchmarks/bench.ts validate
bun framework/benchmarks/bench.ts internal --scenario routes --mode clean --scale 100 --warmups 5 --samples 30
bun framework/benchmarks/bench.ts internal --scenario routes --mode warm --scale 100 --warmups 5 --samples 30
bun framework/benchmarks/bench.ts internal --scenario routes --mode route-edit --scale 100 --warmups 5 --samples 30
bun framework/benchmarks/bench.ts internal --scenario images --mode clean --scale 8 --warmups 2 --samples 30
bun framework/benchmarks/bench.ts internal --scenario images --mode warm --scale 8 --warmups 2 --samples 30
bun framework/benchmarks/bench.ts category --dry-run
bun run browser:install
bun run test:browser --seeds
```

## Agent task evaluation

[Agent task protocol](./agent-tasks.md) defines eight fixed tasks, matched outcomes across STTC/Astro/plain HTML, budgets, fresh sessions, retained failures and separate human review. [Result schema](./agent-results.schema.json) distinguishes observations, unknown measurements and not-run work. Renderer performance sample thresholds above are not agent-study statistical justification.

`bun test framework/tests/agent-eval.test.ts` validates one bounded broken-link grader against actual generated good/bad STTC artifacts. Evidence remains in `.snz/benchmarks/agent-tasks/`. This is grader validation, not measured AI productivity; no comparative agent trials have run. See the protocol for preparing a fresh attempt and the remaining baseline/grader work before comparison.

## Paired visitor and editor measurements

Run from the repository root with Git history, tar, Bun dependencies and the pinned Chromium shell installed.

```bash
bun run browser:install
bun test framework/tests/performance.test.ts framework/benchmarks/performance
bun framework/benchmarks/performance/run.ts
```

The runner extracts the renderer at `a962001c5f419ba253972e13c70d029a7a8696a0` and committed `HEAD`. It runs 30 pairs per fixture sequentially, alternating which revision goes first. Both render the same three routes with native scrolling and the default shell script references. The static page uses native details. The interactive page dynamically imports 4,096 synthetic booking references. The slot varies by pair. This stresses import timing. The payload size does not represent a typical site. The static fixture measures the default runtime, so test any explicit zero-script mode separately.

- Clean and edit measure wall time through CLI exit including production checks, first in a new directory and then after a heading and title edit. `editBuildMs` is the renderer’s reported production build time inside that second command.
- Visible measures from the start of a third write in dev through detection of the new visible heading on an animation frame in Chromium, including automation overhead. Each stage checks the heading and controls, both complete Markdown copies and route JSON identity, description and representation paths.
- A fresh browser context loads the edited production page on loopback. Usable is the first frame with an enabled, laid-out control. LCP and peak CLS session window are sampled at network idle (500 ms quiet). Tab and Enter must open the arrival details or show and focus the selected booking confirmation.
- Bytes sum compressed response bodies from Resource Timing at idle and cumulatively through the first successful interaction. The preview server must gzip script responses. `idleAppBytes` excludes the router. Per-request paths and sizes accompany each sample.

The printed directory under `.snz/benchmarks/` retains site files and `raw.jsonl` with versions, CPU count, 1, 5 and 15 minute load averages at startup and before each sample, measurements and failures. Child processes use the running Bun executable and matching PATH. Failed samples include the pair, fixture, revision side and child exit codes, stdout and stderr. The first failure stops the run. Only complete runs report median and nearest-rank p95 for each fixture and revision. Keep interrupted runs separate. These are local comparisons without retries or outlier removal.
