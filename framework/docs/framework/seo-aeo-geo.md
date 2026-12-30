# SEO, AEO, and GEO

Every route receives deterministic metadata from `src/site.json`, its filename, and optional route overrides:

```html
<head>
  <SEO
    title="About"
    description="What this organization does."
    image="/assets/images/about.webp" />
</head>
```

The renderer handles `<SEO />` itself; it is accepted only in the route's leading `<head>` wrapper. `title`, `description`, and optional `image` are the normal page-specific inputs. Canonical URLs derive from route filenames. `ogImage` remains a compatibility alias for `image`.

`src/site.json` accepts only the settings STTC declares: `name`, `url`, `description`, `locale`, `localization`, `twitter`, `image`, `ogImage`, `scroll`, `runtime`, `redirects`, `organization`, `brand`, `product`, `author`, `authors`, `sameAs`, `contact`, `address`, `topics`, `discovery`, and `robots`. Nested objects accept only their declared fields. An unknown or misspelled key fails the build, naming the key, its line inside its own object, and the known keys. Keep project-specific values in route or component data, not in `site.json`.

Use `<SEO ... unlisted />` only for a directly reachable route that should be omitted from public discovery. It receives `noindex,nofollow`. Unlisted is not authentication or access control. A page with its own `noindex` robots meta tag but no `unlisted` fails the check, because it would still be listed in the sitemap and the manifest.

Declare canonical organization, brand, and product facts once in `site.json`. Product structured data appears only on its configured `path`. The visible route should use the same `site.product.*` values so published facts do not drift:

```json
{
  "brand": { "slogan": "Ship with confidence" },
  "product": {
    "name": "Acme Platform",
    "description": "Release management for product teams.",
    "path": "/platform/",
    "image": "/assets/images/platform.webp",
    "offers": { "price": "49.00", "priceCurrency": "EUR" }
  }
}
```

```html
<h1>{{site.product.name}}</h1>
<p>{{site.product.description}}</p>
<p>{{site.product.offers.priceCurrency}} {{site.product.offers.price}}</p>
```

For a public price, set both `price` and `priceCurrency` as strings. Omit both and the price paragraph if no price is approved. Use the same placeholders in the page’s SEO description if it quotes the price.

Check the nested `Offer` in the product page’s JSON-LD and in `/site.jsonld`. A route’s JSON `schemas` list can contain only `WebPage` even when its page includes a product. The list describes the route and its declared schemas, while the connected graph includes site facts.

`product.offers.availability` takes a Schema.org name such as `InStock` or the full URL `https://schema.org/InStock`.

## Google vs other engines

Google Search, AI Overviews, and AI Mode need unique HTML, crawlable pages, titles, one H1, and images. Schema helps classic rich results. It is not required for Google generative features.

Google Search Central (2026-07-10) says it ignores `llms.txt` for Search, including AI Overviews. `llms.txt` does not help Google.

ChatGPT, Perplexity, Claude, and coding agents can use JSON-LD, markdown mirrors, `llms.txt`, and entity facts such as `sameAs`, authors, and `site.topics`.

## Search is not a default

Do not add `SearchAction` or a `?q=` search URL to every page. Google removed the sitelinks search box on 2024-11-21. A search action that points at a missing `/search/` route is a false fact.

On-site search is optional later, when the project has a real `/search/` route. Declared facts must be visible and accurate.

## Discovery files the build emits

The build writes these for public routes. A 404 route is also written to `dist/404.html` so static hosts serve it with status 404 on a hard load.

- canonical `link` tags
- one `generator` meta tag with content `STTC`, replacing copies in the shell and route head
- Open Graph tags
- Twitter tags, including `twitter:site` when `site.twitter` is set
- a connected JSON-LD graph in the page
- `sitemap.xml`
- `robots.txt`
- `feed.xml` and `feed.json`
- `llms.txt` and `llms-full.txt`
- `site.jsonld`
- `site.manifest.json`
- route Markdown and JSON under `/routes/`, such as `/routes/about.md` and `/routes/about.json`
- same-path markdown aliases, such as `/about/index.md` next to `/about/`

