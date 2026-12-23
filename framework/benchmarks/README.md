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
