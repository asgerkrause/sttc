# Components

A component is one `src/components/PascalName.html` file compiled at build time. Components are editable project source. STTC does not hydrate components or provide a component library.

Invoke a component with a PascalCase tag. Attributes use double quotes or are bare flags; a single-quoted or otherwise malformed attribute list fails the build and names the tag, the component file, and the page:

```html
<Hero id="intro" title="A faster starting point">Project-owned content.</Hero>
```

Markup inside HTML comments, `<script>`, and `<style>` is never expanded, so a commented-out invocation stays inert.

## Contract comment

Declare the component contract in its leading comment:

```html
<!--
  @desc Introductory content block.
  @attr title! Visible heading.
  @attr id! Meaningful section id.
  @schema WebPageElement name=title
-->
<section id="{{id}}">
  <h1>{{title}}</h1>
  <div>{{slot}}</div>
</section>
```

Supported directives:

| Syntax | Meaning |
|---|---|
| `@desc text` | Component purpose. |
| `@attr name text` | Optional string attribute. |
| `@attr name! text` | Required non-empty attribute. `Image alt=""` is the accessibility exception. |
| `@attr name=[a\|b] text` | Enumerated value. |
| `@attr name :class text` | Append validated tokens to the root class. |
| `@schema Type field=attr` | Emit instance JSON-LD. |

An unknown `@tag` or a malformed `@attr` line fails the build with the component file and line. When a schema exists, unknown attributes fail except for renderer-owned global attributes such as `track`.

Attribute names may contain hyphens. `@attr aria-label Name.` renders with `{{aria-label}}`, and works in conditions and filters.

Every component can read `{{siteName}}` and `{{currentYear}}`. Set `SOURCE_DATE_EPOCH` to Unix seconds when reproducible timestamps and year output are required.

The shell, authored pages and components can reuse public facts from `src/site.json`. With `contact.email` set, a shared component can render `<a href="mailto:{{site.contact.email}}">Start a project</a>`. Put that component in the page body when its text and target belong in the route Markdown. You can also pass a fact explicitly, for example `<Inquiry email="{{site.contact.email}}" />` with an `@attr email!` contract. In the shell and components, use dotted fields. A bare `{{site}}` does not expose the configuration. Local data and component inputs named `site` take priority. Component `{#each}` still requires a data block.

## Placeholders and escaping

Attribute values are HTML attribute text: `title="Tom &amp; Jerry"` decodes once when the tag is parsed, and every `{{placeholder}}` escapes once when it renders. The output is `Tom &amp; Jerry` whether or not the component carries a data block. Slots and `Image` markup are inserted raw. Slot text stays exactly as written, so a code sample passes through a component unchanged. JSON data is always escaped, whatever its shape. Page titles follow the same rule: `<SEO title="Terms &amp; Conditions" />` yields `<title>Terms &amp; Conditions</title>` and `Terms & Conditions` in JSON-LD and `llms.txt`.

Spaces inside the braces do not matter in a component file: `{{ title }}` equals `{{title}}`. Pages, content templates, and the shell fill `{{ title }}` too when the name has a value. With no value it stays in the output as written there, and `check` does not report it; use `{{title}}` when a missing value must fail.

An optional attribute with no value drops the HTML attribute that holds its placeholder. `class` and `style` keep their other parts. In a content template, an unset field written as `{{name}}` does the same inside a component's children.

## Slots and conditions

`{{slot}}` receives default children. Named slots use `{{slot:name}}` and `<slot name="name">`.

```html
<aside>
  <header>{{slot:title}}</header>
  <div>{{slot}}</div>
</aside>
```

Conditions test an attribute, a slot, or a dotted data path for a non-empty value:

```html
{#if href}
<a href="{{href}}">{{slot}}</a>
{:else if slot:title}
<strong>{{slot:title}}</strong>
{:else}
<span>{{slot}}</span>
{/if}
```

A named slot's body may contain other components and their slots; the close tag matches by depth, so `<slot name="title"><Badge><slot name="label">LBL</slot></Badge></slot>` nests correctly. A `<slot>` belongs to the closest component around it, so a parent never takes a slot written inside a nested component. A component can pass `{{slot}}` on to another component; named slots inside it then reach that component. A `<slot>` tag left in the output fails the build.

Blocks nest: `{#if}` inside `{#each}` and `{#each}` inside `{#if}` both render per item. Expressions are unsupported. Any `{:else...}` other than `{:else}` and `{:else if name}` fails the build.

## Localized shell navigation

Assign languages to existing public paths in `src/site.json`. For example, a site with English and Danish home and pricing pages can add these fields.

```json
{
  "locale": "en-US",
  "localization": [
    { "path": "/", "locale": "en-US", "group": "home" },
    { "path": "/da/", "locale": "da-DK", "group": "home" },
    { "path": "/prices/", "locale": "en-US", "group": "prices" },
    { "path": "/da/priser/", "locale": "da-DK", "group": "prices" }
  ]
}
```

In `src/shell.html`, use `<html lang="{{locale}}">`. Select navigation with the canonical language tag, including any script and region. Each branch can call its own components.

```html
{#if isLocale.da-DK}
<nav><a href="/da/">Forside</a> <a href="/da/priser/">Priser</a></nav>
{:else}
<nav><a href="/">Home</a> <a href="/prices/">Prices</a></nav>
{/if}
<main></main>
<footer>{#if isLocale.da-DK}Kontakt{:else}Contact{/if}</footer>
```

