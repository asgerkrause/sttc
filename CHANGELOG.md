# Changelog

## Unreleased

- Fix a build that never finished when components put two or more external scripts on one page.
- Keep `$` sequences such as `$$` and `US$"` unchanged in page text, titles, and JSON-LD. They could insert other parts of the page or fail the build.
- Accept attributes, line breaks, and comments in the shell's empty `<main>`. These published every page without its content. A shell with no empty `<main>` now fails the build.
- Leave HTML comments, scripts, and styles alone: components, headings, and images inside them no longer expand, take ids, or fail the build, and a script inside a heading no longer adds its code to the heading's id.
- Fail on a component tag whose attribute quote never closes, instead of publishing the raw tag. Text such as `title="List<String, Number>"` is not a component and no longer fails. Inside `<textarea>`, `<iframe>`, and the page `<title>`, a component attribute that holds the element's own close tag must now write it as `&lt;/textarea&gt;`.
- Read a heading's id only from its `id` attribute, not from similar text in another attribute.
- Markdown: escape code, URLs, alt text, and titles once, render link and image titles and `<...>` targets, allow images and code inside links, keep emphasis out of code and URLs, and start a link at its own `[`.
- Keep `style` attributes whole when a string, `url(...)`, brackets, or an entity in a value holds a semicolon.

## 0.3.3

- `--launch` now fails when a draft's HTML, Markdown, or route JSON is in `dist`, unless a published page owns that slug. The previous draft check never ran during a production launch check and never inspected output.
- Remove the undocumented, unused exports `compileContent` from `framework/build/content.ts`, `componentsDir` and `pagesDir` from `framework/build/paths.ts`, and `slugFromRouteFile` from `framework/runtime/lib/paths.js`. Use `compileContentFrom`, `projectPaths()`, and `slugFromPath` instead.
- Remove the unused `framework/build.ts` entry shim. Use `bun run build` or `sttc build`.
- Treat `framework/build/` as internal; the `sttc` CLI is the supported interface. Remove fields nothing reads (`build()` results drop `context` and `appJsFile`, content routes drop `routeFile`, route CSS assets drop `layer`), the `PACKAGE_NAME`/`PACKAGE_VERSION` aliases, the markdown `headingIds` option, and `outFileFromSlug`. Exports used only inside their own file are no longer exported.
- Remove the undocumented `SNZ_WATCH_DEBUG` dev logging and the leftover `src/routes` image scan from before `src/pages`.

## 0.3.2

- Require Bun 1.4.4 or newer. Framework verification now runs Bun formatting and Oxlint before typechecking and tests.
- Read each public page's HTML once during output checks, including launch checks. Concurrent build work preserves the original rejection reason.
- Shorten the delay between saving and reloading in development. A tab displaying a build error now recovers if it reconnects after the fix.
- Point starter authors and agents to the installed authoring guide and generated component catalog.

## 0.3.1

- Emit `<meta name="generator" content="STTC">` on every route, so technology detectors can identify STTC-built sites. Projects see the tag after they update the package and rebuild.
- Fix `sttc dev` missing edits made right after it printed its URL. The URL now prints only after watcher setup, so tools that wait for it no longer race it. A watcher that fails to start now logs an error instead of failing silently.

## 0.3.0

- Add versioned JSON results for `build --json` and `check --json`, including warnings, caught failures, and optional build timings.
- Strengthen consistency checks across generated discovery metadata and route representations. Inconsistent output accepted by earlier versions may now fail validation.
- Add Chromium behavior tests with seeded regressions and packed-package upgrade checks for a customized historical consumer.
- Add an agent-evaluation protocol and bounded link-repair grader. No comparative AI productivity claim is established.
- Test Bun 1.4.0 and 1.4.4 in CI. The minimum remains Bun 1.4.0.

Existing projects retain their owned source and CSS. The browser tooling is development-only and adds no consumer runtime dependency.

## 0.2.0

Initial supported public release on npm. A `0.0.0-stage` staging package was published earlier; it was not a supported consumer release.

- HTML-first static renderer: authored routes, build-time components with `@attr` contracts, markdown content collections, and compiler-assisted images.
- Discovery output: canonical and Open Graph tags, connected JSON-LD, sitemap, feeds, route Markdown and JSON, `llms.txt`, and `llms-full.txt`.
- `sttc create` starter with a project-owned Craft v3 CSS copy, seven example components, and optional self-hosted Lenis scrolling.
- `sttc check` renderer contracts and the `--launch` production gate.
- MIT license.

Requires Bun >= 1.4.0.
