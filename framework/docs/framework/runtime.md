# Runtime

Navigation is native. The build emits one full HTML document per route, so every link is an ordinary document load: the browser restores scroll on back, anchors such as `/faq/#pricing` scroll on arrival, and a deploy is live on the next click. There is no fragment fetch, head merge, announcer, or focus management, and `window.snz` has no navigation call, prefetch call, or navigation hook.

Two pieces of the shell make that feel fast:

- cross-document view transitions come from the motion layer in project-owned `src/styles/crft.css`;
- a `<script type="speculationrules">` block in `src/shell.html` prefetches same-origin documents with `eagerness: "moderate"`.

Both are project source. Edit or delete them without touching the renderer.

The build puts each route body in the shell's empty `<main>`. It may have attributes such as `id`, but no content of its own; a shell without one fails the build.

## Page runtime

The build ships `framework/runtime/router.js` as a hashed `/assets/js/router.[hash].js`. It mounts component lifecycle scripts, reports the page, tracks events, watches visibility and active media, and handles native disclosures. Starter sites include `src/snz.d.ts` with its types.

Available as `window.snz`:

```js
snz.page()
snz.onPage('about', fn)
snz.onPage('*', fn)
snz.track('Contact CTA', { location: 'header' })
snz.onVisible(el, { enter, exit, change, threshold, margin })
snz.onActive(el, { enter, exit, change, threshold, margin })
snz.isVisible(el)
snz.isActive(el)
snz.registerComponent('Name', (el) => cleanup)
```

- `page()` returns the current slug from `<html data-snz-route>`.
- `onPage(slug, fn)` runs once when the document activates and `slug` matches; `'*'` matches every page. A handler registered during or after activation runs once, on the next microtask.
- `track(event, data)` dispatches `snz:track` on `document`.
- `onVisible` and `onActive` observe an element with `IntersectionObserver`; `onActive` also goes inactive while the tab is hidden. Every subscriber first gets the current state, also when the element is already observed. `isVisible` and `isActive` answer synchronously.
- `registerComponent(name, fn)` registers a mount function for `data-snz-component="Name"` roots and mounts any that are already in the document. A root can carry several names separated by spaces. Each registered function runs once per root, so `registerComponent` can add behavior to a component that has its own lifecycle script. The build registers each component lifecycle script through the same function, exposed as `_registerComponent`.

Each hook returns an unsubscribe function.

## `snz:page`

The runtime activates the page on `DOMContentLoaded`: it mounts components inside `body > main`, marks the current nav link with `aria-current="page"`, runs `onPage` handlers, then dispatches one `snz:page` event on `document`:

```js
document.addEventListener('snz:page', (event) => {
  const { slug, pathname, main } = event.detail
})
```

The event fires once per document. Prefer `snz.onPage` when the listener may attach late; it replays for the current page.

## Route scripts

A `<script>` at the top of an authored route is extracted and wrapped with `snz.onPage('{slug}', ...)` in the hashed app bundle, so it runs when that route is the document:

```html
<script>
  console.log('runs on this route')
</script>

<Section id="route-section">
  <h1>Route</h1>
</Section>
```

Rules:

- a route `<script>` must be at the top of the file; one lower in the body fails the build. Data scripts such as `application/json` may be anywhere, also before it;
- move shared logic to `src/app.ts`;
- do not keep both `src/app.ts` and `src/app.js`.

## App entry

`src/app.ts` is the canonical entry and may import local TypeScript or JavaScript. `src/app.js` is an escape hatch; both cannot coexist. `Bun.build` bundles it, then the build adds the inline scripts from the shell `<head>`, component lifecycle registrations, and route scripts, in that order. They run after the app entry in a module scope of their own: they share top-level names with each other, never with `src/app.ts`.