`rel="alternate" type="text/markdown"` points at the same-path markdown. `rel="describedby"` points at the route JSON and at `/llms.txt`.

### Route languages

To opt in, use `<html lang="{{locale}}">` in the shell and add `localization` to `src/site.json`. Assign each language to an existing public path. For example, this post uses Danish while the generated index at `/insights/` keeps the site default.

```json
{
  "locale": "en-US",
  "localization": [
    { "path": "/", "locale": "en-US", "group": "home" },
    { "path": "/da/", "locale": "da-DK", "group": "home" },
    { "path": "/insights/kaffe/", "locale": "da-DK" }
  ]
}
```

The two home pages share a `group`. Each keeps its own canonical URL and links to both languages, including itself, in the HTML head and `sitemap.xml`. The Danish post has no group and receives no `hreflang` links.

Use a nonempty group name without leading or trailing whitespace. List at least two public paths per group, each with a distinct locale after normalization. List a default-language page explicitly when it belongs to a group. STTC never infers translations from paths. Remove hand-written HTML language alternates when enabling localization. Markdown, RSS, Atom and JSON Feed links can keep their own `hreflang` when you set their `type` to `text/markdown`, `application/rss+xml`, `application/atom+xml` or `application/feed+json`, respectively.

Keep generated translation links as HTML links. A `stylesheet` relationship or a type such as `application/pdf` cannot represent a translated page. If you specify a type, use `text/html` or `application/xhtml+xml`.

Put visible text and body elements such as `<img>` and `<div>` inside `<body>`. They can start the body before the generated links. Browsers can still attach `<link>` and `<meta>` tags between `</head>` and `<body>` to the head.

Translation links and robots visibility must agree with and without JavaScript. Keep fallback text and iframes in the body. Inside a head `<noscript>`, they can move the following metadata into the body when scripts are disabled. Rebuild after removing localization to clear the generated links.

`bun run check --skip-build` compares each page and sitemap entry with the configured group, even with `--allow-broken-links`. The dependency report lists incoming translations in `linkedFrom`. Route JSON keeps `internalLinks` for authored links.

Unassigned paths use the site locale or `en`. The manifest and route JSON report each route’s `locale`. The page graph and `site.jsonld` carry the same tag in `inLanguage` on generated `WebPage` and `BlogPosting` nodes. Component schemas keep their authored values. Markdown and both LLM files keep the text you wrote.

Each public post carries its language in RSS `<item xml:lang="da-DK">` and JSON Feed `items[].language`. If all public posts share one language, RSS `<channel>` and JSON Feed also report it in `language`. Mixed feeds omit the feed-wide field. With no public posts, STTC writes neither feed.

With localization enabled, `bun run check --skip-build --json` compares the published language fields with `src/site.json`. It checks each feed against public posts by canonical URL, including custom post paths. These checks still run with `--allow-broken-links`. Rebuild after changing an assignment or post visibility.

### Feed content and visibility

JSON Feed keeps source Markdown with normalized image paths. Posts without components keep that source even if the template or shell hides the body. Escaped markup and code examples count as ordinary Markdown.

For posts with components, the feed leaves `content_text` empty if the shell excludes the route’s `main` or one of its ancestors from discovery. A separate hidden preload does not exclude the route. Otherwise the feed uses the first copy of `{{body}}` that contributes content to the page's Markdown. An empty wrapper around hidden text leaves a later copy eligible. This includes indented `code` and `pre` wrappers when a condition skips a slot or attribute, a loop has no items, or a descendant is hidden. A nested component can filter or conditionally print a skipped input without making the indentation count as content. A standalone whitespace example or an intentionally empty slot still counts as code inside these wrappers. The feed excludes the surrounding template. If no copy contributes content, `content_text` is empty. If a component prints the body as escaped or filtered text, the feed keeps the displayed text. When the template places the body in the `alt` attribute of a visible `<img>` or `<Image>`, the feed keeps only the post's part of that text.

If the template supplies a table or list, the feed keeps the post's cells, rows and items separate and leaves out template headings and unrelated entries. When a character reference crosses a post boundary, the feed omits only the shared character. For example, a template's `&` and a component's `copy; Annual plan` display as `© Annual plan`. The feed keeps `Annual plan`. If a reference consumes the whole copy, the feed can still use another visible copy in the same attribute.

