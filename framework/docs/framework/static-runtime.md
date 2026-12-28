# Build a site without JavaScript

For a site that uses ordinary links, anchors and native controls, set both fields in `src/site.json`.

```json
{
  "scroll": "native",
  "runtime": "none"
}
```

Keep your other site settings. Omit `runtime` to restore the [default page runtime](./runtime.md). Native scrolling alone keeps `window.snz`.

Run `bun run build` and `bun run preview`. Open the Network panel, filter by JS and reload. Expect zero script requests, including on directory routes and the 404 page. The build removes the starter shell’s router, app and scroll tags. JSON-LD, inline JSON and speculation rules stay in the document. Public files still copy. During `bun run dev` the server adds its reload script to responses only.

## Before switching

- Leave `src/app.ts` empty or keep the starter’s `export {}`. The build checks that the bundle is empty. Remove executable shell and route scripts and lifecycle scripts on components the site uses.
- Remove custom script tags, script preloads and prefetches, inline handlers and JavaScript URLs. Keep the starter script tags unchanged or remove them. Checks include declarative shadow roots and iframe `srcdoc` documents. Ordinary templates stay inert.
- Use `<details>` and `<summary>` for disclosures. Remove tracking and component mount attributes. For native autoplay without automatic pause and resume, set `data-active="manual"` on the media or its container.

The build rejects these dependencies while static mode is on. The build marks same-origin navigation links to the current page with `aria-current="page"` for each route. There is no `window.snz` or page event. The browser handles navigation and fragment scrolling. Keep reduced-motion rules in project CSS.
