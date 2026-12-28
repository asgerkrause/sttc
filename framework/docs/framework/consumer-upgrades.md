# Upgrade an existing STTC site

## From 0.3.3 to the unreleased candidate

Work on a clean branch or a disposable copy. Save the current lockfile and a passing build for comparison. Use Bun 1.4.4 or 1.5.0. Do not run `create` over the site.

1. In the candidate checkout run `bun pm pack --destination "$(mktemp -d)"`. In the site run `bun add /absolute/path/to/byak-sttc-0.3.3.tgz` using the printed archive path. The candidate still says `0.3.3`. Installing that version from npm would test the previous release. Keep the local path out of shared dependency files.
2. Run `bun run doctor` with the site's scripts. Fix the source issues below and repeat. If you import [generated types](./template-types.md), generate them before doctor on every clean install.
3. Run `bun run preview`. Compare a nested route, a post and the 404 page with the previous build. Follow old deep links, exercise disclosures by keyboard and trigger lazy features. Check the Network panel for missing chunks. Compare dates, links and public text in HTML, route Markdown, route JSON, feeds and `llms-full.txt`.
4. For a production site, unset `SNZ_DEV`, set `NODE_ENV=production` and unset any overriding `BUN_ENV`. Run `bun run typecheck` and a fresh `bun run check --json --launch`. Require exit zero and a [version 1 success result](./cli-output.md). Review warnings. A previous build error or a scaffold description of `...` or `TODO` blocks launch. Fix source and rebuild.
5. After a release, replace the local dependency with the approved registry version, review the dependency and lockfile diff and repeat checks from a frozen install. To roll back, restore the previous source, package manifest and lockfile together, run `bun install --frozen-lockfile` and rebuild.

## What to fix or compare

