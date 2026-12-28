# Changelog

## Unreleased

Upgrading from 0.3.3? Start with the [migration checklist](https://github.com/asgerkrause/sttc/blob/main/framework/docs/framework/consumer-upgrades.md). Existing projects keep their own templates, CSS and scripts.

### New options

- Load YAML, JSON and Markdown records with typed collection loaders. Validate fields, resolve records by slug and select rows in order. Existing collections still read only Markdown by default.
- Generate editor types and check nested template paths with `bun node_modules/@byak/sttc/framework/build/editor-types.ts`. This check runs separately from a build.
- Read dotted site settings such as `{{site.name}}` in the shell and components. Local data takes precedence.
- Set `"runtime": "none"` with native scrolling to build without the page runtime. The build rejects scripts and controls that need it. Native scrolling alone keeps `window.snz`.
- Import the optional agent bridge to let a site approve opening or closing marked disclosures. Links remain read-only.
- Opt into a small cached WebP background with `<Image preview="true" ... />`. If your project keeps the 0.3.3 Image contract, first add `@attr preview=[true|false] Inline a small preview.` to `src/components/Image.html`. Build and check warn about common invalid responsive `sizes` values.

### Changes to existing sites

- Keep literal dynamic app imports lazy when safe. Deploy all of `dist/assets/js/`, including hashed chunks. Skip the starter app request when its bundle is empty. Browser bundles default to development on Bun 1.4 and 1.5.
- Reuse one WebP encode when a responsive variant matches the main image.
- Omit hidden subtrees and closed dialogs from route Markdown and `llms-full.txt`. Closed details and `hidden="until-found"` remain searchable. Use `data-snz-no-markdown` to omit CSS-controlled states.
- Replace authored generator meta tags with one STTC tag. Check route identity and canonical URLs against discovery files, including both Markdown copies. Trace broken literal links back to source when possible.
- Reject unsupported CLI options. Show command help without writing files. Launch checks reject retained build errors and scaffold descriptions of `...` or `TODO`.
- Validate staged dev builds before serving them, discard superseded saves and recover watches when linked sources or media folders move. Reduce repeated builds during editor writes.
- Add a marketing guide and report pending managed skill updates with `skills sync --check`. New route scaffolds use the local Section contract and new content templates derive canonical paths from routes. Starter styles keep focus visible inside open details.

### Rendering and validation fixes

- Fix a build that never finished when components put two or more external scripts on one page.
- Keep `$` sequences such as `$$` and `US$"` unchanged in page text, titles, and JSON-LD. They could insert other parts of the page or fail the build.
- Accept attributes, line breaks, and comments in the shell's empty `<main>`. These published every page without its content. A shell with no empty `<main>` now fails the build.
- Leave HTML comments, scripts, and styles alone: components and headings inside them no longer expand, take ids, or fail the build, and a script inside a heading no longer adds its code to the heading's id.
- Fail on a component tag whose attribute quote never closes, instead of publishing the raw tag. Text such as `title="List<String, Number>"` is not a component and no longer fails. Inside `<textarea>`, `<iframe>`, and the page `<title>`, a component attribute that holds the element's own close tag must now write it as `&lt;/textarea&gt;`.
- Read a heading's id only from its `id` attribute, not from similar text in another attribute.
- Markdown: escape code, URLs, alt text, and titles once, render link and image titles and `<...>` targets, allow images and code inside links, keep emphasis out of code and URLs, and start a link at its own `[`.
- Keep `style` attributes whole when a string, `url(...)`, brackets, or an entity in a value holds a semicolon.
- These can make a site fail that built before:
  - broken links with a fragment, a query, or single quotes, and links to an asset folder without a page;
  - page names with `#`, `?`, or `%`, and public pages under `/assets/` or named after a file the build writes, such as `robots.txt`;
  - a component in a page's leading `<head>`, and a misspelled `{:else...}`;
  - in markdown, unsafe HTML inside a component, and a component attribute that starts with `javascript:`, unless it is plain text such as `title` or `alt`;
  - in the launch check, private IP addresses, and private hosts without a scheme or in `srcset`.
- Heading ids change where the old text was wrong: `## DATABASE_URL` is now `database-url`, not `databaseurl`, and code or attribute text in a heading no longer counts. Update links to the old ids.
- Keep named slots with the component they are written in; a parent no longer takes the slots of nested components.
- Run a component's script, and apply its class attributes and `track`, whatever attribute syntax its root element uses, and also when that root is another component.
- Stop component cycles with an error that names the components, instead of running out of memory, also when each level doubles its slot or an attribute.
- Allow more than 1024 components on one page.
- Keep slot text and code samples exactly as written when they pass through a component.
- Report the right file and line for errors after multi-line components, inside component files, and in slot content.
- Accept `{:else }` with spaces, and fail the build for any other malformed `{:else...}`.
- Treat `{{ name }}` like `{{name}}` in component files.
- Allow hyphenated attributes such as `aria-label` in placeholders, conditions, and filters.
- Escape JSON data that looks like `{ "kind": "html", "value": ... }` instead of inserting it as HTML.
- Drop an optional attribute with no value however it is written: with single quotes, no quotes, spaces around the `=`, or a filter such as `{{color | lower}}`.
- Fail the build on a component in a page's leading `<head>`, instead of publishing the raw tag.
- Keep text in an attribute value that looks like another attribute when an optional attribute has no value.
- Give every page the structured data its own components declare. Pages that were built at the same time lost it, most often markdown posts, and `uses` in `site.manifest.json` could be wrong.
- Security: check HTML inside components in markdown. Unsafe tags, `on*` attributes, `srcdoc`, `javascript:` URLs, malformed tags, and components inside HTML attributes there now fail the build. They were published unchanged, and some handlers appeared only after an unset attribute was dropped.
- Accept any info string on a code fence, such as `c++` or `ts title="a.ts"`. These broke the rest of the post.
- Keep `snake_case` words and spaced `*` as written in markdown, and support backslash escapes.
- Keep ordered list numbers, and support nested lists, wrapped items, and code inside items.
- Start a new list when the bullet marker changes.
- Pass components through when they sit on adjacent lines, come before text, or have `>` in an attribute, and render complete components inside list items.
- Render `<hr>` on its own line as a rule when text or a list stands directly before or after it.
- Print a closing component tag with no open tag as text instead of publishing a stray tag.
- Keep parentheses in markdown URLs and in image file names such as `photo(1).png`, accept image paths in `<...>`, and render bare `<sup>`, `<sub>`, `<kbd>`, `<mark>`, and `<br>` inside text.
- Stop rejecting code samples and comparisons such as `x < input` as unsafe HTML.
- Name the right line in unsafe markdown errors, and show image paths there as written.
- Leave out the `id` on headings that have no Latin letters or digits. Two of them failed the build.
- Suggest rewording a heading when two headings in a markdown file collide.
- Read content files with Windows line endings or a byte order mark.
- Accept dates with a UTC offset, and treat dates without a time zone as UTC on every build machine.
- Use `dateModified`, `modified`, or `updated` as the modified date in every output. The last two failed the build.
- Publish optimized image paths in `feed.json`, and leave image URLs on other hosts and in markdown code unchanged.
- Accept lists and objects for required front-matter fields.
- Show a tag as plain text when it has no tag page, instead of a broken link that fails the build.
- Sort the posts index by date for every accepted date format, and emit a valid `datetime`.
- Drop control characters that made `feed.xml` invalid.
- Name the line of the post in component errors.
- Optimize images on the site's own host when the URL spells the host in non-ASCII letters or with the default port.
- Report broken internal links that carry a fragment or query, or that use single quotes or an area element.
- Report links to an asset folder that has no page, such as /assets/files.
- Stop reporting links, assets, slots, and placeholders in HTML comments, and links in code samples and in data attributes that are not links. A commented-out `<SEO />` no longer counts.
- Stop treating files on other hosts as missing local assets.
- Accept links to every file the build writes, such as /feed.xml, /sitemap.xml, and /site.jsonld.
- Decode entities in links, and keep parentheses and apostrophes in asset names, also in srcset and in quoted CSS url() values.
- Split srcset as a browser does, also without a space after the comma.
- Ignore the title of an SVG when reading the page title.
- Build heading ids from the heading text only, also when an attribute or a comment in the heading contains >.
- Accept an image alt as the name of a link, and accept a bare alt as an empty alt, in the launch check.
- Judge private and local hosts by their real hostname in the launch check, and reject private IP addresses. URLs in attributes are read as a browser reads them, with entities and without a scheme.
- Give authors with non-Latin names their own identity in structured data.
- Accept a full schema.org URL for product availability.
- Keep indentation in code blocks in the Markdown files.
- Keep words apart at line breaks and between blocks, such as a heading and a paragraph in one list item, indent nested lists, and keep headings and table rows on one line in the Markdown files.
- Read image and link attributes correctly in the Markdown files when they contain an apostrophe or sit beside a data attribute.
- Keep list items, table cells, and definitions without end tags in the Markdown files.
- Build a page named home.html at /home/.
- Fail with a clear message when a page name contains #, ?, or %, or when a page would write over the build's own files, including feed.xml and feed.json on a site with posts.
- Escape & in sitemap addresses.
- Point to <SEO unlisted /> when a page has its own noindex tag.
- Report the correct line for errors in nested site.json settings.
- Write Allow: / for a robots group without rules.
- Keep the first number of an ordered list, and keep markup out that a component prints inside an attribute, in the Markdown files.
- Accept `max` and `quality` on `<Image>` in pages, content templates, and components. Each image is encoded with the largest values it renders with anywhere on the site. A render without them counts as 1200 and 82, also through a forwarded `src`, an `{#each}` loop, or Markdown.
- Ignore `<Image>` tags inside HTML comments. They no longer fail the build or change an image's size.
- Re-encode an image that was replaced during a failed build instead of publishing the old one. The first build after the upgrade encodes every image once.
- Give a responsive variant its own file name when another image already owns it, such as `hero-640`.
- Copy SVG files from subfolders of `src/images/`.
- Keep external `@import` rules working after local imports, with their conditions and layer order.
- Point relative `url()` paths in imported stylesheets at the copied files.
- Copy a font that is a symlink under `src/styles/`, or sits in a symlinked folder there, when the CSS names it.
- Read CSS strings, comments, and unquoted `url()` values correctly.
- Apply the `media` attribute of component and route `<style>` blocks.
- Ignore scripts, styles, and data blocks inside HTML comments.
- Accept a space in a closing tag, such as `</style >` and `</script >`.
- Leave data scripts such as `speculationrules`, `importmap`, `application/json`, and `text/plain` for consent tools in the page instead of compiling them. In a route they may also stand before its own scripts and its `<head>`.
- Keep blank lines in `<pre>` and line breaks in script template literals as written.
- Keep names in `src/app.ts` separate from shell, component, and route scripts.
- Run every function registered for a component once per root, next to its lifecycle script.
- Give late `onVisible` and `onActive` subscribers their first state.
- Run an `onPage` handler registered inside another handler once.
- Serve the site's 404 page for malformed, over-long, and unknown dotted paths in dev and preview.
- Rebuild in dev when `.pages.yml` changes.
- Write Markdown and JSON for up to eight routes at once. Large sites can build faster while using more CPU time on many-core machines.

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
