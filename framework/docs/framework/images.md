# Images

Place unique image masters in `src/images/` or a configured PagesCMS media input. Supported masters are JPEG, PNG, and WebP. `Bun.Image` encodes them before any file copy runs.

```html
<Image src="hero" alt="Product interface" max="1600" quality="82" />
```

The `Image` component is compiler-assisted. Build output includes:

- canonical `/assets/images/hero.webp`;
- responsive width variants;
- intrinsic width and height;
- native `srcset`, `sizes`, `loading`, and `decoding` attributes;
- `fetchpriority="high"` for eager images.

The starter wraps the image in an aspect-ratio box. Projects own its CSS.

## Choosing a candidate

The default `sizes="100vw"` tells the browser the image fills the viewport. For a card that stops growing at 640 CSS pixels, describe that layout explicitly.

```html
<Image src="hero" alt="Product interface" sizes="(max-width: 640px) 100vw, 640px" preview="true" />
```

Use `50vw` for half the viewport. A percentage such as `50%` or a bare width such as `640` can make the browser fall back to the full viewport. Build and check warn about common invalid lengths only when the image has a `srcset`. They preserve the authored value. It does not evaluate your CSS. Check `currentSrc` in a fresh browser tab at each target width and pixel density.

## Change the crop on narrow screens

Use the [project-owned Image example](../examples/picture/Image.html) and [sunset page](../examples/picture/sunset.html) in a fresh starter. Put two crops of the same subject in `src/images/` as `portrait.png` (900 × 1200) and `landscape.png` (1920 × 960). Adapt the alt text to describe what both crops show.

The first copy replaces the starter’s Image file. If you have customized it, merge the slot branches and picture styles into your copy instead. Keep exactly one `{{imgMain}}` placeholder.

```sh
examples=node_modules/@byak/sttc/framework/docs/examples/picture
cp "$examples/Image.html" src/components/Image.html
cp "$examples/sunset.html" src/pages/sunset.html
bun run build
bun run preview
```

Open `/sunset/`. The page supplies a native source through the default slot.

```html
<Image src="landscape" max="1920" alt="Orange sun setting over the sea" loading="eager">
  <source media="(width < 640px)" srcset="/assets/images/portrait.webp" width="900" height="1200" />
</Image>
```

- **You choose** the crops, breakpoint, canonical portrait URL and portrait dimensions. Use only `source` elements in this slot. Match their dimensions to the encoded files. The browser uses those proportions to reserve space.
- **STTC encodes** both masters. The portrait uses one canonical WebP at both densities, subject to the default 1200-pixel long edge. STTC generates the landscape `img` with its dimensions, responsive candidates, `sizes` and the only alt text. Leave generated width filenames out of authored HTML.
- **The browser selects** the portrait below 640 CSS pixels and the responsive landscape fallback otherwise. No script switches crops. A self-closing `Image` still renders the starter’s original wrapper. The example uses the full available width. Adjust `sizes` for narrower layouts.

A missing master fails the build. A valid URL can still show the wrong crop. Check `currentSrc`, decode and one image request in fresh tabs on both sides of the breakpoint at 1× and 2×. Resizing across the breakpoint can fetch the other crop. The single portrait file trades a simpler source list for extra bytes on small screens and limited detail at high densities.

## Optional preview

`preview="true"` puts a small WebP data URL in the image’s inline background. Its long edge is at most 10 pixels. Enable previews only when the loaded image fills its box, as in the starter. The background stays in place after loading and can show through padding or letterboxing with `object-fit: contain`. STTC skips WebPs with alpha so transparent pixels stay clear. Sites with a restrictive content security policy need to allow the inline style and data images to see the preview.

The build caches one preview per master alongside the encode metadata. Only opted-in uses include its bytes, even when several tags share a master. Omitting `preview` adds no preview encode, markup, script or request. Existing projects with an explicit Image attribute contract can add `@attr preview=[true|false] Inline a small preview.` to opt in.

## Encoding and caching

`max` caps the long edge and `quality` sets the WebP quality. The defaults are 1200 and 82. STTC uses the largest `max` and `quality` requested for a master across the shell, pages, components, content templates, `{#each}` loops, and Markdown. When the largest responsive variant uses the same long edge as the main image, STTC writes both files from one WebP encode. A render without them counts as 1200 and 82. When a tag sets its own `max` or `quality`, the build composes the routes once before encoding to find these values. The values themselves must be written out on an `<Image src="name">` in the shell, a page, a component, or a content template. The build fails on a `max` or `quality` forwarded through a wrapper component, or written only in Markdown, unless such a tag for the same image has at least that value.

Logical names are basenames without extension and must be unique across image source roots. `alt` is required; `alt=""` is valid for decorative images. `responsive="false"` omits srcset.

`src/images/og.png` emits `/assets/og.webp` and a PNG fallback. Set `image` in `site.json` or override it per route with `<SEO image="/assets/images/page.webp" />`. `ogImage` remains a compatibility alias.

Build validates authored public image references and fails missing or duplicate assets with source hints. The build prunes stale output under `dist/assets/images/` by what the encode sidecars account for, so a master such as `photo-2024.jpg` keeps its output on every build. Encode sidecars live in `node_modules/.cache/sttc/` (`images/` for masters, `og.json` for the OG image), never in `dist/`. Vercel keeps `node_modules` in its build cache, so sidecars survive deploys there; `dist/` ships no `.meta` directory. A sidecar holds a hash of the files it describes, so the build encodes a master again when the files in `dist/` are not the ones the sidecar was written for, for example after a failed build.

Variants are named `hero-640.webp`. When another master is itself called `hero-640`, the variant becomes `hero-640w.webp`.

SVG files under `src/images/` are copied as they are, subfolders included.

## Recover from an unsafe image cache

`build` and `check` require real directories from `node_modules/` through the image cache. Each sidecar must be a regular file with a single link. STTC checks paths before reading, replacing or pruning sidecars. It creates missing directories as needed and replaces each changed sidecar by renaming a new file into place.

If STTC reports an unsafe entry, stop other writers and inspect the reported path and any links. Move only the unexpected entry aside. Leave link targets intact. Restore real directories if needed, then run `bun run check`. The previous site survives a refusal with the usual [build error page](./cli-output.md).

Keep the cache private to one project. The build lock coordinates STTC builds. It cannot prevent another process from swapping a directory between inspection and use. Run dependency installs and cache restores separately from builds.

## Public media

`Video` emits native video markup:

```html
<Video src="/assets/videos/demo.mp4" title="Product demonstration" controls />
```

Files under `src/videos/` copy to `/assets/videos/`; files under `src/files/` copy to `/assets/files/`. Anything in these roots is public, so keep private drafts out of them. Build validates authored references to `/assets/images/*`, `/assets/videos/*`, and `/assets/files/*` after output is written.