When a component drops slot text, a conditional or empty loop skips an attribute placeholder, or discovery excludes part of the body, the feed keeps complete Markdown blocks that still match the visible post at their original boundaries. A quote, link title, escaped example or fenced code block beside a hidden component keeps its source formatting and normalized image paths. Adjacent unchanged blocks keep their original spacing.

STTC converts generated, transformed or partly hidden blocks from the visible output. Formatting can change in these blocks. The feed escapes literal punctuation separately from the links and code spans it generates. When a template prints the body as text, the feed can keep a complete code example in its original Markdown. When STTC converts a table, it includes only the displayed cells. Code keeps its literal pipes in a standalone cell or single-column table. In a multi-column Markdown table, STTC adds one escape before each code pipe. The table reader removes that escape and keeps any backslashes in the original program. A post kept as source Markdown retains any surplus cells. The feed describes what the template showed. Rebuilding it as a new post can apply the template a second time and produce different HTML.

If the template wraps the post in `code` or `pre`, the feed keeps the displayed program. When Markdown would require escaping a literal HTML or component tag, STTC fences the entire example so the program contains no added backslashes.

Multiline code that would interrupt a Markdown paragraph or break a heading, link, list or table becomes a fenced block. STTC chooses a fence longer than any run of backticks in the example. A link keeps its destination next to the block. Tables with multiple cells refer to numbered examples below the table.

A loop's item and index names refer to that loop alone, even if they print the same text as the post. Visible table captions precede their rows in both the feed conversion and route Markdown. Hidden HTML is still public in the page source. Never put secrets there.

Both Markdown copies and `llms-full.txt` omit elements with `hidden` and dialogs without `open`, including their descendants. If the shell excludes the route’s `main` or an ancestor, both Markdown files stay empty and the full index keeps only the route title and URL. The page HTML keeps the route body. Use `hidden` for a booking confirmation that appears only after submission. Closed `<details>` answers and `hidden="until-found"` text stay searchable. STTC keeps text marked only with `inert` or `aria-hidden` because readers may still see it. The build does not evaluate CSS or run page scripts.

If CSS hides a step that must stay in the HTML, add `data-snz-no-markdown` to its wrapper. The attribute excludes the entire subtree from both Markdown copies and `llms-full.txt`. Without it, the following inert step still contributes “Confirmed” to all three files.

```html
<div class="step done" data-step="done" tabindex="-1" inert data-snz-no-markdown>Confirmed</div>
```

The HTML still contains inactive states. Route JSON and the manifest inventory links and schema types from the full page. Keep confirmations out of SEO descriptions and explicit structured data, which publish independently of Markdown.

`feed.xml` and `feed.json` exist only when the site has at least one public post. Sitemap `lastmod` comes from content front matter (`dateModified`, else `date`), never from file modification time, so authored pages carry no `lastmod`.

Build checks compare composed HTML paths and route markers with canonical URLs, manifest membership, sitemap membership, and route JSON identity. Built `noindex` pages and 404 stay outside public inventories; links to unlisted pages remain valid. Metadata titles and descriptions compare decoded text with whitespace normalized. Shared content dates compare timestamps; absent optional article metadata is allowed.

HTML and JSON representation links must target their own route, even when a wrong target exists. Same-path Markdown must exactly match its `/routes/` copy. HTML and Markdown body text are intentionally not required to match. These checks also run with `check --skip-build` and are not disabled by `--allow-broken-links`. They verify local output consistency, not deployed headers, crawling, indexing, or citations.

## Agent checks before handoff

1. Edit the facts in `src/site.json`, the route or the content record. Bind a post template's `<SEO>` to `{{title}}` and `{{description}}`. Use a truthful `dateModified` for an editorial update.
2. With `SNZ_DEV` unset, run `bun run typecheck` and `bun run check --json --launch`. Require exit zero and one valid [version 1 success result](./cli-output.md). Fix source and repeat on failure. Review warnings for missing authors and renamed product or profile paths.
3. Check changed facts in the page, JSON-LD, Markdown, route JSON and relevant feeds. Check draft exclusion and unlisted inventory. Keep crawler policy, business claims and release decisions with the site owner.