If the final app bundle has zero bytes, STTC omits the starter's `<script src="/assets/js/app.js" type="module"></script>` from the generated HTML. The hashed file stays available. A custom tag stays in the document, and any executable code or export restores the default tag. STTC hashes the URLs in the shell’s `src` attributes for `/router.js` and `/assets/js/app.js` regardless of attribute order. It leaves `data-src` and examples inside comments and templates untouched.

Only JavaScript is bundled: a `<script>` with no `type`, `module`, or a JavaScript MIME type. Any other type, such as `speculationrules`, `application/json`, or `text/plain` for a consent tool, stays in the page. So does a script with a source, `src` or a loader's `data-src`. Scripts inside HTML comments are ignored. Only `PUBLIC_*` environment variables are inlined; keep secrets out of `PUBLIC_*`.

Keep imported modules in `src/lib/` if they should ship only through the bundle. The build copies public files from `src/app/` to `/assets/js/`, including nested TypeScript files. Dev tracks edits in source folders as they appear. For modules reached through nested directory links, keep the target inside the project and outside generated directories. Dev checks these targets periodically.

For browser code STTC preserves the Bun 1.4 mode across both supported versions. `BUN_ENV` takes precedence over `NODE_ENV`. The default is `development`. Set `NODE_ENV=production` for production builds and check that `BUN_ENV` does not override it.

A site pinned to Bun 1.5 with matching types may use eager `import.meta.glob('./lib/parts/*.ts', { eager: true })` in `src/app.ts`. Use explicit imports when supporting Bun 1.4.4.

## Component lifecycle

An executable component `<script>` runs per instance with `el` bound to the component root. Return cleanup. Active work must use `snz.onActive` or `snz.onVisible`. Autoplay `<video>` and `<audio>` pause when they leave the viewport or the tab hides and resume when they return; `data-active="manual"` on the element or an ancestor opts out. See [Components](./components.md).

## Native disclosure

Buttons with `aria-controls` and `aria-expanded` toggle `aria-expanded` on click. Escape closes the open control and focuses it. A click on a same-origin link inside a `nav[id]` or `<header>` closes that navigation's disclosure, because a same-document anchor does not unload the page. Add `data-snz-ignore` to opt out.

```html
<button aria-controls="site-nav" aria-expanded="false">Menu</button>
<nav id="site-nav">...</nav>
```

## Optional agent disclosures

Import the bridge in `src/app.ts` only on sites that use it. The default router carries no bridge code. The module requires a secure context (HTTPS or localhost) for `crypto.randomUUID()` and skips controls when the browser lacks `checkVisibility()`.

Mark each public disclosure button and each link whose name the agent may read. Keep these `aria-label` values public, unique and consistent with visible text. The site's CSS controls visibility.

```html
<button type="button" data-snz-agent aria-label="Menu" aria-controls="site-nav" aria-expanded="false">Menu</button>
<nav id="site-nav">
  <a data-snz-agent aria-label="Docs" href="/docs/">Docs</a>
</nav>
```

```css
button[aria-controls="site-nav"][aria-expanded="false"] + nav { display: none }
```

```ts
import { createAgent } from '@byak/sttc/framework/runtime/agent.js'

const agent = createAgent({
  allow: ({ name, action }) => window.confirm(`Allow the agent to ${action} ${name}?`),
})

async function openMenu() {
  const matches = agent.query('Menu')
  if (matches.length !== 1) return false
  return agent.act({ ref: matches[0].ref, action: 'open' })
}
```