Each path needs its own row, including nested pages, posts and generated indexes. Use the raw path with a trailing slash, such as `/da/kafé/`. Omit drafts, unlisted pages, redirect sources and 404. An unassigned path uses the site locale or `en`, even when `/` has a different assignment. `{{site.locale}}` keeps the configured default.

Give translations the same [`group`](./seo-aeo-geo.md#route-languages) to publish reciprocal `hreflang` links. Omit `group` for a standalone page. Author the navigation links yourself. STTC never redirects visitors based on language.

The initial HTML includes the selected navigation, `aria-current="page"` for matching navigation links, the page’s own canonical URL and its Open Graph locale. Remove authored `og:locale` tags from the shell and route heads before enabling localization. This works with `"runtime": "none"`. With JavaScript enabled, keep inline shell head scripts shared across languages. Put language-specific behavior in a component lifecycle script.

## Build-time JSON

A component can declare inline JSON or load `src/data/*.json`:

```html
<script type="application/json" data-snz>
{ "items": [{ "name": "One" }, { "name": "Two" }] }
</script>

<ul>
{#each items as item, i}
  <li data-index="{{i}}">{{item.name}}</li>
{/each}
</ul>
```

Loops support item-relative dotted paths, stable sorting, and the `lower` and `slug` filters. STTC never executes build-time project JavaScript or TypeScript.

## Lifecycle script

An executable component `<script>` runs once for each rendered instance. `el` is the component root. Return cleanup for registered work:

```html
<button type="button">Count: <span>0</span></button>

<script>
const value = el.querySelector('span')
let count = 0
const click = () => { value.textContent = String(++count) }
el.addEventListener('click', click)
return () => el.removeEventListener('click', click)
</script>
```

The page runtime mounts lifecycle components once per document, on `DOMContentLoaded`. A scripted root is marked `data-snz-component="Name"`. The root is the first element of the rendered component; comments before it are skipped. When the root is itself a scripted component, both names are listed, inner first: `data-snz-component="Inner Outer"`. Mounted state stays in memory, not in the DOM. Use `snz.onActive` or `snz.onVisible` for timers, animation frames, autoplay media, and scroll work. A syntax error in a component or shell `<script>` fails the build with that file named. See [Runtime](./runtime.md).

## Component CSS

A component can own normal CSS:

```html
<article class="notice">{{slot}}</article>

<style>
.notice {
  border: 1px solid currentColor;
  padding: 1rem;
}
</style>
```

STTC strips component styles from markup. It emits each used component's CSS once in one content-hashed shared stylesheet. It registers each used lifecycle script once in the shared app bundle. Components unused by the shell or any built route contribute neither asset. Selectors remain global and project-owned.

A `media` attribute applies to that block only: `<style media="print">` is emitted inside `@media print { … }`. A `<style>` inside an HTML comment is ignored.

An authored route may also carry a `<style>` block; it compiles into a route-owned hashed asset linked with `data-snz-route-css`. Content templates under `src/templates/` may not. Created projects import editable Craft v3 CSS from `src/styles/`; this is optional project source. The renderer remains CSS-agnostic.

The build inlines local `@import` files of `src/styles.css` into one stylesheet. A relative `url()` in an imported file is rewritten to the copied asset. An external `@import` moves to the top of the stylesheet, because browsers ignore it after a rule. Its `layer()`, `supports()`, and media conditions are kept, and layers keep their order. Where plain CSS cannot express that, the build adds small `data:` stylesheets, so a strict Content-Security-Policy must allow `data:` in `style-src`. External rules therefore come before the local rules of the same layer, and unlayered ones before all unlayered local rules.

## Starter presentation contracts

The starter contains exactly `Header`, `Footer`, `Section`, `Logo`, `Image`, `Video`, and `Grid`. Their markup and CSS remain project-owned.

`Section` renders `section > .c`. Its `c` input accepts `sm` and `lg` to select container classes. Give every direct `main > section` a meaningful, nonempty, unique ID, including the 404 route. Keep classes off `section`. Numbered responsive grids belong inside the `section > .c` container boundary.

`Grid` keeps its public inputs: `cols` emits `g` tracks, `x` emits a `c` column span, `y` emits an `r` row span, and `order` emits `o`. A span applies when the component is a direct grid child. Visual order does not change reading or keyboard order.

Craft `.s` handles vertical flow only. Header rows, wrapping, and alignment use bounded component CSS. Type roles use classes such as `.lead` and `.small`; native `h4`–`h6` keep their semantics with `h3` styling. The flat CSS package and migration scope are documented in [Craft v3 adoption](../decisions/craft-v3-adoption.md).

## Image and SEO boundaries

`Image` is compiler-assisted. Its template must render `{{imgMain}}` exactly once as element content. Image source names omit paths and extensions. Encode controls must be statically visible on a direct Image invocation; STTC fails instead of silently ignoring forwarded `max` or `quality` values. See [Images](./images.md).

The renderer owns `<SEO />`. `src/components/SEO.html` is invalid, and `<SEO />` is valid only inside a route's leading `<head>` wrapper. Other components in that wrapper fail the build. See [SEO, AEO, and GEO](./seo-aeo-geo.md).

## Generated catalog

Each build writes the current project's component contracts to:

```text
.snz/components-catalog.md
```

The catalog is generated state and must not be edited by hand.

## Errors

Builds fail for unknown or incorrectly cased components, malformed attribute lists, invalid attributes, missing required values, malformed blocks, unresolved placeholders, invalid contract comments, component cycles, and invalid Image bridges. Errors name the file and line where the failing tag was written; nested failures include their source stack.

A component may render itself when a condition ends the recursion. A component that still comes back inside itself 100 levels deep fails the build, and the error names the cycle. A page may hold any number of components.