## Reserved page names

A page file name becomes a URL, so `#`, `?`, and `%` in it fail the build. These routes also fail, because the build writes its own output there:

- a public page at `/assets/` or below it
- a page named after a file at the root of `dist/`, such as `sitemap.xml` or `llms.txt`; `feed.xml` and `feed.json` only when the site has posts
- a public page whose `index.md` is already another route's file under `/routes/`; `src/pages/routes.html` collides with the home page

## llms.txt

`llms.txt` is a short agent index, not a second sitemap. `llms-full.txt` stays exhaustive.

Optional `site.discovery.featured` is a slug list. Optional `site.discovery.notes` are paragraphs. Do not put `##` headings in notes.

```json
{
  "discovery": {
    "featured": ["index", "about", "platform"],
    "notes": "Acme Platform is release management for product teams. Start with src/pages and src/site.json."
  }
}
```

When `featured` is set, those slugs are the primary list. Other public routes go under `## Optional`. When `featured` is absent, every public route is listed. That is the current default.

Links in `llms.txt` point at the same-path markdown.

## Authors

Optional `site.author` or `site.authors` emit Schema.org `Person` nodes.

```json
{
  "authors": [
    {
      "name": "Jordan Lee",
      "url": "/about/",
      "sameAs": ["https://www.linkedin.com/in/jordan-lee"]
    }
  ]
}
```

Post front matter `author` maps onto those people when the name matches. Case, accents, and punctuation do not matter, and names in every script are compared. Each person gets an `@id` such as `/#person-jordan-lee`. A name without Latin letters, or one that would share its `@id` with another author, keeps its own letters in percent-encoded form. The renderer does not invent an author if the name is missing or unmatched. Launch checks warn when a public post has no author.

Posts add `BlogPosting` schema. Components may add explicit structured data with `@schema Type field=attr`. Declared facts must be visible and accurate. Human content review remains required.

## Breadcrumbs

The renderer emits a `BreadcrumbList` from the URL slug. The homepage has no breadcrumbs. Other routes start with the site name, then each path segment, then the page title. Intermediate labels use another route's title when that slug exists. Otherwise the renderer title-cases the path segment. It does not invent labels.

## FAQ content

Only add FAQs where questions genuinely help: a dedicated FAQ page, pricing, product, or support. Do not add filler FAQs to every landing page.

FAQ pages should use native HTML with Schema.org microdata. The starter does not ship a FAQ component. Component names never imply structured data. Visible answers are the source of truth:

```html
<section id="faq" itemscope itemtype="https://schema.org/FAQPage">
  <details itemprop="mainEntity" itemscope itemtype="https://schema.org/Question">
    <summary itemprop="name">Can I cancel?</summary>
    <div itemprop="acceptedAnswer" itemscope itemtype="https://schema.org/Answer">
      <p itemprop="text">Yes, at any time.</p>
    </div>
  </details>
</section>
```

For short fixed lists, author literal HTML. For repeated data, use inline build-time JSON or `src/data/faq/*.json` with `{#each}`. The renderer detects explicit Schema.org `itemtype` values. Component names never imply structured data.

FAQ markup improves semantic clarity but does not guarantee rich results, rankings, citations, or inclusion in an answer engine.

## Crawler policy

The default `robots.txt` is `User-agent: *` and `Allow: /`. That already allows GPTBot and other answer bots. You do not need extra groups for ordinary crawl access.

To allow answer bots and block training crawlers, name the agents:

```json
"robots": {
  "groups": [
    { "userAgents": ["OAI-SearchBot", "ChatGPT-User", "Claude-User", "PerplexityBot"], "allow": ["/"] },
    { "userAgents": ["GPTBot", "ClaudeBot"], "disallow": ["/"] }
  ]
}
```

A group without `allow` or `disallow` gets `Allow: /`.

Robots rules are advisory, not privacy. Choosing to block training is a project decision. The renderer does not default to blocking.

`llms.txt` is a discovery file, not crawler consent.

## Heading ids

The build assigns a stable `id` to each heading that does not already have one, so citations can use fragments such as `/about/#team`.
