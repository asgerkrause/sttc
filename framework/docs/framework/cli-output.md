# JSON command output, version 1

`sttc --help`, `sttc help check` and `bun run new --help` print the command guide and exit zero without building or writing. Help takes precedence over `--json` and `--force`. An unsupported option such as `--lauch` fails before a build starts. With `--json`, inspect, impact, migrate, audit, verify, types, build, check and doctor report the argument error in the same version 1 format.

## Discover the installed CLI

Run `sttc commands --json` from any directory. STTC needs no site or populated cache and writes no files. Bun may cache transpiled modules in your home directory. Set `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0` to disable that cache. Without `--json`, `sttc commands` prints the human guide.

Read the exit status and parse all of stdout as one newline-terminated JSON object. Require exit zero, `version: 1`, `command: "commands"`, `outcome: "success"`, empty `errors`, and a `warnings` array. Reject missing or malformed fields, extra documents and unknown protocol versions. The string `packageVersion` identifies the installed STTC release independently of the protocol.

Each entry in the `commands` array describes one invocation. Match the complete `name`, including subcommands such as `new collection`. Read `syntax` for required arguments and option values, `flags` for supported option names, `files` for side effects and `example` for a concrete invocation. The doctor entry has this `output` field.

```json
{"default":"text","json":{"version":1,"command":"check"}}
```

Request `--json` only when `output.json` exists. Validate the returned version and command against that pair. Global `-h` and `--help` print text even with `--json`. Unknown commands and commands without JSON support retain text errors.

Machine errors include a stable `code`. Use `INVALID_ARGUMENT` for rejected CLI arguments, `BUILD_ERROR` for reported build or check errors and `UNEXPECTED_ERROR` for other caught exceptions. Warnings use `WARNING`. These categories preserve existing messages and source coordinates. Older v1 producers may omit codes.

## Preview and repair component quotes

