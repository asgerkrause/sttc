# Release readiness after v0.3.3

**Hold publication.** The [28 commits through 4b90e01](https://github.com/asgerkrause/sttc/compare/v0.3.3...4b90e01c25ed2f0b6df65f6e249694566fe3920f) still declare `@byak/sttc@0.3.3`. The tag already exists. The new notes are under `Unreleased`. This audit covers [#108](https://github.com/asgerkrause/sttc/issues/108) at the [#104 r1](https://github.com/asgerkrause/sttc/issues/104) baseline. Recheck later merges before selecting a release commit.

## Upgrade evidence at 4b90e01

On Bun 1.4.4 and 1.5.0, a second rehearsal used `git archive v0.3.3` in a temporary directory. The archived CLI created a site. Installing the archived tarball and then the candidate tarball with `bun add` passed `bun run doctor` at each step. All 34 original files outside `package.json` kept their hashes. The candidate generated editor types. The managed guide check correctly reported one missing guide and four outdated guides. Launch correctly refused the unchanged starter URL, image, name, description and title.

The repository site also fails `bun run check --json --launch`. Its example URL, 1×1 social image, placeholder home title and two duplicate titles block site launch. Two duplicate descriptions warn. The package workflow runs ordinary validation and browser checks. It does not certify the repository site for launch.

## Before approving a release

1. Review the [consumer migration](./consumer-upgrades.md) and [changelog](../../../CHANGELOG.md). Select a new stable version, match the package version and one exact `## <version>` heading, and verify that section contains release text. Keep the candidate on the history of `origin/main`. A matching `v<version>` tag triggers publication.
2. Resolve or explicitly accept two open workflow risks. [#64](https://github.com/asgerkrause/sttc/issues/64) checks only the heading before publication. The later GitHub release step extracts the body and tests file size after npm can already have succeeded. Check for non-whitespace text before approval. [#46](https://github.com/asgerkrause/sttc/issues/46) leaves `actions/checkout@v4` and `actions/setup-node@v4` mutable in the job with `id-token: write` and `contents: write`. Pin reviewed commits in a separate workflow change.
3. Repeat the checks below on the final candidate. The release workflow verifies Bun 1.4.4 only. Confirm the npm environment and trusted publisher separately with the release owner. Obtain explicit approval before publication.

## Local verification

Run from the checkout with each Bun version first on `PATH`.

```sh
bun install --frozen-lockfile
bun run framework:verify
bun run browser:install
bun run test:browser --seeds
bun test framework/benchmarks/performance
```

`framework:verify` includes formatting, lint, typechecking, site validation, framework tests and `smoke:create`. The smoke checks checkout creation and installs a local tarball. Packaged creation must write `^0.3.3` at this baseline. The smoke then installs the exact archive for build, check and doctor and reuses it for the [frozen consumer and seven failure controls](./consumer-upgrades.md#upgrade-and-failure-checks). The historical fixture starts from customized 0.2.0 source. It does not exercise every 0.3.3 site.

This local procedure does not publish, verify registry permissions, create a GitHub release or exercise a deployment.

## Rehearse the notes check

Use the proposed version in place of `Unreleased` once the heading changes. Run from the repository root. The exact match also avoids treating dots in a version as regular expression wildcards.

```sh
awk -v h='## Unreleased' '
  $0 == h { count++; section = 1; next }
  /^## / { section = 0 }
  section && /[^[:space:]]/ { body = 1 }
  END { exit !(count == 1 && body) }
' CHANGELOG.md
```

A missing or duplicate heading, an empty section and a whitespace-only section must all fail. Text under the next version cannot satisfy the check.