- `snapshot()` returns `{ ref, name, open, links }` entries. `query('Menu')` filters by exact name. After approval, an open Menu lists `["Docs"]` when the link is visible. Links are read-only. Escape closes Menu and restores button focus through the normal router.
- The bridge reads only marked labels and disclosure state. It skips disabled, ignored and hidden controls. Use `data-agent-hidden` or `data-agent-secret` on a private region. Never put secrets in public labels. This filter limits bridge output. Scripts with DOM access can still read the page.
- `act({ ref, action })` accepts only `open` or `close` and resolves to a boolean. A ref belongs to one bridge, button, public name, panel element, panel ID and observed expanded state. A successful action retires it. A change reversed between reads can leave the ref valid. Read again before acting. Stale refs, ambiguous names or panels, malformed requests and unchanged states return `false`. A button needs one unique panel ID and a literal `true` or `false` in `aria-expanded`.
- Only an explicit `true` from the site's `allow` callback grants a change. Missing approval, rejection or an exception refuses it. The button then emits a bubbling, cancelable `snz:before-disclosure` event. Both the callback and event detail receive `{ source: 'agent', name, ref, action }`. Call `preventDefault()` synchronously to veto. The bridge rechecks the control after approval and after the event, then sets `aria-expanded`. It never clicks, follows links or submits forms.

The bridge checks for `dialog:modal` in the document’s light DOM. If it finds one, both the button and panel must be inside it. If it finds several, it exposes nothing. It repeats this check after approval and after the cancelable event. Closing a panel returns focus to the button only when focus was inside that panel.

The document query cannot see modal dialogs inside shadow roots. The bridge checks the HTML `inert` attribute but misses CSS `interactivity: inert`. If either condition makes a disclosure inaccessible, your site must return `false` from `allow` and withhold `snapshot()` and `query()` results until access returns. Read operations never call `allow`.

For optional [WebMCP integration](https://developer.chrome.com/docs/ai/webmcp/updates), feature-detect `document.modelContext?.registerTool` and await registration in your app. Keep one bridge per document. Expose read tools for snapshot and exact-name query. Limit the action tool's input schema to required `ref` (string) and `action` (enum `open`, `close`), with `additionalProperties: false`. Forward the request to `agent.act` and report `false` as refusal. Keep approval in trusted site code. Never accept an approval flag from tool input. STTC registers no tools automatically.

## `snz:track` and analytics

Components with `track="Event name"` compile to `data-snz-track="Event name"`. A click on that element, or on a disclosure button that carries it, calls `snz.track(event)`; an optional hand-written `data-snz-track-location` attribute arrives as `data.location`. `snz.track()` always dispatches `snz:track`; the runtime knows no analytics provider and injects no script. Providers subscribe in `src/app.ts`.

PostHog, with `history_change` pageviews from the `2025-05-24` defaults:

```ts
import posthog from 'posthog-js'

posthog.init('phc_project_token', {
  api_host: 'https://eu.i.posthog.com',
  defaults: '2025-05-24',
})

document.addEventListener('snz:track', (event) => {
  posthog.capture(event.detail.event, event.detail.data)
})
```

For an EU site that must not set cookies without consent, set `cookieless_mode: 'always'` in the `init` options and also enable cookieless mode in the PostHog project settings. Both are required: with only the client option set, PostHog discards the events it receives. PostHog then tracks without cookies or local storage. See [PostHog JavaScript configuration](https://posthog.com/docs/libraries/js/config).

Vercel Analytics, after the site loads the Vercel script (declare `va` on `Window` in `src/snz.d.ts`):

```ts
document.addEventListener('snz:track', (event) => {
  window.va?.('event', { name: event.detail.event, data: event.detail.data })
})
```

Both recipes are illustrative: install the provider package or script yourself, and keep keys that are not public out of `PUBLIC_*`.

## Scroll and transitions

Scroll position is the browser's. Lenis smooth scrolling is optional and self-hosted: `"scroll": "lenis"` in `src/site.json` emits its bootstrap, stylesheet, and vendor script; `"scroll": "native"` omits them. Reduced-motion users always keep native scrolling. Lenis stops wheel inertia when an internal link is clicked so the coast does not run on while the next document loads.

Transition presentation is ordinary project-owned CSS in the motion layer of `src/styles/crft.css`. Craft v3 keeps reduced-motion and unsupported-feature fallbacks in that project copy. The runtime adds no transition CSS and no transition attribute.