Use a trusted site with no other writers. Verify project paths first, including the
[state and cache directories](#recover-after-a-refusal-or-interruption).
Preview with `sttc check --fix --dry-run --json`. If preview proposes edits, review
each one and verify that the files and paths are unchanged before applying with
`sttc check --fix --json`.

Preview runs a fresh check against temporary output. It leaves source and existing `dist/` alone.
A proposed edit means the page still fails, so preview exits 1. Apply checks the current source
again, replaces only the proposed single quote delimiters with double quotes, then runs a fresh
check. Each invocation plans independently.
A successful check publishes `dist/` unless previewing. Failure leaves published output alone.
If another error remains, apply exits 1 and reports the edits already made. It stops after one call.
Repair redacts diagnostic details, including warnings, because they can contain source values.

Version 1 `check` results in repair mode add `dryRun` and `fixes`. Each entry identifies one
delimiter in the original file. Lines and columns start at 1. Offsets start at 0. Columns and
offsets count UTF-16 code units, including a leading BOM. An empty array means no proposed
or applied changes. Without `--json`, read the same positions as `file:line:column`.

```json
{"file":"src/pages/index.html","line":5,"column":13,"offset":161,"replacement":"\""}
```

Only a fresh parser error on a single, known, top-level component in an authored page qualifies.
Repeated calls, nested components, dynamic attributes, ambiguous HTML and unsupported markup
require manual correction. Ordinary HTML attributes stay as written. Repair rejects linked paths,
nonregular or multiply linked page files, invalid UTF-8 and unsafe modes. It checks the original
bytes and file identity again before replacing the page by rename in its own directory.
This preserves BOM, line endings and permission bits. Replacement creates a new inode and may
drop extended metadata. Interruption can leave a temporary file or directory,
or an applied edit without a final report. Inspect the source for edits already made.

The build lock coordinates STTC builds. Each repair build checks paths again after acquiring it.
STTC checks the state and lock directories before removing a lock. Cleanup removes only the
verified PID file and an empty lock directory. Unexpected contents require manual inspection.
These checks and the following filesystem operations are separate. A concurrent writer can still
swap paths or change files between them, including just before the page rename. Stop other writers
before running repair.

Both modes can update `.snz/`. After collection loaders run, STTC refuses a linked or
nonregular `.snz/components-catalog.md`. It replaces a changed catalog by renaming a file
in the same directory. Apply can also update `node_modules/.cache/sttc/`. Preview
creates fresh output and a private image cache under `.sttc-preview-*/` after acquiring the
build lock. It skips publication. Apply checks the previous `dist/` directory identity before publishing.

Both modes check the stage, image cache, component catalog and previous output tree
before and after collection loaders run, including
on each image pass and during `--launch` validation. Even if a loader throws, a changed entry
blocks publication and leaves the affected trees for inspection.
Loaders run trusted project code and can have their own side effects.
Their stdout is suppressed. Repair cannot be combined with `--skip-build`.
`--dry-run` requires `--fix`. Neither option applies to `doctor` or `build`.

### Recover after a refusal or interruption

**Stop before another build or check.** Ordinary checks rebuild by default. A linked cache
file can redirect a write into an authored page or published output.

1. Stop other writers. Disable any loader that changed these paths. Disabling it leaves existing links in place.
2. Inspect `src/`, `content/`, `dist/`, `.snz/`, `node_modules/.cache/sttc/`, `.sttc-preview-*/`
   and `dist.__next-*/` for unexpected symlinks, hard links and replacements. Check parent directories,
   permissions and file identities without following links.
3. Confirm which entry belongs to the generated cache or stage. Unlink only that entry,
   preserving its target. Never truncate a linked file or delete an unverified directory.
   If ownership is uncertain, leave the files in place and resolve it with the project owner.
4. Verify source and published bytes against a trusted copy. Only after the paths are safe,
   preview again and review any remaining edits.

## Route owners and file impact

Use [inspection](./dependencies.md) only in a trusted project. Both commands run loaders and publish a fresh checked production build to `dist/`. They accept one optional `--json` flag. They never accept `--skip-build` or `--allow-broken-links`.

- `sttc inspect --json` lists all owners in `routes`. Each has a public `path`, a `kind` (`static`, `content` or `generated`) and a project-relative or synthetic `source`.
- `sttc inspect /work/ --json` limits `routes` to one owner and includes its file's `impact` unless generated.
- `sttc impact src/shell.html --json` returns `impact` with the queried `file` and [lookup fields](./dependencies.md#read-the-result). Its `routes` lists owners of direct and potential consumers. Check `shell` and `global` separately even when `routes` is empty.

Version 1 successes include `effects` for the file or the whole site, site-wide `uncertainImages` and a `next` instruction. Loader stdout is suppressed. On any failure discard previous evidence. A caught error exits 1 and omits the report. Build diagnostics may contain local paths.

## Astro migration

From a trusted directory outside the source, run `sttc migrate astro ./old-site --json`.
A v1 `migrate` success has `dryRun: true`, a sorted `files` array and a `next` instruction.
Each file has a source-relative `path`, an optional candidate `route` and a `reason` when
it needs manual work. An inventory can succeed with zero supported pages.

Add `--write ./rehearsal` to create a [separate starter](./astro-migration.md).
Success then has `dryRun: false` and the supplied `target` path. Manual files stay in the
report. A write with no supported pages fails. A failed operation exits 1 and omits the inventory.

## Editor data

Run `bunx --no-install sttc types --json` in the installed project before typechecking.
The command runs trusted collection loaders and replaces the two [editor files](./template-types.md).
It leaves site source and editor settings unchanged. Loader stdout is suppressed in JSON mode.

```json
{"version":1,"command":"types","outcome":"success","errors":[],"warnings":[],"outputs":[".snz/template-types.d.ts",".snz/html-custom-data.json"]}
```

Read one newline-terminated object from stdout. Require exit zero, a version 1 success for `types`,
empty `errors` and both project-relative paths in `outputs`. Each warning has a message and can include
`file`, `line` and a suggested correction in `hint`. A caught failure exits 1, retains earlier warnings
and omits `outputs`. Files can be stale or partially updated after a write error.

## Verify a production handoff

Run these commands in the trusted project, with other writers stopped.

```sh
bun run typecheck
bunx --no-install sttc verify --launch --json
```

`sttc verify --launch [--json]` requires one `--launch` and accepts only one optional `--json`.
Invalid arguments fail before writes. Help wins. Without `--json`, read the findings as text.
The worker clears `SNZ_DEV`, checks for unsafe paths and runs the same loaders and strict checks
as a fresh production `check --launch`. It publishes the checked stage to local `dist/`, then
runs the [discovery and feed comparison](./discovery-audit.md) on that output under the build lock.
It updates build caches. It never deploys, repairs source, runs TypeScript or reads performance budgets.

```json
{"version":1,"command":"verify","outcome":"success","errors":[],"warnings":[],"published":true,"discovery":{"routes":3,"posts":0}}
```

Require both commands to exit zero and all verification stdout to parse as one newline-terminated
v1 `verify` result. Require success, empty errors, a warnings array, `published: true` and both
nonnegative integer counts. Routes include 404 and unlisted pages. Posts count only public posts.

- A failed stage exits 1 with `published: false`, preserves previous output and omits `discovery`.
- A failed comparison exits 1 with `published: true`. The new checked output remains in place.
  Only a completed comparison includes counts. Discard incomplete reports and fix source before retrying.
- A build lock cleanup error exits 1 and preserves earlier findings. Check `published` to see
  whether the new output remains in `dist/`. A rollback omits the counts. Confirm no build
  is running and inspect `.snz/build.lock` and its permissions before retrying.
- Worker stdout and stderr stay private. Findings use project-relative paths and lines when known,
  fixed categories and repair hints. Unknown diagnostics get general guidance. Inspect ordinary
  `sttc check --launch` locally for full details after confirming paths are safe. Loaders run trusted
  code and can change files. Review duplicate IDs, author and product paths, skipped draft checks,
  blocking stylesheets and individual deployment settings.

Run `bun run preview` and open changed routes directly in a browser. Check a nested route,
keyboard navigation and the 404. Get owner approval for claims, public URLs and deployment settings.

## Audit modes

Choose exactly one mode, `--performance` or `--discovery`. Either accepts one optional `--json`.
Missing, mixed, repeated or unknown options fail before building with `INVALID_ARGUMENT`.
Help takes precedence.

## Discovery audit

Run `sttc audit --discovery --json` to [compare a fresh publication](./discovery-audit.md).
Read all stdout as one newline-terminated v1 `audit` object. Require exit zero, success,
empty errors and a `discovery` summary. Its `routes` count includes all built routes, including
404 and unlisted routes. Its `posts` count includes only public posts.

```json
{"version":1,"command":"audit","outcome":"success","errors":[],"warnings":[],"discovery":{"routes":2,"posts":0}}
```

Findings exit 1 and retain the summary. Each has `code`, `name`, `severity: "error"`,
public `route`, project-relative `file`, `message` and repair `hint`. Site and feed findings
use `/`. A failed build or incomplete comparison exits 1 without a summary. Discard stale
results. Both text and JSON modes suppress worker stdout and stderr and replace build
warnings with a safe message for each warning.

## Performance audit

`sttc audit --performance --json` runs a fresh checked build and returns one v1 `audit` result.
Read `performance.routes` for local file bytes and `performance.comparison` for changes against a configured baseline.
A limit violation exits 1 with diagnostics and measurements. See [performance budgets](./performance-audit.md).

## Build and check results

After a refusal or interruption, [verify project paths](#recover-after-a-refusal-or-interruption) before any build or check.

`sttc build --json` and `sttc check --json` write exactly one JSON object and a newline to stdout on successful completion or caught failure. Human output remains the default. No global console methods are replaced.

In JSON mode, build, check and doctor run the existing command in a child process. The CLI ignores child stdout, including console logs and direct writes by collection loaders. It accepts one report over IPC and checks it against the child exit status. A missing report fails the command. This adds a Bun startup to JSON builds without project environment files. Text builds keep their existing startup behavior.

Loaders still run trusted project code. They can write to stderr and change files. Ordinary reports preserve diagnostic values, including local paths and loader error messages in hints. Review reports before sharing them. Even with `--skip-build`, source validation can run loaders.

```json
{"version":1,"command":"build","outcome":"success","errors":[],"warnings":[]}
```

Required fields are `version` (integer `1`), `command` (`build` or `check`), `outcome` (`success` or `failure`), and arrays `errors` and `warnings`. Each diagnostic has a string `message`. Errors also have a string `name`. Known build errors use `BuildError.toJSON()` and may include `file`, `line`, `hint`, and `frames` (objects with optional `file`, `line`, `label`). Unknown coordinates are omitted. A fresh build can trace a broken literal link in a route, component or Markdown record to the authored file and line. A single failure carries `file` and `line`. Multiple failures can include `frames` labeled by target. Repeated, generated and output-only links can have only the generated path in `message`. Unexpected caught errors include name and message, not stacks or arbitrary internal properties.

Additional fields are compatible within version 1. Consumers must ignore them. Removing fields or changing their types or meanings requires a new protocol version. Consumers must reject unsupported versions, malformed required fields, absent output, multiple results, or truncated JSON. Accept success only with both exit status zero and a valid success result with no errors. Keep the last successful result if validation fails.

Warnings do not change the exit status. Caught build/check failures exit 1. Image progress and build summaries are suppressed in JSON mode; image and check warnings appear in `warnings`. `--profile` adds `profile: {timings, totalMs}` on a successful build, with phase durations in milliseconds. There is no profile for a failed build or `check --skip-build`, which performs no build.

`check --json` performs its usual build and final checks but emits a single result with `command: "check"`. `--skip-build` checks existing output. `--launch` retains production gates and warnings. `--allow-broken-links` skips only existing broken route/link checks; it does not bypass other validation. These flags compose with `--json` and `--profile`.

`sttc doctor --json` forwards to check and returns the check envelope. The repository's `bun run doctor` wrapper first invokes TypeScript: its compiler output and failures are **not** covered by this protocol. Use `sttc check --json` for a machine-readable check result and run typechecking separately.

Caught build failures retain existing rollback and diagnostic-page behavior: previous site artifacts survive; `dist/__build-error.html` may be added or updated. `--launch` rejects that page because it can contain local paths and the remaining files may predate the edit. A subsequent successful CLI build removes it. For handoff use [launch verification](#verify-a-production-handoff) on the source being delivered. A clean `--skip-build` result cannot prove freshness. This is not crash durability. SIGKILL, OOM, startup/import failures, and broken output pipes may produce no complete result. Stderr is not part of the JSON protocol.

Regression coverage lives in `framework/tests/cli-json.test.ts`, `build-api.test.ts`, and `build-atomic.test.ts`: cold images, warnings, profile, nested and skip-build checks, launch/link flags, malformed configuration, unexpected filesystem errors, consumer rejection cases, and caught rollback.