- **Shell and components.** Leave an empty `<main></main>` in the shell. Move component calls out of the route head. Close attribute quotes and use `{:else}` or `{:else if condition}`. Check nested named slots. A root can now carry several component names, so change exact selectors like `[data-snz-component="Card"]` to `[data-snz-component~="Card"]`. Remove duplicate setup if both a lifecycle script and a registered callback do the same work.
- **Routes and links.** Rename pages containing `#`, `?` or `%` and move routes away from [reserved output paths](./seo-aeo-geo.md#reserved-page-names). Check links to `/home/` and targets before a query or fragment. Remove stale fixed `path` values from collection SEO and let the route determine the canonical URL. Remove duplicate canonical tags. Replace private host URLs in launch output.
- **Content.** Move executable markup out of Markdown, including component slots. Use safe URLs and encode spaces in media paths as `%20`. Update links to changed heading IDs such as `#database-url` for `DATABASE_URL`. Give dates an explicit offset if they meant local time. Check hidden text against the [Markdown rules](./seo-aeo-geo.md). Exclusion leaves the HTML public.
- **Images.** Allow time for the first re-encode. If forwarded or Markdown-only `max` or `quality` fails, set the requested limits directly on a literal `<Image src="hero" ... />` for that master in a page, shell, component or content template. Use `50vw` instead of `50%` for half the viewport. See [image settings](./images.md).
- **Scripts and automation.** Remove assumptions that the starter always requests an app script. Include every [app chunk](./bundling.md) in deployment and cache rules. Check wrapper flags against `bunx sttc --help`. Keep shared logic in imported modules instead of relying on app variables in shell or route scripts.

No template refresh is required. To adopt starter changes, compare your Image contract and open-details focus styles with `node_modules/@byak/sttc/templates/default/src/`. Preserve local edits. For managed guides run `bun run skills sync --check`. Exit 1 reports pending files, exit 2 reports conflicts. Review local changes before running `bun run skills sync`.

## Consumer upgrade smoke

`bun run smoke:create` tests both newly created projects and one customized historical consumer. The consumer is copied from `framework/tests/fixtures/consumer-upgrade/`, never recreated from today's template. Upgrade changes the renderer dependency; it does not run `create` over an existing site or replace project-owned CSS.

### Historical contract and provenance

Baseline: **`4f7bb86053ad0cd96f4111940b36b30b6b7345bf`**, package **`@snz/sttc` `0.2.0`**, commit “Point package homepage at the repository (#39)”. The original fixture audit found no release tags at that point. This is a source-history baseline, not a claim that this version was published to npm. The candidate uses the later `@byak/sttc` name.

The baseline already supports the current HTML shell, component attributes/slots/colocated styles, `src/app.ts`, native scrolling, Markdown posts with `{{body}}`, and project-owned CSS. Its starter adopted Craft semantic contract 3 / packaging contract 1. The renderer's CSS-agnostic contract permits consumers to replace that copy. This fixture intentionally has no `src/styles/crft-manifest.json`, Craft stylesheet, or starter font/media files. Requiring those files would break this supported customization.

Historical inputs came from `git show <baseline>:templates/default/<path>`, not from the working template. These four files are archived byte-for-byte:

- `src/components/Section.html`
- `src/pages/404.html`
- `tsconfig.json`
- `vercel.json`

Deliberate synthetic modifications:

- `src/shell.html`: retain the historical document/script/speculation-rule structure; replace Header/Footer with journal navigation and footer; omit the optional Lenis script.
- `src/site.json`: synthetic `.example` identity, native scrolling, no OG image.
- `src/pages/index.html`: journal copy, custom component, content link. Add `src/pages/archive.html`.
- `src/components/Note.html`: custom attribute/slot component with colocated CSS.
- `src/styles.css`: replace the starter Craft imports/copy with a small consumer stylesheet and recognizable custom property/container width.
- `src/app.ts`: add a consumer browser marker.
- `src/templates/post.html` and `content/posts/first-observation.md`: add a custom post template and synthetic published record.
- `package.json`: reduce historical project metadata to fixture identity, dependencies, and pinned historical TypeScript/Bun types; normalize the renderer dependency to `@byak/sttc: 0.2.0` before the candidate install. No baseline registry install is needed.

The archive contains **14 files, 4,418 bytes**. No client data, credentials, images, or other binary assets are needed. On Bun 1.4.4, the customized fixture was independently built with the baseline commit's archived `framework/` and `package.json`: five routes, exit 0. This confirms the customization uses historical contracts rather than features invented by the candidate. Keep the fixture frozen; changing it requires an explicit compatibility decision and updated provenance.

### Upgrade and failure checks

The smoke packs the checkout once. It checks the dependency range written by packaged creation, installs that exact tarball in the new site and runs the site's own `build`, `check` and `doctor` scripts. The consumer test copies the archive to the smoke's system temporary directory, enumerates owned file paths and SHA-256 hashes, then installs that same tarball with `bun add`. It invokes the installed candidate's `build`, `check`, and `doctor` directly. It verifies custom component text, shell text, an authored route, rendered Markdown content, emitted consumer/component CSS, and the app marker.

All 13 non-package input files must retain both their paths and hashes after installation and commands. Generated `dist/`, `.snz/`, and `node_modules/`, plus dependency metadata `package.json` and Bun lockfiles, are excluded. Candidate installation intentionally updates dependency metadata and lock state. Stable repository toolchain installation should use `bun install --frozen-lockfile`; this smoke never installs in the repository root or rewrites its lockfile. Dependency resolution can still access the registry; offline operation is not promised.

Seven negative checks run inside the disposable copy:

1. Overwrite consumer CSS: require a changed-file hash failure.
2. Delete the archive route: require a path-set failure.
3. Temporarily alter the installed candidate to read absent `src/styles/crft-manifest.json`: require nonzero exit and the specific missing-file diagnostic.
4. Remove generated output and replace the temporary candidate with a successful no-op: require the independent output assertion to fail despite exit 0.
5. Remove the project stylesheet reference while retaining its file: require CSS validation to fail.
6. Remove the component stylesheet reference while retaining its file: require CSS validation to fail.
7. Remove the app script reference while retaining its file: require app validation to fail.

CSS and app markers are read only from assets referenced by the consumer home document. Unreferenced emitted files cannot satisfy the output check.

Inputs and candidate code are restored with `finally`; a final real build and preservation/output check must pass. The outer smoke removes its entire temporary directory on success or failure. Mutations never touch the checkout's renderer or fixture. Repository `bun run typecheck` checks the harness separately.

This proves one synthetic consumer upgrade across this historical source contract and package rename. It does not prove every historical version, arbitrary consumer dependencies, browser appearance, deployment headers, media conversion, an offline install, or compatibility with all future releases. There is no auto-migrator and no new compatibility promise beyond the exercised contracts.
